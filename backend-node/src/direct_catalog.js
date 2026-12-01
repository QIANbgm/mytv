'use strict';
// Expose a bounded, declarative type-1 CMS catalogue to the native player.
const network = require('./network');
const {
  ValueError, printableChar, isPrintable, cpSlice, cpLength, collapse, quote, unquote,
  parseQsl, urlencode, splitRaw, parseJsonBytes, isObject, isStrOrInt, isBlank, urljoin,
} = require('./util');

const JSON_LIMIT = 512 * 1024;
const MAX_ITEMS = 64;
const MAX_EPISODES = 1200;
const MAX_ORIGINS = 24;
const TEXT_FIELDS = {
  type_name: 64, vod_area: 64, vod_year: 8, vod_lang: 64,
  vod_remarks: 100, vod_actor: 240, vod_director: 120,
  vod_content: 2000,
};
const PROTECTED = /扫码|登录观看|登陆观看|需.{0,3}登录|公众号|外部播放器|解析|^jx(?:$|[_-])/i;
const GATE_PATH = /\/(?:login|signin|oauth2?|qrcode|scan|redirect|jump|parse)(?:[/.?]|$)/i;
const URL_SAFE = "/%:@+!$&'()*,;=-._~";
const QUERY_SAFE = "/%?:@+!$&'()*,;=-._~";

// An unsupported client input; this is not evidence of an unhealthy source.
class CatalogQueryError extends ValueError {}
class RestrictedCatalogError extends ValueError {}

function restrictedLabel(value) {
  if (typeof value !== 'string') return false;
  const text = unescapeHtml(value).normalize('NFKC').replace(/<[^>]*>|\p{Cf}/gu, '');
  const compact = text.replace(/[\p{Z}\p{P}\p{Cf}]/gu, '');
  return /色情|情色|淫[秽穢]|成人(?:影片|电影|電影|影视|影視|内容|內容|专区|專區|资源|資源|频道|頻道|直播|片库|片庫|视频|視頻|三级|三級|向)|成人$|a片|三[级級]片|无[码碼]|無碼|有[码碼]|福利姬|里番|(?:18|十八)禁/iu.test(compact)
    || /^(?:adult|av)$/iu.test(compact)
    || /(?:^|[^\p{L}\p{N}])(?:porn(?:ography|ographic|hub)?|hentai|nsfw|xxx|18\s*\+|r18\+?|nc-17|adult\s+(?:only|video|movies?|content))(?![\p{L}\p{N}])/iu.test(text);
}

// Words that mark an adult section when used as a category or line name. They are too broad
// for synopses ("社会福利"), so titles and descriptions only use restrictedLabel.
function restrictedCategory(value) {
  if (restrictedLabel(value)) return true;
  if (typeof value !== 'string') return false;
  const compact = unescapeHtml(value).normalize('NFKC').replace(/[\p{Z}\p{P}\p{Cf}]/gu, '');
  return /伦理|倫理|写真|寫真|擦边|擦邊|福利|麻豆|情趣|黑料|嫩模/u.test(compact);
}

function restrictedConfig(doc) {
  return Array.isArray(doc?.sites) && doc.sites.some(site => site
    && (restrictedCategory(site.name) || [site.key, site.api].some(restrictedLabel)));
}

// The first adult category or entry label in a CMS response, or null.
function restrictedEntry(doc) {
  const categories = Array.isArray(doc?.class) ? doc.class : [];
  const rows = Array.isArray(doc?.list) ? doc.list : [];
  for (const row of categories) {
    const hit = row && [row.type_name, row.type_en, row.name].find(restrictedCategory);
    if (hit) return hit;
  }
  for (const row of rows) {
    if (!row) continue;
    const hit = [row.type_name, row.vod_class].find(restrictedCategory)
      || [row.vod_name, row.vod_sub, row.vod_tag, row.vod_remarks, row.vod_content, row.vod_play_from,
        row.vod_rating, row.content_rating, row.vod_pic, row.vod_play_url].find(restrictedLabel);
    if (hit) return hit;
  }
  return null;
}

