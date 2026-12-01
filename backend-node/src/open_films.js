'use strict';
// Public Blender open films and their attribution, compatible with the TVBox JSON API.
const FILMS = [
  {
    "id": "bbb",
    "name": "大雄兔",
    "original": "Big Buck Bunny",
    "year": 2008,
    "category": "1",
    "genre": "动画",
    "director": "Sacha Goedegebure",
    "runtime": "10分35秒",
    "poster": "https://media.w3.org/2010/05/bunny/poster.png",
    "synopsis": "一只温和的大兔子被三只顽皮的小动物激怒，决定亲手终止它们的恶作剧。",
    "attribution": "© 2008 Blender Foundation / www.bigbuckbunny.org",
    "license_source": "https://peach.blender.org/about/",
    "episodes": [
      [
        "正片",
        "https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8"
      ]
    ]
  },
  {
    "id": "tos",
    "name": "钢铁之泪",
    "original": "Tears of Steel",
    "year": 2012,
    "category": "2",
    "genre": "科幻",
    "director": "Ian Hubert",
    "runtime": "12分14秒",
    "poster": "https://studio.blender.org/files/public/thumbnail/3c/83/3c833d978e7de4b58eaa1a12be541664_m.webp",
    "synopsis": "未来的阿姆斯特丹，一支队伍试图重演往日的一段记忆，寻找阻止机器人危机的办法。",
    "attribution": "© Blender Foundation | mango.blender.org",
    "license_source": "https://mango.blender.org/sharing/",
    "episodes": [
      [
        "正片",
        "https://test-streams.mux.dev/tos_ismc/main.m3u8"
      ]
    ]
  },
  {
    "id": "sintel",
    "name": "辛特尔",
    "original": "Sintel",
    "year": 2010,
    "category": "1",
    "genre": "动画",
    "director": "Colin Levy",
    "runtime": "14分48秒",
    "poster": "https://media.w3.org/2010/05/sintel/poster.png",
    "synopsis": "少女辛特尔踏上寻找幼龙的旅途，穿越荒野与雪山，追寻她曾失去的伙伴。",
    "attribution": "© Blender Foundation | www.sintel.org",
    "license_source": "https://durian.blender.org/about/",
    "episodes": [
      [
        "正片",
        "https://ftp.halifax.rwth-aachen.de/blender/demo/movies/Sintel.2010.1080p.mkv"
      ],
      [
        "预告片",
        "https://media.w3.org/2010/05/sintel/trailer.mp4"
      ]
    ]
  }
];
const DIRECT_URLS = FILMS.map((film) => film.episodes[0][1]);
const CATEGORIES = [['1', '动画'], ['2', '科幻']];

function row(film) {
  const credits = `${film.attribution}。授权为 Creative Commons Attribution 3.0。`
    + `项目与授权说明：${film.license_source} 。许可全文：https://creativecommons.org/licenses/by/3.0/`;
  return {
    vod_id: film.id, vod_name: film.name, vod_sub: film.original,
    type_id: film.category, type_name: film.genre,
    vod_year: String(film.year), vod_director: film.director, vod_pic: film.poster,
    vod_remarks: film.runtime, vod_content: `${film.synopsis}\n\n${credits}`,
    vod_play_from: '开放影片', vod_play_url: film.episodes.map(([label, url]) => `${label}$${url}`).join('#'),
  };
}

function catalog(params) {
  let films = FILMS;
  if ('ids' in params) {
    const indexed = new Map(FILMS.map((film) => [film.id, film]));
    films = [...new Set(params.ids.split(','))].filter((key) => indexed.has(key)).map((key) => indexed.get(key));
  } else {
    if (params.t) films = films.filter((film) => film.category === params.t);
    const term = String(params.wd || '').trim().toLocaleLowerCase();
    if (term) films = films.filter((film) => `${film.name} ${film.original} ${film.director} ${film.genre}`.toLocaleLowerCase().includes(term));
  }
  const requested = Number(String(params.pg || '1').trim());
  const page = Number.isInteger(requested) ? Math.max(1, requested) : 1;
  return {
    code: 1, msg: '数据列表', page, pagecount: 1, limit: '20', total: films.length,
    class: CATEGORIES.map(([type_id, type_name]) => ({ type_id, type_name })),
    list: page === 1 ? films.map(row) : [],
  };
}

module.exports = { catalog, DIRECT_URLS };
