'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { once } = require('node:events');
const network = require('../src/network');
const direct = require('../src/direct_catalog');
const { ConfigStore, RestrictedConfigError, inspectConfig } = require('../src/managed-config');
const { ConfigFinder, readmeLinks } = require('../src/config-finder');
const { createConfigServer } = require('../src/config-server');
const { AdminAuth } = require('../src/admin-auth');

const base = 'https://mytv.example';
const cms = (names, list = []) => ({ class: names.map((type_name, i) => ({ type_id: String(i + 1), type_name })), list });

// A fake public web: url -> JSON value, Buffer, or Error. Records each requested URL.
function web(pages) {
  const calls = [];
  const get = async (url, limit) => {
    calls.push(url);
    const key = Object.keys(pages).find(page => url === page || url.startsWith(page + '?') || url.startsWith(page + '&'));
    const value = key === undefined ? new Error('unreachable') : pages[key];
    if (value instanceof Error) throw value;
    const body = Buffer.isBuffer(value) ? value : Buffer.from(typeof value === 'string' ? value : JSON.stringify(value));
    if (body.length > limit) throw new Error('too large');
    return [body, url];
  };
  return { get, calls };
}

const config = sites => ({ spider: 'https://p.example/a.jar', sites });
const line = (key, api, type = 1) => ({ key, name: key, type, api });

test('a config whose CMS line lists an adult category is rejected as a whole and names the line', async () => {
  const { get, calls } = web({
    'https://c.example/a.json': config([line('电影站', 'https://cms1.example/api.php/provide/vod'),
      line('百度', 'https://cms2.example/api.php/provide/vod'), line('plugin', 'csp_X', 3)]),
    'https://cms1.example/api.php/provide/vod': cms(['电影', '电视剧']),
    'https://cms2.example/api.php/provide/vod': cms(['电影', '韩国伦理', '写真热舞']),
  });
  await assert.rejects(inspectConfig('https://c.example/a.json', base, get),
    error => error instanceof RestrictedConfigError && /线路「百度」含成人内容「韩国伦理」/.test(error.message));
  assert.ok(calls.includes('https://cms2.example/api.php/provide/vod?ac=list'), calls.join(' '));
});

test('clean, plugin and unreachable lines are reported separately and the config is kept', async () => {
  const { get } = web({
    'https://c.example/a.json': config([line('ok', 'https://cms1.example/vod'), line('down', 'https://down.example/vod'),
      line('html', 'https://html.example/vod'), line('plugin', 'csp_X', 3), line('xml', 'https://xml.example/vod', 0)]),
    'https://cms1.example/vod': cms(['电影', '动漫']),
    'https://html.example/vod': '<html>login</html>',
    'https://xml.example/vod': '<?xml version="1.0"?><rss><class><ty id="1">电影</ty><ty id="2">纪录片</ty></class></rss>',
  });
  const { checks } = await inspectConfig('https://c.example/a.json', base, get);
  assert.deepEqual({ ...checks }, { ok: 'clean', down: 'unchecked', html: 'unchecked', plugin: 'plugin', xml: 'clean' });
});

test('XML catalogues and title lists are checked too', async () => {
  const { get } = web({
    'https://c.example/a.json': config([line('xml', 'https://xml.example/vod', 0), line('json', 'https://j.example/vod')]),
    'https://xml.example/vod': '<rss><class><ty id="1">电影</ty></class><list><video><name><![CDATA[普通电影]]></name></video></list></rss>',
    'https://j.example/vod': cms(['电影'], [{ vod_id: '1', vod_name: '无码 合集' }]),
  });
  await assert.rejects(inspectConfig('https://c.example/a.json', base, get), /线路「json」含成人内容「无码 合集」/);
  const xmlOnly = web({
    'https://c.example/b.json': config([line('xml', 'https://xml.example/vod', 0)]),
    'https://xml.example/vod': '<rss><class><ty id="1">电影</ty><ty id="2"><![CDATA[擦边短剧]]></ty></class></rss>',
  });
  await assert.rejects(inspectConfig('https://c.example/b.json', base, xmlOnly.get), /擦边短剧/);
});

test('line checks run with bounded concurrency and stop at the time budget', async () => {
  let active = 0;
  let peak = 0;
  const sites = Array.from({ length: 20 }, (_, i) => line('s' + i, 'https://slow' + i + '.example/vod'));
  const get = async (url) => {
    if (url === 'https://c.example/a.json') return [Buffer.from(JSON.stringify(config(sites))), url];
    active++;
    peak = Math.max(peak, active);
    await new Promise(resolve => setTimeout(resolve, 40));
    active--;
    return [Buffer.from(JSON.stringify(cms(['电影']))), url];
  };
  const started = Date.now();
  const { checks } = await inspectConfig('https://c.example/a.json', base, get, { timeout: 60 });
  assert.ok(Date.now() - started < 400, 'finished within budget');
  assert.ok(peak <= 8, 'peak ' + peak);
  assert.ok(Object.values(checks).includes('unchecked'));
  assert.equal(Object.keys(checks).length, 20);
});

