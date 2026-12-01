import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from . import service


class RoutesTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = Path(self.tmp.name) / "state.json"
        self.r = service.Router(self.path)

    def test_verified_switch_survives_restart_and_cooldown(self):
        sites = [{"key":"vod_"+"a"*16,"api":"https://media.example/vod","name":"Test","type":1}]
        def probe(url, _):
            if url.endswith("bad"):
                raise ValueError()
            return {"sites": sites}
        with patch.object(service.discovery,"discover",return_value=["bad","good"]) as query, \
             patch.object(service.discovery,"rank",side_effect=lambda x:x), \
             patch.object(service.probe,"probe_candidate",side_effect=probe):
            first = self.r.state["active"]["route"]
            self.r.recover(True)
            again = service.Router(self.path)
            self.assertEqual(again.state["active"]["source"],"good")
            self.assertFalse(again.report(first,"playback","2"*64))
            with patch.object(again,"schedule"):
                cfg = again.config("http://localhost")
            self.assertEqual(cfg["sites"][0]["api"],"http://localhost/mytv/vod/"+sites[0]["key"])
            self.assertEqual(again.site(sites[0]["key"])[0],sites[0]["api"])
            again.recover(True)
            query.assert_called_once()

    def test_no_candidate_keeps_route_and_deduplicates(self):
        route = self.r.state["active"]["route"]
        with patch.object(self.r,"schedule") as schedule:
            for _ in range(3):
                self.assertTrue(self.r.report(route,"playback","1"*64))
            schedule.assert_called_once_with(True)
        with patch.object(service.discovery,"discover",return_value=[]):
            self.r.recover(True)
        self.assertEqual(self.r.state["active"]["route"],route)
