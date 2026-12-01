'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { ConfigStore } = require('./managed-config');
const { createConfigServer } = require('./config-server');
const { AdminAuth } = require('./admin-auth');
const { ConfigFinder } = require('./config-finder');
const network = require('./network');
const { readJson } = require('./storage');

const defaultState = path.join(os.homedir(), '.local/share/mytv/routes.json');
const defaultSources = path.join(os.homedir(), '.config/mytv/sources.json');

function options(args, env = process.env) {
  const out = {
    bind: env.MYTV_BIND || '127.0.0.1', port: Number(env.MYTV_PORT || 18765),
    baseUrl: env.MYTV_BASE_URL || '', state: env.MYTV_STATE || defaultState,
    sources: env.MYTV_SOURCES || defaultSources,
    noAutoSwitch: /^(0|false)$/i.test(env.MYTV_AUTO_SWITCH || ''),
    checkConfig: false,
  };
  const keys = { '--bind': 'bind', '--port': 'port', '--base-url': 'baseUrl', '--state': 'state', '--sources': 'sources' };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--no-auto-switch') out.noAutoSwitch = true;
    else if (arg === '--check-config') out.checkConfig = true;
    else if (arg in keys && args[i + 1] && !args[i + 1].startsWith('--')) out[keys[arg]] = args[++i];
    else throw new Error('未知参数或缺少值 ' + arg);
  }
  out.port = Number(out.port);
  if (!Number.isInteger(out.port) || out.port < 1 || out.port > 65535) throw new Error('port 必须为 1–65535');
  if (!out.baseUrl) out.baseUrl = 'http://' + (out.bind.includes(':') ? '[' + out.bind + ']' : out.bind) + ':' + out.port;
  const url = new URL(out.baseUrl);
  if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password
      || url.search || url.hash || url.pathname !== '/') throw new Error('base-url 需要完整 HTTP(S) 域名和端口');
  out.baseUrl = url.origin;
  out.state = path.resolve(out.state);
  out.sources = path.resolve(out.sources);
  return out;
}

function acquireLock(state) {
  const lock = state + '.node-lock';
  fs.mkdirSync(path.dirname(state), { recursive: true, mode: 0o700 });
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = fs.openSync(lock, 'wx', 0o600);
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid }));
      fs.closeSync(fd);
      return () => {
        try {
          if (readJson(lock, 1000).pid === process.pid) fs.unlinkSync(lock);
        } catch { /* A removed lock needs no cleanup. */ }
      };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      let old;
      try { old = readJson(lock, 1000); }
      catch { throw new Error('状态锁损坏，请核对 ' + lock); }
      if (!Number.isSafeInteger(old.pid) || old.pid < 1) throw new Error('无效状态锁');
      try { process.kill(old.pid, 0); }
      catch (err) {
        if (err.code === 'ESRCH') {
          const recovery = lock + '.recover';
          let guard;
          try { guard = fs.openSync(recovery, 'wx', 0o600); }
          catch (busy) {
            if (busy.code === 'EEXIST') throw new Error('状态锁正在恢复，请稍后重试');
            throw busy;
          }
          try {
            const current = readJson(lock, 1000);
            if (current.pid === old.pid) fs.unlinkSync(lock);
          } catch (changed) {
            if (changed.code !== 'ENOENT') throw changed;
          } finally {
            fs.closeSync(guard);
            fs.unlinkSync(recovery);
          }
          continue;
        }
        throw err;
      }
      throw new Error('已有后端进程使用此状态文件');
    }
  }
  throw new Error('无法取得状态锁');
}

function main() {
  process.umask(0o077);
  if (Number(process.versions.node.split('.')[0]) < 20) throw new Error('需要 Node.js 20 或更新版本');
  const opts = options(process.argv.slice(2));
  const configFile = opts.state + '.client-config.json';
  const authFile = path.join(path.dirname(opts.state), 'admin-auth.json');
  if (opts.checkConfig) {
    new ConfigStore(configFile, opts.baseUrl);
    console.log('后端配置检查通过');
    return;
  }
  const release = acquireLock(opts.state);
  process.on('exit', release);
  let server;
  try {
    const store = new ConfigStore(configFile, opts.baseUrl);
    const auth = new AdminAuth(authFile);
    server = createConfigServer(store, auth, network.get, new ConfigFinder(opts.baseUrl));
    process.on('SIGUSR1', () => {});
    const stop = () => {
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 5000).unref();
    };
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
    server.once('error', error => {
      console.error('后端监听失败 (' + error.code + ')');
      process.exit(1);
    });
    server.listen(opts.port, opts.bind, () => {
      console.log(new Date().toISOString() + ' Node.js 后端已启动 ' + opts.baseUrl + '/mytv/config.json');
      console.log('配置维护页面 ' + opts.baseUrl + '/setting');
      if (!auth.initialized) {
        console.log('首次设置口令 ' + auth.setupCode + '（在维护页设置管理密码时填写，服务重启后会换新口令）');
      }
    });
  } catch (error) {
    release();
    throw error;
  }
}

module.exports = { options, acquireLock, main };
if (require.main === module) {
  try { main(); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
