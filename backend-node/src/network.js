'use strict';
// Bounded public HTTP reads for catalogue checks. Every redirect hop gets a fresh DNS check,
// and the connection is pinned to the addresses that passed it.
const dns = require('node:dns');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const tls = require('node:tls');
const fs = require('node:fs');
const { performance } = require('node:perf_hooks');
const { ValueError, quote, unquote, splitRaw } = require('./util');

// Raised for anything a caller should treat as "this URL did not work" (Python ValueError).
class FetchError extends ValueError {}
// Connection-level failures. Only these trigger the GitHub fallback; get() converts them.
class TransportError extends Error {}

const now = () => performance.now();

const blocked = new net.BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) blocked.addSubnet(address, prefix, 'ipv4');
for (const [address, prefix] of [
  ['::', 128], ['::1', 128], ['64:ff9b:1::', 48], ['100::', 64], ['2001::', 23],
  ['2001:db8::', 32], ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8],
]) blocked.addSubnet(address, prefix, 'ipv6');

function isPublicIp(address) {
  let ip = String(address);
  if (ip.includes('%')) return false;
  const family = net.isIP(ip);
  if (!family) return false;
  if (family === 4) return !blocked.check(ip, 'ipv4');
  // Canonicalise all valid mapped spellings before applying the IPv4 policy.
  const canonical = new URL('http://[' + ip + ']/').hostname.slice(1, -1);
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(canonical);
  if (mapped) {
    const a = parseInt(mapped[1], 16);
    const b = parseInt(mapped[2], 16);
    return isPublicIp([a >> 8, a & 255, b >> 8, b & 255].join('.'));
  }
  // IPv6 public unicast is in 2000::/3. Reject reserved/non-global space.
  if (!/^[23]/.test(canonical)) return false;
  return !blocked.check(canonical, 'ipv6');
}

let trustedCa;
function tlsOptions() {
  if (trustedCa === undefined) {
    if (process.env.SSL_CERT_FILE) {
      trustedCa = fs.readFileSync(process.env.SSL_CERT_FILE, 'utf8');
    } else {
      trustedCa = [...tls.rootCertificates];
      for (const filename of ['/etc/ssl/cert.pem', process.env.NODE_EXTRA_CA_CERTS].filter(Boolean)) {
        if (fs.existsSync(filename)) trustedCa.push(fs.readFileSync(filename, 'utf8'));
      }
    }
  }
  return { ca: trustedCa };
}

async function bounded(promise, milliseconds, message) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new TransportError(message)), Math.max(1, milliseconds));
    })]);
  } finally { clearTimeout(timer); }
}

async function systemResolver(host) {
  return dns.promises.lookup(host, { all: true, verbatim: true });
}

