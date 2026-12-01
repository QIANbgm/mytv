'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { ValueError } = require('./util');

function atomicJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = file + '.' + crypto.randomBytes(6).toString('hex') + '.tmp';
  let fd;
  try {
    fd = fs.openSync(temp, 'wx', 0o600);
    fs.writeFileSync(fd, JSON.stringify(value));
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(temp, file);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    fs.rmSync(temp, { force: true });
  }
}

function readJson(file, max) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    if (size > max) throw new ValueError('JSON file too large');
    const data = Buffer.alloc(max + 1);
    const count = fs.readSync(fd, data, 0, max + 1, 0);
    if (count > max) throw new ValueError('JSON file too large');
    return JSON.parse(data.subarray(0, count).toString('utf8'));
  } finally { fs.closeSync(fd); }
}

module.exports = { atomicJson, readJson };
