'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { newId, newToken, nowIso } = require('./util');

const DEFAULT_PORT = 8787;

const THEMES = ['dark', 'light', 'system'];
const CLOSE_ACTIONS = ['tray', 'quit'];
const DEFAULT_SETTINGS = { theme: 'dark', closeAction: 'tray', trayTipDismissed: false };

function normalizeSettings(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  return {
    theme: THEMES.includes(source.theme) ? source.theme : DEFAULT_SETTINGS.theme,
    closeAction: CLOSE_ACTIONS.includes(source.closeAction) ? source.closeAction : DEFAULT_SETTINGS.closeAction,
    trayTipDismissed: Boolean(source.trayTipDismissed),
  };
}

function emptyStats() {
  return { files: 0, bytes: 0, lastAt: null };
}

class State {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.file = path.join(dataDir, 'config.json');
    fs.mkdirSync(dataDir, { recursive: true });
    this.data = this._load();
    this.dirty = false;
    this.timer = setInterval(() => {
      if (this.dirty) this.save();
    }, 2000);
    this.timer.unref?.();
  }

  _load() {
    const defaults = {
      version: 1,
      nodeName: os.hostname() || 'handoff',
      port: DEFAULT_PORT,
      settings: { ...DEFAULT_SETTINGS },
      shares: [],
      links: [],
    };
    let raw = {};
    try {
      raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch {
      raw = {};
    }
    const data = { ...defaults, ...(raw && typeof raw === 'object' ? raw : {}) };
    data.settings = normalizeSettings(data.settings);
    if (!data.nodeName || typeof data.nodeName !== 'string') data.nodeName = defaults.nodeName;
    data.shares = (Array.isArray(data.shares) ? data.shares : []).filter((share) => share && typeof share === 'object');
    data.links = (Array.isArray(data.links) ? data.links : []).filter((link) => link && typeof link === 'object');

    for (const share of data.shares) {
      if (!share.token) share.token = newToken();
      share.allowDelete = Boolean(share.allowDelete);
      share.allowMkdir = share.allowMkdir !== false;
      share.stats = { ...emptyStats(), ...(share.stats || {}) };
    }
    for (const link of data.links) {
      link.enabled = link.enabled !== false;
      link.mirrorDelete = Boolean(link.mirrorDelete);
      link.excludes = Array.isArray(link.excludes) ? link.excludes : [];
      link.remoteSubdir = link.remoteSubdir || '';
      link.stats = { ...emptyStats(), ...(link.stats || {}) };
      link.status = {
        state: (link.status && link.status.state) || 'idle',
        lastError: (link.status && link.status.lastError) || null,
      };
    }
    return data;
  }

  save() {
    this.dirty = false;
    const payload = JSON.stringify(this.data, null, 2);
    const tmp = `${this.file}.tmp`;
    try {
      fs.writeFileSync(tmp, payload, 'utf8');
      fs.renameSync(tmp, this.file);
    } catch {
      this.dirty = true;
    }
  }

  markDirty() {
    this.dirty = true;
  }

  snapshot() {
    return JSON.parse(JSON.stringify(this.data));
  }

  setPort(port) {
    this.data.port = Number(port) || DEFAULT_PORT;
    this.dirty = true;
  }

  /* -------------------------------------------------------------- settings */

  settingsView() {
    return { ...this.data.settings, nodeName: this.data.nodeName };
  }

  updateSettings(fields = {}) {
    const next = {};
    if (fields.theme !== undefined) {
      if (!THEMES.includes(fields.theme)) throw new Error('主题设置无效');
      next.theme = fields.theme;
    }
    if (fields.closeAction !== undefined) {
      if (!CLOSE_ACTIONS.includes(fields.closeAction)) throw new Error('关闭行为设置无效');
      next.closeAction = fields.closeAction;
    }
    if (fields.trayTipDismissed !== undefined) {
      next.trayTipDismissed = Boolean(fields.trayTipDismissed);
    }
    if (fields.nodeName !== undefined) {
      const name = String(fields.nodeName).trim();
      if (!name) throw new Error('节点名称不能为空');
      if (name.length > 32) throw new Error('节点名称不能超过 32 个字');
      this.data.nodeName = name;
    }
    this.data.settings = { ...this.data.settings, ...next };
    this.dirty = true;
    return this.settingsView();
  }

  /* ---------------------------------------------------------------- shares */

  getShare(shareId) {
    return this.data.shares.find((share) => share.id === shareId) || null;
  }

  addShare({ name, sharePath, allowDelete, allowMkdir }) {
    const share = {
      id: newId('sh'),
      name: name || path.basename(sharePath) || '共享文件夹',
      path: sharePath,
      token: newToken(),
      allowDelete: Boolean(allowDelete),
      allowMkdir: allowMkdir !== false,
      createdAt: nowIso(),
      stats: emptyStats(),
    };
    this.data.shares.push(share);
    this.dirty = true;
    return JSON.parse(JSON.stringify(share));
  }

  removeShare(shareId) {
    const before = this.data.shares.length;
    this.data.shares = this.data.shares.filter((share) => share.id !== shareId);
    if (this.data.shares.length !== before) {
      this.dirty = true;
      return true;
    }
    return false;
  }

  rotateShare(shareId) {
    const share = this.getShare(shareId);
    if (!share) return null;
    share.token = newToken();
    this.dirty = true;
    return JSON.parse(JSON.stringify(share));
  }

  updateShare(shareId, fields) {
    const share = this.getShare(shareId);
    if (!share) return null;
    for (const key of ['name', 'path', 'allowDelete', 'allowMkdir']) {
      if (Object.prototype.hasOwnProperty.call(fields, key)) share[key] = fields[key];
    }
    this.dirty = true;
    return JSON.parse(JSON.stringify(share));
  }

  touchShare(shareId, bytes) {
    const share = this.getShare(shareId);
    if (!share) return;
    share.stats = share.stats || emptyStats();
    share.stats.files += 1;
    share.stats.bytes += Number(bytes) || 0;
    share.stats.lastAt = nowIso();
    this.dirty = true;
  }

  /* ----------------------------------------------------------------- links */

  getLink(linkId) {
    return this.data.links.find((link) => link.id === linkId) || null;
  }

  addLink(fields) {
    const link = {
      id: newId('ln'),
      name: fields.name,
      host: fields.host,
      port: Number(fields.port),
      shareId: fields.shareId,
      token: fields.token,
      localDir: fields.localDir,
      remoteSubdir: fields.remoteSubdir || '',
      enabled: true,
      mirrorDelete: Boolean(fields.mirrorDelete),
      excludes: Array.isArray(fields.excludes) ? fields.excludes : [],
      createdAt: nowIso(),
      stats: emptyStats(),
      status: { state: 'idle', lastError: null },
    };
    this.data.links.push(link);
    this.dirty = true;
    return JSON.parse(JSON.stringify(link));
  }

  updateLink(linkId, fields) {
    const link = this.getLink(linkId);
    if (!link) return null;
    for (const [key, value] of Object.entries(fields)) {
      if (['status', 'stats', 'token', 'id'].includes(key)) continue;
      link[key] = value;
    }
    this.dirty = true;
    return JSON.parse(JSON.stringify(link));
  }

  removeLink(linkId) {
    const before = this.data.links.length;
    this.data.links = this.data.links.filter((link) => link.id !== linkId);
    if (this.data.links.length !== before) {
      this.dirty = true;
      return true;
    }
    return false;
  }

  setLinkStatus(linkId, statusState, error = null) {
    const link = this.getLink(linkId);
    if (!link) return;
    const current = link.status || {};
    if (current.state === statusState && (current.lastError || null) === (error || null)) return;
    link.status = { state: statusState, lastError: error || null };
    this.dirty = true;
  }

  touchLink(linkId, bytes) {
    const link = this.getLink(linkId);
    if (!link) return;
    link.stats = link.stats || emptyStats();
    link.stats.files += 1;
    link.stats.bytes += Number(bytes) || 0;
    link.stats.lastAt = nowIso();
    this.dirty = true;
  }

  close() {
    clearInterval(this.timer);
    this.save();
  }
}

module.exports = { State, DEFAULT_PORT };
