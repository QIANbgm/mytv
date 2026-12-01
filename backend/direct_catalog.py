"""Expose a bounded, declarative type-1 CMS catalogue to the native player."""
import json
import re
from html import unescape
from urllib.parse import parse_qsl, quote, unquote, urlencode, urljoin, urlsplit, urlunsplit

if __package__:
    from .network import public_url
else:
    from network import public_url


JSON_LIMIT = 512 * 1024
MAX_ITEMS = 64
MAX_EPISODES = 1200
MAX_ORIGINS = 24
TEXT_FIELDS = {
    "type_name": 64, "vod_area": 64, "vod_year": 8, "vod_lang": 64,
    "vod_remarks": 100, "vod_actor": 240, "vod_director": 120,
    "vod_content": 2000,
}
PROTECTED = re.compile(r"扫码|登录观看|登陆观看|需.{0,3}登录|公众号|外部播放器|解析|^jx(?:$|[_-])", re.I)
GATE_PATH = re.compile(r"/(?:login|signin|oauth2?|qrcode|scan|redirect|jump|parse)(?:[/.?]|$)", re.I)


def _invalid_constant(value):
    raise ValueError("invalid JSON constant: " + value)


def _query(url, **params):
    parts = urlsplit(url)
    query = [(k, v) for k, v in parse_qsl(parts.query, keep_blank_values=True)
             if k not in {"ac", "ids", "t", "pg", "f", "wd"}]
    return urlunsplit(parts._replace(query=urlencode(query + list(params.items())), fragment=""))


def _id(value):
    if type(value) not in (str, int):
        return None
    text = str(value)
    # These identifiers enter the Android client's category and detail request paths.
    return text if re.fullmatch(r"[\w.-]{1,128}", text) else None


def _text(value, limit):
    if type(value) not in (str, int):
        return ""
    text = str(value)[:max(256, limit * 4)]
    text = unescape(text)
    text = re.sub(r"<(script|style)\b[^>]*>.*?(?:</\1\s*>|$)", " ", text, flags=re.I | re.S)
    text = re.sub(r"<[^>]*>|[<>]", " ", text)
    return " ".join("".join(ch if ch.isprintable() else " " for ch in text).split())[:limit]


class CatalogQueryError(ValueError):
    """An unsupported client input; this is not evidence of an unhealthy source."""


def _request(params):
    if not isinstance(params, dict) or set(params) - {"ac", "t", "pg", "wd", "ids", "f"}:
        raise CatalogQueryError("unsupported CMS query")
    q = {}
    for key, value in params.items():
        if isinstance(value, (list, tuple)) and len(value) == 1:
            value = value[0]
        if type(value) not in (str, int) or len(str(value)) > 4096:
            raise CatalogQueryError("invalid CMS parameter")
        q[key] = str(value)
    if q.pop("f", "") not in ("", "{}"):
        raise CatalogQueryError("unsupported CMS filters")
    if not q:
        return {}, "home", set()
    if q.pop("ac", None) != "detail":
        raise CatalogQueryError("expected CMS detail action")
    if set(q) == {"ids"}:
        ids = q["ids"].split(",")
        if len(ids) > MAX_ITEMS or not all(_id(i) for i in ids):
            raise CatalogQueryError("invalid CMS identifiers")
        ids = list(dict.fromkeys(ids))
        return {"ac": "detail", "ids": ",".join(ids)}, "detail", set(ids)
    if set(q) in ({"t"}, {"t", "pg"}):
        page = q.get("pg", "1")
        if not _id(q["t"]) or not re.fullmatch(r"[1-9][0-9]{0,4}", page):
            raise CatalogQueryError("invalid CMS category/page")
        return {"ac": "detail", "t": q["t"], "pg": page}, "category", set()
    if set(q) == {"wd"} and 0 < len(q["wd"].strip()) <= 120 and q["wd"].isprintable():
        return {"ac": "detail", "wd": q["wd"].strip()}, "search", set()
    raise CatalogQueryError("unsupported CMS query combination")


class _Assets:
    def __init__(self, base):
        self.base = base
        self.origins = {}

    def url(self, value, poster=False):
        if not isinstance(value, str) or not 0 < len(value) <= 4096:
            return None
        # TVBox interprets these characters as episode delimiters, alternate schemes
        # or request-header suffixes. Do not turn a source instruction into a media URL.
        if any(not c.isprintable() or c in '\\|{}<>"#' for c in value):
            return None
        if not poster and (not value.startswith(("http://", "https://")) or "$" in value):
            return None
        try:
            u = urlsplit(urljoin(self.base, value) if poster else value)
            if u.scheme not in ("http", "https") or not u.hostname or u.username is not None or u.password is not None:
                return None
            decoded_path = unquote(u.path)
            decoded_query = unquote(u.query)
            extensions = (".jpg", ".jpeg", ".png", ".webp", ".gif", ".avif") if poster else (".mp4", ".m3u8")
            path = u.path.lower() if poster else u.path  # Android's direct-play matcher is case-sensitive.
            if not path.endswith(extensions) or GATE_PATH.search(decoded_path):
                return None
            if "://" in decoded_query or any(c in decoded_path + decoded_query for c in ("\r", "\n", "\\", "@Headers=")):
                return None
            origin = (u.scheme, u.netloc)
            if origin not in self.origins:
                if len(self.origins) >= MAX_ORIGINS:
                    return None
                # All links from one public origin share its DNS check within this response.
                # The catalogue request is the only HTTP fetch; never download every poster/episode.
                self.origins[origin] = None
                checked = urlsplit(public_url(urlunsplit((*origin, "/", "", ""))))
                self.origins[origin] = checked.netloc
            if not self.origins[origin]:
                return None
            return urlunsplit((u.scheme, self.origins[origin], quote(u.path, safe="/%:@+!$&'()*,;=-._~"),
                               quote(u.query, safe="/%?:@+!$&'()*,;=-._~"), ""))
        except (ValueError, UnicodeError):
            return None


