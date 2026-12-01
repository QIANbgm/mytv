import io
import unittest
from unittest.mock import patch

if __package__:
    from . import network
else:
    import network


class NetworkTests(unittest.TestCase):
    raw = "https://raw.githubusercontent.com/studio/tvbox/" + "a" * 40 + "/repo/config.json"

    def test_official_fallback_preserves_raw_base_headers_and_budget(self):
        with patch.object(network, "_read_url", side_effect=[ConnectionResetError(),
                          (b"{}", "https://api.github.com/", "text/plain")]) as read:
            self.assertEqual(network.get(self.raw, 2048), (b"{}", self.raw, "text/plain"))
        original, alternate = read.call_args_list
        self.assertEqual(alternate.args[0], "https://api.github.com/repos/studio/tvbox/contents/repo/config.json?ref=" + "a" * 40)
        self.assertEqual(alternate.args[1], 2048)
        self.assertEqual(alternate.args[2]["Accept"], "application/vnd.github.raw+json")
        self.assertAlmostEqual(alternate.args[4] - original.args[4], 5.0)
        self.assertEqual(alternate.kwargs["max_redirects"], 0)

    def test_never_retries_unpinned_urls_samples_invalid_paths_and_oversize_data(self):
        rejected = [self.raw.replace("a"*40, "main"), self.raw.replace("config.json", "media.ts"),
                    self.raw + "?token=private", self.raw + "#fragment", self.raw.replace("studio/", "user@/"),
                    self.raw.replace("/repo/", "/%2e%2e/"), self.raw.replace("repo/config", "repo%2fconfig"),
                    self.raw.replace("raw.githubusercontent.com", "raw.githubusercontent.com.evil.example")]
        for url in rejected:
            self.assertIsNone(network._github_document(url), url)
        with patch.object(network, "_read_url", side_effect=ConnectionResetError()) as read:
            with self.assertRaises(ValueError):
                network.get(self.raw, 1024, headers={"Range": "bytes=0-511"})
            read.assert_called_once()
        with patch.object(network, "_read_url", side_effect=ValueError("response too large")) as read:
            with self.assertRaisesRegex(ValueError, "response too large"):
                network.get(self.raw, 1024)
            read.assert_called_once()

    def test_four_redirects_succeed_and_fifth_is_rejected(self):
        class Response:
            def __init__(self, i, count):
                self.status = 302 if i < count else 200
                self.payload = io.BytesIO(b"ok")
                self.location = f"/{i + 1}"

            def getheader(self, name, default=None):
                return self.location if name == "Location" else default

            def read1(self, limit):
                return self.payload.read(limit)

        class Connection:
            def __init__(self, *args, **kwargs):
                pass

            def request(self, method, path, headers):
                self.index = int(path.lstrip("/"))

            def getresponse(self):
                return Response(self.index, count)

            def close(self):
                pass

        url = "http://example.org/0"
        for count in (4, 5):
            with self.subTest(count=count), patch.object(network, "_target", side_effect=lambda u: (u, [])) as target:
                with patch.object(network.http.client, "HTTPConnection", Connection):
                    if count == 4:
                        self.assertEqual(network.get(url, 512)[:2], (b"ok", "http://example.org/4"))
                    else:
                        with self.assertRaisesRegex(ValueError, "too many redirects"):
                            network.get(url, 512)
                self.assertEqual(target.call_count, 5)


if __name__ == "__main__":
    unittest.main()
