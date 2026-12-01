'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Router, createServer, atomicJson } = require('../src/service');
const { CatalogQueryError, RestrictedCatalogError } = require('../src/direct_catalog');
const { options } = require('../src/main');

function fixture(t, { approved = [site.api], ...extra } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mytv-router-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const state = path.join(dir, 'routes.json'), sources = path.join(dir, 'sources.json');
  atomicJson(sources, { sites: [], approvedDiscoveryApis: approved });
  return new Router({ state, sources, log: () => {}, ...extra, deps: { playable: async () => false, ...extra.deps } });
}
const site = { key: 'vod_' + 'a'.repeat(16), api: 'https://media.example/vod', name: 'Test', type: 1 };

test('a healthy built-in library is served while an external catalogue is discovered', async t => {
  let searches = 0;
  const router = fixture(t, { deps: {
    playable: async () => true,
    discover: async () => { searches++; return [site.api]; },
    rank: async urls => urls,
    probe: async () => ({ sites: [site] }),
    remember: async () => {},
  } });
  const base = 'https://mytv.example';
  assert.deepEqual(router.config(base).sites.map(s => s.key), ['open_films']);
  await router.busy;
  assert.equal(searches, 1);
  assert.deepEqual(router.config(base).sites.map(s => s.key), [site.key, 'open_films']);
  assert.equal(router.recovery(base).status, 'ready');
});

test('verified failover persists state, previous route, cooldown and skips failed candidate', async t => {
  let searches = 0, remembers = 0;
  const badApi = 'https://bad.example/vod';
  const router = fixture(t, { deps: {
    discover: async () => { searches++; return [badApi, site.api]; }, rank: async x => x,
    probe: async url => { if (url === badApi) throw Error('dead'); return { sites: [site] }; },
    remember: async api => { assert.equal(api, site.api); remembers++; },
  }, approved: [badApi, site.api] });
  const old = router.state.active.route;
  await router.recover(true);
  const restored = new Router({ state: router.path, sources: router.sourcesPath, noAutoSwitch: true, log: () => {} });
  assert.equal(restored.state.active.source, site.api);
  assert.equal(restored.state.previous.route, old);
  assert.equal(restored.report(old, 'playback', 'b'.repeat(64)), true);
  assert.equal(restored.site(site.key)[0], site.api);
  await router.recover(true);
  assert.equal(searches, 1);
  assert.equal(remembers, 1);
});

test('singleflight, pending failures, event dedup and no bad publication', async t => {
  let finish, searches = 0;
  const gate = new Promise(resolve => { finish = resolve; });
  const router = fixture(t, { deps: { discover: async () => { searches++; await gate; return []; }, rank: async x => x } });
  const old = router.state.active.route;
  for (let i = 0; i < 3; i++) assert.equal(router.report(old, 'playback', 'e'.repeat(64)), true);
  await new Promise(resolve => setImmediate(resolve));
  router.schedule(true);
  assert.equal(searches, 1);
  finish();
  await router.busy;
  assert.equal(router.state.active.route, old);
  assert.equal(searches, 1);
  assert.equal(router.events.size, 1);
});

test('manual sources have priority, reload, dedup and new route identity', t => {
  const r = fixture(t, { noAutoSwitch: true });
  r.save({ ...r.state, active: { route: 'a'.repeat(32), source: site.api, sites: [site] } });
  let cfg = r.config('https://mytv.example');
  const first = cfg.mytvRouteId;
  atomicJson(r.sourcesPath, { sites: [{ type: 1, name: '手动', api: site.api }], approvedDiscoveryApis: [site.api] });
  cfg = r.config('https://mytv.example');
  assert.equal(cfg.sites[0].name, '手动');
  assert.equal(cfg.sites.length, 2);
  assert.notEqual(cfg.mytvRouteId, first);
  assert.equal(r.site(cfg.sites[0].key)[0], site.api);
  const manualRoute = cfg.mytvRouteId;
  fs.writeFileSync(r.sourcesPath, '{');
  assert.equal(r.config('https://mytv.example').mytvRouteId, manualRoute);
  atomicJson(r.sourcesPath, { sites: [], approvedDiscoveryApis: [site.api] });
  assert.equal(r.config('https://mytv.example').mytvRouteId, first);
});

