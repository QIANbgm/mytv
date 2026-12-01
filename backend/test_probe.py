import json
import socket
import unittest
from unittest.mock import patch

if __package__:
    from . import network, probe
else:
    import network
    import probe


class ProbeTests(unittest.TestCase):
    root = "https://config.example/start"
    config = "https://catalog.example/conf/list.json"
    api = "https://catalog.example/open/vod?token=public"
    playlist = "https://video.example/watch/index.m3u8"
    mp4 = "https://video.example/watch/movie.mp4"

    @staticmethod
    def dns(host, port, **_):
        address = "127.0.0.1" if host in ("localhost", "127.0.0.1") else "93.184.216.34"
        return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (address, port))]

    def setUp(self):
        dns = patch.object(network.socket, "getaddrinfo", self.dns)
        dns.start()
        self.addCleanup(dns.stop)
        self.calls = []
        self.allow = {
            self.root: ({"urls": [{"url": "list.json"}]}, "https://catalog.example/conf/root.json"),
            self.config: ({
                "spider": "https://plugins.example/global.jar",
                "parses": [{"url": "https://login.example/scan"}],
                "sites": [
                    {"key": "csp_plugin", "type": 3, "api": "https://plugins.example/plugin.jar"},
                    {"key": "untrusted", "name": "测试片库", "type": 1, "api": "../open/vod?token=public",
                     "jar": "https://plugins.example/second.jar", "ext": "ignore", "playUrl": "https://login.example/"},
                    {"key": "duplicate", "type": "1", "api": "../open/vod?token=public"},
                ]}, self.config),
            self.api: ({"class": [{"type_id": 2, "type_name": "电影"}]}, self.api),
            self.api + "&ac=detail&t=2&pg=1": ({"list": [{"vod_id": "10", "vod_name": "风景"}]}, None),
            self.api + "&ac=detail&ids=10": ({"list": [{"vod_id": "10", "vod_name": "风景",
                                                        "vod_play_from": "直连", "vod_play_url": "正片$" + self.playlist}]}, None),
            self.playlist: (b"#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=200000\nhd/index.m3u8",
                            "https://delivery.example/v1/master.m3u8"),
            "https://delivery.example/v1/hd/index.m3u8": (
                b"#EXTM3U\n#EXT-X-TARGETDURATION:5\n#EXTINF:5.0,\na.ts\n#EXT-X-ENDLIST",
                "https://delivery.example/cached/movie/hd.m3u8"),
            "https://delivery.example/cached/movie/a.ts": ((b"\x47\x41\x00\x10" + b"\x11" * 184) * 3, None),
        }

    def get(self, url, limit, *, headers=None):
        self.calls.append((url, limit, headers))
        self.assertIn(url, self.allow, "unexpected URL")
        obj, final = self.allow[url]
        body = obj if isinstance(obj, bytes) else json.dumps(obj).encode()
        return body, final or url, "application/octet-stream"

    def test_redirected_nested_config_and_master_publish_only_verified_type_one(self):
        config = probe.probe_candidate(self.root, self.get)
        site, = config["sites"]
        self.assertEqual({"sites"}, set(config))
        self.assertEqual({"key", "name", "type", "api"}, set(site))
        self.assertEqual((site["name"], site["type"], site["api"]), ("测试片库", 1, self.api))
        self.assertTrue(site["key"].startswith("vod_"))
        self.assertEqual(self.calls[-1][2], {"Range": "bytes=0-" + str(probe.SAMPLE_LIMIT - 1)})
        self.assertEqual([url for url, _, _ in self.calls].count(self.api), 1)

    def test_html_unplayable_api_or_private_redirect_not_published(self):
        segment = "https://delivery.example/cached/movie/a.ts"
        for url, invalid in [
            (self.playlist, (b"<html>scan to watch</html>", None)),
            (segment, (b"\x00" * 1000, None)),
            (segment, (b"\x47\x00" * 700, "https://127.0.0.1/secret")),
            (self.api, ({"class": []}, self.api)),
            (self.api + "&ac=detail&ids=10", ({"list": [{"vod_id": "11", "vod_name": "another"}]}, None)),
            (self.playlist, (b"#EXTM3U\n#EXTINF:2,\nhttp://127.0.0.1/secret.ts", None)),
        ]:
            with self.subTest(url=url), patch.dict(self.allow, {url: invalid}):
                with self.assertRaises(probe.ProbeError):
                    probe.probe_candidate(self.root, self.get)

    def test_plugin_only_config_and_direct_mp4_header(self):
        with patch.dict(self.allow, {self.config: ({"sites": [{"type": 3, "api": "https://plugins.example/x.jar"}]}, None)}):
            with self.assertRaises(probe.ProbeError):
                probe.probe_candidate(self.root, self.get)
        detail = self.allow[self.api + "&ac=detail&ids=10"][0]["list"][0]
        detail["vod_play_url"] = self.mp4
        ftyp = b"\x00\x00\x00\x10ftypisom\x00\x00\x00\x00"
        self.allow[self.mp4] = (ftyp, None)
        with self.assertRaises(probe.ProbeError):
            probe.probe_candidate(self.api, self.get)
        self.allow[self.mp4] = (ftyp + b"\x00\x00\x00\x20mdat" + bytes(range(24)), None)
        site, = probe.probe_candidate(self.api, self.get)["sites"]
        self.assertEqual(self.api, site["api"])

    def test_jsonc_only_at_config_entry_and_without_rewriting_url_strings(self):
        src = b'''{/* note */ "sites": [
          {"type":1, "name":"https://test/entry/*literal*/", "api":"../open/vod?token=public",}, // ok
        ],}'''
        with patch.dict(self.allow, {self.config: (src, None)}):
            site, = probe.probe_candidate(self.root, self.get)["sites"]
            self.assertEqual(site["name"], "https://test/entry/*literal*/")
        for malformed in (b'{"sites":[true,,]}', b'{"sites":[,]}', b'{"sites":[1/* space */2]}',
                          b'{"sites":[], "x":{,}}', b'{"sites":[], /* unterminated'):
            with self.subTest(malformed=malformed), self.assertRaises(probe.ProbeError):
                probe._config_json(malformed)
        with patch.dict(self.allow, {self.api: (b'{"class":[{"type_id":"1","type_name":"x",}],}', None)}):
            with self.assertRaises(probe.ProbeError):
                probe.probe_candidate(self.api, self.get)

    def test_leaf_categories_and_frontend_screening_are_used(self):
        categories = [{"type_id": "1", "type_name": "分类"}, {"type_id": "2", "type_name": "动画", "type_pid": "1"}]
        with patch.dict(self.allow, {self.api: ({"class": categories}, None)}):
            self.assertTrue(probe.probe_candidate(self.root, self.get)["sites"])
        detail_url = self.api + "&ac=detail&ids=10"
        for change in ({"vod_pwd_play": "login"}, {"vod_play_from": "扫码观看"},
                       {"vod_play_url": "正片$https://video.example/signin/movie.mp4"}):
            with self.subTest(change=change), patch.dict(self.allow[detail_url][0]["list"][0], change):
                with self.assertRaises(probe.ProbeError):
                    probe.probe_candidate(self.root, self.get)

    def test_request_cap_and_timeout(self):
        with patch.object(probe, "MAX_REQUESTS", 3), self.assertRaises(probe.ProbeError):
            probe.probe_candidate(self.root, self.get)
        self.assertEqual(len(self.calls), 3)
        self.calls.clear()
        with patch.object(probe, "MAX_SECONDS", 0), self.assertRaises(probe.ProbeError):
            probe.probe_candidate(self.root, self.get)
        self.assertFalse(self.calls)
