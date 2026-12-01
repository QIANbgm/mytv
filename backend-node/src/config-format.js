'use strict';
const { ValueError, decodeUtf8 } = require('./util');

function jsonWithComments(body) {
  // Preserve quoted URL strings while removing JSONC comments and valid trailing commas.
  const quoted = '"(?:[^"\\\\]|\\\\.)*"';
  const source = decodeUtf8(body);
  const comments = new RegExp(`${quoted}|//[^\\r\\n]*|/\\*[\\s\\S]*?\\*/`, 'g');
  const clean = source.replace(comments, (text) => text.startsWith('"') ? text : ' ');
  const tokens = clean.match(new RegExp(`${quoted}|\\s+|.`, 'gs')) || [];
  const output = [];
  let prior = '';
  for (const token of tokens) {
    if (/^\s+$/.test(token)) { output.push(token); continue; }
    if ((token === ']' || token === '}') && prior === ',') {
      let pos = output.length - 1;
      while (pos >= 0 && /^\s+$/.test(output[pos])) pos--;
      let before = pos - 1;
      while (before >= 0 && /^\s+$/.test(output[before])) before--;
      if (before >= 0 && !['[', '{', ',', ':'].includes(output[before])) output[pos] = ' ';
    }
    prior = token;
    output.push(token);
  }
  let obj;
  try { obj = JSON.parse(output.join('')); } catch { throw new ValueError('无效 JSON 配置'); }
  return obj;
}

module.exports = { jsonWithComments };
