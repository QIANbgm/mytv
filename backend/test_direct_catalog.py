import json
import socket
import unittest
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

if __package__:
    from . import direct_catalog as dc, network
else:
    import direct_catalog as dc
    import network


class DirectCatalogTests(unittest.TestCase):
    api = "https://catalog.example/vod?token=public&ac=old"

    def setUp(self):
        self.hosts = []
        self.get_calls = []

        def dns(host, port, **_):
            self.hosts.append(host)
            ip = "127.0.0.1" if host in {"localhost", "private.example"} else "93.184.216.34"
            return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (ip, port))]

        patcher = patch.object(network.socket, "getaddrinfo", dns)
        patcher.start()
        self.addCleanup(patcher.stop)

    def run_catalog(self, params, body, final="https://cms.example/feed/index"):
        def get(url, limit):
            self.get_calls.append((url, limit))
            return body if isinstance(body, bytes) else json.dumps(body).encode(), final, "application/json"
        return dc.catalog(self.api, params, get)

    def test_home_sanitizes_categories_and_recommendations(self):
        data = self.run_catalog({}, {"class": [{"id": "11", "name": "电影", "type_flag": "push://abc"}],
                                     "list": [{"vod_id": 1, "vod_name": "<b>山河</b>", "vod_pic": "../1.webp",
                                               "vod_content": "<p>故事</p><script>unsafe()</script>", "action": "open",
                                               "vod_play_url": "intent://...", "vod_tag": "folder"}],
                                     "parses": [{"url": "https://login.example"}], "spider": "x.jar"})
        self.assertEqual(data["class"], [{"type_id": "11", "type_name": "电影"}])
        self.assertEqual(data["list"], [{"vod_id": "1", "vod_name": "山河", "vod_content": "故事",
                                         "vod_pic": "https://cms.example/1.webp"}])
        self.assertEqual(len(self.get_calls), 1)
        self.assertEqual(self.get_calls[0], ("https://catalog.example/vod?token=public", dc.JSON_LIMIT))
        self.assertNotIn("parses", data)

    def test_category_and_search_forward_android_parameters_only(self):
        self.run_catalog({"ac": ["detail"], "t": ["9"], "pg": ["2"], "f": [""]}, {"list": [], "pagecount": "4"})
        query = parse_qs(urlsplit(self.get_calls[-1][0]).query)
        self.assertEqual(query, {"token": ["public"], "ac": ["detail"], "t": ["9"], "pg": ["2"]})
        self.assertEqual(self.run_catalog({"ac": "detail", "wd": "测试 & 第二集"}, {"list": []})["list"], [])
        self.assertEqual(parse_qs(urlsplit(self.get_calls[-1][0]).query)["wd"], ["测试 & 第二集"])

    def test_batch_detail_keeps_only_requested_unlocked_direct_episodes(self):
        row = {"vod_id": "abc", "vod_name": "示例", "vod_play_from": "旧站名$$$扫码观看$$$mp4",
               "vod_play_url": "网页$https://video.example/watch?id=4#正片$https://video.example/a.m3u8?t=1"
                               "#内部$https://private.example/a.mp4#登录$https://video.example/login/a.mp4"
                               "#外部$intent://app#转发$https://video.example/next.mp4?url=https%3A%2F%2Flogin.example"
                               "$$$正片$https://video.example/locked.mp4$$$https://video.example/a.mp4",
               "vod_pic": "https://private.example/secret.jpg", "playerUrl": "https://jx.example/"}
        data = self.run_catalog({"ac": "detail", "ids": "abc,xyz,none"},
                                {"list": [row, dict(row, vod_id="wrong"), dict(row, vod_id="xyz", vod_pwd_play="pw"),
                                          dict(row, vod_id="none", vod_play_url="https://video.example/watch")]})
        self.assertEqual(data["list"], [{"vod_id": "abc", "vod_name": "示例", "vod_play_from": "直连1$$$直连2",
                                         "vod_play_url": "正片$https://video.example/a.m3u8?t=1$$$第1集$https://video.example/a.mp4"}])
        self.assertEqual(self.get_calls[0][0], "https://catalog.example/vod?token=public&ac=detail&ids=abc%2Cxyz%2Cnone")

    def test_missing_direct_episodes_return_empty_detail(self):
        data = self.run_catalog({"ac": "detail", "ids": "1"},
                                {"list": [{"vod_id": "1", "vod_name": "示例", "vod_play_from": "jx",
                                           "vod_play_url": "扫码$https://video.example/watch.m3u8"}]})
        self.assertEqual(data["list"], [])

    def test_long_series_issues_one_http_get_and_one_check_per_media_origin(self):
        rows = {"list": [{"vod_id": 5, "vod_name": "连续剧", "vod_play_from": "m3u8",
                          "vod_pic": "https://cdn.example/a.png",
                          "vod_play_url": "#".join(f"第{i}集$https://cdn.example/show/{i}.m3u8" for i in range(500))}]}
        item, = self.run_catalog({"ac": "detail", "ids": "5"}, rows)["list"]
        self.assertEqual(len(item["vod_play_url"].split("#")), 500)
        self.assertEqual(self.hosts.count("cdn.example"), 1)
        self.assertEqual(len(self.get_calls), 1)

    def test_bounded_requests_and_invalid_responses(self):
        for query in ({"play": "x"}, {"ac": "detail", "ids": "1,../p"}, {"ac": ["detail", "detail"], "ids": "1"},
                      {"ac": "detail", "ids": "1", "wd": "x"}, {"ac": "detail", "t": "1", "pg": "-1"},
                      {"ac": "detail", "wd": "x"*121}, {"ac": "detail", "ids": ",".join(["1"]*65)},
                      {"ac": "detail", "wd": "x", "url": "https://other.example"}):
            with self.subTest(query=query), self.assertRaises(dc.CatalogQueryError):
                self.run_catalog(query, {})
        self.assertFalse(self.get_calls)
        for body in (b"<html>login", b"x" * (dc.JSON_LIMIT + 1), {"class": [], "list": []}, {"code": 403}):
            with self.subTest(body=type(body)), self.assertRaises(ValueError):
                self.run_catalog({}, body)
        with self.assertRaises(ValueError):
            self.run_catalog({}, {"class": [{"id": 1, "name": "影视"}]}, "http://private.example/private")


if __name__ == "__main__":
    unittest.main()