function assertCatalogueAllowed(doc) {
  if (restrictedEntry(doc)) throw new RestrictedCatalogError('restricted catalogue metadata');
}

// Replace the CMS action parameters of a URL and drop its fragment.
function withQuery(url, params = {}) {
  const parts = splitRaw(url);
  if (!parts) throw new ValueError('expected absolute URL');
  const kept = parseQsl(parts.query).filter(([k]) => !['ac', 'ids', 't', 'pg', 'f', 'wd'].includes(k));
  const query = urlencode([...kept, ...Object.entries(params)]);
  let path = parts.path;
  if (parts.netloc && path && !path.startsWith('/')) path = '/' + path;
  return `${parts.scheme}://${parts.netloc}${path}${query ? '?' + query : ''}`;
}

const WORD_ID = /^[\p{L}\p{N}_.-]{1,128}$/u;

// These identifiers enter the Android client's category and detail request paths.
function cmsId(value) {
  if (!isStrOrInt(value)) return null;
  const text = String(value);
  return WORD_ID.test(text) ? text : null;
}

const NAMED_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', middot: '·', hellip: '…',
  mdash: '—', ndash: '–', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', laquo: '«', raquo: '»',
  copy: '©', reg: '®', trade: '™', times: '×', divide: '÷', deg: '°', bull: '•', yen: '¥', euro: '€',
};

function unescapeHtml(text) {
  return text.replace(/&(#[0-9]{1,7};?|#[xX][0-9a-fA-F]{1,6};?|[A-Za-z][A-Za-z0-9]{1,31};)/g, (match, body) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (!code || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return '�';
      return String.fromCodePoint(code);
    }
    const name = body.slice(0, -1);
    return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, name) ? NAMED_ENTITIES[name] : match;
  });
}

function cleanText(value, limit) {
  if (!isStrOrInt(value)) return '';
  let text = cpSlice(String(value), Math.max(256, limit * 4));
  text = unescapeHtml(text);
  text = text.replace(/<(script|style)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, ' ');
  text = text.replace(/<[^>]*>|[<>]/g, ' ');
  let printable = '';
  for (const ch of text) printable += printableChar(ch) ? ch : ' ';
  return cpSlice(collapse(printable), limit);
}

function parseRequest(params) {
  if (!isObject(params)) throw new CatalogQueryError('unsupported CMS query');
  const allowed = ['ac', 't', 'pg', 'wd', 'ids', 'f'];
  if (Object.keys(params).some((k) => !allowed.includes(k))) throw new CatalogQueryError('unsupported CMS query');
  const q = {};
  for (let [key, value] of Object.entries(params)) {
    if (Array.isArray(value) && value.length === 1) value = value[0];
    if (!isStrOrInt(value) || cpLength(String(value)) > 4096) throw new CatalogQueryError('invalid CMS parameter');
    q[key] = String(value);
  }
  const filters = q.f ?? '';
  delete q.f;
  if (filters !== '' && filters !== '{}') throw new CatalogQueryError('unsupported CMS filters');
  if (!Object.keys(q).length) return { query: {}, mode: 'home', ids: new Set() };
  const action = q.ac;
  delete q.ac;
  if (action !== 'detail') throw new CatalogQueryError('expected CMS detail action');
  const keys = Object.keys(q).sort().join(',');
  if (keys === 'ids') {
    const ids = q.ids.split(',');
    if (ids.length > MAX_ITEMS || !ids.every((i) => cmsId(i))) throw new CatalogQueryError('invalid CMS identifiers');
    const unique = [...new Set(ids)];
    return { query: { ac: 'detail', ids: unique.join(',') }, mode: 'detail', ids: new Set(unique) };
  }
  if (keys === 't' || keys === 'pg,t') {
    const page = q.pg ?? '1';
    if (!cmsId(q.t) || !/^[1-9][0-9]{0,4}$/.test(page)) throw new CatalogQueryError('invalid CMS category/page');
    return { query: { ac: 'detail', t: q.t, pg: page }, mode: 'category', ids: new Set() };
  }
  if (keys === 'wd') {
    const term = q.wd.trim();
    if (term.length > 0 && cpLength(term) <= 120 && isPrintable(q.wd)) {
      return { query: { ac: 'detail', wd: term }, mode: 'search', ids: new Set() };
    }
  }
  throw new CatalogQueryError('unsupported CMS query combination');
}

