'use strict';
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const network = require('../src/network');
const direct = require('../src/direct_catalog');
const films = require('../src/open_films');
const probe = require('../src/probe');

let savedResolver, hosts, calls, allow;
const api = 'https://catalog.example/open/vod?token=public';
const root = 'https://config.example/start';
const config = 'https://catalog.example/conf/list.json';
const playlist = 'https://video.example/watch/index.m3u8';
const mp4 = 'https://video.example/watch/movie.mp4';
const detailUrl = api + '&ac=detail&ids=10';

beforeEach(() => {
  savedResolver = network.resolver;
  hosts = [];
  calls = [];
  network.resolver = async (host) => {
    hosts.push(host);
    return [{ address: ['localhost', 'private.example'].includes(host) ? '127.0.0.1' : '93.184.216.34', family: 4 }];
  };
  allow = new Map([
    [root, [{ urls: [{ url: 'list.json' }] }, 'https://catalog.example/conf/root.json']],
    [config, [{ spider: 'https://plugins.example/global.jar', parses: [{ url: 'https://login.example/scan' }], sites: [
      { key: 'plugin', type: 3, api: 'https://plugins.example/plugin.jar' },
      { key: 'untrusted', name: '测试片库', type: 1, api: '../open/vod?token=public', jar: 'x.jar', ext: 'x', playUrl: 'https://login.example/' },
      { key: 'duplicate', type: '1', api: '../open/vod?token=public' },
    ] }, config]],
    [api, [{ class: [{ type_id: 2, type_name: '电影' }] }, api]],
    [api + '&ac=detail&t=2&pg=1', [{ list: [{ vod_id: '10', vod_name: '风景' }] }]],
    [detailUrl, [{ list: [{ vod_id: '10', vod_name: '风景', vod_play_from: '直连', vod_play_url: '正片$' + playlist }] }]],
    [playlist, [Buffer.from('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=200000\nhd/index.m3u8'), 'https://delivery.example/v1/master.m3u8']],
    ['https://delivery.example/v1/hd/index.m3u8', [Buffer.from('#EXTM3U\n#EXTINF:5.0,\na.ts\n#EXT-X-ENDLIST'), 'https://delivery.example/cached/movie/hd.m3u8']],
    ['https://delivery.example/cached/movie/a.ts', [Buffer.concat(Array.from({ length: 3 }, () => Buffer.concat([Buffer.from([0x47, 0x41, 0, 0x10]), Buffer.alloc(184, 0x11)]))) ]],
  ]);
});
afterEach(() => { network.resolver = savedResolver; });

async function get(url, limit, options = {}) {
  calls.push([url, limit, options.headers]);
  assert.ok(allow.has(url), 'unexpected GET ' + url);
  const [obj, final] = allow.get(url);
  return [Buffer.isBuffer(obj) ? obj : Buffer.from(JSON.stringify(obj)), final || url, 'application/json'];
}

async function runCatalog(params, body, final = 'https://cms.example/feed/index') {
  return direct.catalog('https://catalog.example/vod?token=public&ac=old', params, async (url, limit) => {
    calls.push([url, limit]);
    return [Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body)), final, 'application/json'];
  });
}

test('catalogue strips commands and resolves/sanitizes home categories, posters and text', async () => {
  const result = await runCatalog({}, { class: [{ id: '11', name: '电影', type_flag: 'push://x' }], list: [
    { vod_id: 1, vod_name: '<b>山河</b>', vod_pic: '../1.webp', vod_content: '<p>故事</p><script>unsafe()</script>', action: 'open', vod_play_url: 'intent://...' },
  ], parses: [{ url: 'https://login.example' }], spider: 'x.jar' });
  assert.deepEqual(result.class, [{ type_id: '11', type_name: '电影' }]);
  assert.deepEqual(result.list, [{ vod_id: '1', vod_name: '山河', vod_content: '故事', vod_pic: 'https://cms.example/1.webp' }]);
  assert.deepEqual(calls, [['https://catalog.example/vod?token=public', direct.JSON_LIMIT]]);
  assert.equal(result.parses, undefined);
});

