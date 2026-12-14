'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');

const { normalizeRel, safeJoin } = require('./paths');

const MAX_UPLOAD = Number(process.env.HANDOFF_MAX_MB || 8192) * 1024 * 1024;
const MANIFEST_LIMIT = 200000;
const ROUTE = /^\/api\/v1\/shares\/([A-Za-z0-9_-]{1,64})\/(ping|manifest|file|mkdir|rename)$/;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function tokenEquals(left, right) {
  const a = Buffer.from(String(left || ''), 'utf8');
  const b = Buffer.from(String(right || ''), 'utf8');
  return a.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b);
}

function sendJson(res, status, payload, close = false) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  };
  if (close) headers.Connection = 'close';
  res.writeHead(status, headers);
  res.end(body);
}

function readJson(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new HttpError(413, '请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const payload = JSON.parse(raw);
        resolve(payload && typeof payload === 'object' ? payload : {});
      } catch {
        reject(new HttpError(400, '请求不是合法的 JSON'));
      }
    });
    req.on('error', reject);
  });
}

async function buildManifest(root) {
  const files = {};
  let count = 0;

  async function visit(dir, relativeDir) {
    let entries;
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.handoff')) continue;
      const rel = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        await visit(full, rel);
        continue;
      }
      if (!entry.isFile()) continue;
      let info;
      try {
        info = await fs.promises.stat(full);
      } catch {
        continue;
      }
      files[rel] = [info.size, Math.round(info.mtimeMs)];
      count += 1;
      if (count > MANIFEST_LIMIT) throw new HttpError(413, '文件过多');
    }
  }

  await visit(root, '');
  return files;
}

function bearer(req) {
  const header = String(req.headers.authorization || '');
  if (header.toLowerCase().startsWith('bearer ')) return header.slice(7).trim();
  return String(req.headers['x-handoff-token'] || '').trim();
}

function relativePath(value) {
  try {
    return normalizeRel(value);
  } catch (error) {
    throw new HttpError(400, error.message);
  }
}

function resolveSafe(root, rel) {
  try {
    return safeJoin(root, rel);
  } catch (error) {
    throw new HttpError(400, error.message);
  }
}

async function assertRealInside(root, target) {
  let rootReal;
  let parentReal;
  try {
    rootReal = await fs.promises.realpath(root);
    parentReal = await fs.promises.realpath(path.dirname(target));
  } catch (error) {
    throw new HttpError(400, `路径不可用：${error.message}`);
  }
  const relative = path.relative(rootReal, parentReal);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new HttpError(400, '路径越界');
  }
}

