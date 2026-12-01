"""Probe public, declarative TVBox JSON catalogs using the Android client's request sequence."""

import hashlib
import json
import re
import time
from collections import deque
from itertools import islice
from urllib.parse import urljoin, urlsplit

if __package__:
    from .network import public_url
    from .direct_catalog import JSON_LIMIT, _id, _invalid_constant, _query, catalog as direct_page
else:
    from network import public_url
    from direct_catalog import JSON_LIMIT, _id, _invalid_constant, _query, catalog as direct_page


class ProbeError(ValueError):
    """A candidate did not demonstrate a compatible, playable VOD source."""


class _BudgetExceeded(ProbeError):
    pass


MAX_REQUESTS = 24
MAX_SECONDS = 45
PLAYLIST_LIMIT = 128 * 1024
SAMPLE_LIMIT = 8192


class _Probe:
    def __init__(self, get):
        self.get = get
        self.deadline = time.monotonic() + MAX_SECONDS
        self.remaining = MAX_REQUESTS

    def fetch(self, url, limit, sample=False):
        if self.remaining <= 0 or time.monotonic() >= self.deadline:
            raise _BudgetExceeded("候选验证预算已用完")
        self.remaining -= 1
        headers = {"Range": "bytes=0-%d" % (limit - 1)} if sample else None
        try:
            body, final, _ = self.get(public_url(url), limit, headers=headers)
            final = public_url(final)
        except (ValueError, OSError) as exc:
            raise ProbeError("请求失败") from exc
        if time.monotonic() >= self.deadline:
            raise _BudgetExceeded("候选验证超时")
        if not isinstance(body, bytes) or len(body) > limit:
            raise ProbeError("响应超过大小限制或格式不匹配")
        return body, final

    def json(self, url, *, config=False):
        body, final = self.fetch(url, JSON_LIMIT)
        try:
            obj = json.loads(body, parse_constant=_invalid_constant)
        except (ValueError, UnicodeError, RecursionError) as exc:
            if not config:
                raise ProbeError("响应不是 JSON") from exc
            obj = _config_json(body)
        if not isinstance(obj, dict):
            raise ProbeError("响应不是 JSON 对象")
        return obj, final


def _config_json(body):
    # Tokenize quoted strings as complete units, including escaped quotes and slashes.
    # Keeping a space for comments prevents invalid input such as 1/*...*/2 becoming 12.
    quoted = r'"(?:[^"\\]|\\.)*"'
    comments = re.compile(quoted + r'|//[^\r\n]*|/\*[\s\S]*?\*/')
    try:
        source = body.decode("utf-8-sig")
        clean = comments.sub(lambda m: m[0] if m[0].startswith('"') else ' ', source)
        # Leave {,} and [,] invalid rather than converting missing values to empty containers.
        tokens = re.finditer(quoted + r'|\s+|.', clean)
        output = []
        prior = ""
        for match in tokens:
            token = match[0]
            if token.isspace():
                output.append(token)
                continue
            if token in ("]", "}") and prior == ",":
                pos = len(output) - 1
                while pos >= 0 and output[pos].isspace():
                    pos -= 1
                before = pos - 1
                while before >= 0 and output[before].isspace():
                    before -= 1
                if before >= 0 and output[before] not in ("[", "{", ",", ":"):
                    output[pos] = " "
            prior = token
            output.append(token)
        obj = json.loads("".join(output), parse_constant=_invalid_constant)
    except (ValueError, UnicodeError, RecursionError) as exc:
        raise ProbeError("无效 JSON 配置") from exc
    if not isinstance(obj, dict) or not any(isinstance(obj.get(k), list) for k in ("sites", "urls")):
        raise ProbeError("非配置响应必须为标准 JSON")
    return {key: obj[key] for key in ("sites", "urls") if key in obj}


def _entries(obj, field):
    value = obj.get(field)
    if isinstance(value, list):
        yield from (item for item in value[:80] if isinstance(item, dict))


def _url(base, ref):
    if not isinstance(ref, str) or not ref or len(ref) > 4096 or any(c in ref for c in ('\\', '\r', '\n', '\t')):
        raise ProbeError("无效地址")
    try:
        return public_url(urljoin(base, ref.strip()))
    except ValueError as exc:
        raise ProbeError("地址不是公开 HTTP(S)") from exc


def _label(value, fallback=""):
    if not isinstance(value, str):
        return fallback
    name = " ".join(value.split())[:64]
    return name if name and all(c.isprintable() and c not in "<>" for c in name) else fallback


def _has_mp4_media(data, segment=False):
    """Require a recognized ISO BMFF header and bytes belonging to a media-data box."""
    if data[4:8] not in ((b"ftyp", b"styp", b"sidx", b"moof") if segment else (b"ftyp",)):
        return False
    pos = 0
    while pos + 8 <= len(data):
        size = int.from_bytes(data[pos:pos + 4], "big")
        kind = data[pos + 4:pos + 8]
        header = 8
        if size == 1:
            if pos + 16 > len(data):
                return False
            size = int.from_bytes(data[pos + 8:pos + 16], "big")
            header = 16
            if size < header:
                return False
        if size == 0:
            size = len(data) - pos
        if size < header:
            return False
        if kind == b"mdat":
            return min(size, len(data) - pos) >= header + 16
        pos += size
    return False


def _is_ts(data):
    return len(data) >= 3 * 188 and all(
        data[i] == 0x47 and data[i + 3] & 0x30 for i in (0, 188, 376)
    )