const N = module.exports = {
  FetchError, TransportError, isPublicIp, tlsOptions,
  resolver: systemResolver,

  // Validate and normalise a URL; every DNS answer must be a public address.
  async _target(url, timeout = 4000) {
    if (typeof url !== 'string' || url.length > 4096 || /[\x00-\x1f]/.test(url) || url.includes('\\')) {
      throw new FetchError('invalid URL');
    }
    const raw = splitRaw(url);
    let parsed;
    try { parsed = new URL(url); } catch { throw new FetchError('expected public HTTP URL'); }
    if (!raw || !['http', 'https'].includes(raw.scheme) || !parsed.hostname || raw.netloc.includes('@')) {
      throw new FetchError('expected public HTTP URL');
    }
    const portMatch = /:(\d*)$/.exec(raw.netloc.replace(/^\[[^\]]*\]/, ''));
    if (portMatch && (portMatch[1] === '' || Number(portMatch[1]) > 65535)) throw new FetchError('invalid port');
    const host = parsed.hostname.replace(/^\[|\]$/g, '');
    if (host.includes('%')) throw new FetchError('invalid host');
    let addresses;
    if (net.isIP(host)) {
      addresses = [{ address: host, family: net.isIP(host) }];
    } else {
      try { addresses = await bounded(N.resolver(host), timeout, 'DNS timed out'); } catch { throw new FetchError('unresolvable public address'); }
    }
    if (!Array.isArray(addresses) || !addresses.length) throw new FetchError('empty DNS answer');
    for (const record of addresses) {
      if (!isPublicIp(record.address)) throw new FetchError('non-public address');
    }
    let netloc = host.includes(':') ? `[${host}]` : host;
    if (portMatch) netloc += ':' + Number(portMatch[1]);
    const path = quote(raw.path || '/', "/%:@+!$&'()*,;=-._~");
    const query = quote(raw.query, "/%?:@+!$&'()*,;=-._~");
    return { url: `${raw.scheme}://${netloc}${path}${query ? '?' + query : ''}`, addresses };
  },

  // Up to four checked addresses, alternating families in DNS order. A host whose IPv6 route
  // is broken then still connects over IPv4 instead of timing out on three IPv6 answers.
  pinAddresses(addresses) {
    const typed = addresses.map(({ address, family }) => ({ address, family: family || net.isIP(address) }));
    const v4 = typed.filter(a => a.family === 4);
    const v6 = typed.filter(a => a.family !== 4);
    const [first, second] = typed[0]?.family === 4 ? [v4, v6] : [v6, v4];
    return first.flatMap((address, i) => [address, second[i]])
      .concat(second.slice(first.length)).filter(Boolean).slice(0, 4);
  },

  async publicUrl(url) {
    return (await N._target(url)).url;
  },

  // An official Contents API request for an exact, commit-pinned public raw document.
  _githubDocument(url) {
    if (typeof url !== 'string' || url.length > 4096) return null;
    const target = splitRaw(url);
    if (!target || target.scheme !== 'https' || target.netloc !== 'raw.githubusercontent.com'
        || /[?#]/.test(url)) return null;
    const match = /^\/([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9_.-]{1,100})\/([0-9a-f]{40})\/(.+)$/s.exec(target.path);
    if (!match) return null;
    const [, owner, repo, commit, original] = match;
    if (repo === '.' || repo === '..') return null;
    const parts = original.split('/').map(unquote);
    if (parts.some((part) => !part || part.startsWith('.') || /[/\\%]/.test(part) || /[\x00-\x1f\x7f]/.test(part))) {
      return null;
    }
    if (!/\.(json|txt)$/i.test(parts[parts.length - 1])) return null;
    const path = parts.map((part) => quote(part, '')).join('/');
    return `https://api.github.com/repos/${owner}/${repo}/contents/${path}?ref=${commit}`;
  },

  // Resolves to [body, finalUrl, contentType]; rejects only with FetchError. timeout is the whole
  // budget in milliseconds; up to 4 s, or half the budget if longer, may pass between chunks.
  async get(url, limit, { headers, timeout = 8000 } = {}) {
    if (!(Number.isInteger(limit) && limit >= 1 && limit <= 4 * 1024 * 1024)) throw new FetchError('invalid read limit');
    if (!(Number.isInteger(timeout) && timeout >= 1000 && timeout <= 30000)) throw new FetchError('invalid timeout');
    const fields = { 'User-Agent': 'okhttp/3.15', 'Accept-Encoding': 'identity' };
    for (const [key, value] of Object.entries(headers || {})) {
      if (!['range', 'accept', 'user-agent'].includes(key.toLowerCase())) throw new FetchError('unsupported request header');
      for (const existing of Object.keys(fields)) if (existing.toLowerCase() === key.toLowerCase()) delete fields[existing];
      fields[key] = value;
    }
    const sample = Object.entries(fields).find(([k]) => k.toLowerCase() === 'range')?.[1] ?? null;
    if (sample !== null) {
      const m = /^bytes=0-(\d{1,9})$/.exec(sample);
      if (!m) throw new FetchError('invalid sample range');
      limit = Math.min(limit, Number(m[1]) + 1);
    }
    const start = now();
    const end = start + timeout;
    const idle = Math.max(4000, timeout / 2);
    const apiUrl = sample === null ? N._githubDocument(url) : null;
    try {
      // A stalled raw.githubusercontent.com leaves time for GitHub's same-content endpoint.
      return await N._readUrl(url, limit, fields, sample, apiUrl ? start + 3000 : end, 4, idle);
    } catch (error) {
      if (error instanceof FetchError) throw error;
      if (!apiUrl || now() >= end) throw new FetchError('public HTTP read failed');
      // One more attempt in the same budget; never send caller headers or follow redirects there.
      const apiHeaders = { Accept: 'application/vnd.github.raw+json', 'Accept-Encoding': 'identity',
        'User-Agent': 'MyTV-config-discovery/1' };
      try {
        const [data, , contentType] = await N._readUrl(apiUrl, limit, apiHeaders, null, end, 0, idle);
        return [data, url, contentType];
      } catch (second) {
        if (second instanceof FetchError) throw second;
        throw new FetchError('public HTTP read failed');
      }
    }
  },

  async _readUrl(url, limit, fields, sample, end, maxRedirects, idle = 4000) {
    for (let hop = 0; hop <= maxRedirects; hop++) {
      const checked = await N._target(url, end - now());
      url = checked.url;
      const remaining = end - now();
      if (remaining <= 0) throw new TransportError('fetch timed out');
      const result = await N._once(new URL(url), checked.addresses, fields, Math.min(idle, remaining), end, limit, sample);
      if ('redirect' in result) {
        if (hop === maxRedirects) throw new FetchError('too many redirects');
        if (!result.redirect) throw new FetchError('redirect without location');
        try { url = new URL(result.redirect, url).href; } catch { throw new FetchError('invalid redirect'); }
        continue;
      }
      return [result.body, url, result.contentType];
    }
    throw new FetchError('too many redirects');
  },

  _once(u, addresses, fields, idle, end, limit, sample) {
    return new Promise((resolve, reject) => {
      const pinned = N.pinAddresses(addresses);
      const lookup = (_host, options, callback) => {
        if (options && options.all) callback(null, pinned);
        else callback(null, pinned[0].address, pinned[0].family);
      };
      let done = false;
      let req = null;
      let timer = null;
      const settle = (fn, value) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (req) req.destroy();
        fn(value);
      };
      const fail = (error) => settle(reject, error);
      timer = setTimeout(() => fail(new TransportError('fetch timed out')), Math.max(1, end - now()));
      const lib = u.protocol === 'https:' ? https : http;
      req = lib.request({
        protocol: u.protocol, hostname: u.hostname.replace(/^\[|\]$/g, ''), port: u.port || undefined,
        path: u.pathname + u.search, method: 'GET', headers: fields, lookup, agent: false,
        autoSelectFamily: true,
        ...(u.protocol === 'https:' ? tlsOptions() : {}),
      });
      req.setTimeout(idle, () => fail(new TransportError('fetch timed out')));
      req.on('error', (error) => fail(new TransportError(error.message)));
      req.on('response', (res) => {
        const status = res.statusCode;
        if ([301, 302, 303, 307, 308].includes(status)) return settle(resolve, { redirect: res.headers.location || null });
        if (status !== 200 && status !== 206) return fail(new FetchError(`HTTP ${status}`));
        if ((res.headers['content-encoding'] || 'identity').toLowerCase() !== 'identity') {
          return fail(new FetchError('unsupported content encoding'));
        }
        const size = res.headers['content-length'];
        if (sample === null && size !== undefined && Number(size) > limit) return fail(new FetchError('response too large'));
        if (status === 206 && sample !== null && !/^bytes 0-/i.test(res.headers['content-range'] || '')) {
          return fail(new FetchError('unexpected range start'));
        }
        const ceiling = sample !== null ? limit : limit + 1;
        const chunks = [];
        let count = 0;
        const finish = () => {
          if (count > limit) return fail(new FetchError('response too large'));
          settle(resolve, { body: Buffer.concat(chunks), contentType: res.headers['content-type'] || '' });
        };
        res.on('data', (chunk) => {
          if (done) return;
          const part = chunk.subarray(0, ceiling - count);
          chunks.push(part);
          count += part.length;
          if (count >= ceiling) finish();
        });
        res.on('end', finish);
        res.on('aborted', () => fail(new TransportError('response aborted')));
        res.on('error', (error) => fail(new TransportError(error.message)));
      });
      req.end();
    });
  },
};