test('a single CMS address is still checked by its own categories', async () => {
  const { get } = web({ 'https://cms.example/vod': cms(['电影', '伦理片']) });
  await assert.rejects(inspectConfig('https://cms.example/vod', base, get), RestrictedConfigError);
});

test('category words that are too broad for synopses only apply to categories and line names', () => {
  for (const value of ['伦理片', '韩国伦理', '写真热舞', '擦边短剧', '福利视频', '麻豆传媒']) assert.equal(direct.restrictedCategory(value), true, value);
  for (const value of ['电影', '动作片', '纪录片', '国产剧']) assert.equal(direct.restrictedCategory(value), false, value);
  assert.equal(direct.restrictedEntry(cms(['电影'], [{ vod_name: '社会福利', vod_content: '一部关于家庭伦理的剧' }])), null);
  assert.equal(direct.restrictedConfig({ sites: [{ name: '🎏百度┃采集', key: 'a', api: 'https://x.example/' }] }), false);
  assert.equal(direct.restrictedConfig({ sites: [{ name: '福利┃专区', key: 'a', api: 'https://x.example/' }] }), true);
});

test('preview details carry the per-line check result', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mytv-check-preview-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const { get } = web({
    'https://c.example/a.json': config([line('ok', 'https://cms1.example/vod'), line('plugin', 'csp_X', 3)]),
    'https://cms1.example/vod': cms(['电影']),
  });
  const store = new ConfigStore(path.join(root, 'client.json'), base, get);
  const preview = await store.prepare('https://c.example/a.json');
  assert.deepEqual(preview.sites, [{ name: 'ok', type: 1, check: 'clean' }, { name: 'plugin', type: 3, check: 'plugin' }]);
  assert.deepEqual(new ConfigStore(path.join(root, 'client.json'), base, get).previewDetails().sites, preview.sites);
});

test('README links keep config files and entry pages and unwrap download mirrors', () => {
  const links = readmeLinks([
    '| 饭太硬 | https://raw.githubusercontent.com/a/b/main/fty.json |',
    '镜像 https://gh-proxy.com/https://raw.githubusercontent.com/c/d/main/api.json',
    '王二小 http://tvbox.王二小放牛娃.top',
    '![badge](https://img.shields.io/github/stars/a/b.json) https://github.com/a/b',
    '下载 https://example.com/app.apk 网盘 https://liucn.lanzouf.com/x.json',
    'http://127.0.0.1/x.json',
    '- 电影人生 高清电影在线观看 https://dyrs.tv/',
    '（16） 饭太硬 <img src="x"> &#8288; http://www.饭太硬.com/tv/',
  ].join('\n'));
  assert.deepEqual(links.map(link => link.url), [
    'https://raw.githubusercontent.com/a/b/main/fty.json',
    'https://raw.githubusercontent.com/c/d/main/api.json',
    'http://tvbox.xn--4kq62z5rby2qupq9ub.top/',
    'http://127.0.0.1/x.json',
    'http://www.xn--sss604efuw.com/tv/',
  ]);
  assert.equal(links[0].label, '饭太硬');
  assert.equal(links[4].label, '饭太硬');
});

const searchUrl = 'https://api.github.com/search/repositories';
function finderWeb(extra = {}) {
  return web({
    [searchUrl]: { items: [{ full_name: 'one/tvbox', stargazers_count: 10 }, { full_name: 'two/box', stargazers_count: 5 }] },
    'https://raw.githubusercontent.com/one/tvbox/HEAD/README.md': [
      '干净 https://c.example/clean.json', '成人 https://c.example/adult.json',
      '多仓 https://c.example/multi.json', '坏的 https://c.example/missing.json'].join('\n'),
    'https://raw.githubusercontent.com/two/box/HEAD/README.md': '同一份 https://mirror.example/clean.json',
    'https://c.example/clean.json': config([line('ok', 'https://cms1.example/vod'), line('p', 'csp_X', 3)]),
    'https://mirror.example/clean.json': config([line('ok', 'https://cms1.example/vod'), line('p', 'csp_X', 3)]),
    'https://c.example/adult.json': config([line('百度', 'https://cms2.example/vod')]),
    'https://c.example/multi.json': { urls: [{ url: '', name: '分隔' }, { url: './leaf.json', name: '叶子' }] },
    'https://c.example/leaf.json': config([line('leaf', 'csp_Y', 3)]),
    'https://cms1.example/vod': cms(['电影']),
    'https://cms2.example/vod': cms(['伦理片']),
    ...extra,
  });
}

async function finished(finder) {
  for (let i = 0; i < 200 && finder.status().running; i++) await new Promise(resolve => setTimeout(resolve, 10));
  return finder.status();
}

