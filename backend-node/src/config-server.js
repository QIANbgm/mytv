'use strict';
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { ConfigError } = require('./managed-config');
const direct = require('./direct_catalog');
const network = require('./network');
const open = require('./open_films');

const ADMIN = '/mytv/admin';
const ADMIN_API = ADMIN + '/config';
const PAGE = fs.readFileSync(path.join(__dirname, 'admin.html'), 'utf8');

function send(res, status, type, data, headers = {}) {
  res.writeHead(status, { 'Content-Type': type, 'Content-Length': Buffer.byteLength(data),
    'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', ...headers });
  res.end(data);
}

function reply(res, status, value, headers) {
  return send(res, status, 'application/json; charset=utf-8', JSON.stringify(value), headers);
}

function showPage(res) {
  const nonce = crypto.randomBytes(18).toString('base64');
  return send(res, 200, 'text/html; charset=utf-8', PAGE.replaceAll('%%NONCE%%', nonce), {
    'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
  });
}

async function readRequest(req) {
  const limit = 8192;
  if (Number(req.headers['content-length']) > limit) throw new ConfigError('请求内容过大。');
  let length = 0;
  const chunks = [];
  for await (const chunk of req) {
    length += chunk.length;
    if (length > limit) throw new ConfigError('请求内容过大。');
    chunks.push(chunk);
  }
  let data;
  try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new ConfigError('请求格式错误。'); }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new ConfigError('请求格式错误。');
  return data;
}

