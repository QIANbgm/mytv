'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const crypto = require('node:crypto');
const { ValueError, sha256hex, parseQsl } = require('./util');
const { atomicJson, readJson } = require('./storage');
const network = require('./network');
const discovery = require('./discovery');
const probe = require('./probe');
const direct = require('./direct_catalog');
const open = require('./open_films');

const OPEN = 'open_films';
const COOLDOWN = 900;
const CHECK_INTERVAL = 1800;
const HEALTH_TTL = 30;
const defaultState = path.join(os.homedir(), '.local/share/mytv/routes.json');
const defaultSources = path.join(os.homedir(), '.config/mytv/sources.json');
const routeId = /^[a-f0-9]{32}$/;
const siteKey = /^vod_[a-f0-9]{16}$/;

function cmsUrl(value) {
  if (typeof value !== 'string' || value.length > 4096 || /[\s\\]/u.test(value)) {
    throw new ValueError('invalid manual source URL');
  }
  const u = new URL(value);
  if (!['http:', 'https:'].includes(u.protocol) || !u.hostname || u.username || u.password || u.hash) {
    throw new ValueError('expected an HTTP(S) CMS API');
  }
  return u.href;
}

function catalogueEndpoint(value) {
  return direct.withQuery(cmsUrl(value));
}

function manualSettings(doc) {
  if (!doc || Array.isArray(doc) || typeof doc !== 'object'
      || Object.keys(doc).some(k => !['autoSwitch', 'sites', 'approvedDiscoveryApis'].includes(k))
      || (doc.autoSwitch !== undefined && typeof doc.autoSwitch !== 'boolean')
      || !Array.isArray(doc.sites) || doc.sites.length > 80) {
    throw new ValueError('sources.json must contain sites and optional autoSwitch');
  }
  const approved = doc.approvedDiscoveryApis ?? [];
  if (!Array.isArray(approved) || approved.length > 80) throw new ValueError('approvedDiscoveryApis must be a list of HTTPS catalogue APIs');
  const approvedDiscoveryApis = [...new Set(approved.map(value => {
    const api = catalogueEndpoint(value);
    if (!api.startsWith('https://')) throw new ValueError('approved discovery APIs must use HTTPS');
    return api;
  }))].sort();
  const apis = new Set(), sites = [];
  for (const row of doc.sites) {
    if (!row || typeof row !== 'object' || Array.isArray(row) || row.type !== 1
        || typeof row.name !== 'string' || !row.name.trim() || row.name.length > 80
        || /[\p{C}<>]/u.test(row.name)
        || Object.keys(row).some(k => !['type', 'api', 'name'].includes(k))) {
      throw new ValueError('each manual source needs name, type 1 and api');
    }
    const api = cmsUrl(row.api);
    if (!apis.has(api)) {
      apis.add(api);
      sites.push({ key: 'vod_' + sha256hex(api).slice(0, 16), name: row.name.trim(), type: 1, api });
    }
  }
  return { autoSwitch: doc.autoSwitch !== false, sites, approvedDiscoveryApis };
}

function validState(doc) {
  function route(row) {
    return row && routeId.test(row.route) && typeof row.source === 'string'
      && Array.isArray(row.sites) && row.sites.length <= 80
      && row.sites.every(s => s && siteKey.test(s.key) && s.type === 1
        && typeof s.name === 'string' && typeof s.api === 'string');
  }
  return doc && route(doc.active) && (doc.previous === null || route(doc.previous))
    && Number.isFinite(doc.last_search)
    && (doc.blocked_apis === undefined || (Array.isArray(doc.blocked_apis)
      && doc.blocked_apis.every(api => typeof api === 'string' && api.length <= 4096)))
    && (doc.last_search_route === undefined || routeId.test(doc.last_search_route));
}

function fresh(source, sites) {
  return { route: crypto.randomBytes(16).toString('hex'), source, sites };
}

class Router {
  constructor(options = {}) {
    this.path = options.state || defaultState;
    this.sourcesPath = options.sources || defaultSources;
    this.disabled = options.noAutoSwitch === true;
    this.deps = {
      get: network.get, discover: discovery.discover, rank: discovery.rank,
      probe: probe.probeCandidate, playable: probe.mediaPlayable,
      remember: discovery.rememberVerified, ...options.deps,
    };
    this.log = options.log || ((msg) => console.log(new Date().toISOString() + ' ' + msg));
    this.now = options.now || (() => Date.now() / 1000);
    this.busy = null;
    this.pending = false;
    this.manualPending = false;
    this.events = new Map();
    this.checked = -Infinity;
    this.verified = null;
    this.recoveryResult = null;
    this.manual = { autoSwitch: true, sites: [], approvedDiscoveryApis: [] };
    this.manualText = null;
    this.manualError = '';
    if (fs.existsSync(this.path)) {
      this.state = readJson(this.path, 1024 * 1024);
      if (!validState(this.state)) throw new ValueError('invalid persisted route state');
    } else {
      this.state = { active: fresh(OPEN, []), previous: null, last_search: 0 };
      this.save(this.state);
    }
    this.reloadManual(true);
  }