class Assets {
  constructor(base) {
    this.base = base;
    this.origins = new Map();
  }

  async url(value, poster = false) {
    if (typeof value !== 'string' || !(value.length > 0 && value.length <= 4096)) return null;
    // TVBox reads these characters as episode delimiters, alternate schemes or header suffixes.
    for (const ch of value) if (!printableChar(ch) || '\\|{}<>"#'.includes(ch)) return null;
    if (!poster && (!(value.startsWith('http://') || value.startsWith('https://')) || value.includes('$'))) return null;
    try {
      const joined = poster ? urljoin(this.base, value) : value;
      const u = joined && splitRaw(joined);
      if (!u || !['http', 'https'].includes(u.scheme) || u.netloc.includes('@')) return null;
      let host;
      try { host = new URL(joined).hostname; } catch { return null; }
      if (!host) return null;
      const decodedPath = unquote(u.path);
      const decodedQuery = unquote(u.query);
      const extensions = poster ? ['.jpg', '.jpeg', '.png', '.webp', '.gif', '.avif'] : ['.mp4', '.m3u8'];
      const path = poster ? u.path.toLowerCase() : u.path; // Android's direct-play matcher is case-sensitive.
      if (!extensions.some((ext) => path.endsWith(ext)) || GATE_PATH.test(decodedPath)) return null;
      if (decodedQuery.includes('://')
          || ['\r', '\n', '\\', '@Headers='].some((c) => (decodedPath + decodedQuery).includes(c))) return null;
      const origin = `${u.scheme}://${u.netloc}`;
      if (!this.origins.has(origin)) {
        if (this.origins.size >= MAX_ORIGINS) return null;
        // One DNS check per public origin per response; never download every poster or episode.
        this.origins.set(origin, null);
        const checked = splitRaw(await network.publicUrl(origin + '/'));
        this.origins.set(origin, checked.netloc);
      }
      const netloc = this.origins.get(origin);
      if (!netloc) return null;
      const query = quote(u.query, QUERY_SAFE);
      return `${u.scheme}://${netloc}${quote(u.path, URL_SAFE)}${query ? '?' + query : ''}`;
    } catch (error) {
      if (error instanceof ValueError) return null;
      throw error;
    }
  }
}

