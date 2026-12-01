import unittest

if __package__:
    from . import open_films
else:
    import open_films


class OpenCatalogTests(unittest.TestCase):
    def test_home_has_real_detail_playlists_and_attribution(self):
        page = open_films.catalog({})
        self.assertEqual(page["total"], len(page["list"]))
        self.assertEqual([row["vod_id"] for row in page["list"][:2]], ["bbb", "tos"])
        for idx, row in enumerate(page["list"]):
            self.assertTrue(row["vod_pic"].startswith("https://"))
            self.assertIn("creativecommons.org/licenses/by/3.0/", row["vod_content"])
            self.assertIn("Blender Foundation", row["vod_content"])
            self.assertTrue(row["vod_play_url"].startswith("正片$" + open_films.DIRECT_URLS[idx]))

    def test_category_keyword_detail_and_end_page(self):
        def ids(params):
            return [row["vod_id"] for row in open_films.catalog(params)["list"]]
        self.assertEqual(ids({"t": "2", "ac": "detail"}), ["tos"])
        self.assertEqual(ids({"wd": "buck bUnny", "ac": "detail"}), ["bbb"])
        self.assertEqual(ids({"wd": "辛特"}), ["sintel"])
        self.assertEqual(ids({"ac": "detail", "ids": "sintel,missing,bbb,sintel"}), ["sintel", "bbb"])
        self.assertEqual(ids({"t": "2", "pg": "2"}), [])
        self.assertEqual(ids({"wd": "不存在的影片"}), [])
