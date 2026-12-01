"""MyTV home-server: one stable VOD config for mobile and TV."""
import argparse
import fcntl
import hashlib
import json
import logging
import os
import re
import secrets
import signal
import threading
import time
from collections import OrderedDict
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qsl, urlsplit

if __package__:
    from . import discovery, network, probe, direct_catalog, open_films
else:
    import discovery, network, probe, direct_catalog, open_films

LOG = logging.getLogger("mytv")
OPEN = "open_films"
COOLDOWN = 900
CHECK_INTERVAL = 1800


def open_healthy():
    return any(probe.media_playable(url, network.get) for url in open_films.DIRECT_URLS)


def fresh(source, sites):
    return {"route": secrets.token_hex(16), "source": source, "sites": sites}


class Router:
    def __init__(self, path):
        self.path = path
        self.lock = threading.RLock()
        self.busy = False
        self.pending = False
        self.manual_pending = False
        self.events = OrderedDict()
        self.checked = 0
        self.path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        if self.path.exists():
            self.state = json.loads(self.path.read_bytes())
        else:
            self.state = {"active": fresh(OPEN, []), "previous": None, "last_search": 0}
            self.save(self.state)

    def save(self, state):
        temp = self.path.with_suffix(".tmp")
        with temp.open("w", encoding="utf-8") as f:
            json.dump(state, f, ensure_ascii=False)
            f.flush()
            os.fsync(f.fileno())
        temp.replace(self.path)
        self.state = state

    def schedule(self, failure=False, manual=False):
        with self.lock:
            now = time.time()
            if self.busy:
                self.pending |= failure
                self.manual_pending |= manual
                return
            if failure and not manual and now - self.state["last_search"] < COOLDOWN:
                return
            if not failure and now - self.checked < CHECK_INTERVAL:
                return
            self.checked = now
            self.busy = True
            threading.Thread(target=self.worker, args=(failure,manual), daemon=True).start()

    def report(self, route, kind, event):
        with self.lock:
            if route != self.state["active"]["route"]:
                return False
            key = (route, kind, event)
            now = time.monotonic()
            if now - self.events.get(key, -1e10) >= COOLDOWN:
                self.events[key] = now
                self.events.move_to_end(key)
                if len(self.events) > 512:
                    self.events.popitem(last=False)
                self.schedule(True)
            return True

    def worker(self, failure, manual=False):
        try:
            self.recover(failure, manual)
        except Exception as exc:
            LOG.warning("Recovery ended without publishing (%s)", type(exc).__name__)
        finally:
            with self.lock:
                self.busy = False
                pending, self.pending = self.pending, False
                manual, self.manual_pending = self.manual_pending, False
                if pending:
                    self.schedule(True, manual)

    def recover(self, failure, manual=False):
        with self.lock:
            current = self.state["active"]
        if not failure:
            if current["source"] == OPEN:
                if open_healthy():
                    return
            else:
                for site in current["sites"]:
                    try:
                        if probe.probe_candidate(site["api"], network.get)["sites"]:
                            return
                    except ValueError:
                        continue
        with self.lock:
            now = time.time()
            if not manual and now - self.state["last_search"] < COOLDOWN:
                return
            self.save(dict(self.state, last_search=now))
        urls = discovery.rank(discovery.discover())
        LOG.info("Testing %d discovered public configurations", len(urls))
        old_apis = {s["api"] for s in current["sites"]}
        for url in urls[:8]:
            try:
                result = probe.probe_candidate(url, network.get)
            except ValueError:
                continue
            sites = [s for s in result["sites"] if s["api"] not in old_apis]
            if sites:
                self.publish(current, fresh(url, sites))
                return
        if current["source"] != OPEN and open_healthy():
            self.publish(current, fresh(OPEN, []))
        else:
            LOG.info("No verified alternative; kept current configuration")

    def publish(self, old, new):
        with self.lock:
            if self.state["active"]["route"] == old["route"]:
                self.save(dict(self.state, active=new, previous=old))
                self.events.clear()
                LOG.info("Published verified configuration %s", new["route"][:8])

    def config(self, base):
        self.schedule()
        with self.lock:
            active = self.state["active"]
            sites = [dict(s, api=f"{base}/mytv/vod/{s['key']}") for s in active["sites"]]
            sites.append({"type": 1, "key": OPEN, "name": "开放电影 · 直连", "api": base + "/mytv/open/vod"})
            return {"mytvRouteId": active["route"], "sites": sites, "parses": [], "flags": []}

    def site(self, key):
        with self.lock:
            for route in (self.state["active"], self.state["previous"]):
                for site in route["sites"] if route else []:
                    if key == site["key"]:
                        return site["api"], route["route"]
        raise KeyError(key)