  save(state) {
    atomicJson(this.path, state);
    this.state = state;
  }

  reloadManual(initial = false) {
    try {
      const doc = fs.existsSync(this.sourcesPath) ? readJson(this.sourcesPath, 256 * 1024) : { sites: [] };
      const parsed = manualSettings(doc);
      const text = JSON.stringify(parsed);
      if (text !== this.manualText) {
        if (JSON.stringify(this.manual.approvedDiscoveryApis) !== JSON.stringify(parsed.approvedDiscoveryApis)) this.checked = -Infinity;
        this.manual = parsed;
        this.manualText = text;
      }
      this.manualError = '';
    } catch (error) {
      if (initial) throw new ValueError('cannot load sources.json: ' + error.message);
      if (this.manualError !== error.message) this.log('sources.json 无效，继续使用上次有效配置');
      this.manualError = error.message;
    }
  }

  get autoSwitch() {
    return !this.disabled && this.manual.autoSwitch && this.manual.approvedDiscoveryApis.some(api => !this.isBlocked(api));
  }

  isBlocked(api) {
    return (this.state.blocked_apis || []).includes(api);
  }

  autoAllowed(value) {
    try {
      const api = catalogueEndpoint(value);
      return !this.isBlocked(api) && this.manual.approvedDiscoveryApis.includes(api);
    } catch { return false; }
  }

  autoSites(route) {
    return (route?.sites ?? []).filter(site => this.autoAllowed(site.api) && !direct.restrictedLabel(site.name));
  }

  manualSites() {
    return this.manual.sites.filter(site => !this.isBlocked(catalogueEndpoint(site.api)) && !direct.restrictedLabel(site.name));
  }

  blockApi(value) {
    const api = catalogueEndpoint(value);
    if (this.isBlocked(api)) return;
    const next = { ...this.state, blocked_apis: [...(this.state.blocked_apis || []), api] };
    try { this.save(next); } catch {
      this.state = next;
      this.log('片源停用状态暂时无法写入磁盘');
    }
    this.verified = null;
    this.checked = -Infinity;
    this.log('片源包含禁止内容，已停用');
    this.schedule(true);
  }

  currentRoute() {
    const auto = this.autoSites(this.state.active);
    if (!this.manual.sites.length && auto.length === this.state.active.sites.length) return this.state.active.route;
    return sha256hex(JSON.stringify([this.state.active.route, this.manualSites(), auto])).slice(0, 32);
  }

  schedule(failure = false, manual = false) {
    if (!this.autoSwitch) return;
    if (this.busy) {
      this.pending ||= failure;
      this.manualPending ||= manual;
      return;
    }
    const now = this.now();
    if (!failure && now - this.checked < CHECK_INTERVAL) return;
    this.checked = now;
    this.busy = Promise.resolve().then(() => this.recover(failure, manual))
      .catch(error => {
        this.recoveryResult = { status: 'unavailable', route: this.currentRoute() };
        this.log('换源未发布结果 (' + error.constructor.name + ')');
      })
      .finally(() => {
        this.busy = null;
        const pending = this.pending, force = this.manualPending;
        this.pending = false;
        this.manualPending = false;
        if (pending) this.schedule(true, force);
      });
  }

  report(route, kind, event) {
    this.reloadManual();
    const key = [route, kind, event].join('/');
    const now = this.now();
    if (now - (this.events.get(key) ?? -Infinity) >= COOLDOWN) {
      this.events.delete(key);
      this.events.set(key, now);
      if (route === this.currentRoute()) this.verified = null;
      if (this.events.size > 512) this.events.delete(this.events.keys().next().value);
    } else if (this.verified?.route === this.state.active.route
        && now - this.verified.at < HEALTH_TTL) return true;
    if (!this.busy) this.schedule(true);
    return true;
  }

  async openHealthy() {
    for (const url of open.DIRECT_URLS) {
      if (await this.deps.playable(url, this.deps.get)) return true;
    }
    return false;
  }

