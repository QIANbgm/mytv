"""Public Blender open films for the built-in TVBox JSON VOD catalog."""

from dataclasses import dataclass
from typing import Dict, Tuple


@dataclass(frozen=True)
class Film:
    id: str
    name: str
    original: str
    year: int
    category: str
    genre: str
    director: str
    runtime: str
    poster: str
    synopsis: str
    attribution: str
    license_source: str
    episodes: Tuple[Tuple[str, str], ...]

    def row(self):
        credits = (f"{self.attribution}。授权为 Creative Commons Attribution 3.0。"
                   f"项目与授权说明：{self.license_source} 。许可全文：https://creativecommons.org/licenses/by/3.0/")
        return {
            "vod_id": self.id, "vod_name": self.name, "vod_sub": self.original,
            "type_id": self.category, "type_name": self.genre,
            "vod_year": str(self.year), "vod_director": self.director, "vod_pic": self.poster,
            "vod_remarks": self.runtime, "vod_content": f"{self.synopsis}\n\n{credits}",
            "vod_play_from": "开放影片", "vod_play_url": "#".join(
                f"{label}${url}" for label, url in self.episodes
            ),
        }


FILMS = (
    Film("bbb", "大雄兔", "Big Buck Bunny", 2008, "1", "动画", "Sacha Goedegebure", "10分35秒",
         "https://media.w3.org/2010/05/bunny/poster.png",
         "一只温和的大兔子被三只顽皮的小动物激怒，决定亲手终止它们的恶作剧。",
         "© 2008 Blender Foundation / www.bigbuckbunny.org",
         "https://peach.blender.org/about/",
         (("正片", "https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8"),)),
    Film("tos", "钢铁之泪", "Tears of Steel", 2012, "2", "科幻", "Ian Hubert", "12分14秒",
         "https://studio.blender.org/files/public/thumbnail/3c/83/3c833d978e7de4b58eaa1a12be541664_m.webp",
         "未来的阿姆斯特丹，一支队伍试图重演往日的一段记忆，寻找阻止机器人危机的办法。",
         "© Blender Foundation | mango.blender.org",
         "https://mango.blender.org/sharing/",
         (("正片", "https://test-streams.mux.dev/tos_ismc/main.m3u8"),)),
    Film("sintel", "辛特尔", "Sintel", 2010, "1", "动画", "Colin Levy", "14分48秒",
         "https://media.w3.org/2010/05/sintel/poster.png",
         "少女辛特尔踏上寻找幼龙的旅途，穿越荒野与雪山，追寻她曾失去的伙伴。",
         "© Blender Foundation | www.sintel.org",
         "https://durian.blender.org/about/",
         (("正片", "https://ftp.halifax.rwth-aachen.de/blender/demo/movies/Sintel.2010.1080p.mkv"),
          ("预告片", "https://media.w3.org/2010/05/sintel/trailer.mp4"))),
)

DIRECT_URLS = tuple(film.episodes[0][1] for film in FILMS)
CATEGORIES = (("1", "动画"), ("2", "科幻"))


def catalog(params: Dict[str, str]) -> dict:
    """Handle TVBox home, category, multi-id detail, keyword search and pagination."""
    films = FILMS
    if "ids" in params:
        indexed = {film.id: film for film in films}
        films = [indexed[key] for key in dict.fromkeys(params["ids"].split(",")) if key in indexed]
    else:
        category = params.get("t")
        if category:
            films = [film for film in films if film.category == category]
        term = params.get("wd", "").strip().casefold()
        if term:
            films = [film for film in films if term in
                     f"{film.name} {film.original} {film.director} {film.genre}".casefold()]
    try:
        page = max(1, int(params.get("pg", "1")))
    except (TypeError, ValueError):
        page = 1
    rows = [film.row() for film in films] if page == 1 else []
    return {"code": 1, "msg": "数据列表", "page": page, "pagecount": 1, "limit": "20",
            "total": len(films), "class": [{"type_id": key, "type_name": name} for key, name in CATEGORIES],
            "list": rows}