test('a file change can stop an in-flight recovery before publication', async t => {
  let probes = 0;
  const r = fixture(t, { deps: {
    discover: async () => [site.api], rank: async x => x,
    probe: async () => {
      probes++;
      atomicJson(r.sourcesPath, { autoSwitch: false, sites: [] });
      return { sites: [site] };
    },
    remember: async () => {},
  } });
  const old = r.state.active.route;
  await r.recover(true);
  assert.equal(r.state.active.route, old);
  assert.equal(r.autoSwitch, false);
  assert.equal(probes, 1);
  r.schedule(true, true);
  assert.equal(r.busy, null);
});

test('removed manual source no longer answers a cached site key', t => {
  const r = fixture(t, { noAutoSwitch: true });
  atomicJson(r.sourcesPath, { sites: [{ type: 1, name: '旧源', api: 'https://old.example/vod' }] });
  const cfg = r.config('http://localhost');
  const key = cfg.sites[0].key;
  atomicJson(r.sourcesPath, { sites: [{ type: 1, name: '新源', api: 'https://new.example/vod' }] });
  const next = r.config('http://localhost');
  assert.notEqual(cfg.mytvRouteId, next.mytvRouteId);
  assert.equal(r.site(key), null);
  assert.equal(r.report(cfg.mytvRouteId, 'catalog', 'a'.repeat(64)), true);
  assert.equal(r.recovery('http://localhost').status, 'disabled');
});

test('config-only mode blocks reports and explicit search without requiring a key', async t => {
  let searches = 0;
  const r = fixture(t, { noAutoSwitch: true, deps: { discover: async () => { searches++; return []; } } });
  const route = r.config('http://localhost').mytvRouteId;
  r.report(route, 'playback', 'a'.repeat(64));
  r.schedule(true, true);
  await r.recover(true, true);
  assert.equal(searches, 0);
  assert.equal(r.busy, null);
  assert.equal(options(['--no-auto-switch'], {}).noAutoSwitch, true);
  assert.equal(options([], { MYTV_AUTO_SWITCH: 'false' }).noAutoSwitch, true);
});

async function listen(t, router, deps) {
  const server = createServer(router, 'https://mytv.example', deps);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  return 'http://127.0.0.1:' + server.address().port;
}

test('HTTP protocol, old route compatibility, bad queries and failure feedback', async t => {
  const r = fixture(t, { noAutoSwitch: true });
  r.save({ ...r.state, active: { route: 'a'.repeat(32), source: site.api, sites: [site] } });
  const url = await listen(t, r, { catalog: async (_api, q) => {
    if (q.ids === 'bad') throw new CatalogQueryError('bad query');
    if (q.ids === 'missing') return { list: [] };
    return { list: [{ vod_id: 'one', vod_name: 'Movie' }] };
  } });
  assert.deepEqual(await (await fetch(url + '/health')).json(), { status: 'ok' });
  const cfg = await (await fetch(url + '/mytv/config.json')).json();
  assert.equal(cfg.sites[0].api, 'https://mytv.example/mytv/vod/' + site.key);
  assert.equal((await fetch(url + '/mytv/open/vod')).status, 200);
  assert.equal((await fetch(url + '/mytv/vod/' + site.key + '?ac=detail&ids=bad')).status, 400);
  assert.equal(r.events.size, 0);
  assert.equal((await fetch(url + '/mytv/vod/' + site.key + '?ac=detail&ids=missing')).status, 200);
  assert.equal(r.events.size, 1);
  const post = obj => fetch(url + '/mytv/failure', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(obj) });
  assert.equal((await post({ route: cfg.mytvRouteId, kind: 'playback', event: 'b'.repeat(64) })).status, 200);
  assert.equal((await post({ route: 'f'.repeat(32), kind: 'playback', event: 'b'.repeat(64) })).status, 200);
  assert.equal((await (await fetch(url + '/mytv/recovery?route=' + cfg.mytvRouteId)).json()).status, 'disabled');
  assert.equal((await fetch(url + '/mytv/recovery?route=bad')).status, 400);
  assert.equal((await post({ route: cfg.mytvRouteId, kind: 'playback', event: 99 })).status, 400);
  assert.equal((await fetch(url + '/mytv/failure', { method: 'POST', body: '{}' })).status, 415);
});

