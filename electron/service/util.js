'use strict';

const crypto = require('node:crypto');
const dgram = require('node:dgram');
const fs = require('node:fs');
const net = require('node:net');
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
  if (address.includes(':')) {
    const lower = address.toLowerCase();
    if (lower.startsWith('fc') || lower.startsWith('fd')) return 4;
    return 5;
  }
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
  return 3.5;
}

function isLinkLocalV6(address) {
  const lower = String(address || '').toLowerCase();
  return lower.startsWith('fe8') || lower.startsWith('fe9') || lower.startsWith('fea') || lower.startsWith('feb');
}

function localAddresses() {
  const found = [];
  const interfaces = os.networkInterfaces();
  for (const entries of Object.values(interfaces)) {
    for (const info of entries || []) {
      const family = info.family;
      if (info.internal) continue;
      if (family === 'IPv4' || family === 4) {
        if (info.address.startsWith('169.254.')) continue;
        found.push(info.address);
      } else if (family === 'IPv6' || family === 6) {
        // 链路本地地址需要网卡作用域，可用性太差，暂不收录
        if (isLinkLocalV6(info.address)) continue;
        found.push(info.address);
      }
    }
  }
  return [...new Set(found)].sort((a, b) => addressRank(a) - addressRank(b) || a.localeCompare(b));
}

function isIPv6(host) {
  return net.isIP(String(host || '')) === 6 || String(host || '').includes(':');
}

function stripBrackets(host) {
  const text = String(host || '').trim();
  if (text.startsWith('[') && text.endsWith(']')) return text.slice(1, -1);
  return text;
}

function formatHostPort(host, port) {
  const value = stripBrackets(host);
  return isIPv6(value) ? `[${value}]:${port}` : `${value}:${port}`;
}

// 把用户输入的地址拆成 host + 可选 port，兼容 [::1]:8787 / 192.168.1.5:8787 / http://host/
function parseHostInput(text) {
  let raw = String(text || '').trim();
  if (!raw) return { host: '', port: null };
  raw = raw.replace(/^[a-z]+:\/\//i, '').replace(/\/+$/, '');
  const bracketed = raw.match(/^\[([^\]]+)\](?::(\d+))?$/);
  if (bracketed) {
    const port = bracketed[2] ? Number(bracketed[2]) : null;
    return { host: bracketed[1], port: Number.isInteger(port) ? port : null };
  }
  const colons = (raw.match(/:/g) || []).length;
  if (colons === 1) {
    const [host, portText] = raw.split(':');
    if (/^\d+$/.test(portText)) {
      const port = Number(portText);
      return { host, port: Number.isInteger(port) ? port : null };
    }
  }
  return { host: raw, port: null };
}

// 让系统按路由表选出口：UDP connect 不会真的发包，返回的本地地址就是访问该目标时使用的网卡地址
function localAddressFor(host, timeout = 800) {
  return new Promise((resolve) => {
    const target = stripBrackets(host);
    if (!target) {
      resolve(null);
      return;
    }
    const family = net.isIP(target) === 6 ? 'udp6' : 'udp4';
    let socket = null;
    let done = false;
    let timer = null;
    const finish = (value) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      try {
        socket?.close();
      } catch {
        /* ignore */
      }
      resolve(value || null);
    };
    try {
      socket = dgram.createSocket(family);
      socket.once('error', () => finish(null));
      socket.connect(9, target, () => {
        try {
          finish(socket.address().address);
        } catch {
          finish(null);
        }
      });
      timer = setTimeout(() => finish(null), timeout);
      timer.unref?.();
    } catch {
      finish(null);
    }
  });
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
  hosts = hosts.map((host) => stripBrackets(host)).filter(Boolean);
  const port = Number(payload.p);
  const shareId = String(payload.s || '').trim();
  const token = String(payload.t || '').trim();
  if (!hosts.length || !Number.isInteger(port) || port < 1 || port > 65535 || !shareId || !token) {
    throw new Error('授权码内容不完整');
  }
  return { hosts, port, shareId, token };
}

const MAX_LOG_BYTES = 5 * 1024 * 1024;

class Logger {
  constructor({ file = null, capacity = 800, onRecord = null, maxBytes = MAX_LOG_BYTES } = {}) {
    this.buffer = [];
    this.capacity = capacity;
    this.seq = 0;
    this.onRecord = onRecord;
    this.file = file;
    this.maxBytes = maxBytes;
    this.written = 0;
    this.stream = null;
    if (file) {
      this._open();
    }
  }

  _open() {
    if (!this.file) return;
    try {
      this.written = fs.existsSync(this.file) ? fs.statSync(this.file).size : 0;
    } catch {
      this.written = 0;
    }
    this.stream = fs.createWriteStream(this.file, { flags: 'a' });
    this.stream.on('error', () => {});
  }

  _rotate() {
    if (!this.file) return;
    try {
      this.stream?.end();
      this.stream = null;
      fs.rmSync(`${this.file}.1`, { force: true });
      fs.renameSync(this.file, `${this.file}.1`);
    } catch {
      /* 轮转失败不阻塞写入 */
    }
    this._open();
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
      if (this.written >= this.maxBytes) this._rotate();
      try {
        const line = `${JSON.stringify(record)}\n`;
        this.written += Buffer.byteLength(line);
        this.stream.write(line);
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
  localAddressFor,
  isIPv6,
  stripBrackets,
  formatHostPort,
  parseHostInput,
  makePairCode,
  parsePairCode,
  Logger,
};
