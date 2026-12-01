'use strict';
// Small helpers that reproduce the Python standard-library behaviour the backend relies on.
const crypto = require('node:crypto');

// Every rejected input or unusable upstream raises a subclass of this (Python's ValueError).
class ValueError extends Error {
  constructor(message) {
    super(message);
    this.name = new.target.name;
  }
}

const NON_PRINTABLE = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}\p{Zs}]/u;

// Python str.isprintable() for one character.
function printableChar(ch) {
  return ch === ' ' || !NON_PRINTABLE.test(ch);
}

function isPrintable(text) {
  for (const ch of text) if (!printableChar(ch)) return false;
  return true;
}

// Slice by code points, like Python string slicing.
function cpSlice(text, end) {
  const chars = Array.from(text);
  return chars.length <= end ? text : chars.slice(0, end).join('');
}

function cpLength(text) {
  let n = 0;
  for (const _ of text) n++;
  return n;
}

// Python " ".join(text.split()).
function collapse(text) {
  return text.split(/\s+/u).filter(Boolean).join(' ');
}

// Python urllib.parse.quote: keep ASCII alphanumerics, "_.-~" and the given safe characters.
function quote(text, safe = '/') {
  let out = '';
  for (const byte of Buffer.from(text, 'utf8')) {
    const ch = String.fromCharCode(byte);
    out += /[A-Za-z0-9_.\-~]/.test(ch) || (byte < 128 && safe.includes(ch))
      ? ch : '%' + byte.toString(16).toUpperCase().padStart(2, '0');
  }
  return out;
}

// Python urllib.parse.unquote: decode %XX as UTF-8, replacing invalid sequences.
function unquote(text) {
  if (!text.includes('%')) return text;
  const bytes = [];
  for (let i = 0; i < text.length;) {
    if (text[i] === '%' && /^[0-9a-fA-F]{2}$/.test(text.slice(i + 1, i + 3))) {
      bytes.push(parseInt(text.slice(i + 1, i + 3), 16));
      i += 3;
    } else {
      const ch = String.fromCodePoint(text.codePointAt(i));
      bytes.push(...Buffer.from(ch, 'utf8'));
      i += ch.length;
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

// Python urllib.parse.parse_qsl(query, keep_blank_values=True).
function parseQsl(query, maxFields = Infinity) {
  if (!query) return [];
  if (1 + query.split('&').length - 1 > maxFields) throw new ValueError('Max number of fields exceeded');
  const pairs = [];
  for (const piece of query.split('&')) {
    if (!piece) continue;
    const at = piece.indexOf('=');
    const key = at < 0 ? piece : piece.slice(0, at);
    const value = at < 0 ? '' : piece.slice(at + 1);
    pairs.push([unquote(key.replace(/\+/g, ' ')), unquote(value.replace(/\+/g, ' '))]);
  }
  return pairs;
}

// Python urllib.parse.urlencode(pairs), which uses quote_plus.
function urlencode(pairs) {
  return pairs.map(([k, v]) => quote(String(k), ' ').replace(/ /g, '+') + '='
    + quote(String(v), ' ').replace(/ /g, '+')).join('&');
}

// Split an absolute URL without normalising it, like Python's urlsplit.
function splitRaw(url) {
  const m = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/?#]*)([^?#]*)(?:\?([^#]*))?(?:#(.*))?$/s.exec(url);
  return m ? { scheme: m[1].toLowerCase(), netloc: m[2], path: m[3], query: m[4] ?? '', fragment: m[5] ?? '' } : null;
}

function sha256hex(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function decodeUtf8(buffer, { bom = true } = {}) {
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer);
  } catch {
    throw new ValueError('invalid UTF-8');
  }
  return bom && text.startsWith('﻿') ? text.slice(1) : text;
}

// json.loads(bytes): strict UTF-8, optional BOM, standard JSON only.
function parseJsonBytes(buffer) {
  const text = decodeUtf8(buffer);
  try {
    return JSON.parse(text);
  } catch {
    throw new ValueError('invalid JSON');
  }
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Python type(value) in (str, int).
function isStrOrInt(value) {
  return typeof value === 'string' || (typeof value === 'number' && Number.isInteger(value));
}

// Python value in (None, "", 0, "0"); False == 0 in Python.
function isBlank(value) {
  return value === undefined || value === null || value === '' || value === 0 || value === '0' || value === false;
}

// Python's urljoin for http(s) URLs. Returns null if it cannot be resolved.
function urljoin(base, ref) {
  try {
    return base ? new URL(ref, base).href : new URL(ref).href;
  } catch {
    return null;
  }
}

module.exports = {
  ValueError, printableChar, isPrintable, cpSlice, cpLength, collapse, quote, unquote,
  parseQsl, urlencode, splitRaw, sha256hex, decodeUtf8, parseJsonBytes, isObject, isStrOrInt,
  isBlank, urljoin,
};
