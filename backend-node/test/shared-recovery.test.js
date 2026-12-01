'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Router, createServer, atomicJson } = require('../src/service');

const BASE = 'https://mytv.example';
const originalRoute = 'a'.repeat(32);
const siteS = { key: 'vod_' + '1'.repeat(16), type: 1, name: 'Original S', api: 'https://source.example/S' };
const siteN = { key: 'vod_' + '2'.repeat(16), type: 1, name: 'Shared N', api: 'https://source.example/N' };
const siteM = { key: 'vod_' + '3'.repeat(16), type: 1, name: 'Shared M', api: 'https://source.example/M' };

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mytv-shared-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const state = path.join(dir, 'routes.json');
  const sources = path.join(dir, 'sources.json');
  atomicJson(state, {
    active: { route: originalRoute, source: siteS.api, sites: [siteS] },
    previous: null, last_search: 0,
  });
  atomicJson(sources, { sites: [], approvedDiscoveryApis: [siteS.api, siteN.api, siteM.api] });
  const calls = { searches: 0, probes: [], remembers: [] };
  let seconds = 10000;
  let healthyN = true;
  let searchGate;
  const deps = {
    get: async () => { throw Error('unexpected network request'); },
    discover: async () => {
      calls.searches++;
      if (searchGate) await searchGate;
      return [siteN.api, siteM.api];
    },
    rank: async candidates => candidates,
    probe: async url => {
      calls.probes.push(url);
      if (url === siteN.api && healthyN) return { sites: [siteN] };
      if (url === siteM.api) return { sites: [siteM] };
      throw Error('unavailable source');
    },
    playable: async () => false,
    remember: async api => { calls.remembers.push(api); },
  };
  const options = { state, sources, deps, now: () => seconds, log: () => {} };
  const router = new Router(options);
  return {
    router, options, calls,
    advance: amount => { seconds += amount; },
    failN: () => { healthyN = false; },
    holdSearch: gate => { searchGate = gate; },
  };
}

async function settle(router) {
  for (let i = 0; i < 10; i++) {
    if (!router.busy) return;
    await router.busy;
  }
  assert.equal(router.busy, null, 'recovery must eventually finish');
}

async function latest(router) {
  const result = await router.recovery(BASE);
  assert.equal(result.status, 'ready');
  assert.ok(result.config && /^[a-f0-9]{32}$/.test(result.config.mytvRouteId));
  return result.config;
}

test('A searches once, concurrent devices join, B reuses N, and a restart keeps N', async t => {
  const f = fixture(t), r = f.router;
  let release;
  f.holdSearch(new Promise(resolve => { release = resolve; }));
  assert.equal(r.report(originalRoute, 'catalog', '1'.repeat(64)), true);
  await new Promise(resolve => setImmediate(resolve));
  for (let device = 2; device <= 5; device++) {
    assert.equal(r.report(originalRoute, 'catalog', String(device).repeat(64)), true);
  }
  assert.equal(f.calls.searches, 1, 'all devices share one search');
  const waiting = await r.recovery(BASE);
  assert.equal(waiting.status, 'pending');
  release();
  await settle(r);
  const shared = await latest(r);
  assert.equal(f.calls.searches, 1);
  assert.equal(r.state.active.source, siteN.api);
  assert.notEqual(shared.mytvRouteId, originalRoute);
  assert.ok(shared.sites[0].api.endsWith('/' + siteN.key));

  // User B still holds S. The stored, just-verified N should be returned.
  assert.equal(r.report(originalRoute, 'playback', '6'.repeat(64)), true);
  await settle(r);
  assert.equal((await latest(r)).mytvRouteId, shared.mytvRouteId);
  assert.equal(f.calls.searches, 1, 'a stale client must not trigger another AI search');

  // Restart loses in-memory health but retains N in the shared state file.
  const restored = new Router(f.options);
  assert.equal(restored.state.active.source, siteN.api);
  assert.equal(restored.report(originalRoute, 'catalog', '7'.repeat(64)), true);
  await settle(restored);
  const afterRestart = await latest(restored);
  assert.equal(afterRestart.mytvRouteId, shared.mytvRouteId);
  assert.equal(f.calls.searches, 1, 'a healthy persisted N is probed and reused after restart');
  assert.ok(f.calls.probes.includes(siteN.api));
});

test('when shared N later fails, one replacement M is saved and returned to all users', async t => {
  const f = fixture(t), r = f.router;
  r.report(originalRoute, 'catalog', '1'.repeat(64));
  await settle(r);
  const first = await latest(r);
  assert.equal(r.state.active.source, siteN.api);
  f.advance(31);
  f.failN();
  r.report(first.mytvRouteId, 'playback', '1'.repeat(64));
  for (let i = 2; i <= 4; i++) r.report(first.mytvRouteId, 'playback', String(i).repeat(64));
  await settle(r);
  const next = await latest(r);
  assert.equal(f.calls.searches, 2);
  assert.equal(r.state.active.source, siteM.api);
  assert.notEqual(next.mytvRouteId, first.mytvRouteId);
  assert.equal(JSON.parse(fs.readFileSync(r.path)).active.source, siteM.api);
  r.report(originalRoute, 'catalog', '5'.repeat(64));
  await settle(r);
  assert.equal((await latest(r)).mytvRouteId, next.mytvRouteId);
  assert.equal(f.calls.searches, 2);
});

test('HTTP stale feedback can retrieve the shared result through recovery polling', async t => {
  const f = fixture(t), r = f.router;
  r.report(originalRoute, 'catalog', '1'.repeat(64));
  await settle(r);
  const shared = await latest(r);
  const server = createServer(r, BASE);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const url = 'http://127.0.0.1:' + server.address().port;
  const response = await fetch(url + '/mytv/failure', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ route: originalRoute, kind: 'playback', event: '2'.repeat(64) }),
  });
  assert.equal(response.status, 202);
  await settle(r);
  const result = await fetch(url + '/mytv/recovery?route=' + originalRoute);
  assert.equal(result.status, 200);
  const doc = await result.json();
  assert.equal(doc.status, 'ready');
  assert.equal(doc.config.mytvRouteId, shared.mytvRouteId);
  assert.equal(f.calls.searches, 1);
});

test('a repeated old report revalidates N after health expires without waiting for event cooldown', async t => {
  const f = fixture(t), r = f.router;
  r.report(originalRoute, 'catalog', '1'.repeat(64));
  await settle(r);
  r.report(originalRoute, 'catalog', '2'.repeat(64));
  await settle(r);
  assert.equal(f.calls.searches, 1);
  f.advance(31);
  f.failN();
  r.report(originalRoute, 'catalog', '2'.repeat(64));
  await settle(r);
  assert.equal(r.state.active.source, siteM.api);
  assert.equal(f.calls.searches, 2);
});