  async routeHealthy(route) {
    const sites = this.autoSites(route);
    if (!sites.length) return false;
    if (this.verified?.route === route.route && this.now() - this.verified.at < HEALTH_TTL) return true;
    let healthy = false;
    for (const site of sites) {
      let available = false;
      try { available = (await this.deps.probe(site.api, this.deps.get, this.probePolicy())).sites.length > 0; }
      catch { /* Check another saved site before searching. */ }
      if (!available) continue;
      healthy = true;
      if (site !== route.sites[0] && this.state.active.route === route.route) {
        this.publish(route, fresh(route.source, [site, ...sites.filter(s => s !== site)]));
      }
      break;
    }
    if (healthy && this.state.active.route === route.route) {
      this.verified = { route: route.route, at: this.now() };
    }
    return healthy;
  }

  probePolicy(documents = new Set()) {
    return {
      allowApi: url => this.autoAllowed(url),
      allowDocument: url => this.autoAllowed(url) || documents.has(url),
      onRestricted: url => this.blockApi(url),
    };
  }

  async recover(failure, manual = false) {
    if (!this.autoSwitch) return;
    const current = this.state.active;
    if (manual) this.verified = null;
    // The built-in films stay available while recovery looks for a catalogue.
    if (current.source !== OPEN && await this.routeHealthy(current)) {
      this.recoveryResult = { status: 'ready', route: this.currentRoute() };
      return;
    }
    this.reloadManual();
    if (!this.autoSwitch) return;

    const previous = this.state.previous;
    if (previous && previous.source !== OPEN
        && this.autoSites(previous).some(site => !current.sites.some(s => s.api === site.api))) {
      if (await this.routeHealthy(previous)
          && this.publish(current, fresh(previous.source, previous.sites))) return;
    }

    const now = this.now();
    if (!manual && this.state.last_search_route === current.route
        && now - this.state.last_search < COOLDOWN) {
      this.recoveryResult = { status: 'unavailable', route: this.currentRoute() };
      return;
    }
    this.save({ ...this.state, last_search: now, last_search_route: current.route });
    if (current.source === OPEN) this.log('当前使用开放电影备用片库，开始查找点播片源');
    const discovered = await this.deps.discover();
    const documents = new Set(discovered.filter(url => discovery.publicMetadata(url)));
    const policy = this.probePolicy(documents);
    const urls = await this.deps.rank(discovered.filter(policy.allowDocument));
    this.log('检测公开候选配置 ' + urls.length + ' 个');
    const previousApis = new Set(current.sites.map(s => s.api));
    for (const url of urls.slice(0, 8)) {
      this.reloadManual();
      if (!this.autoSwitch) return;
      let result;
      try { result = await this.deps.probe(url, this.deps.get, { ...policy, requireSearch: true }); }
      catch { continue; }
      const sites = result.sites.filter(s => !previousApis.has(s.api));
      if (sites.length && this.publish(current, fresh(url, sites))) {
        for (const site of sites) {
          try { await this.deps.remember(site.api); } catch { /* Cache is optional. */ }
        }
        return;
      }
    }
    if (current.source !== OPEN && await this.openHealthy()) {
      this.publish(current, fresh(OPEN, []));
    } else {
      this.recoveryResult = { status: 'unavailable', route: this.currentRoute() };
      this.log('没有通过播放验证的新源，继续使用当前配置');
    }
  }

  publish(old, next) {
    this.reloadManual();
    if (!this.autoSwitch || this.state.active.route !== old.route) return false;
    if (next.source !== OPEN) {
      next = { ...next, sites: this.autoSites(next) };
      if (!next.sites.length) return false;
    }
    this.save({ ...this.state, active: next, previous: old });
    this.events.clear();
    this.verified = { route: next.route, at: this.now() };
    this.recoveryResult = { status: 'ready', route: this.currentRoute() };
    this.log('已发布验证后的配置 ' + next.route.slice(0, 8));
    return true;
  }

  config(base) {
    this.reloadManual();
    this.schedule();
    return this.renderConfig(base);
  }

  recovery(base) {
    this.reloadManual();
    if (!this.autoSwitch) return { status: 'disabled', retryAfter: 0 };
    if (this.busy) return { status: 'pending', retryAfter: 2 };
    if (this.recoveryResult?.status === 'ready' && this.recoveryResult.route === this.currentRoute()) {
      return { status: 'ready', retryAfter: 0, config: this.renderConfig(base) };
    }
    return { status: 'unavailable', retryAfter: 0 };
  }

  renderConfig(base) {
    const apis = new Set();
    const sites = [...this.manualSites(), ...this.autoSites(this.state.active)].filter(s => {
      if (apis.has(s.api)) return false;
      apis.add(s.api);
      return true;
    }).map(s => ({ ...s, api: base + '/mytv/vod/' + s.key }));
    sites.push({ type: 1, key: OPEN, name: '开放电影 · 直连', api: base + '/mytv/open/vod' });
    return { mytvRouteId: this.currentRoute(), sites, parses: [], flags: [] };
  }