def _verify_media(probe, url):
    path = urlsplit(url).path
    if path.endswith(".mp4"):
        data, _ = probe.fetch(url, SAMPLE_LIMIT, sample=True)
        return _has_mp4_media(data)
    if not path.endswith(".m3u8"):
        return False
    for depth in range(2):
        data, base = probe.fetch(url, PLAYLIST_LIMIT)
        try:
            lines = [line.strip() for line in data.decode("utf-8-sig").splitlines() if line.strip()]
        except UnicodeError:
            return False
        if not lines or lines[0] != "#EXTM3U":
            return False
        # Only sample clear media. Opaque encrypted bytes cannot establish that video is playable.
        if any(line.startswith(("#EXT-X-KEY:", "#EXT-X-SESSION-KEY:", "#EXT-X-BYTERANGE:")) for line in lines):
            return False
        next_ref = None
        variant = False
        for index, line in enumerate(lines[1:], 1):
            if line.startswith("#EXT-X-STREAM-INF:") or re.match(r"#EXTINF:\d+(?:\.\d+)?(?:,|$)", line):
                next_ref = next((ref for ref in lines[index + 1:] if not ref.startswith("#")), None)
                variant = line.startswith("#EXT-X-STREAM-INF:")
                break
        if not next_ref:
            return False
        url = _url(base, next_ref)
        if variant and depth == 0:
            continue
        if variant:
            return False
        sample, _ = probe.fetch(url, SAMPLE_LIMIT, sample=True)
        return _is_ts(sample) or _has_mp4_media(sample, segment=True)
    return False


def _episodes(item):
    flags, routes = item.get("vod_play_from"), item.get("vod_play_url")
    if not isinstance(flags, str) or not isinstance(routes, str):
        return
    for flag, route in zip(flags.split("$$$"), routes.split("$$$")):
        if not flag.strip():
            continue
        for episode in route.split("#"):
            _, sep, uri = episode.partition("$")
            if not sep:  # TVBox also supports entries with the URL as the episode name.
                uri = episode
            if uri.startswith(("https://", "http://")) and len(uri) <= 4096:
                if uri.split("?", 1)[0].endswith((".m3u8", ".mp4")):
                    yield uri


def _categories(home):
    ranked = {}
    for row in _entries(home, "class"):
        key = _id(row.get("type_id", row.get("id")))
        if key and _label(row.get("type_name", row.get("name"))):
            ranked[key] = 1 if row.get("type_pid") not in (0, "0", None, "") else 2
    for row in _entries(home, "list"):
        key = _id(row.get("type_id"))
        if key in ranked:
            ranked[key] = 0
    return sorted(ranked, key=ranked.get)[:3]


def _site(probe, api, name, home=None):
    api = _query(api)
    if home is None:
        home, _ = probe.json(api)
    if str(home.get("code", "1")) not in ("1", "200"):
        raise ProbeError("分类请求未成功")

    def get_page(url, limit):
        return (*probe.fetch(url, limit), "application/json")

    for category in _categories(home):
        try:
            listing = direct_page(api, {"ac": "detail", "t": category, "pg": "1"}, get_page)
        except _BudgetExceeded:
            raise
        except ValueError:
            continue
        for row in listing["list"][:2]:
            try:
                # Sanitize details exactly as the backend will deliver them to the player.
                detail = direct_page(api, {"ac": "detail", "ids": row["vod_id"]}, get_page)
            except _BudgetExceeded:
                raise
            except ValueError:
                continue
            for item in detail["list"]:
                for media in islice(_episodes(item), 2):
                    try:
                        if _verify_media(probe, media):
                            digest = hashlib.sha256(api.encode()).hexdigest()[:16]
                            return {"key": "vod_" + digest, "name": _label(name, urlsplit(api).hostname),
                                    "type": 1, "api": api}
                    except _BudgetExceeded:
                        raise
                    except ProbeError:
                        continue
    raise ProbeError("影片列表、详情或媒体抽验未通过")


def probe_candidate(url, get):
    """Return a new minimal TVBox config. The injected GET must pin public IPs on every hop.

    Every GET must enforce its own wall-clock timeout and byte limit. Range GETs may read
    only the requested prefix when the upstream ignores Range. No fetched code is loaded.
    """
    probe = _Probe(get)
    sites = {}
    tested = set()
    visited = set()
    queue = deque([(_url("", url), "", 0)])
    try:
        while queue and len(visited) < 4 and len(sites) < 3:
            candidate, name, depth = queue.popleft()
            if candidate in visited:
                continue
            visited.add(candidate)
            try:
                obj, base = probe.json(candidate, config=True)
            except _BudgetExceeded:
                raise
            except ProbeError:
                continue
            declared = [(row.get("api"), row.get("name"), None) for row in _entries(obj, "sites")
                        if type(row.get("type")) in (str, int) and str(row["type"]) == "1"]
            if "class" in obj:
                # Re-fetch if normalization removed query parameters from a bare API.
                declared.append((base, name, obj if base == _query(base) else None))
            for ref, label, home in declared[:10]:
                try:
                    api = _query(_url(base, ref))
                    if api in tested:
                        continue
                    tested.add(api)
                    site = _site(probe, api, label, home)
                    sites[site["key"]] = site
                    if len(sites) == 3:
                        break
                except _BudgetExceeded:
                    raise
                except ProbeError:
                    continue
            if depth < 2:
                for row in list(_entries(obj, "urls"))[:4]:
                    try:
                        queue.append((_url(base, row.get("url")), row.get("name"), depth + 1))
                    except ProbeError:
                        continue
    except _BudgetExceeded:
        if not sites:
            raise
    if not sites:
        raise ProbeError("没有通过分类、详情和媒体抽验的公开点播源")
    return {"sites": list(sites.values())}


def media_playable(url, get):
    """True only after a bounded anonymous GET finds actual HLS or MP4 media bytes."""
    try:
        return _verify_media(_Probe(get), _url("", url))
    except ProbeError:
        return False
