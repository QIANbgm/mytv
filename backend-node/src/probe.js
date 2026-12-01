'use strict';
// Verify a declarative catalogue with the same requests and filtering as the Android client.
const { performance } = require('node:perf_hooks');
const network = require('./network');
const direct = require('./direct_catalog');
const { jsonWithComments } = require('./config-format');
const {
  ValueError, decodeUtf8, parseJsonBytes, isObject, isPrintable, cpSlice, collapse, sha256hex,
} = require('./util');

const MAX_REQUESTS = 24;
const MAX_SECONDS = 45;
const PLAYLIST_LIMIT = 128 * 1024;
const SAMPLE_LIMIT = 8192;

class ProbeError extends ValueError {}
class BudgetExceeded extends ProbeError {}

class Probe {
  constructor(get, { maxRequests = MAX_REQUESTS, maxSeconds = MAX_SECONDS } = {}) {
    this.get = get;
    this.remaining = maxRequests;
    this.deadline = performance.now() + maxSeconds * 1000;
  }

  async fetch(url, limit, sample = false) {
    if (this.remaining <= 0 || performance.now() >= this.deadline) {
      throw new BudgetExceeded('候选验证预算已用完');
    }
    this.remaining--;
    const options = sample ? { headers: { Range: `bytes=0-${limit - 1}` } } : {};
    let body, final;
    try {
      [body, final] = await this.get(await network.publicUrl(url), limit, options);
      final = await network.publicUrl(final);
    } catch (error) {
      if (error instanceof ValueError || error.code) throw new ProbeError('请求失败');
      throw error;
    }
    if (performance.now() >= this.deadline) throw new BudgetExceeded('候选验证超时');
    if (!Buffer.isBuffer(body) || body.length > limit) throw new ProbeError('响应超过大小限制或格式不匹配');
    return [body, final];
  }

  async json(url, config = false) {
    const [body, final] = await this.fetch(url, direct.JSON_LIMIT);
    let obj;
    try { obj = parseJsonBytes(body); } catch (error) {
      if (!config) throw new ProbeError('响应不是 JSON');
      obj = configJson(body);
    }
    if (!isObject(obj)) throw new ProbeError('响应不是 JSON 对象');
    return [obj, final];
  }
}

function configJson(body) {
  let obj;
  try { obj = jsonWithComments(body); } catch { throw new ProbeError('无效 JSON 配置'); }
  if (!isObject(obj) || !['sites', 'urls'].some((key) => Array.isArray(obj[key]))) {
    throw new ProbeError('非配置响应必须为标准 JSON');
  }
  return Object.fromEntries(['sites', 'urls'].filter((key) => key in obj).map((key) => [key, obj[key]]));
}

function entries(obj, field) {
  return Array.isArray(obj[field]) ? obj[field].slice(0, 80).filter(isObject) : [];
}

async function publicRef(base, ref) {
  if (typeof ref !== 'string' || !ref || ref.length > 4096 || /[\\\r\n\t]/.test(ref)) {
    throw new ProbeError('无效地址');
  }
  try {
    return await network.publicUrl(base ? new URL(ref.trim(), base).href : new URL(ref.trim()).href);
  } catch (error) {
    if (error instanceof ValueError || error instanceof TypeError) throw new ProbeError('地址不是公开 HTTP(S)');
    throw error;
  }
}

function label(value, fallback = '') {
  if (typeof value !== 'string') return fallback;
  const name = cpSlice(collapse(value), 64);
  return name && isPrintable(name) && !/[<>]/.test(name) ? name : fallback;
}

function hasMp4Media(data, segment = false) {
  const headers = segment ? ['ftyp', 'styp', 'sidx', 'moof'] : ['ftyp'];
  if (!headers.includes(data.toString('ascii', 4, 8))) return false;
  let pos = 0;
  while (pos + 8 <= data.length) {
    let size = data.readUInt32BE(pos);
    const kind = data.toString('ascii', pos + 4, pos + 8);
    let header = 8;
    if (size === 1) {
      if (pos + 16 > data.length) return false;
      const big = data.readBigUInt64BE(pos + 8);
      if (big > BigInt(Number.MAX_SAFE_INTEGER)) return false;
      size = Number(big);
      header = 16;
      if (size < header) return false;
    }
    if (size === 0) size = data.length - pos;
    if (size < header) return false;
    if (kind === 'mdat') return Math.min(size, data.length - pos) >= header + 16;
    pos += size;
  }
  return false;
}