test('category and empty search support normal Android parameters', async () => {
  await runCatalog({ ac: ['detail'], t: ['9'], pg: ['2'], f: ['{}'] }, { list: [], pagecount: '4' });
  assert.deepEqual(Object.fromEntries(new URL(calls.at(-1)[0]).searchParams), { token: 'public', ac: 'detail', t: '9', pg: '2' });
  assert.deepEqual((await runCatalog({ ac: 'detail', wd: '测试 & 第二集' }, { list: [] })).list, []);
  assert.equal(new URL(calls.at(-1)[0]).searchParams.get('wd'), '测试 & 第二集');
});

test('detail retains requested unlocked direct episodes and rejects gates and private targets', async () => {
  const row = { vod_id: 'abc', vod_name: '示例', vod_play_from: '旧站名$$$扫码观看$$$mp4',
    vod_play_url: '网页$https://video.example/watch?id=4#正片$https://video.example/a.m3u8?t=1'
      + '#内部$https://private.example/a.mp4#登录$https://video.example/login/a.mp4#外部$intent://app'
      + '#转发$https://video.example/next.mp4?url=https%3A%2F%2Flogin.example'
      + '$$$正片$https://video.example/locked.mp4$$$https://video.example/a.mp4',
    vod_pic: 'https://private.example/secret.jpg', playerUrl: 'https://jx.example/' };
  const result = await runCatalog({ ac: 'detail', ids: 'abc,xyz,none' }, { list: [row, { ...row, vod_id: 'wrong' },
    { ...row, vod_id: 'xyz', vod_pwd_play: 'pw' }, { ...row, vod_id: 'none', vod_play_url: 'https://video.example/watch' }] });
  assert.deepEqual(result.list, [{ vod_id: 'abc', vod_name: '示例', vod_play_from: '直连1$$$直连2',
    vod_play_url: '正片$https://video.example/a.m3u8?t=1$$$第1集$https://video.example/a.mp4' }]);
});

test('a long series makes one CMS request and one DNS check per media origin', async () => {
  const rows = { list: [{ vod_id: 5, vod_name: '连续剧', vod_play_from: 'm3u8', vod_pic: 'https://cdn.example/a.png',
    vod_play_url: Array.from({ length: 500 }, (_, i) => `第${i}集$https://cdn.example/show/${i}.m3u8`).join('#') }] };
  const result = await runCatalog({ ac: 'detail', ids: '5' }, rows);
  assert.equal(result.list[0].vod_play_url.split('#').length, 500);
  assert.equal(hosts.filter((host) => host === 'cdn.example').length, 1);
  assert.equal(calls.length, 1);
});

test('client query and upstream response boundaries reject invalid data', async () => {
  for (const query of [{ play: 'x' }, { ac: 'detail', ids: '1,../p' }, { ac: ['detail', 'detail'], ids: '1' },
    { ac: 'detail', ids: '1', wd: 'x' }, { ac: 'detail', t: '1', pg: '-1' }, { ac: 'detail', wd: 'x'.repeat(121) },
    { ac: 'detail', ids: Array(65).fill('1').join(',') }, { ac: 'detail', wd: 'x', url: 'https://other.example' }]) {
    await assert.rejects(runCatalog(query, {}), direct.CatalogQueryError);
  }
  assert.equal(calls.length, 0);
  for (const body of [Buffer.from('<html>login'), Buffer.alloc(direct.JSON_LIMIT + 1), { class: [], list: [] }, { code: 403 }, Buffer.from('{"class":NaN}')]) {
    await assert.rejects(runCatalog({}, body));
  }
  await assert.rejects(runCatalog({}, { class: [{ id: 1, name: '影视' }] }, 'http://private.example/private'));
});