class Handler(BaseHTTPRequestHandler):
    def setup(self):
        super().setup()
        self.connection.settimeout(12)

    def reply(self, status, obj):
        body = json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        try:
            self.wfile.write(body)
        except (OSError, TimeoutError):
            pass

    def do_GET(self):
        if len(self.path) > 6500:
            return self.reply(414, {})
        req = urlsplit(self.path)
        router = self.server.router
        if req.path == "/mytv/config.json":
            return self.reply(200, router.config(self.server.base_url))
        if req.path == "/health":
            return self.reply(200, {"status": "ok"})
        try:
            params = dict(parse_qsl(req.query, keep_blank_values=True, max_num_fields=12))
        except ValueError:
            return self.reply(400, {})
        if req.path == "/mytv/open/vod":
            return self.reply(200, open_films.catalog(params))
        site = re.fullmatch(r"/mytv/vod/(vod_[a-f0-9]{16})", req.path)
        if not site:
            return self.reply(404, {})
        try:
            api, route = router.site(site[1])
        except KeyError:
            return self.reply(404, {})
        try:
            data = direct_catalog.catalog(api, params, network.get)
        except direct_catalog.CatalogQueryError:
            return self.reply(400, {"error": "invalid catalogue query"})
        except (ValueError, OSError):
            # An upstream transport/parse failure on a normal catalogue request.
            if not params or params.get("ids"):
                router.report(route, "catalog", hashlib.sha256(site[1].encode()).hexdigest())
            return self.reply(502, {"error": "upstream unavailable"})
        if params.get("ids") and not data.get("list"):
            event = hashlib.sha256((site[1]+"/"+params["ids"]).encode()).hexdigest()
            router.report(route, "playback", event)
        return self.reply(200, data)

    def do_POST(self):
        if self.path != "/mytv/failure":
            return self.reply(404, {})
        if self.headers.get_content_type() != "application/json":
            return self.reply(415, {})
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if not 0 < size <= 1024:
                return self.reply(413, {})
            msg = json.loads(self.rfile.read(size))
            if (not isinstance(msg, dict) or set(msg) != {"route","kind","event"}
                or msg["kind"] not in ("catalog", "playback")
                or not re.fullmatch(r"[a-f0-9]{32}", msg["route"])
                or not re.fullmatch(r"[a-f0-9]{64}", msg["event"])):
                return self.reply(400, {})
        except (TypeError, ValueError, OSError):
            return self.reply(400, {})
        self.reply(202 if self.server.router.report(msg["route"],msg["kind"],msg["event"]) else 409, {})

    def log_message(self, *args):
        # Catalogue request URLs can carry users' search terms.
        pass


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--bind", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=18765)
    parser.add_argument("--base-url", default="http://127.0.0.1:18765")
    parser.add_argument("--state", type=Path, default=Path.home()/".local/share/mytv/routes.json")
    args = parser.parse_args()
    base = urlsplit(args.base_url)
    if base.scheme not in ("http","https") or not base.hostname or base.username or base.query or base.fragment or base.path.strip("/"):
        parser.error("--base-url must be the public-facing HTTP(S) origin")
    os.umask(0o077)
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    with ThreadingHTTPServer((args.bind, args.port), Handler) as server:
        args.state.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        with args.state.with_suffix(".lock").open("a") as lockfile:
            fcntl.flock(lockfile, fcntl.LOCK_EX | fcntl.LOCK_NB)
            server.router = Router(args.state)
            server.base_url = args.base_url.rstrip("/")
            signal.signal(signal.SIGUSR1, lambda *_: server.router.schedule(True, manual=True))
            LOG.info("Serving %s/mytv/config.json", server.base_url)
            server.serve_forever()


if __name__ == "__main__":
    main()
