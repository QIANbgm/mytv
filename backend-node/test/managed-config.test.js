'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { once } = require('node:events');
const { ConfigStore, parseConfig } = require('../src/managed-config');
const { createConfigServer } = require('../src/config-server');
const { AdminAuth } = require('../src/admin-auth');

const password = 'local-fixture-password-example';
const sourceA = 'https://source.example/a/index.json';
const sourceB = 'https://source.example/b/index.json';
const invalidSource = 'https://source.example/fail';
const data = (key) => ({ sites: [{ key, name: key, type: 3, api: 'csp_Test', ext: '../common.json' }], spider: './plugins.jar' });

async function setup(t, initialized = true) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mytv-admin-test-'));
  const file = path.join(root, 'client.json');
  const get = async (url) => {
    if (![sourceA, sourceB].includes(url)) throw new Error('unreachable');
    return [Buffer.from(JSON.stringify(data(url === sourceA ? 'a' : 'b'))), url];
  };
  const store = new ConfigStore(file, 'http://local.example', get);
  const authFile = path.join(root, 'admin-auth.json');
  const auth = new AdminAuth(authFile);
  if (initialized) auth.setup(password, auth.setupCode);
  const server = createConfigServer(store, auth);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  store.base = base;
  t.after(async () => {
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    await fs.rm(root, { recursive: true, force: true });
  });
  let cookie = '';
  if (initialized) {
    const response = await fetch(base + '/mytv/admin/login', {
      method: 'POST', headers: { origin: base, 'Content-Type': 'application/json' }, body: JSON.stringify({ password }),
    });
    assert.equal(response.status, 200);
    cookie = response.headers.get('set-cookie').split(';')[0];
  }
  const write = (url, headers = {}) => fetch(base + '/mytv/admin/config', {
    method: 'PUT', headers: { cookie, origin: base, 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ url }),
  });
  const read = async () => (await fetch(base + '/mytv/config.json')).json();
  const action = (name, body, headers = {}) => fetch(base + '/mytv/admin/' + name, {
    method: 'POST', headers: { cookie, origin: base, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
  return { base, file, authFile, auth, get, write, read, action };
}

test('one server protects maintenance, publishes changes and preserves the prior config on failure', async t => {
  const { base, file, get, write, read } = await setup(t);
  assert.equal((await fetch(base + '/setting')).status, 200);
  assert.equal((await fetch(base + '/mytv/admin/config')).status, 401);
  assert.equal((await write(sourceA, { cookie: '' })).status, 401);
  assert.equal((await write(sourceA, { origin: 'https://unrelated.example' })).status, 403);
  const page = await fetch(base + '/setting');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.match(await page.text(), /读取并预览/);
  assert.equal((await read()).sites[0].key, 'open_films');
  assert.equal((await write(sourceA)).status, 200);
  const one = await read();
  assert.equal(one.mytvConfigUrl, sourceA);
  assert.equal(one.sites[0].api, 'csp_Test');
  assert.equal(one.sites[0].ext, 'https://source.example/common.json');
  assert.equal(one.spider, 'https://source.example/a/plugins.jar');
  assert.equal((await write(invalidSource)).status, 400);
  assert.deepEqual(await read(), one);
  assert.equal((await write(sourceB)).status, 200);
  const two = await read();
  assert.equal(two.sites[0].key, 'b');
  assert.notEqual(two.mytvRouteId, one.mytvRouteId);
  assert.deepEqual(new ConfigStore(file, base, get).clientConfig(), two);
  assert.equal((await write('')).status, 200);
  assert.equal(new ConfigStore(file, base, get).clientConfig().sites[0].key, 'open_films');
  assert.equal((await fetch(base + '/mytv/vod/vod_e7e445020637a46a')).status, 404);
});

test('JPEG-wrapped JSONC preserves plugin and live fields and multi-source config stays on MyTV', async t => {
  const parsed = parseConfig(Buffer.concat([Buffer.from([0xff,0xd8,0xff,0xd9]), Buffer.from('config**'
    + Buffer.from('{"spider":"./a.jar", // comment\n"lives":[], "sites":[],}').toString('base64'))]));
  assert.equal(parsed.spider, './a.jar');
  assert.deepEqual(parsed.lives, []);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mytv-wrapper-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const wrapper = 'https://source.example/collection.json';
  const store = new ConfigStore(path.join(root, 'client.json'), 'https://mytv.example', async url => [
    Buffer.from(JSON.stringify(url === wrapper ? { urls: [{ url: sourceA }, { url: sourceB }] } : data('leaf'))), url,
  ]);
  const details = await store.save(wrapper);
  assert.equal(details.resolvedUrl, sourceA);
  assert.equal(store.clientConfig().mytvConfigUrl, wrapper);
  assert.equal(store.clientConfig().sites[0].key, 'leaf');
  assert.equal(store.clientConfig().urls, undefined);
});


test('first browser visit needs the server setup code, sets the password, and later visits log in with it', async t => {
  const { base, authFile, auth } = await setup(t, false);
  const endpoint = base + '/mytv/admin';
  const code = auth.setupCode;
  assert.match(code, /^[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$/);
  const session = async () => (await fetch(endpoint + '/session')).json();
  const post = (action, value, extra = {}) => fetch(endpoint + '/' + action, {
    method: 'POST', headers: { origin: base, 'Content-Type': 'application/json' }, body: JSON.stringify({ password: value, ...extra }),
  });
  assert.deepEqual(await session(), { initialized: false, authenticated: false });
  assert.equal((await post('setup', password)).status, 400);
  assert.equal((await post('setup', password, { code: 'AAAA-AAAA-AAAA' })).status, 400);
  assert.equal((await post('setup', password, { code: 12 })).status, 400);
  assert.deepEqual(await session(), { initialized: false, authenticated: false });
  assert.equal(auth.setupCode, code);
  assert.equal((await post('setup', 'short', { code })).status, 400);
  const created = await post('setup', password, { code: ' ' + code.toLowerCase().replaceAll('-', ' ') + ' ' });
  assert.equal(created.status, 200);
  assert.equal(auth.setupCode, null);
  const cookie = created.headers.get('set-cookie').split(';')[0];
  assert.match(created.headers.get('set-cookie'), /HttpOnly; SameSite=Strict/);
  assert.equal((await fetch(endpoint + '/config', { headers: { cookie } })).status, 200);
  assert.equal((await post('setup', 'another-password', { code })).status, 400);
  assert.equal((await post('login', 'wrong-password')).status, 400);
  assert.equal((await post('login', password)).status, 200);
  const logout = await fetch(endpoint + '/logout', {
    method: 'POST', headers: { cookie, origin: base, 'Content-Type': 'application/json' },
  });
  assert.equal(logout.status, 200);
  assert.equal((await fetch(endpoint + '/config', { headers: { cookie } })).status, 401);
  const saved = await fs.readFile(authFile, 'utf8');
  assert.ok(!saved.includes(password));
  const restored = new AdminAuth(authFile);
  assert.equal(restored.initialized, true);
  assert.equal(restored.setupCode, null);
  assert.ok(restored.login(password, 'local-test'));
});


test('a persisted preview can be tried and published without modifying the live config during preparation', async t => {
  const { base, file, get, write, read, action } = await setup(t);
  assert.equal((await action('preview', { url: sourceB }, { cookie: '' })).status, 401);
  assert.equal((await action('preview', { url: sourceB }, { origin: 'https://elsewhere.example' })).status, 403);
  await write(sourceA);
  const live = await read();
  const response = await action('preview', { url: sourceB });
  assert.equal(response.status, 200);
  const preview = await response.json();
  assert.deepEqual(await read(), live);
  assert.equal(preview.published, false);
  assert.deepEqual(preview.sites, [{ name: 'b', type: 3, check: 'plugin' }]);
  const staged = await fetch(preview.previewUrl);
  assert.equal(staged.status, 200);
  const draft = await staged.json();
  assert.equal(draft.sites[0].key, 'b');
  assert.equal(draft.sites[0].ext, 'https://source.example/common.json');
  assert.deepEqual(new ConfigStore(file, base, get).previewDetails(), preview);
  assert.equal((await action('preview', { url: invalidSource })).status, 400);
  assert.deepEqual(await read(), live);
  assert.equal((await fetch(preview.previewUrl)).status, 200);
  assert.equal((await action('publish', { token: 'old-token' })).status, 400);
  assert.deepEqual(await read(), live);
  assert.equal((await action('publish', { token: preview.token })).status, 200);
  assert.deepEqual(await read(), draft);
  assert.equal(new ConfigStore(file, base, get).previewDetails().published, true);
  const refreshed = await (await action('preview', { url: sourceA })).json();
  assert.notEqual(refreshed.token, preview.token);
  assert.equal((await fetch(preview.previewUrl)).status, 404);
  assert.equal((await action('publish', { token: preview.token })).status, 400);
  assert.deepEqual(await read(), draft);
  assert.equal((await action('discard', { token: refreshed.token })).status, 200);
  assert.equal((await fetch(refreshed.previewUrl)).status, 404);
  assert.equal(new ConfigStore(file, base, get).previewDetails(), null);
  assert.deepEqual(await read(), draft);
});

test('previewing an empty address allows the built-in library to be tried before publishing it', async t => {
  const { write, read, action } = await setup(t);
  await write(sourceA);
  const live = await read();
  const preview = await (await action('preview', { url: '' })).json();
  assert.deepEqual(await read(), live);
  assert.equal((await (await fetch(preview.previewUrl)).json()).sites[0].key, 'open_films');
  await action('publish', { token: preview.token });
  assert.equal((await read()).sites[0].key, 'open_films');
});

test('CMS preview and live configurations keep separate catalogue proxy URLs', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mytv-preview-cms-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const home = { class: [{ type_id: '1', type_name: '电影' }], list: [{ vod_id: '1', vod_name: '示例' }] };
  const store = new ConfigStore(path.join(root, 'client.json'), 'https://mytv.example', async url => [Buffer.from(JSON.stringify(home)), url]);
  const preview = await store.prepare(sourceA);
  assert.equal(store.clientConfig().sites[0].key, 'open_films');
  assert.equal(store.previewConfig(preview.token).sites[0].api, 'https://mytv.example/mytv/preview/' + preview.token + '/vod');
  store.publish(preview.token);
  assert.equal(store.clientConfig().sites[0].api, 'https://mytv.example/mytv/selected/vod');
});
