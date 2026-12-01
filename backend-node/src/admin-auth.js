'use strict';
const fs = require('node:fs');
const crypto = require('node:crypto');
const { atomicJson, readJson } = require('./storage');
const { ConfigError } = require('./managed-config');

const SESSION_MS = 8 * 60 * 60 * 1000;
const CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

function newSetupCode() {
  const characters = [...crypto.randomBytes(12)].map(byte => CODE_ALPHABET[byte % CODE_ALPHABET.length]).join('');
  return characters.match(/.{4}/g).join('-');
}

function digest(text) {
  return crypto.createHash('sha256').update(text).digest();
}

class AdminAuth {
  constructor(file) {
    this.file = file;
    this.credentials = fs.existsSync(file) ? readJson(file, 4096) : null;
    this.sessions = new Map();
    this.failures = new Map();
    if (this.credentials && (!/^[0-9a-f]{32}$/.test(this.credentials.salt)
        || !/^[0-9a-f]{128}$/.test(this.credentials.hash))) {
      throw new Error('管理账号数据无效');
    }
    this.setupCode = this.initialized ? null : newSetupCode();
  }

  get initialized() { return this.credentials !== null; }

  setup(password, code) {
    if (this.initialized) throw new ConfigError('管理密码已设置，请登录。');
    const entered = typeof code === 'string' ? code.toUpperCase().replace(/[\s-]/g, '') : '';
    if (!crypto.timingSafeEqual(digest(entered), digest(this.setupCode.replaceAll('-', '')))) {
      throw new ConfigError('设置口令不正确，请在服务器启动日志中查看。');
    }
    if (typeof password !== 'string' || password.length < 8 || password.length > 128) {
      throw new ConfigError('请设置 8 至 128 位管理密码。');
    }
    const salt = crypto.randomBytes(16).toString('hex');
    const credentials = { salt, hash: crypto.scryptSync(password, salt, 64).toString('hex') };
    atomicJson(this.file, credentials);
    this.credentials = credentials;
    this.setupCode = null;
  }

  login(password, address) {
    const now = Date.now();
    const attempts = this.failures.get(address);
    if (attempts?.count >= 8 && now - attempts.at < 60_000) {
      throw new ConfigError('尝试次数较多，请一分钟后重试。');
    }
    if (!this.initialized) throw new ConfigError('请先设置管理密码。');
    const valid = typeof password === 'string' && password.length <= 128
      && crypto.timingSafeEqual(crypto.scryptSync(password, this.credentials.salt, 64), Buffer.from(this.credentials.hash, 'hex'));
    if (!valid) {
      this.failures.set(address, { count: now - (attempts?.at ?? 0) < 60_000 ? attempts.count + 1 : 1, at: now });
      if (this.failures.size > 128) this.failures.delete(this.failures.keys().next().value);
      throw new ConfigError('管理密码不正确。');
    }
    this.failures.delete(address);
    return this.startSession();
  }

  startSession() {
    const now = Date.now();
    for (const [token, expiry] of this.sessions) if (expiry <= now) this.sessions.delete(token);
    if (this.sessions.size >= 64) this.sessions.delete(this.sessions.keys().next().value);
    const token = crypto.randomBytes(32).toString('hex');
    this.sessions.set(token, now + SESSION_MS);
    return token;
  }

  token(req) {
    return /(?:^|;\s*)mytv_session=([0-9a-f]{64})(?:;|$)/.exec(req.headers.cookie ?? '')?.[1];
  }

  authenticated(req) {
    return (this.sessions.get(this.token(req)) ?? 0) > Date.now();
  }

  logout(req) { this.sessions.delete(this.token(req)); }

  cookie(token, secure) {
    return `mytv_session=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${token ? SESSION_MS / 1000 : 0}${secure ? '; Secure' : ''}`;
  }
}

module.exports = { AdminAuth };
