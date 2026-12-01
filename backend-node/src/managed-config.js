'use strict';
const fs = require('node:fs');
const crypto = require('node:crypto');
const network = require('./network');
const { atomicJson, readJson } = require('./storage');
const { jsonWithComments } = require('./config-format');
const { assertCatalogueAllowed, restrictedConfig, restrictedEntry, withQuery } = require('./direct_catalog');
const { ValueError, isObject, parseJsonBytes, sha256hex } = require('./util');

const MAX_INPUT = 1024 * 1024;
const MAX_STATE = 2 * MAX_INPUT;

class ConfigError extends ValueError {}
class RestrictedConfigError extends ConfigError {}

const LINE_LIMIT = 512 * 1024;
const LINE_WORKERS = 8;

function configUrl(value, base) {
  if (typeof value !== 'string' || !value.trim() || value.length > 4096 || /[\x00-\x20\\]/.test(value.trim())) {
    throw new ConfigError('请输入完整的 HTTP 或 HTTPS 配置地址。');
  }
  let parsed;
  try { parsed = new URL(value.trim(), base); } catch { throw new ConfigError('配置地址格式不正确。'); }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.hash) {
    throw new ConfigError('配置地址必须是公开的 HTTP 或 HTTPS 链接。');
  }
  return parsed.href;
}

function unwrapConfig(body) {
  if (body[0] !== 0xff || body[1] !== 0xd8) return body;
  const end = body.lastIndexOf(Buffer.from([0xff, 0xd9]));
  if (end < 0) throw new ConfigError('图片配置缺少数据。');
  const tail = body.subarray(end + 2).toString('latin1').trim();
  const match = /^[A-Za-z0-9_-]{1,64}\*\*([A-Za-z0-9+/\r\n]+={0,2})$/.exec(tail);
  if (!match) throw new ConfigError('图片中未找到支持的配置数据。');
  return Buffer.from(match[1], 'base64');
}

function parseConfig(body) {
  const bytes = unwrapConfig(body);
  try { return parseJsonBytes(bytes); } catch {
    try { return jsonWithComments(bytes); } catch { throw new ConfigError('地址没有返回可读取的影视仓配置。'); }
  }
}

const URL_FIELDS = new Set(['api', 'url', 'ext', 'spider', 'jar', 'logo', 'wallpaper', 'playerUrl', 'click', 'epg']);

function absoluteReferences(value, base, key = '', depth = 0) {
  if (depth > 64) throw new ConfigError('配置层级过深。');
  if (Array.isArray(value)) return value.map(item => absoluteReferences(item, base, key, depth + 1));
  if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, absoluteReferences(item, base, name, depth + 1)]));
  if (typeof value !== 'string') return value;
  const explicitPath = /^(?:\.{1,2}\/|\/)/.test(value);
  const relativeFile = URL_FIELDS.has(key) && /^(?![a-z][a-z0-9+.-]*:)[\w\p{L}][^\s<>]*\.(?:json|txt|js|jar|m3u8?|xml|jpe?g|png|webp)(?:[?;#]|$)/iu.test(value);
  if (!explicitPath && !relativeFile) return value;
  try { return new URL(value, base).href; } catch { return value; }
}

function localConfigApi(base) {
  return base + '/mytv/selected/vod';
}

function readSelection(file) {
  const selection = readJson(file, MAX_STATE);
  if (selection !== null && (!isObject(selection?.config) || !Array.isArray(selection.config.sites)
      || typeof selection.url !== 'string' || typeof selection.resolvedUrl !== 'string')) {
    throw new ValueError('已保存的客户端配置无效');
  }
  return selection;
}

async function loadConfig(url, base, get) {
  let next = url;
  const seen = new Set();
  for (let depth = 0; depth < 3; depth++) {
    const sameServer = new URL(next).origin === base;
    const route = new URL(next).pathname;
    if (seen.has(next) || (sameServer && (['/mytv/config.json', '/mytv/selected/vod'].includes(route)
        || route.startsWith('/mytv/preview/')))) {
      throw new ConfigError('配置不能循环引用 MyTV 当前接口。');
    }
    seen.add(next);
    let bytes, final;
    try { [bytes, final] = await get(next, MAX_INPUT, { headers: { 'User-Agent': 'okhttp/3.12.13' } }); }
    catch { throw new ConfigError('服务器无法读取这个地址，原配置已保留。'); }
    const document = parseConfig(bytes);
    if (!isObject(document)) throw new ConfigError('返回内容不是配置对象。');
    if (restrictedConfig(document)) throw new RestrictedConfigError('配置中识别到成人内容标记，未保存。');
    if (Array.isArray(document.sites) && document.sites.length) {
      const sites = document.sites.filter(site => isObject(site) && typeof site.api === 'string' && site.api.trim()
        && typeof site.key === 'string' && site.key.trim() && /^[0-4]$/.test(String(site.type)));
      if (!sites.length) {
        throw new ConfigError('配置的 sites 中没有可识别的线路。');
      }
      const config = absoluteReferences({ ...document, sites }, final);
      return { resolvedUrl: final, config };
    }
    if (Array.isArray(document.class) && document.class.length) {
      try { assertCatalogueAllowed(document); } catch { throw new RestrictedConfigError('片库中识别到成人内容标记，未保存。'); }
      return { resolvedUrl: final, cmsApi: final, config: { sites: [
        { key: 'selected_cms', name: '已配置片库', type: 1, api: localConfigApi(base) },
      ], flags: [], parses: [] } };
    }
    if (Array.isArray(document.urls) && document.urls.length) {
      next = configUrl(listEntries(document)[0] ?? '', final);
      continue;
    }
    throw new ConfigError('地址没有返回有效线路。');
  }
  throw new ConfigError('多仓配置层级过深，请填入其中一条单仓地址。');
}

// Addresses listed by a multi-repo document, skipping blank separator rows.
function listEntries(document) {
  return (Array.isArray(document?.urls) ? document.urls : [])
    .map(entry => typeof entry === 'string' ? entry : entry?.url ?? entry?.api)
    .filter(value => typeof value === 'string' && value.trim());
}

// Category and title names from a type 0 XML catalogue.
function xmlCatalogue(text) {
  const plain = value => value.replace(/<!\[CDATA\[|\]\]>/g, '');
  return {
    class: [...text.matchAll(/<ty\b[^>]*>([^<]*(?:<!\[CDATA\[[^\]]*\]\]>)?[^<]*)<\/ty>/gi)].map(m => ({ type_name: plain(m[1]) })),
    list: [...text.matchAll(/<(name|type)>([^<]*(?:<!\[CDATA\[[^\]]*\]\]>)?[^<]*)<\/\1>/gi)]
      .map(m => m[1].toLowerCase() === 'name' ? { vod_name: plain(m[2]) } : { type_name: plain(m[2]) }),
  };
}