async function handleRequest({ req, res, state, onUpload, onRename }) {
  const url = new URL(req.url, 'http://localhost');
  const match = url.pathname.match(ROUTE);
  if (!match) {
    sendJson(res, 404, { ok: false, error: 'Not found' });
    return;
  }
  const share = state.getShare(match[1]);
  if (!share) {
    sendJson(res, 404, { ok: false, error: '授权不存在' });
    return;
  }
  if (!tokenEquals(bearer(req), share.token)) {
    await new Promise((resolve) => setTimeout(resolve, 150));
    throw new HttpError(401, '授权码无效');
  }

  const action = match[2];
  if (action === 'ping') {
    if (req.method !== 'GET') throw new HttpError(405, '方法不允许');
    sendJson(res, 200, {
      ok: true,
      node: state.data.nodeName,
      share: { id: share.id, name: share.name },
      perms: { delete: share.allowDelete, mkdir: share.allowMkdir },
    });
    return;
  }

  if (action === 'manifest') {
    if (req.method !== 'GET') throw new HttpError(405, '方法不允许');
    const files = await buildManifest(share.path);
    sendJson(res, 200, { ok: true, files });
    return;
  }

  if (action === 'mkdir') {
    if (req.method !== 'POST') throw new HttpError(405, '方法不允许');
    if (!share.allowMkdir) throw new HttpError(403, '不允许新建文件夹');
    const body = await readJson(req);
    const rel = relativePath(body.path || '');
    if (!rel) throw new HttpError(400, '缺少 path');
    const target = resolveSafe(share.path, rel);
    await fs.promises.mkdir(target, { recursive: true });
    await assertRealInside(share.path, target);
    sendJson(res, 200, { ok: true, path: rel });
    return;
  }

  if (action === 'rename') {
    if (req.method !== 'POST') throw new HttpError(405, '方法不允许');
    const body = await readJson(req);
    const from = relativePath(body.from || '');
    const to = relativePath(body.to || '');
    if (!from || !to) throw new HttpError(400, '缺少路径');
    if (from === to) {
      sendJson(res, 200, { ok: true, from, to });
      return;
    }
    const source = resolveSafe(share.path, from);
    const target = resolveSafe(share.path, to);
    let info = null;
    try {
      info = await fs.promises.stat(source);
    } catch (error) {
      if (error.code === 'ENOENT') throw new HttpError(404, '原文件不存在');
      throw new HttpError(400, `读取失败：${error.message}`);
    }
    await assertRealInside(share.path, source);
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    await assertRealInside(share.path, target);
    try {
      try {
        await fs.promises.rename(source, target);
      } catch (error) {
        // Windows 的 rename 遇到已存在的目标会直接失败，先移除再重试
        if (process.platform !== 'win32' || (error.code !== 'EEXIST' && error.code !== 'EPERM')) throw error;
        await fs.promises.rm(target, { force: true });
        await fs.promises.rename(source, target);
      }
    } catch (error) {
      throw new HttpError(400, `重命名失败：${error.message}`);
    }
    onRename?.({ share, from, to, size: info.size });
    sendJson(res, 200, { ok: true, from, to });
    return;
  }

  if (action === 'file') {
    if (req.method === 'PUT') {
      await handleUpload({ req, res, state, share, url, onUpload });
      return;
    }
    if (req.method === 'DELETE') {
      if (!share.allowDelete) throw new HttpError(403, '不允许删除文件');
      const rel = relativePath(url.searchParams.get('path') || '');
      if (!rel) throw new HttpError(400, '缺少 path');
      const target = resolveSafe(share.path, rel);
      let info = null;
      try {
        info = await fs.promises.stat(target);
      } catch (error) {
        if (error.code !== 'ENOENT') throw new HttpError(400, `删除失败：${error.message}`);
      }
      if (info && info.isDirectory()) throw new HttpError(400, '目标是一个文件夹');
      if (info) {
        await assertRealInside(share.path, target);
        await fs.promises.unlink(target);
      }
      sendJson(res, 200, { ok: true, path: rel });
      return;
    }
    throw new HttpError(405, '方法不允许');
  }

  throw new HttpError(404, 'Not found');
}

async function handleUpload({ req, res, state, share, url, onUpload }) {
  const rawLength = req.headers['content-length'];
  const length = Number(rawLength);
  if (!Number.isFinite(length) || length < 0) throw new HttpError(411, '缺少 Content-Length');
  if (length > MAX_UPLOAD) throw new HttpError(413, '文件超过单文件大小上限');

  const rel = relativePath(url.searchParams.get('path') || '');
  if (!rel) throw new HttpError(400, '缺少 path');
  const dest = resolveSafe(share.path, rel);
  const parent = path.dirname(dest);
  await fs.promises.mkdir(parent, { recursive: true });
  await assertRealInside(share.path, dest);

  let existing = null;
  try {
    existing = await fs.promises.stat(dest);
  } catch (error) {
    if (error.code !== 'ENOENT') throw new HttpError(400, `目标不可写：${error.message}`);
  }
  if (existing && existing.isDirectory()) throw new HttpError(400, '目标是一个文件夹');

  const tmp = path.join(parent, `.handoff-${crypto.randomUUID()}.part`);
  try {
    await pipeline(req, fs.createWriteStream(tmp));
    await fs.promises.rename(tmp, dest);
  } catch (error) {
    await fs.promises.rm(tmp, { force: true }).catch(() => {});
    throw new HttpError(400, `写入失败：${error.message}`);
  }

  const mtime = Number(req.headers['x-handoff-mtime']);
  if (Number.isFinite(mtime) && mtime > 0) {
    try {
      const date = new Date(mtime);
      await fs.promises.utimes(dest, date, date);
    } catch {
      /* mtime is best effort */
    }
  }

  state.touchShare(share.id, length);
  onUpload?.({ share, rel, size: length });
  sendJson(res, 200, { ok: true, path: rel, size: length });
}

function createPeerServer({ state, onUpload, onRename }) {
  const server = http.createServer((req, res) => {
    handleRequest({ req, res, state, onUpload, onRename }).catch((error) => {
      const status = error instanceof HttpError ? error.status : 500;
      const message = error instanceof HttpError ? error.message : `服务器内部错误：${error.message}`;
      try {
        if (!res.headersSent) {
          sendJson(res, status, { ok: false, error: message }, true);
        } else {
          res.destroy();
        }
      } catch {
        res.destroy();
      }
    });
  });
  server.requestTimeout = 0;
  server.headersTimeout = 60000;
  server.keepAliveTimeout = 5000;
  server.timeout = 600000;
  return server;
}

module.exports = { createPeerServer, HttpError, MAX_UPLOAD };