test('the finder searches GitHub, expands multi-repo lists, drops adult and duplicate configs', async () => {
  const { get, calls } = finderWeb();
  const finder = new ConfigFinder(base, get);
  assert.equal(finder.start().running, true);
  const status = await finished(finder);
  assert.equal(status.error, null);
  assert.equal(status.repos, 2);
  const byUrl = Object.fromEntries(status.results.map(result => [result.url, result]));
  assert.equal(byUrl['https://c.example/clean.json'].state, 'ok');
  assert.deepEqual([byUrl['https://c.example/clean.json'].sites, byUrl['https://c.example/clean.json'].clean,
    byUrl['https://c.example/clean.json'].plugin], [2, 1, 1]);
  assert.equal(byUrl['https://c.example/clean.json'].source, 'one/tvbox');
  assert.equal(byUrl['https://c.example/clean.json'].label, '干净');
  assert.equal(byUrl['https://c.example/adult.json'].state, 'adult');
  assert.match(byUrl['https://c.example/adult.json'].reason, /伦理片/);
  assert.equal(byUrl['https://c.example/multi.json'].state, 'multi');
  assert.equal(byUrl['https://c.example/leaf.json'].state, 'ok');
  assert.equal(byUrl['https://c.example/missing.json'].state, 'failed');
  assert.equal(byUrl['https://mirror.example/clean.json'].state, 'duplicate');
  assert.equal(status.done, status.total);
  assert.equal(status.results.length, 6);
  const search = calls.find(url => url.startsWith(searchUrl));
  assert.match(decodeURIComponent(search), /pushed:>\d{4}-\d{2}-\d{2}/);
});

test('the finder refuses to restart within a minute and reports an unavailable GitHub search', async () => {
  let clock = 1_000_000;
  const { get } = finderWeb({ [searchUrl]: new Error('rate limited') });
  const finder = new ConfigFinder(base, get, { now: () => clock });
  finder.start();
  const status = await finished(finder);
  assert.match(status.error, /GitHub 搜索暂时不可用/);
  assert.throws(() => finder.start(), /一分钟后再试/);
  clock += 61_000;
  assert.equal(finder.start().running, true);
  await finished(finder);
});

test('a slow GitHub search gets a 20 s budget and one retry; a rate limit is named as such', async () => {
  const { get: page } = finderWeb();
  const budgets = [];
  let drops = 1;
  const get = async (url, limit, options) => {
    if (url.startsWith(searchUrl)) {
      budgets.push(options?.timeout);
      if (drops-- > 0) throw new network.FetchError('public HTTP read failed');
    }
    return page(url, limit, options);
  };
  const finder = new ConfigFinder(base, get);
  finder.start();
  const status = await finished(finder);
  assert.equal(status.error, null);
  assert.equal(status.repos, 2);
  assert.deepEqual(budgets, [20000, 20000, 20000]);

  const limited = new ConfigFinder(base, async () => { throw new network.FetchError('HTTP 403'); });
  limited.start();
  assert.match((await finished(limited)).error, /次数用完/);
});

test('finder endpoints need a login and the same-origin check', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mytv-finder-http-'));
  const { get } = finderWeb();
  const store = new ConfigStore(path.join(root, 'client.json'), 'http://local.example', get);
  const auth = new AdminAuth(path.join(root, 'admin-auth.json'));
  auth.setup('local-fixture-password-example', auth.setupCode);
  const finder = new ConfigFinder('http://local.example', get);
  const server = createConfigServer(store, auth, get, finder);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port;
  store.base = url;
  t.after(async () => {
    await finished(finder);
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    await fs.rm(root, { recursive: true, force: true });
  });
  const post = (headers) => fetch(url + '/mytv/admin/finder', { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: '{}' });
  assert.equal((await fetch(url + '/mytv/admin/finder')).status, 401);
  assert.equal((await post({ origin: url })).status, 401);
  const login = await fetch(url + '/mytv/admin/login', { method: 'POST', headers: { origin: url, 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'local-fixture-password-example' }) });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  assert.equal((await post({ cookie, origin: 'https://elsewhere.example' })).status, 403);
  const started = await post({ cookie, origin: url });
  assert.equal(started.status, 200);
  assert.equal((await started.json()).running, true);
  await finished(finder);
  const status = await (await fetch(url + '/mytv/admin/finder', { headers: { cookie } })).json();
  assert.equal(status.running, false);
  assert.ok(status.results.some(result => result.state === 'ok'));
  const page = await (await fetch(url + '/setting')).text();
  assert.match(page, /查找配置地址/);
});

test('pinned addresses alternate families so a broken IPv6 route still reaches IPv4', () => {
  const v6 = n => ({ address: '2606:50c0:800' + n + '::154', family: 6 });
  const v4 = n => ({ address: '185.199.10' + n + '.133', family: 4 });
  assert.deepEqual(network.pinAddresses([v6(0), v6(1), v6(2), v6(3), v4(8), v4(9)]), [v6(0), v4(8), v6(1), v4(9)]);
  assert.deepEqual(network.pinAddresses([v4(8), v4(9), v6(0)]), [v4(8), v6(0), v4(9)]);
  assert.deepEqual(network.pinAddresses([v4(8)]), [v4(8)]);
  assert.deepEqual(network.pinAddresses([{ address: '2606:50c0:8000::154' }]), [v6(0)]);
});