async function playback(row, assets) {
  const flags = row.vod_play_from;
  const routes = row.vod_play_url;
  if (typeof flags !== 'string' || typeof routes !== 'string') return {};
  const output = [];
  let budget = MAX_EPISODES;
  const flagList = flags.split('$$$').slice(0, 16);
  const routeList = routes.split('$$$').slice(0, 16);
  for (let n = 0; n < Math.min(flagList.length, routeList.length); n++) {
    const flag = flagList[n];
    if (!flag.trim() || PROTECTED.test(flag)) continue;
    const episodes = [];
    const entries = routeList[n].split('#').slice(0, MAX_EPISODES);
    for (let i = 0; i < entries.length; i++) {
      const at = entries[i].indexOf('$');
      let label = at < 0 ? '' : entries[i].slice(0, at);
      const url = at < 0 ? entries[i] : entries[i].slice(at + 1);
      if (PROTECTED.test(label)) continue;
      const media = await assets.url(url.trim());
      if (media) {
        label = cleanText(label, 72).replace(/\$/g, '').replace(/#/g, '') || `第${i + 1}集`;
        episodes.push(label + '$' + media);
        budget -= 1;
        if (budget === 0) break;
      }
    }
    if (episodes.length) output.push(episodes.join('#'));
    if (budget === 0) break;
  }
  if (!output.length) return {};
  return {
    vod_play_url: output.join('$$$'),
    vod_play_from: output.map((_, i) => `直连${i + 1}`).join('$$$'),
  };
}

function count(value, fallback) {
  if (isStrOrInt(value) && /^[0-9]{1,9}$/.test(String(value))) return Number(value);
  return fallback;
}

const C = module.exports = {
  JSON_LIMIT, CatalogQueryError, RestrictedCatalogError, assertCatalogueAllowed, restrictedLabel, restrictedConfig,
  restrictedCategory, restrictedEntry,
  withQuery, cmsId, cleanText, parseRequest,

  // Get one CMS JSON page. A detail response contains only IDs with direct HTTP media.
  // get(url, limit) resolves to [body, finalUrl, contentType]. Invalid requests or upstream
  // responses reject with a ValueError; a valid, empty search resolves normally.
  async catalog(api, params, get, { sameEndpoint = false } = {}) {
    const { query, mode, ids } = parseRequest(params);
    const target = await network.publicUrl(withQuery(await network.publicUrl(api), query));
    const [body, final] = await get(target, JSON_LIMIT);
    const base = await network.publicUrl(final);
    if (sameEndpoint && withQuery(base) !== withQuery(target)) throw new ValueError('catalogue endpoint changed');
    if (!Buffer.isBuffer(body) || body.length > JSON_LIMIT) throw new ValueError('invalid CMS response size');
    let obj;
    try { obj = parseJsonBytes(body); } catch { throw new ValueError('invalid CMS JSON'); }
    if (!isObject(obj) || !['1', '200'].includes(String(obj.code ?? '1'))) throw new ValueError('CMS request failed');
    C.assertCatalogueAllowed(obj);
    const result = {};
    if (mode === 'home') {
      if (!Array.isArray(obj.class)) throw new ValueError('CMS categories missing');
      result.class = [];
      for (const row of obj.class.slice(0, MAX_ITEMS)) {
        if (!isObject(row)) continue;
        const key = cmsId('type_id' in row ? row.type_id : row.id);
        const name = cleanText('type_name' in row ? row.type_name : row.name, 64);
        if (key && name) result.class.push({ type_id: key, type_name: name });
      }
      if (!result.class.length) throw new ValueError('no valid CMS categories');
    }
    const rows = 'list' in obj ? obj.list : (mode === 'home' ? [] : null);
    if (!Array.isArray(rows)) throw new ValueError('CMS item list missing');
    const assets = new Assets(base);
    const items = [];
    for (const row of rows.slice(0, MAX_ITEMS)) {
      if (!isObject(row)) continue;
      const key = cmsId(row.vod_id);
      const title = cleanText(row.vod_name, 160);
      if (!key || !title || (ids.size && !ids.has(key))) continue;
      if (['vod_pwd', 'vod_pwd_play', 'vod_points_play'].some((field) => !isBlank(row[field]))) continue;
      const item = { vod_id: key, vod_name: title };
      if (mode === 'detail') {
        const play = await playback(row, assets);
        if (!Object.keys(play).length) continue;
        Object.assign(item, play);
      }
      for (const [field, limit] of Object.entries(TEXT_FIELDS)) {
        const value = cleanText(row[field], limit);
        if (value) item[field] = value;
      }
      const category = cmsId(row.type_id);
      if (category) item.type_id = category;
      const pic = await assets.url(row.vod_pic, true);
      if (pic) item.vod_pic = pic;
      items.push(item);
    }
    Object.assign(result, {
      code: 1, page: count(obj.page, Number(query.pg ?? 1)), pagecount: count(obj.pagecount, 1),
      limit: count(obj.limit, items.length), total: count(obj.total, items.length), list: items,
    });
    return result;
  },
};
void C;