test('an available saved secondary source becomes first without searching', async t => {
  const bad = { ...site, key: 'vod_' + 'c'.repeat(16), api: 'https://bad.example/vod' };
  const r = fixture(t, { approved: [bad.api, site.api], deps: {
    probe: async api => {
      if (api === bad.api) throw Error('dead');
      return { sites: [site] };
    },
    discover: async () => { throw Error('unexpected search'); },
  } });
  r.save({ ...r.state, active: { route: 'b'.repeat(32), source: 'saved', sites: [bad, site] } });
  await r.recover(true);
  assert.equal(r.state.active.sites[0].api, site.api);
  assert.notEqual(r.state.active.route, 'b'.repeat(32));
  assert.equal(r.recovery('http://localhost').status, 'ready');
});

test('an upgrade hides legacy saved sources and rejects their original HTTP URLs', async t => {
  const r = fixture(t, { approved: [], deps: { discover: async () => { throw Error('unexpected search'); } } });
  const previous = { ...site, key: 'vod_' + 'b'.repeat(16), api: 'https://old.example/vod' };
  r.save({ ...r.state,
    active: { route: 'a'.repeat(32), source: site.api, sites: [site] },
    previous: { route: 'b'.repeat(32), source: previous.api, sites: [previous] },
  });
  const restored = new Router({ state: r.path, sources: r.sourcesPath });
  const url = await listen(t, restored, { catalog: async () => { throw Error('unapproved upstream called'); } });
  const config = await (await fetch(url + '/mytv/config.json')).json();
  assert.deepEqual(config.sites.map(site => site.key), ['open_films']);
  assert.notEqual(config.mytvRouteId, 'a'.repeat(32));
  for (const hidden of [site, previous]) assert.equal((await fetch(url + '/mytv/vod/' + hidden.key)).status, 404);
  assert.equal(restored.busy, null);
});

test('only an exact approved API can be published by discovery', async t => {
  const unknown = { ...site, key: 'vod_' + 'b'.repeat(16), api: site.api + '/other' };
  const checked = [];
  const r = fixture(t, { deps: {
    discover: async () => [unknown.api, site.api], rank: async urls => urls,
    probe: async url => { checked.push(url); return { sites: [unknown, site] }; },
    remember: async () => {},
  } });
  await r.recover(true);
  assert.deepEqual(checked, [site.api]);
  assert.deepEqual(r.state.active.sites, [site]);
});

test('a restricted response deactivates an approved source and stays blocked after restart', async t => {
  const r = fixture(t, { noAutoSwitch: true });
  r.save({ ...r.state, active: { route: 'a'.repeat(32), source: site.api, sites: [site] } });
  const url = await listen(t, r, { catalog: async () => { throw new RestrictedCatalogError('restricted'); } });
  assert.equal((await fetch(url + '/mytv/vod/' + site.key)).status, 404);
  const cfg = await (await fetch(url + '/mytv/config.json')).json();
  assert.deepEqual(cfg.sites.map(site => site.key), ['open_films']);
  const restored = new Router({ state: r.path, sources: r.sourcesPath, log: () => {} });
  assert.equal(restored.site(site.key), null);
});