function isTs(data) {
  return data.length >= 3 * 188 && [0, 188, 376].every((i) => data[i] === 0x47 && (data[i + 3] & 0x30));
}

async function verifyMedia(probe, start) {
  let url = start;
  const path = new URL(url).pathname;
  if (path.endsWith('.mp4')) {
    const [data] = await probe.fetch(url, SAMPLE_LIMIT, true);
    return hasMp4Media(data);
  }
  if (!path.endsWith('.m3u8')) return false;
  for (let depth = 0; depth < 2; depth++) {
    const [data, base] = await probe.fetch(url, PLAYLIST_LIMIT);
    let lines;
    try { lines = decodeUtf8(data).split(/\r?\n/).map((s) => s.trim()).filter(Boolean); } catch { return false; }
    if (lines[0] !== '#EXTM3U') return false;
    if (lines.some((line) => /^#EXT-X-(?:KEY|SESSION-KEY|BYTERANGE):/.test(line))) return false;
    let nextRef, variant;
    for (let i = 1; i < lines.length; i++) {
      if (lines[i].startsWith('#EXT-X-STREAM-INF:') || /^#EXTINF:\d+(?:\.\d+)?(?:,|$)/.test(lines[i])) {
        nextRef = lines.slice(i + 1).find((line) => !line.startsWith('#'));
        variant = lines[i].startsWith('#EXT-X-STREAM-INF:');
        break;
      }
    }
    if (!nextRef) return false;
    url = await publicRef(base, nextRef);
    if (variant && depth === 0) continue;
    if (variant) return false;
    const [sample] = await probe.fetch(url, SAMPLE_LIMIT, true);
    return isTs(sample) || hasMp4Media(sample, true);
  }
  return false;
}

function* episodes(item) {
  if (typeof item.vod_play_from !== 'string' || typeof item.vod_play_url !== 'string') return;
  const flags = item.vod_play_from.split('$$$');
  const routes = item.vod_play_url.split('$$$');
  for (let i = 0; i < Math.min(flags.length, routes.length); i++) {
    if (!flags[i].trim()) continue;
    for (const episode of routes[i].split('#')) {
      const sep = episode.indexOf('$');
      const uri = sep < 0 ? episode : episode.slice(sep + 1);
      if (/^https?:\/\//.test(uri) && uri.length <= 4096 && /\.(?:mp4|m3u8)$/.test(uri.split('?')[0])) yield uri;
    }
  }
}

function categories(home) {
  const ranked = new Map();
  for (const row of entries(home, 'class')) {
    const key = direct.cmsId(row.type_id ?? row.id);
    if (key && label(row.type_name ?? row.name)) {
      ranked.set(key, [0, '0', undefined, null, ''].includes(row.type_pid) ? 2 : 1);
    }
  }
  for (const row of entries(home, 'list')) {
    const key = direct.cmsId(row.type_id);
    if (ranked.has(key)) ranked.set(key, 0);
  }
  return [...ranked].sort((a, b) => a[1] - b[1]).slice(0, 3).map(([key]) => key);
}

async function site(probe, start, name, suppliedHome, options) {
  const api = direct.withQuery(start);
  if (options?.allowApi && !options.allowApi(api)) throw new ProbeError('catalogue API is not approved');
  const [home, final] = suppliedHome ? [suppliedHome, api] : await probe.json(api);
  if (options?.allowApi && direct.withQuery(final) !== api) throw new ProbeError('catalogue endpoint changed');
  direct.assertCatalogueAllowed(home);
  if (!['1', '200'].includes(String(home.code ?? '1'))) throw new ProbeError('分类请求未成功');
  const getPage = async (url, limit) => [...await probe.fetch(url, limit), 'application/json'];
  for (const category of categories(home)) {
    let listing;
    try {
      listing = await direct.catalog(api, { ac: 'detail', t: category, pg: '1' }, getPage, { sameEndpoint: Boolean(options?.allowApi) });
      if (options?.requireSearch && listing.list.length) {
        const sample = listing.list[0];
        const term = cpSlice(sample.vod_name, 120);
        const results = await direct.catalog(api, { ac: 'detail', wd: term }, getPage, { sameEndpoint: Boolean(options?.allowApi) });
        if (!results.list.some(row => row.vod_id === sample.vod_id)) continue;
      }
    } catch (error) {
      if (error instanceof BudgetExceeded || error instanceof direct.RestrictedCatalogError) throw error;
      if (error instanceof ValueError) continue;
      throw error;
    }
    for (const row of listing.list.slice(0, 2)) {
      let detail;
      try { detail = await direct.catalog(api, { ac: 'detail', ids: row.vod_id }, getPage, { sameEndpoint: Boolean(options?.allowApi) }); } catch (error) {
        if (error instanceof BudgetExceeded || error instanceof direct.RestrictedCatalogError) throw error;
        if (error instanceof ValueError) continue;
        throw error;
      }
      for (const item of detail.list) {
        for (const media of [...episodes(item)].slice(0, 2)) {
          try {
            if (await verifyMedia(probe, media)) return {
              key: 'vod_' + sha256hex(api).slice(0, 16), name: label(name, new URL(api).hostname), type: 1, api,
            };
          } catch (error) {
            if (error instanceof BudgetExceeded) throw error;
            if (!(error instanceof ProbeError)) throw error;
          }
        }
      }
    }
  }
  throw new ProbeError('影片列表、详情或媒体抽验未通过');
}

async function probeCandidate(url, get, options) {
  const probe = new Probe(get, options);
  const sites = new Map();
  const tested = new Set();
  const visited = new Set();
  const queue = [[await publicRef('', url), '', 0]];
  try {
    while (queue.length && visited.size < 4 && sites.size < 3) {
      const [candidate, name, depth] = queue.shift();
      if (visited.has(candidate)) continue;
      visited.add(candidate);
      if (options?.allowDocument && !options.allowDocument(candidate)) continue;
      let obj, base;
      try { [obj, base] = await probe.json(candidate, true); } catch (error) {
        if (error instanceof BudgetExceeded) throw error;
        if (error instanceof ProbeError) continue;
        throw error;
      }
      if (options?.allowDocument && !options.allowDocument(base)) continue;
      if (options?.allowApi?.(candidate) && direct.withQuery(base) !== direct.withQuery(candidate)) continue;
      if (direct.restrictedConfig(obj)) continue;
      const declared = entries(obj, 'sites').filter((row) => row.type === 1 || row.type === '1')
        .map((row) => [row.api, row.name, null]);
      if ('class' in obj) declared.push([base, name, base === direct.withQuery(base) ? obj : null]);
      for (const [ref, title, home] of declared.slice(0, 10)) {
        if (direct.restrictedLabel(title)) continue;
        let api;
        try {
          api = direct.withQuery(await publicRef(base, ref));
          if (tested.has(api)) continue;
          tested.add(api);
          const verified = await site(probe, api, title, home, options);
          sites.set(verified.key, verified);
          if (sites.size === 3) break;
        } catch (error) {
          if (error instanceof BudgetExceeded) throw error;
          if (error instanceof direct.RestrictedCatalogError) options?.onRestricted?.(api);
          else if (!(error instanceof ProbeError)) throw error;
        }
      }
      if (depth < 2) {
        for (const row of entries(obj, 'urls').slice(0, 4)) {
          try { queue.push([await publicRef(base, row.url), row.name, depth + 1]); } catch (error) {
            if (!(error instanceof ProbeError)) throw error;
          }
        }
      }
    }
  } catch (error) {
    if (!(error instanceof BudgetExceeded) || !sites.size) throw error;
  }
  if (!sites.size) throw new ProbeError('没有通过分类、详情和媒体抽验的公开点播源');
  return { sites: [...sites.values()] };
}

async function mediaPlayable(url, get) {
  try { return await verifyMedia(new Probe(get), await publicRef('', url)); } catch (error) {
    if (error instanceof ProbeError) return false;
    throw error;
  }
}

module.exports = {
  probeCandidate, mediaPlayable, ProbeError, Probe, configJson, episodes,
  MAX_REQUESTS, MAX_SECONDS, PLAYLIST_LIMIT, SAMPLE_LIMIT,
};
