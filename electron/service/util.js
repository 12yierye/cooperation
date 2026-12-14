'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');

function nowIso() {
  return new Date().toISOString();
}

function newId(prefix) {
  return `${prefix}_${crypto.randomBytes(4).toString('hex')}`;
}

function newToken() {
  return crypto.randomBytes(24).toString('base64url');
}

function humanSize(value) {
  let size = Number(value || 0);
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let index = 0;
  while (size >= 1024 && index < units.length - 1) {
    size /= 1024;
    index += 1;
  }
  return index === 0 ? `${Math.round(size)} B` : `${size.toFixed(1)} ${units[index]}`;
}

function addressRank(address) {
  if (address.startsWith('100.')) {
    const second = Number(address.split('.')[1]);
    if (second >= 64 && second <= 127) return 0;
  }
  if (address.startsWith('192.168.')) return 1;
  if (address.startsWith('10.')) return 2;
  if (address.startsWith('172.')) {
    const second = Number(address.split('.')[1]);
    if (second >= 16 && second <= 31) return 3;
  }
  return 5;
}

function localAddresses() {
  const found = [];
  const interfaces = os.networkInterfaces();
  for (const entries of Object.values(interfaces)) {
    for (const info of entries || []) {
      const family = info.family;
      if (family !== 'IPv4' && family !== 4) continue;
      if (info.internal) continue;
      if (info.address.startsWith('169.254.')) continue;
      found.push(info.address);
    }
  }
  return [...new Set(found)].sort((a, b) => addressRank(a) - addressRank(b) || a.localeCompare(b));
}

function makePairCode(hosts, port, shareId, token) {
  const payload = { v: 1, h: [...hosts], p: Number(port), s: shareId, t: token };
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

function parsePairCode(text) {
  let code = String(text || '').trim();
  if (!code) throw new Error('授权码为空');
  if (code.includes('://')) code = code.split('://')[1];
  code = code.replace(/\s+/g, '');
  let payload;
  try {
    payload = JSON.parse(Buffer.from(code, 'base64url').toString('utf8'));
  } catch {
    throw new Error('授权码格式不正确');
  }
  if (!payload || typeof payload !== 'object') throw new Error('授权码格式不正确');

  let hosts = payload.h || [];
  if (typeof hosts === 'string') hosts = [hosts];
  hosts = hosts.map((host) => String(host).trim()).filter(Boolean);
  const port = Number(payload.p);
  const shareId = String(payload.s || '').trim();
  const token = String(payload.t || '').trim();
  if (!hosts.length || !Number.isInteger(port) || port < 1 || port > 65535 || !shareId || !token) {
    throw new Error('授权码内容不完整');
  }
  return { hosts, port, shareId, token };
}

class Logger {
  constructor({ file = null, capacity = 800, onRecord = null } = {}) {
    this.buffer = [];
    this.capacity = capacity;
    this.seq = 0;
    this.onRecord = onRecord;
    this.stream = null;
    if (file) {
      this.stream = fs.createWriteStream(file, { flags: 'a' });
      this.stream.on('error', () => {});
    }
  }

  log(level, message, fields = {}) {
    this.seq += 1;
    const record = { seq: this.seq, ts: nowIso(), level, msg: message };
    for (const [key, value] of Object.entries(fields)) {
      if (value !== undefined && value !== null) record[key] = value;
    }
    this.buffer.push(record);
    if (this.buffer.length > this.capacity) this.buffer.shift();
    if (this.stream) {
      try {
        this.stream.write(`${JSON.stringify(record)}\n`);
      } catch {
        /* logging must never break a transfer */
      }
    }
    try {
      this.onRecord?.(record);
    } catch {
      /* ignore listener errors */
    }
    return record;
  }

  since(seq) {
    return this.buffer.filter((record) => record.seq > seq);
  }

  close() {
    if (this.stream) {
      try {
        this.stream.end();
      } catch {
        /* ignore */
      }
      this.stream = null;
    }
  }
}

module.exports = {
  nowIso,
  newId,
  newToken,
  humanSize,
  localAddresses,
  makePairCode,
  parsePairCode,
  Logger,
};
