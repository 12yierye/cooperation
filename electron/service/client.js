'use strict';

const fs = require('node:fs');
const http = require('node:http');

const { stripBrackets } = require('./util');

class PeerError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'PeerError';
    this.status = status;
  }
}

class Peer {
  constructor({ host, port, shareId, token, timeout = 30000, node = '' }) {
    this.host = stripBrackets(host);
    this.port = Number(port);
    this.shareId = shareId;
    this.token = token;
    this.timeout = timeout;
    this.node = String(node || '').trim();
  }

  _nodeHeader() {
    if (!this.node) return {};
    try {
      return { 'X-Handoff-Node': encodeURIComponent(this.node) };
    } catch {
      return {};
    }
  }

  _path(suffix) {
    return `/api/v1/shares/${encodeURIComponent(this.shareId)}${suffix}`;
  }

  _request(method, suffix, body = null) {
    return new Promise((resolve, reject) => {
      const payload = body ? Buffer.from(JSON.stringify(body), 'utf8') : null;
      const headers = {
        Authorization: `Bearer ${this.token}`,
        Accept: 'application/json',
        ...this._nodeHeader(),
      };
      if (payload) {
        headers['Content-Type'] = 'application/json';
        headers['Content-Length'] = payload.length;
      }
      const request = http.request(
        {
          host: this.host,
          port: this.port,
          path: this._path(suffix),
          method,
          headers,
        },
        (response) => {
          const chunks = [];
          response.on('data', (chunk) => chunks.push(chunk));
          response.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8');
            if (response.statusCode >= 400) {
              reject(new PeerError(errorMessage(raw, response.statusCode), response.statusCode));
              return;
            }
            if (!raw) {
              resolve({});
              return;
            }
            try {
              resolve(JSON.parse(raw));
            } catch {
              resolve({});
            }
          });
        },
      );
      request.setTimeout(this.timeout, () => request.destroy(new Error('连接超时')));
      request.on('error', reject);
      if (payload) request.write(payload);
      request.end();
    });
  }

  ping() {
    return this._request('GET', '/ping');
  }

  async manifest() {
    const payload = await this._request('GET', '/manifest');
    const files = payload && typeof payload.files === 'object' && payload.files ? payload.files : {};
    const cleaned = {};
    for (const [rel, meta] of Object.entries(files)) {
      if (!Array.isArray(meta) || meta.length !== 2) continue;
      cleaned[rel] = [Number(meta[0]), Number(meta[1])];
    }
    return { files: cleaned, truncated: Boolean(payload && payload.truncated) };
  }

  mkdir(rel) {
    return this._request('POST', '/mkdir', { path: rel });
  }

  rmdir(rel) {
    return this._request('POST', '/rmdir', { path: rel });
  }

  rename(from, to) {
    return this._request('POST', '/rename', { from, to });
  }

  deleteFile(rel) {
    return this._request('DELETE', `/file?path=${encodeURIComponent(rel)}`);
  }

  upload(rel, localPath) {
    return new Promise((resolve, reject) => {
      let stat;
      try {
        stat = fs.statSync(localPath);
      } catch (error) {
        reject(error);
        return;
      }
      let stream = null;
      const request = http.request(
        {
          host: this.host,
          port: this.port,
          path: this._path(`/file?path=${encodeURIComponent(rel)}`),
          method: 'PUT',
          headers: {
            Authorization: `Bearer ${this.token}`,
            'Content-Length': stat.size,
            'X-Handoff-Mtime': String(Math.round(stat.mtimeMs)),
            'Content-Type': 'application/octet-stream',
            ...this._nodeHeader(),
          },
        },
        (response) => {
          const chunks = [];
          response.on('data', (chunk) => chunks.push(chunk));
          response.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8');
            if (response.statusCode >= 400) {
              reject(new PeerError(errorMessage(raw, response.statusCode), response.statusCode));
            } else {
              resolve({ size: stat.size });
            }
          });
        },
      );
      request.setTimeout(Math.max(this.timeout, 180000), () => request.destroy(new Error('上传超时')));
      request.on('error', (error) => {
        stream?.destroy();
        reject(error);
      });

      stream = fs.createReadStream(localPath);
      stream.on('error', (error) => {
        request.destroy(error);
        reject(error);
      });
      stream.pipe(request);
    });
  }
}

function errorMessage(raw, status) {
  const text = String(raw || '').trim();
  try {
    const payload = JSON.parse(text);
    if (payload && payload.error) return String(payload.error);
  } catch {
    /* not JSON */
  }
  return text.slice(0, 300) || `HTTP ${status}`;
}

module.exports = { Peer, PeerError };