def _playback(row, assets):
    flags, routes = row.get("vod_play_from"), row.get("vod_play_url")
    if not isinstance(flags, str) or not isinstance(routes, str):
        return {}
    output = []
    budget = MAX_EPISODES
    for flag, line in zip(flags.split("$$$", 16)[:16], routes.split("$$$", 16)[:16]):
        if not flag.strip() or PROTECTED.search(flag):
            continue
        episodes = []
        for i, entry in enumerate(line.split("#", MAX_EPISODES)[:MAX_EPISODES], 1):
            label, sep, url = entry.partition("$")
            if not sep:
                url, label = label, ""
            if PROTECTED.search(label):
                continue
            media = assets.url(url.strip())
            if media:
                label = _text(label, 72).replace("$", "").replace("#", "") or f"第{i}集"
                episodes.append(label + "$" + media)
                budget -= 1
                if budget == 0:
                    break
        if episodes:
            output.append("#".join(episodes))
        if budget == 0:
            break
    if not output:
        return {}
    return {"vod_play_url": "$$$".join(output),
            "vod_play_from": "$$$".join(f"直连{i}" for i in range(1, len(output) + 1))}


def _count(value, fallback):
    if type(value) in (str, int) and re.fullmatch(r"[0-9]{1,9}", str(value)):
        return int(value)
    return fallback


def catalog(api, params, get):
    """Get one CMS JSON page. A detail response contains only IDs with direct HTTP media.

    get is network.get (returns body, final URL, content type). Invalid requests or
    upstream responses raise ValueError. A valid, empty search is returned normally.
    """
    query, mode, ids = _request(params)
    body, final, _ = get(public_url(_query(public_url(api), **query)), JSON_LIMIT)
    base = public_url(final)
    if not isinstance(body, bytes) or len(body) > JSON_LIMIT:
        raise ValueError("invalid CMS response size")
    try:
        obj = json.loads(body, parse_constant=_invalid_constant)
    except (ValueError, UnicodeError, RecursionError) as exc:
        raise ValueError("invalid CMS JSON") from exc
    if not isinstance(obj, dict) or str(obj.get("code", "1")) not in ("1", "200"):
        raise ValueError("CMS request failed")
    result = {}
    if mode == "home":
        categories = obj.get("class")
        if not isinstance(categories, list):
            raise ValueError("CMS categories missing")
        result["class"] = []
        for row in categories[:MAX_ITEMS]:
            if isinstance(row, dict):
                key = _id(row.get("type_id", row.get("id")))
                name = _text(row.get("type_name", row.get("name")), 64)
                if key and name:
                    result["class"].append({"type_id": key, "type_name": name})
        if not result["class"]:
            raise ValueError("no valid CMS categories")
    rows = obj.get("list", [] if mode == "home" else None)
    if not isinstance(rows, list):
        raise ValueError("CMS item list missing")
    assets = _Assets(base)
    items = []
    for row in rows[:MAX_ITEMS]:
        if not isinstance(row, dict):
            continue
        key, title = _id(row.get("vod_id")), _text(row.get("vod_name"), 160)
        if not key or not title or (ids and key not in ids):
            continue
        if any(row.get(field) not in (None, "", 0, "0") for field in ("vod_pwd", "vod_pwd_play", "vod_points_play")):
            continue
        item = {"vod_id": key, "vod_name": title}
        if mode == "detail":
            playback = _playback(row, assets)
            if not playback:
                continue
            item.update(playback)
        for field, limit in TEXT_FIELDS.items():
            val = _text(row.get(field), limit)
            if val:
                item[field] = val
        if category := _id(row.get("type_id")):
            item["type_id"] = category
        if pic := assets.url(row.get("vod_pic"), poster=True):
            item["vod_pic"] = pic
        items.append(item)
    result.update({"code": 1, "page": _count(obj.get("page"), int(query.get("pg", 1))),
                   "pagecount": _count(obj.get("pagecount"), 1), "limit": _count(obj.get("limit"), len(items)),
                   "total": _count(obj.get("total"), len(items)), "list": items})
    return result