test('adult categories or entries block the entire response', async () => {
  for (const body of [
    { class: [{ type_id: '1', type_name: '电影' }, { type_id: '2', type_name: '成 人 专 区' }] },
    { class: [{ type_id: '1', type_name: '电影' }], list: [{ vod_id: '1', vod_name: '电影', vod_class: '１８＋' }] },
  ]) await assert.rejects(runCatalog({}, body), direct.RestrictedCatalogError);
  await assert.rejects(runCatalog({ ac: 'detail', wd: '普通' }, { list: [{ vod_id: '1', vod_name: '普通', vod_tag: 'NSFW' }] }), direct.RestrictedCatalogError);
});

test('a proxied approved API cannot return content redirected from another endpoint', async () => {
  const data = Buffer.from(JSON.stringify({ class: [{ type_id: '1', type_name: '电影' }] }));
  await assert.rejects(direct.catalog(api, {}, async () => [data, 'https://different.example/vod'], { sameEndpoint: true }), /endpoint changed/);
});

test('probe follows redirected nested config and actual HLS media, excludes executable sites', async () => {
  const result = await probe.probeCandidate(root, get);
  assert.deepEqual(Object.keys(result), ['sites']);
  assert.equal(result.sites.length, 1);
  assert.deepEqual(Object.keys(result.sites[0]), ['key', 'name', 'type', 'api']);
  assert.equal(result.sites[0].name, '测试片库');
  assert.equal(result.sites[0].api, api);
  assert.equal(calls.filter(([url]) => url === api).length, 1);
  assert.deepEqual(calls.at(-1)[2], { Range: 'bytes=0-' + (probe.SAMPLE_LIMIT - 1) });
});

test('newly discovered catalogues must return a listed title when searched', async () => {
  const search = direct.withQuery(api, { ac: 'detail', wd: '风景' });
  allow.set(search, [{ list: [{ vod_id: 'other', vod_name: '风景' }] }]);
  await assert.rejects(probe.probeCandidate(api, get, { requireSearch: true }), probe.ProbeError);
  allow.set(search, [{ list: [{ vod_id: '10', vod_name: '风景' }] }]);
  assert.equal((await probe.probeCandidate(api, get, { requireSearch: true })).sites[0].api, api);
});

test('discovery does not fetch unapproved APIs or expand the configured trust boundary', async () => {
  const policy = { allowApi: url => url === api,
    allowDocument: url => [root, config, api, 'https://catalog.example/conf/root.json'].includes(url) };
  const redirect = await probe.probeCandidate(root, get, policy);
  assert.equal(redirect.sites[0].api, api);
  calls.length = 0;
  await assert.rejects(probe.probeCandidate(root, get, { ...policy, allowApi: () => false }), probe.ProbeError);
  assert.ok(calls.every(([url]) => url !== api));
});

test('probe rejects HTML, fake media, private redirects and unmatched details', async () => {
  const failures = [
    [playlist, [Buffer.from('<html>scan to watch</html>')]],
    ['https://delivery.example/cached/movie/a.ts', [Buffer.alloc(1000)]],
    ['https://delivery.example/cached/movie/a.ts', [Buffer.alloc(1000), 'https://127.0.0.1/secret']],
    [api, [{ class: [] }]],
    [detailUrl, [{ list: [{ vod_id: '11', vod_name: 'wrong' }] }]],
    [playlist, [Buffer.from('#EXTM3U\n#EXTINF:2,\nhttp://127.0.0.1/secret.ts')]],
  ];
  for (const [url, invalid] of failures) {
    const prior = allow.get(url);
    allow.set(url, invalid);
    await assert.rejects(probe.probeCandidate(root, get), probe.ProbeError);
    allow.set(url, prior);
  }
});

