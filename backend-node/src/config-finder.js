'use strict';
// Find public TVBox config addresses in recently maintained GitHub repositories, then load
// each one with the same checks as the maintenance preview. Nothing is published here.
const crypto = require('node:crypto');
const network = require('./network');
const { ConfigError, RestrictedConfigError, configUrl, inspectConfig, listEntries, parseConfig, MAX_INPUT } = require('./managed-config');
const { isObject, parseJsonBytes } = require('./util');

const QUERIES = ['tvbox in:name,description', '影视仓 in:name,description'];
const RECENT_DAYS = 90;
const MAX_REPOS = 12;
const MAX_CANDIDATES = 60;
const MAX_EXPANDED = 10;
const WORKERS = 4;
const JOB_SECONDS = 240;
const MIN_INTERVAL = 60 * 1000;
const README_LIMIT = 512 * 1024;
const SEARCH_TIMEOUT = 20000;
const CONFIG_HEADERS = { 'User-Agent': 'okhttp/3.12.13' };
const API_HEADERS = { Accept: 'application/vnd.github+json', 'User-Agent': 'MyTV-config-finder/1' };
const SKIP_HOSTS = /(?:^|\.)(?:github\.com|shields\.io|star-history\.\w+|example\.(?:com|org|net)|t\.me|telegram\.\w+|lanzou\w*\.com|youtube\.com|bilibili\.com)$/i;

class FinderError extends ConfigError {}