function createConfigServer(store, auth, get = network.get, finder = null) {
  async function admin(req, res, pathname) {
    if ([ADMIN, ADMIN + '/', '/setting', '/setting/'].includes(pathname)) {
      return req.method === 'GET' ? showPage(res) : reply(res, 405, {});
    }
    if (pathname === ADMIN + '/session' && req.method === 'GET') {
      return reply(res, 200, { initialized: auth.initialized, authenticated: auth.authenticated(req) });
    }
    const authorized = auth.authenticated(req);
    const authAction = [ADMIN + '/setup', ADMIN + '/login'].includes(pathname);
    if (!authAction && !authorized) return reply(res, 401, { error: '请先登录。' });
    if (pathname === ADMIN_API && req.method === 'GET') return reply(res, 200, { ...store.details(), preview: store.previewDetails() });
    if (pathname === ADMIN + '/finder' && req.method === 'GET') {
      return finder ? reply(res, 200, finder.status()) : reply(res, 404, {});
    }
    if (!['POST', 'PUT'].includes(req.method)) return reply(res, 405, {});
    if (req.headers.origin !== store.base) return reply(res, 403, { error: '请从配置的 MyTV 域名打开维护页面。' });
    if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      return reply(res, 415, { error: '请求格式错误。' });
    }
    try {
      if (authAction && req.method === 'POST') {
        const { password, code } = await readRequest(req);
        let token;
        if (pathname.endsWith('/setup')) {
          auth.setup(password, code);
          token = auth.startSession();
        } else {
          token = auth.login(password, req.socket.remoteAddress);
        }
        return reply(res, 200, { authenticated: true }, { 'Set-Cookie': auth.cookie(token, store.base.startsWith('https:')) });
      }
      if (pathname === ADMIN + '/logout' && req.method === 'POST') {
        auth.logout(req);
        return reply(res, 200, {}, { 'Set-Cookie': auth.cookie('', store.base.startsWith('https:')) });
      }
      if (pathname === ADMIN_API && req.method === 'PUT') {
        const data = await readRequest(req);
        if (Object.keys(data).join() !== 'url' || typeof data.url !== 'string') throw new ConfigError('请输入配置地址。');
        return reply(res, 200, await store.save(data.url));
      }
      if (pathname === ADMIN + '/preview' && req.method === 'POST') {
        const { url } = await readRequest(req);
        return reply(res, 200, await store.prepare(url));
      }
      if (pathname === ADMIN + '/publish' && req.method === 'POST') {
        const { token } = await readRequest(req);
        return reply(res, 200, store.publish(token));
      }
      if (pathname === ADMIN + '/finder' && req.method === 'POST') {
        if (!finder) return reply(res, 404, {});
        return reply(res, 200, finder.start());
      }
      if (pathname === ADMIN + '/discard' && req.method === 'POST') {
        const { token } = await readRequest(req);
        store.discard(token);
        return reply(res, 200, {});
      }
      return reply(res, 405, {});
    } catch (error) {
      if (error instanceof ConfigError) return reply(res, 400, { error: error.message });
      throw error;
    }
  }

  const server = http.createServer({ maxHeaderSize: 16384 }, async (req, res) => {
    try {
      if (req.url.length > 6500) return reply(res, 414, {});
      const url = new URL(req.url, 'http://localhost');
      if (['/setting', '/setting/', ADMIN, ADMIN + '/', ADMIN_API,
        ADMIN + '/session', ADMIN + '/setup', ADMIN + '/login', ADMIN + '/logout',
        ADMIN + '/preview', ADMIN + '/publish', ADMIN + '/discard', ADMIN + '/finder'].includes(url.pathname)) {
        return await admin(req, res, url.pathname);
      }
      if (req.method === 'POST' && url.pathname === '/mytv/failure') {
        return reply(res, 200, { status: 'disabled', retryAfter: 0 });
      }
      if (req.method !== 'GET') return reply(res, 405, {});
      if (url.pathname === '/health') return reply(res, 200, { status: 'ok' });
      if (url.pathname === '/mytv/config.json') return reply(res, 200, store.clientConfig());
      const preview = /^\/mytv\/preview\/([0-9a-f]{48})\/(config\.json|vod)$/.exec(url.pathname);
      if (preview) {
        if (preview[2] === 'config.json') {
          const config = store.previewConfig(preview[1]);
          return config ? reply(res, 200, config) : reply(res, 404, {});
        }
        if (!store.previewConfig(preview[1]) || !store.preview.selection?.cmsApi) return reply(res, 404, {});
        const current = store.preview;
        try {
          if ([...url.searchParams].length > 12) return reply(res, 400, {});
          const data = await direct.catalog(current.selection.cmsApi, Object.fromEntries(url.searchParams), get, { sameEndpoint: true });
          return store.preview === current ? reply(res, 200, data) : reply(res, 404, {});
        } catch (error) {
          if (error instanceof direct.CatalogQueryError) return reply(res, 400, {});
          if (error instanceof direct.RestrictedCatalogError) return reply(res, 404, {});
          return reply(res, 502, { error: 'upstream unavailable' });
        }
      }
      if (url.pathname === '/mytv/recovery') return reply(res, 200, { status: 'disabled', retryAfter: 0 });
      if ([...url.searchParams].length > 12) return reply(res, 400, {});
      const query = Object.fromEntries(url.searchParams);
      if (url.pathname === '/mytv/open/vod') return reply(res, 200, open.catalog(query));
      if (url.pathname === '/mytv/selected/vod' && store.selected?.cmsApi) {
        const selected = store.selected;
        try {
          const result = await direct.catalog(selected.cmsApi, query, get, { sameEndpoint: true });
          return store.selected === selected ? reply(res, 200, result) : reply(res, 404, {});
        } catch (error) {
          if (error instanceof direct.CatalogQueryError) return reply(res, 400, {});
          if (error instanceof direct.RestrictedCatalogError) return reply(res, 404, {});
          return reply(res, 502, { error: 'upstream unavailable' });
        }
      }
      return reply(res, 404, {});
    } catch {
      if (!res.headersSent && !res.destroyed) reply(res, 500, { error: '服务器处理失败，请检查服务日志或状态目录权限。' });
      else res.destroy();
    }
  });
  server.requestTimeout = 15000;
  server.headersTimeout = 10000;
  server.keepAliveTimeout = 5000;
  return server;
}

module.exports = { createConfigServer };