// Read one CMS line's home page. Returns clean, adult (with the matched label) or unchecked.
async function checkLine(site, get) {
  let body;
  try { [body] = await get(withQuery(site.api.trim(), { ac: 'list' }), LINE_LIMIT); } catch { return { state: 'unchecked' }; }
  if (!Buffer.isBuffer(body)) return { state: 'unchecked' };
  let doc;
  try { doc = parseJsonBytes(body); } catch {
    const text = body.toString('utf8');
    doc = /<ty\b/i.test(text) ? xmlCatalogue(text) : null;
  }
  if (!isObject(doc)) return { state: 'unchecked' };
  const hit = restrictedEntry(doc);
  if (hit) return { state: 'adult', hit };
  const listed = (Array.isArray(doc.class) && doc.class.length) || (Array.isArray(doc.list) && doc.list.length);
  return { state: listed ? 'clean' : 'unchecked' };
}

function withDeadline(promise, milliseconds, fallback) {
  let timer;
  return Promise.race([promise, new Promise(resolve => { timer = setTimeout(resolve, Math.max(0, milliseconds), fallback); })])
    .finally(() => clearTimeout(timer));
}

// Request every HTTP type 0/1 line and stop at the first adult category. Plugin lines only
// produce their categories inside the App, so they are reported as plugin and not read.
async function inspectSites(sites, get, { maxLines = 60, timeout = 25000 } = {}) {
  const checks = Object.create(null);
  const targets = [];
  for (const site of sites) {
    if (![0, 1].includes(Number(site.type)) || !/^https?:\/\//i.test(site.api.trim())) checks[site.key] = 'plugin';
    else if (targets.length < maxLines) targets.push(site);
    else checks[site.key] = 'unchecked';
  }
  const end = Date.now() + timeout;
  let next = 0;
  let found = null;
  const worker = async () => {
    while (next < targets.length && !found && Date.now() < end) {
      const site = targets[next++];
      const result = await withDeadline(checkLine(site, get), end - Date.now(), { state: 'unchecked' });
      checks[site.key] = result.state;
      if (result.state === 'adult' && !found) found = { name: String(site.name || site.key), hit: String(result.hit) };
    }
  };
  await Promise.all(Array.from({ length: Math.min(LINE_WORKERS, targets.length) }, worker));
  if (found) {
    const clip = value => value.length > 24 ? value.slice(0, 24) + '…' : value;
    throw new RestrictedConfigError('线路「' + clip(found.name) + '」含成人内容「' + clip(found.hit) + '」，整份配置未保存。');
  }
  for (const site of targets) checks[site.key] ??= 'unchecked';
  return checks;
}

// Load a config address and inspect its lines. Rejects with ConfigError, or
// RestrictedConfigError when any part carries an adult label.
async function inspectConfig(url, base, get, limits) {
  const loaded = await loadConfig(url, base, get);
  const checks = loaded.cmsApi
    ? Object.assign(Object.create(null), { [loaded.config.sites[0].key]: 'clean' })
    : await inspectSites(loaded.config.sites, get, limits);
  return { loaded, checks };
}

class ConfigStore {
  constructor(file, base, get = network.get) {
    this.file = file;
    this.base = base;
    this.get = get;
    this.saving = false;
    this.selected = fs.existsSync(file) ? readSelection(file) : null;
    this.previewFile = file + '.preview.json';
    this.preview = fs.existsSync(this.previewFile) ? readJson(this.previewFile, MAX_STATE + 4096) : null;
    if (this.preview && (!/^[a-f0-9]{48}$/.test(this.preview.token)
        || typeof this.preview.createdAt !== 'string'
        || (this.preview.selection !== null && (!isObject(this.preview.selection?.config)
          || !Array.isArray(this.preview.selection.config.sites))))) {
      throw new ValueError('预览配置无效');
    }
  }

  details() {
    const current = this.selected;
    return { url: current?.url ?? '', resolvedUrl: current?.resolvedUrl ?? '',
      savedAt: current?.savedAt ?? null, siteCount: current?.config.sites.length ?? 0 };
  }

  render(current, cmsApi = localConfigApi(this.base)) {
    if (!current) {
      return { mytvRouteId: sha256hex('mytv fallback\n' + this.base).slice(0, 32),
        sites: [{ type: 1, key: 'open_films', name: '开放电影 · 直连', api: this.base + '/mytv/open/vod' }],
        parses: [], flags: [] };
    }
    const sites = current.cmsApi ? [{ ...current.config.sites[0], api: cmsApi }] : current.config.sites;
    return { ...current.config, sites, mytvConfigUrl: current.url, mytvRouteId: current.revision };
  }

  clientConfig() { return this.render(this.selected); }

  previewDetails() {
    if (!this.preview) return null;
    const { token, selection, createdAt } = this.preview;
    const config = this.render(selection);
    return {
      token, url: selection?.url ?? '', resolvedUrl: selection?.resolvedUrl ?? '', createdAt,
      previewUrl: this.base + '/mytv/preview/' + token + '/config.json',
      published: config.mytvRouteId === this.clientConfig().mytvRouteId,
      sites: config.sites.map(site => ({ name: site.name || site.key, type: Number(site.type),
        check: !selection ? 'clean'
          : isObject(selection.checks) && Object.hasOwn(selection.checks, site.key) ? selection.checks[site.key] : 'unchecked' })),
    };
  }

  previewConfig(token) {
    if (!this.preview || this.preview.token !== token) return null;
    return this.render(this.preview.selection, this.base + '/mytv/preview/' + token + '/vod');
  }

  async buildSelection(value) {
    if (typeof value !== 'string') throw new ConfigError('请输入配置地址。');
    if (!value.trim()) return null;
    const url = configUrl(value);
    const { loaded, checks } = await inspectConfig(url, this.base, this.get);
    const next = { ...loaded, url, revision: sha256hex(JSON.stringify([url, loaded])).slice(0, 32), savedAt: new Date().toISOString(), checks };
    if (Buffer.byteLength(JSON.stringify(next)) > MAX_STATE) throw new ConfigError('配置内容过大。');
    return next;
  }

  async prepare(value) {
    if (this.saving) throw new ConfigError('正在处理另一项修改，请稍后重试。');
    this.saving = true;
    try {
      const selection = await this.buildSelection(value);
      const next = { selection, token: crypto.randomBytes(24).toString('hex'), createdAt: new Date().toISOString() };
      atomicJson(this.previewFile, next);
      this.preview = next;
      return this.previewDetails();
    } finally { this.saving = false; }
  }

  publish(token) {
    if (this.saving) throw new ConfigError('正在处理另一项修改，请稍后重试。');
    if (!this.preview || this.preview.token !== token) throw new ConfigError('这份预览已失效，请重新读取配置。');
    const next = this.preview.selection ? { ...this.preview.selection, savedAt: new Date().toISOString() } : null;
    atomicJson(this.file, next);
    this.selected = next;
    return this.details();
  }

  discard(token) {
    if (this.saving) throw new ConfigError('正在处理另一项修改，请稍后重试。');
    if (!this.preview || this.preview.token !== token) throw new ConfigError('这份预览已失效。');
    atomicJson(this.previewFile, null);
    this.preview = null;
  }

  async save(value) {
    if (this.saving) throw new ConfigError('正在保存另一项修改，请稍后重试。');
    this.saving = true;
    try {
      const next = await this.buildSelection(value);
      atomicJson(this.file, next);
      this.selected = next;
      return this.details();
    } finally { this.saving = false; }
  }
}

module.exports = { ConfigError, RestrictedConfigError, ConfigStore, parseConfig, configUrl, inspectConfig, listEntries, MAX_INPUT };
