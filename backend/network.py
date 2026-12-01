"""Bounded public HTTP reads for catalogue checks. Redirects get fresh DNS checks."""
import http.client
import ipaddress
import os
import re
import socket
import ssl
import time
from functools import lru_cache
from urllib.parse import quote, unquote, urljoin, urlsplit, urlunsplit


@lru_cache(maxsize=1)
def tls_context():
    ca = os.getenv("SSL_CERT_FILE")
    if not ca and os.path.isfile("/etc/ssl/cert.pem"):
        ca = "/etc/ssl/cert.pem"
    return ssl.create_default_context(cafile=ca)


def _target(url):
    try:
        if not isinstance(url, str) or len(url) > 4096 or any(ord(c) < 32 for c in url) or "\\" in url:
            raise ValueError("invalid URL")
        u = urlsplit(url)
        if u.scheme not in ("http", "https") or not u.hostname or u.username is not None or u.password is not None:
            raise ValueError("expected public HTTP URL")
        host = u.hostname.encode("idna").decode("ascii")
        if "%" in host:
            raise ValueError("invalid host")
        port = u.port if u.port is not None else (443 if u.scheme == "https" else 80)
        addresses = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
        for record in addresses:
            ip = ipaddress.ip_address(record[4][0])
            ip = getattr(ip, "ipv4_mapped", None) or ip
            if not ip.is_global or ip.is_multicast or ip.is_reserved:
                raise ValueError("non-public address")
        if not addresses:
            raise ValueError("empty DNS answer")
        netloc = f"[{host}]" if ":" in host else host
        if u.port is not None:
            netloc += f":{port}"
        path = quote(u.path or "/", safe="/%:@+!$&'()*,;=-._~")
        query = quote(u.query, safe="/%?:@+!$&'()*,;=-._~")
        return urlunsplit((u.scheme, netloc, path, query, "")), addresses
    except (UnicodeError, OSError) as exc:
        raise ValueError("unresolvable public address") from exc


def public_url(url):
    return _target(url)[0]


def _github_document(url):
    """Return an official Contents API request for an exact public raw document."""
    if not isinstance(url, str) or len(url) > 4096:
        return None
    target = urlsplit(url)
    if (target.scheme != "https" or target.netloc != "raw.githubusercontent.com"
            or target.query or target.fragment):
        return None
    match = re.fullmatch(r"/([A-Za-z0-9][A-Za-z0-9-]{0,38})/([A-Za-z0-9_.-]{1,100})/([0-9a-f]{40})/(.+)",
                         target.path)
    if not match:
        return None
    owner, repo, commit, original = match.groups()
    if repo in (".", ".."):
        return None
    # Reject escaped path separators and traversal before constructing the API URL.
    parts = [unquote(part) for part in original.split("/")]
    if any(not part or part.startswith(".") or any(c in part for c in "/\\%")
           or any(ord(c) < 32 or ord(c) == 127 for c in part) for part in parts):
        return None
    if not parts[-1].lower().endswith((".json", ".txt")):
        return None
    path = "/".join(quote(part, safe="") for part in parts)
    return f"https://api.github.com/repos/{owner}/{repo}/contents/{path}?ref={commit}"


def get(url, limit, *, headers=None):
    if not 1 <= limit <= 4*1024*1024:
        raise ValueError("invalid read limit")
    fields = {"User-Agent": "okhttp/3.15", "Accept-Encoding": "identity"}
    for key, value in (headers or {}).items():
        if key.lower() not in ("range", "accept", "user-agent"):
            raise ValueError("unsupported request header")
        fields[key] = value
    sample = next((v for k, v in fields.items() if k.lower() == "range"), None)
    if sample is not None:
        m = re.fullmatch(r"bytes=0-(\d{1,9})", sample)
        if not m:
            raise ValueError("invalid sample range")
        limit = min(limit, int(m[1]) + 1)
    start = time.monotonic()
    end = start + 8
    api_url = _github_document(url) if sample is None else None
    try:
        # A stalled raw.githubusercontent.com must leave time for GitHub's
        # same-content endpoint within the single overall request budget.
        return _read_url(url, limit, fields, sample, start + 3 if api_url else end, max_redirects=4)
    except (OSError, http.client.HTTPException) as exc:
        if not api_url or time.monotonic() >= end:
            raise ValueError("public HTTP read failed") from exc
        # One additional attempt within the original time/size budget; never
        # send caller headers or follow redirects off the alternative endpoint.
        api_headers = {"Accept": "application/vnd.github.raw+json", "Accept-Encoding": "identity",
                       "User-Agent": "MyTV-config-discovery/1"}
        try:
            data, _, content_type = _read_url(api_url, limit, api_headers, None, end, max_redirects=0)
        except (OSError, http.client.HTTPException) as error:
            raise ValueError("public HTTP read failed") from error
        return data, url, content_type


def _read_url(url, limit, fields, sample, end, *, max_redirects):
    for hop in range(max_redirects + 1):
        url, addresses = _target(url)
        u = urlsplit(url)
        remaining = end - time.monotonic()
        if remaining <= 0:
            raise TimeoutError("fetch timed out")
        timeout = min(4, remaining)
        cls = http.client.HTTPSConnection if u.scheme == "https" else http.client.HTTPConnection
        conn = cls(u.hostname, u.port, timeout=timeout, **({"context": tls_context()} if u.scheme == "https" else {}))

        def dial(_address, timeout, source_address=None):
            last = None
            for family, kind, proto, _, address in addresses[:3]:
                sock = socket.socket(family, kind, proto)
                try:
                    sock.settimeout(max(.05, min(timeout, end-time.monotonic())))
                    sock.connect(address)
                    return sock
                except OSError as exc:
                    last = exc
                    sock.close()
            raise last or OSError("connection failed")

        conn._create_connection = dial  # Keep TLS SNI and Host, pin the validated DNS result.
        try:
            conn.request("GET", urlunsplit(("", "", u.path, u.query, "")), headers=fields)
            resp = conn.getresponse()
            if resp.status in (301, 302, 303, 307, 308):
                if hop == max_redirects:
                    raise ValueError("too many redirects")
                location = resp.getheader("Location")
                if not location:
                    raise ValueError("redirect without location")
                url = urljoin(url, location)
                continue
            if resp.status not in (200, 206):
                raise ValueError(f"HTTP {resp.status}")
            if resp.getheader("Content-Encoding", "identity").lower() != "identity":
                raise ValueError("unsupported content encoding")
            size = resp.getheader("Content-Length")
            if sample is None and size is not None and int(size) > limit:
                raise ValueError("response too large")
            if resp.status == 206 and sample is not None and not re.match(r"bytes 0-", resp.getheader("Content-Range",""), re.I):
                raise ValueError("unexpected range start")
            data = bytearray()
            ceiling = limit if sample is not None else limit + 1
            while len(data) < ceiling:
                if time.monotonic() >= end:
                    raise TimeoutError("fetch timed out")
                part = resp.read1(min(65536, ceiling-len(data)))
                if not part:
                    break
                data.extend(part)
            if len(data) > limit:
                raise ValueError("response too large")
            return bytes(data), urlunsplit((u.scheme,u.netloc,u.path,u.query,"")), resp.getheader("Content-Type","")
        finally:
            conn.close()