// Config-like addresses in README text, with the surrounding line as a label.
function readmeLinks(text) {
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    for (const match of line.matchAll(/https?:\/\/[^\s<>"'`|()[\]{}，。；、！]+/giu)) {
      let raw = match[0].replace(/[.,;:!?*~]+$/, '');
      // Third-party download mirrors wrap the original address; check the original instead.
      const inner = /^https?:\/\/[^/]+\/(https?:\/\/.+)$/i.exec(raw);
      if (inner) raw = inner[1];
      let url;
      try { url = new URL(configUrl(raw)); } catch { continue; }
      const file = /\.(?:json|txt)$/i.test(url.pathname);
      // Config entry pages are "/tv" paths or bare hosts named for TVBox or written in Chinese;
      // other bare hosts are usually video websites, not configs.
      const entry = ['/tv', '/tv/'].includes(url.pathname) || (url.pathname === '/' && /tvbox|xn--/i.test(url.hostname));
      if ((!file && !entry) || SKIP_HOSTS.test(url.hostname)) continue;
      const label = line.replace(match[0], ' ').replace(/https?:\/\/\S+/g, ' ')
        .replace(/<[^>]*>|&#?\w+;/g, ' ').replace(/[\p{Cf}]/gu, '')
        .replace(/^\s*(?:[-*+>#|]|\d+[.、)]|[（(]\d+[）)])+/u, ' ')
        .replace(/[#>*_`|[\]()（）!:：-]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40);
      out.push({ url: url.href, label });
    }
  }
  return out;
}

// Search answers run to a few hundred KB and GitHub may take several seconds to send them,
// so they get a longer budget than config reads, and one retry.
async function searchJson(get, url) {
  try {
    const [body] = await get(url, MAX_INPUT, { headers: API_HEADERS, timeout: SEARCH_TIMEOUT });
    return parseJsonBytes(body);
  } catch {
    const [body] = await get(url, MAX_INPUT, { headers: API_HEADERS, timeout: SEARCH_TIMEOUT });
    return parseJsonBytes(body);
  }
}

async function searchRepos(get, today = new Date()) {
  const since = new Date(today.getTime() - RECENT_DAYS * 86400000).toISOString().slice(0, 10);
  const repos = new Map();
  let failures = 0;
  let limited = false;
  for (const query of QUERIES) {
    const q = encodeURIComponent(query + ' pushed:>' + since + ' archived:false');
    try {
      const data = await searchJson(get, 'https://api.github.com/search/repositories?q=' + q + '&sort=stars&order=desc&per_page=20');
      for (const item of Array.isArray(data?.items) ? data.items : []) {
        if (typeof item?.full_name === 'string' && /^[\w.-]+\/[\w.-]+$/.test(item.full_name) && !repos.has(item.full_name)) {
          repos.set(item.full_name, { name: item.full_name, stars: Number(item.stargazers_count) || 0 });
        }
      }
    } catch (error) {
      failures++;
      if (/^HTTP (?:403|429)$/.test(error?.message)) limited = true;
    }
  }
  if (failures === QUERIES.length) {
    throw new FinderError(limited ? 'GitHub 搜索暂时不可用：搜索次数用完了，请过几分钟再试。'
      : 'GitHub 搜索暂时不可用：服务器连 GitHub 失败或超时，请过几分钟再试。');
  }
  return [...repos.values()].sort((a, b) => b.stars - a.stars).slice(0, MAX_REPOS);
}

async function readme(get, repo) {
  try {
    const [body] = await get('https://raw.githubusercontent.com/' + repo + '/HEAD/README.md', README_LIMIT);
    return body.toString('utf8');
  } catch {
    try {
      const [body] = await get('https://api.github.com/repos/' + repo + '/readme', README_LIMIT,
        { headers: { ...API_HEADERS, Accept: 'application/vnd.github.raw+json' } });
      return body.toString('utf8');
    } catch { return ''; }
  }
}

// Config documents are read twice (multi-repo detection, then inspection); serve the second
// read from memory. Line checks use another read limit and are never cached.
function cachingGet(get) {
  const cache = new Map();
  return (url, limit, options) => {
    if (limit !== MAX_INPUT) return get(url, limit, options);
    const key = url + '\n' + JSON.stringify(options?.headers ?? {});
    if (!cache.has(key)) cache.set(key, get(url, limit, options));
    return cache.get(key);
  };
}

function summary(loaded, checks) {
  const counts = { clean: 0, plugin: 0, unchecked: 0 };
  for (const site of loaded.config.sites) counts[checks[site.key] === 'clean' || checks[site.key] === 'plugin' ? checks[site.key] : 'unchecked']++;
  return { sites: loaded.config.sites.length, ...counts };
}

class ConfigFinder {
  constructor(base, get = network.get, { now = () => Date.now() } = {}) {
    this.base = base;
    this.get = get;
    this.now = now;
    this.job = null;
  }

  status() {
    if (!this.job) return { running: false, results: [] };
    const { id, running, startedAt, finishedAt, error, repos, total, done, results } = this.job;
    return { id, running, startedAt, finishedAt, error, repos, total, done, results };
  }

  start() {
    if (this.job?.running) return this.status();
    if (this.job && this.now() - this.job.started < MIN_INTERVAL) {
      throw new FinderError('刚刚查找过，请一分钟后再试。');
    }
    const job = { id: crypto.randomBytes(8).toString('hex'), running: true, started: this.now(),
      startedAt: new Date(this.now()).toISOString(), finishedAt: null, error: null, repos: 0, total: 0, done: 0, results: [] };
    this.job = job;
    this.run(job).catch(error => { job.error = error instanceof ConfigError ? error.message : '查找失败，请稍后再试。'; })
      .finally(() => { job.running = false; job.finishedAt = new Date(this.now()).toISOString(); });
    return this.status();
  }

  async run(job) {
    const end = this.now() + JOB_SECONDS * 1000;
    const repos = await searchRepos(this.get, new Date(this.now()));
    job.repos = repos.length;
    const queue = [];
    const seen = new Set();
    const add = (url, source, label) => {
      if (seen.has(url) || queue.length >= MAX_CANDIDATES) return;
      seen.add(url);
      queue.push({ url, source, label });
      job.total = queue.length;
    };
    const texts = await Promise.all(repos.map(repo => readme(this.get, repo.name)));
    repos.forEach((repo, i) => { for (const link of readmeLinks(texts[i])) add(link.url, repo.name, link.label); });
    const get = cachingGet(this.get);
    const fingerprints = new Map();
    let next = 0;
    const worker = async () => {
      while (next < queue.length && this.now() < end) {
        const candidate = queue[next++];
        const result = await this.check(candidate, get, add, Math.min(20000, end - this.now()));
        if (result.state === 'ok') {
          const duplicate = fingerprints.get(result.fingerprint);
          if (duplicate) { result.state = 'duplicate'; result.duplicateOf = duplicate; }
          else fingerprints.set(result.fingerprint, candidate.url);
        }
        delete result.fingerprint;
        job.results.push(result);
        job.done++;
      }
    };
    await Promise.all(Array.from({ length: WORKERS }, worker));
    for (const candidate of queue.slice(next)) {
      job.results.push({ ...candidate, state: 'failed', reason: '查找时间已到，未检测。' });
      job.done++;
    }
    job.results.sort((a, b) => (b.sites ?? -1) - (a.sites ?? -1));
  }

  async check(candidate, get, add, timeout) {
    const base = { url: candidate.url, source: candidate.source, label: candidate.label };
    try {
      const [bytes, final] = await get(candidate.url, MAX_INPUT, { headers: CONFIG_HEADERS });
      let document = null;
      try { document = parseConfig(bytes); } catch { /* inspectConfig reports the error */ }
      if (isObject(document) && !Array.isArray(document.sites) && !Array.isArray(document.class) && Array.isArray(document.urls)) {
        let added = 0;
        for (const entry of listEntries(document)) {
          if (added >= MAX_EXPANDED) break;
          try { add(configUrl(entry, final), candidate.source, candidate.label || '多仓'); added++; } catch { /* not an address */ }
        }
        return { ...base, state: 'multi', reason: '多仓地址，已展开其中 ' + added + ' 条单仓地址。' };
      }
      const { loaded, checks } = await inspectConfig(candidate.url, this.base, get, { timeout });
      const fingerprint = crypto.createHash('sha256')
        .update(JSON.stringify(loaded.config.sites.map(site => [site.key, site.api]))).digest('hex');
      return { ...base, state: 'ok', resolvedUrl: loaded.resolvedUrl, ...summary(loaded, checks), fingerprint };
    } catch (error) {
      if (error instanceof RestrictedConfigError) return { ...base, state: 'adult', reason: error.message };
      if (error instanceof ConfigError) return { ...base, state: 'failed', reason: error.message };
      return { ...base, state: 'failed', reason: '服务器无法读取这个地址。' };
    }
  }
}

module.exports = { ConfigFinder, FinderError, readmeLinks };