  site(key) {
    this.reloadManual();
    const manual = this.manualSites().find(s => s.key === key);
    if (manual) return [manual.api, this.currentRoute()];
    for (const active of [this.state.active, this.state.previous]) {
      const site = this.autoSites(active).find(s => s.key === key);
      if (site) return [site.api, active === this.state.active ? this.currentRoute() : active.route];
    }
    return null;
  }
}

function reply(res, status, obj) {
  const data = Buffer.from(JSON.stringify(obj));
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
    'Content-Length': data.length });
  res.end(data);
}

async function body(req) {
  const size = Number(req.headers['content-length']);
  if (!Number.isSafeInteger(size) || size <= 0 || size > 1024 || req.headers['transfer-encoding']) {
    return [413, null];
  }
  let count = 0;
  const chunks = [];
  for await (const chunk of req) {
    count += chunk.length;
    if (count > size) return [413, null];
    chunks.push(chunk);
  }
  if (count !== size) return [400, null];
  try { return [200, JSON.parse(Buffer.concat(chunks).toString('utf8'))]; }
  catch { return [400, null]; }
}

function createServer(router, base, deps = {}) {
  const catalog = deps.catalog || direct.catalog;
  const get = deps.get || network.get;
  const server = http.createServer({ maxHeaderSize: 16384 }, async (req, res) => {
    try {
      if (req.url.length > 6500) return reply(res, 414, {});
      const u = new URL(req.url, 'http://localhost');
      if (req.method === 'GET') {
        if (u.pathname === '/mytv/recovery') {
          const fields = [...u.searchParams];
          if (fields.length !== 1 || fields[0][0] !== 'route' || !routeId.test(fields[0][1])) {
            return reply(res, 400, {});
          }
          return reply(res, 200, router.recovery(base));
        }
        if (u.pathname === '/health') return reply(res, 200, { status: 'ok' });
        if (u.pathname === '/mytv/config.json') return reply(res, 200, router.config(base));
        let params;
        try { params = Object.fromEntries(parseQsl(u.search.slice(1), 12)); }
        catch { return reply(res, 400, {}); }
        if (u.pathname === '/mytv/open/vod') return reply(res, 200, open.catalog(params));
        const key = /^\/mytv\/vod\/(vod_[a-f0-9]{16})$/.exec(u.pathname)?.[1];
        if (!key) return reply(res, 404, {});
        const site = router.site(key);
        if (!site) return reply(res, 404, {});
        const [api, route] = site;
        let data;
        try { data = await catalog(api, params, get, { sameEndpoint: true }); }
        catch (error) {
          if (error instanceof direct.RestrictedCatalogError) {
            router.blockApi(api);
            return reply(res, 404, {});
          }
          if (error instanceof direct.CatalogQueryError) return reply(res, 400, { error: 'invalid catalogue query' });
          if (!Object.keys(params).length || params.ids) router.report(route, 'catalog', sha256hex(key));
          return reply(res, 502, { error: 'upstream unavailable' });
        }
        if (!router.site(key)) return reply(res, 404, {});
        if (params.ids && !data.list?.length) router.report(route, 'playback', sha256hex(key + '/' + params.ids));
        return reply(res, 200, data);
      }
      if (req.method !== 'POST') return reply(res, 405, {});
      if (req.url !== '/mytv/failure') return reply(res, 404, {});
      if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') return reply(res, 415, {});
      const [status, msg] = await body(req);
      if (status !== 200) return reply(res, status, {});
      if (!msg || Array.isArray(msg) || typeof msg !== 'object'
          || Object.keys(msg).sort().join(',') !== 'event,kind,route'
          || !['catalog', 'playback'].includes(msg.kind)
          || typeof msg.route !== 'string' || !routeId.test(msg.route)
          || typeof msg.event !== 'string' || !/^[a-f0-9]{64}$/.test(msg.event)) return reply(res, 400, {});
      router.report(msg.route, msg.kind, msg.event);
      const result = router.recovery(base);
      reply(res, result.status === 'pending' ? 202 : 200, result);
    } catch {
      if (!res.headersSent && !res.destroyed) reply(res, 500, { error: 'request failed' });
      else res.destroy();
    }
  });
  server.requestTimeout = 15000;
  server.headersTimeout = 10000;
  server.keepAliveTimeout = 5000;
  return server;
}

module.exports = { Router, createServer, atomicJson, readJson, manualSettings, fresh, defaultState, defaultSources };