test('probe requires media bytes beyond an MP4 header and ignores plugin-only configs', async () => {
  const original = allow.get(config);
  allow.set(config, [{ sites: [{ type: 3, api: 'https://plugins.example/x.jar' }] }]);
  await assert.rejects(probe.probeCandidate(root, get), probe.ProbeError);
  allow.set(config, original);
  allow.get(detailUrl)[0].list[0].vod_play_url = mp4;
  const ftyp = Buffer.from('000000106674797069736f6d00000000', 'hex');
  allow.set(mp4, [ftyp]);
  await assert.rejects(probe.probeCandidate(api, get), probe.ProbeError);
  allow.set(mp4, [Buffer.concat([ftyp, Buffer.from('000000206d646174', 'hex'), Buffer.from(Array.from({ length: 24 }, (_, i) => i))])]);
  assert.equal((await probe.probeCandidate(api, get)).sites[0].api, api);
});

test('JSONC is accepted only at configuration entries and preserves URL strings', async () => {
  const src = Buffer.from('{/* note */ "sites": [{"type":1,"name":"https://test/entry/*literal*/","api":"../open/vod?token=public",}, // ok\n],}');
  allow.set(config, [src]);
  assert.equal((await probe.probeCandidate(root, get)).sites[0].name, 'https://test/entry/*literal*/');
  for (const malformed of ['{"sites":[true,,]}', '{"sites":[,]}', '{"sites":[1/* space */2]}', '{"sites":[],"x":{,}}', '{"sites":[],/* unterminated']) {
    assert.throws(() => probe.configJson(Buffer.from(malformed)), probe.ProbeError);
  }
  allow.set(api, [Buffer.from('{"class":[{"type_id":"1","type_name":"x",}],}')]);
  await assert.rejects(probe.probeCandidate(api, get), probe.ProbeError);
});

test('leaf categories and the frontend sanitization are used when probing', async () => {
  allow.set(api, [{ class: [{ type_id: '1', type_name: '分类' }, { type_id: '2', type_name: '动画', type_pid: '1' }] }]);
  assert.equal((await probe.probeCandidate(root, get)).sites.length, 1);
  for (const change of [{ vod_pwd_play: 'login' }, { vod_play_from: '扫码观看' }, { vod_play_url: '正片$https://video.example/signin/movie.mp4' }]) {
    const original = allow.get(detailUrl)[0].list[0];
    allow.set(detailUrl, [{ list: [{ ...original, ...change }] }]);
    await assert.rejects(probe.probeCandidate(root, get), probe.ProbeError);
    allow.set(detailUrl, [{ list: [original] }]);
  }
});

test('probe request and time budgets stop work', async () => {
  await assert.rejects(probe.probeCandidate(root, get, { maxRequests: 3 }), probe.ProbeError);
  assert.equal(calls.length, 3);
  calls.length = 0;
  await assert.rejects(probe.probeCandidate(root, get, { maxSeconds: 0 }), probe.ProbeError);
  assert.equal(calls.length, 0);
});

test('open film catalogue preserves attribution, details, filters and pagination', () => {
  const home = films.catalog({});
  assert.equal(home.total, home.list.length);
  assert.deepEqual(home.list.slice(0, 2).map((r) => r.vod_id), ['bbb', 'tos']);
  home.list.forEach((row, i) => {
    assert.match(row.vod_pic, /^https:\/\//);
    assert.ok(row.vod_content.includes('creativecommons.org/licenses/by/3.0/'));
    assert.ok(row.vod_content.includes('Blender Foundation'));
    assert.ok(row.vod_play_url.startsWith('正片$' + films.DIRECT_URLS[i]));
  });
  const ids = (params) => films.catalog(params).list.map((r) => r.vod_id);
  assert.deepEqual(ids({ t: '2', ac: 'detail' }), ['tos']);
  assert.deepEqual(ids({ wd: 'buck bUnny', ac: 'detail' }), ['bbb']);
  assert.deepEqual(ids({ wd: '辛特' }), ['sintel']);
  assert.deepEqual(ids({ ac: 'detail', ids: 'sintel,missing,bbb,sintel' }), ['sintel', 'bbb']);
  assert.deepEqual(ids({ t: '2', pg: '2' }), []);
  assert.deepEqual(ids({ wd: '不存在的影片' }), []);
});
