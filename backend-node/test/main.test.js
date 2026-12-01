'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { options, acquireLock } = require('../src/main');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mytv-cli-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('CLI validates the origin and applies explicit paths and config-only mode', () => {
  const opts = options(['--port', '18888', '--base-url', 'https://tv.example/', '--sources', './custom.json', '--no-auto-switch'], {
    MYTV_AUTO_SWITCH: 'true', MYTV_STATE: '/tmp/mytv-test-state.json',
  });
  assert.equal(opts.port, 18888);
  assert.equal(opts.baseUrl, 'https://tv.example');
  assert.equal(opts.state, '/tmp/mytv-test-state.json');
  assert.equal(opts.sources, path.resolve('./custom.json'));
  assert.equal(opts.noAutoSwitch, true);
  for (const args of [['--port', '0'], ['--base-url', 'https://tv.example/prefix'], ['--base-url', 'https://user:pass@tv.example'], ['--state']]) {
    assert.throws(() => options(args, {}));
  }
});

test('state lock rejects a live writer and can reclaim a dead writer', t => {
  const state = path.join(tempDir(t), 'routes.json');
  const release = acquireLock(state);
  assert.throws(() => acquireLock(state), /已有后端进程/);
  release();
  const lock = state + '.node-lock';
  fs.writeFileSync(lock, JSON.stringify({ pid: 2147483647 }));
  const reclaimed = acquireLock(state);
  assert.equal(JSON.parse(fs.readFileSync(lock)).pid, process.pid);
  reclaimed();
  assert.equal(fs.existsSync(lock), false);
});

async function freePort() {
  const listener = net.createServer();
  await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  return port;
}

test('server process keeps legacy state, offers browser setup, and releases the state lock', async t => {
  const dir = tempDir(t), state = path.join(dir, 'routes.json'), sources = path.join(dir, 'sources.json');
  fs.writeFileSync(sources, JSON.stringify({ autoSwitch: true, sites: [] }));
  fs.writeFileSync(state, JSON.stringify({ last_search: 12 }));
  const port = await freePort();
  const child = spawn(process.execPath, [path.resolve(__dirname, '../server.js'), '--bind', '127.0.0.1',
    '--port', String(port), '--state', state, '--sources', sources, '--no-auto-switch'], { stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', b => { output += b; });
  child.stderr.on('data', b => { output += b; });
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
  const exited = once(child, 'exit');
  const url = 'http://127.0.0.1:' + port;
  let ready = false;
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(url + '/health');
      if (res.ok) { ready = true; break; }
    } catch { /* Startup is asynchronous. */ }
    if (child.exitCode !== null) break;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal(ready, true, output);
  assert.deepEqual(await (await fetch(url + '/health')).json(), { status: 'ok' });
  const config = await (await fetch(url + '/mytv/config.json')).json();
  assert.equal(config.sites.at(-1).key, 'open_films');
  child.kill('SIGUSR1');
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(JSON.parse(fs.readFileSync(state)).last_search, 12);
  assert.equal((await fetch(url + '/setting')).status, 200);
  assert.deepEqual(await (await fetch(url + '/mytv/admin/session')).json(), { initialized: false, authenticated: false });
  const setupCode = /首次设置口令 ([2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4})/.exec(output)?.[1];
  assert.ok(setupCode, output);
  const setup = (body) => fetch(url + '/mytv/admin/setup', {
    method: 'POST', headers: { origin: url, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  assert.equal((await setup({ password: 'process-fixture-password' })).status, 400);
  assert.equal((await setup({ password: 'process-fixture-password', code: setupCode })).status, 200);
  child.kill('SIGTERM');
  const [code, signal] = await exited;
  assert.equal(code, 0, output);
  assert.equal(signal, null);
  assert.equal(fs.existsSync(state + '.node-lock'), false);
});
