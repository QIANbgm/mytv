import json
import os
import tempfile
from pathlib import Path
import unittest
from unittest.mock import patch

if __package__:
    from . import discovery
else:
    import discovery


class DiscoveryTests(unittest.TestCase):
    sha = "a" * 40
    tree_sha = "b" * 40

    def setUp(self):
        # Tests must never make paid calls, including on a configured server.
        self.env = patch.dict(os.environ, {"DEEPSEEK_API_KEY": ""})
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        cache = patch.object(discovery, "_CACHE_DIR", Path(temp.name) / "cache")
        cache.start()
        self.addCleanup(cache.stop)
        reviewed = patch.object(discovery, "_REVIEWED_INDEXES", ())
        reviewed.start()
        self.addCleanup(reviewed.stop)
        self.key_file = Path(temp.name) / "deepseek.key"
        key_location = patch.object(discovery, "_KEY_FILE", self.key_file)
        key_location.start()
        self.addCleanup(key_location.stop)
        self.env.start()
        self.addCleanup(self.env.stop)

    def test_raw_file_key_and_environment_override(self):
        self.key_file.write_text("file-key\n")
        self.assertEqual(discovery._api_key(), "file-key")
        with patch.dict(os.environ, {"DEEPSEEK_API_KEY": "env-key"}):
            self.assertEqual(discovery._api_key(), "env-key")
        self.key_file.write_text("first\nsecond")
        self.assertEqual(discovery._api_key(), "")
        self.key_file.write_text("a" * 1025)
        self.assertEqual(discovery._api_key(), "")

    def repo(self, full_name, license="MIT", **kwargs):
        return {"full_name": full_name, "license": {"spdx_id": license}, "default_branch": "main",
                "description": "TVBox 配置文件", **kwargs}

    def entry(self, path, mode="100644"):
        return {"path": path, "mode": mode, "type": "blob", "size": 500}

    def raw(self, repo, path):
        return f"https://raw.githubusercontent.com/{repo}/{self.sha}/{path}"

    def test_discovery_is_scoped_deduplicated_and_pinned_to_the_commit(self):
        items = [self.repo("Studio/TVBox"), self.repo("Studio/NOASSERTION", "NOASSERTION"),
                 self.repo("Studio/private", private=True), self.repo("Studio/archive", archived=True),
                 self.repo("Studio/application", description="Weather and photos")]
        commit = {"sha": self.sha, "commit": {"tree": {"sha": self.tree_sha}}}
        tree = {"tree": [self.entry("tvbox.json"), self.entry("config/api.json"),
                         self.entry("node_modules/config.json"), self.entry("package.json"),
                         self.entry("config.txt", mode="120000"), self.entry(".github/api.json")]}
        with patch.object(discovery, "_github", side_effect=[{"items": items}, {"items": items}, {"items": items}, [commit], tree]) as get:
            urls = discovery.discover()
        self.assertEqual(urls, [self.raw("Studio/TVBox", "tvbox.json"), self.raw("Studio/TVBox", "config/api.json")])
        self.assertEqual(get.call_count, 5)
        self.assertIn(f"/git/trees/{self.tree_sha}?", get.call_args_list[-1].args[0])

    def test_model_selects_a_real_scoped_search_and_baseline_stays(self):
        from urllib.parse import parse_qs, urlsplit

        with patch.dict(os.environ, {"DEEPSEEK_API_KEY": "test"}):
            with patch.object(discovery, "_deepseek_json", return_value={"query_index": 2}) as planner:
                with patch.object(discovery, "_github", return_value={"items": []}) as github:
                    self.assertEqual(discovery.discover(), [])
        planner.assert_called_once()
        searches = [parse_qs(urlsplit(call.args[0]).query)["q"][0] for call in github.call_args_list]
        self.assertTrue(searches[0].startswith(discovery._DIRECT_QUERY + " pushed:>="))
        sorts = [parse_qs(urlsplit(call.args[0]).query)["sort"][0] for call in github.call_args_list]
        self.assertEqual(sorts, ["updated", "stars", "updated"])
        self.assertEqual(searches[1:], [discovery._BASE_QUERY + discovery._SEARCH_SCOPE,
                                    discovery._SEARCH_OPTIONS[2] + discovery._SEARCH_SCOPE])

    def test_invalid_query_plan_uses_default_search(self):
        for plan in ({"query_index": -1}, {"query_index": True}, {"query_index": "http://private.invalid"},
                     {"query_index": 0, "command": "other"}, None):
            with self.subTest(plan=plan), patch.dict(os.environ, {"DEEPSEEK_API_KEY": "test"}):
                with patch.object(discovery, "_deepseek_json", return_value=plan):
                    self.assertEqual(discovery._supplemental_query(), discovery._SEARCH_OPTIONS[0])
        with patch.dict(os.environ, {"DEEPSEEK_API_KEY": "test"}):
            with patch.object(discovery, "_deepseek_json", side_effect=OSError()):
                self.assertEqual(discovery._supplemental_query(), discovery._SEARCH_OPTIONS[0])

    def test_partial_discovery_after_errors(self):
        commit = {"sha": self.sha, "commit": {"tree": {"sha": self.tree_sha}}}
        responses = [ValueError(), {"items": [self.repo("TVBox/a"), self.repo("TVBox/b")]},
                     {"items": []}, OSError(), [commit], {"tree": [self.entry("config.json")]}]
        with patch.object(discovery, "_github", side_effect=responses):
            self.assertEqual(discovery.discover(), [self.raw("TVBox/b", "config.json")])

    def test_indexes_only_expand_explicit_anonymous_cms_sites_across_the_list(self):
        sources = [f"https://s{i}.example.org/api.php/provide/vod" for i in range(13)]
        sites = [{"type": 1, "api": url} for url in sources]
        sites += [{"type": 3, "api": "https://extra.example.org/api.php/provide/vod"},
                  {"type": 1, "api": "https://127.0.0.1/api.php/provide/vod"},
                  {"type": 1, "api": sources[0] + "?token=secret"}]
        config = self.raw("studio/config", "api/tvbox.json")
        with patch.object(discovery, "get_public", return_value=(json.dumps({"sites": sites}).encode(), config, "")) as remote:
            found = discovery._index_sites([self.raw("studio/config", "package.json"), config], float("inf"))
        remote.assert_called_once_with(config, 512 * 1024)
        self.assertEqual(found, [sources[i] for i in (0, 4, 8, 12)])

    def test_immutable_index_cache_remembers_only_a_still_listed_verified_site(self):
        urls = [f"https://s{i}.example.org/api/vod" for i in range(6)]
        config = self.raw("studio/config", "api/tvbox.json")
        doc = {"sites": [{"type": 1, "api": url} for url in urls]}
        with patch.object(discovery, "get_public", return_value=(json.dumps(doc).encode(), config, "")) as remote:
            discovery._index_sites([config], float("inf"))
            self.assertEqual(discovery.source_index(urls[2]), config)
            discovery.remember_verified(urls[2])
            ranked = discovery._index_sites([config], 0)
            self.assertEqual(ranked[0], urls[2])
            remote.assert_called_once()
        new_config = config.replace(self.sha, "c"*40)
        with patch.object(discovery, "_REVIEWED_INDEXES", (config,)):
            self.assertEqual(discovery._with_reviewed_indexes([]), [config])
            self.assertEqual(discovery._with_reviewed_indexes([new_config]), [new_config])

    def test_rank_sends_only_public_metadata_and_honors_complete_index_order(self):
        urls = [self.raw("studio/tvbox", "tvbox.json"), "https://private.invalid/?credential=private-key",
                self.raw("studio/configs", "api.json")]
        response = {"choices": [{"message": {"content": '{"order":[1,0]}'}}]}
        with patch.dict(os.environ, {"DEEPSEEK_API_KEY": "unit-test-key", "DEEPSEEK_MODEL": "test-model"}):
            with patch.object(discovery, "_json_request", return_value=response) as request:
                self.assertEqual(discovery.rank(urls + urls[:1]), [urls[2], urls[1], urls[0]])
        self.assertEqual(request.call_args.args[0], "https://api.deepseek.com/chat/completions")
        body = json.loads(request.call_args.kwargs["body"])
        self.assertEqual(body["model"], "test-model")
        self.assertNotIn("private-key", str(body))
        self.assertNotIn("unit-test-key", str(body))
        metadata = json.loads(body["messages"][1]["content"])
        self.assertEqual(metadata[0], {"index": 0, "repo": "studio/tvbox", "path": "tvbox.json"})

    def test_rank_falls_back_without_key_or_on_bad_response(self):
        urls = [self.raw("studio/tvbox", "tvbox.json"), self.raw("studio/configs", "api.json")]
        with patch.dict(os.environ, {"DEEPSEEK_API_KEY": ""}), patch.object(discovery, "_json_request") as request:
            self.assertEqual(discovery.rank(urls + urls[:1]), urls)
            request.assert_not_called()
        with patch.dict(os.environ, {"DEEPSEEK_API_KEY": "test"}):
            for content in ('{"order":[1,1]}', '{"order":[false,true]}', '{"order":[1,0],"url":"unexpected"}', 'bad json'):
                response = {"choices": [{"message": {"content": content}}]}
                with self.subTest(content=content), patch.object(discovery, "_json_request", return_value=response):
                    self.assertEqual(discovery.rank(urls), urls)
            with patch.object(discovery, "_json_request", side_effect=TimeoutError()):
                self.assertEqual(discovery.rank(urls), urls)


if __name__ == "__main__":
    unittest.main()
