'use strict';

const fs = require('node:fs');
const path = require('node:path');

const { Peer } = require('./client');
const { State, DEFAULT_PORT } = require('./state');
const { createPeerServer } = require('./server');
const { Hub } = require('./watcher');
const { Logger, humanSize, localAddresses, makePairCode, parsePairCode } = require('./util');
const { isInside, joinRel, normalizeRel } = require('./paths');

function listen(server, port, bind) {
  return new Promise((resolve, reject) => {
    let candidate = Number(port) || DEFAULT_PORT;
    const first = candidate;
    const attempt = () => {
      const onError = (error) => {
        server.removeListener('listening', onListening);
        if (error.code === 'EADDRINUSE' && candidate < first + 20) {
          candidate += 1;
          setTimeout(attempt, 60);
        } else {
          reject(error);
        }
      };
      const onListening = () => {
        server.removeListener('error', onError);
        resolve(server.address().port);
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(candidate, bind);
    };
    attempt();
  });
}

function normalizeExcludes(value) {
  let items = value;
  if (typeof items === 'string') items = items.split(/[,;\n]/);
  if (!Array.isArray(items)) return [];
  return [...new Set(items.map((item) => String(item).trim()).filter(Boolean))];
}

class HandoffService {
  constructor({ dataDir, version = '0.1.0' }) {
    this.dataDir = path.resolve(dataDir);
    this.version = version;
    this.state = new State(this.dataDir);
    this.logger = new Logger({ file: path.join(this.dataDir, 'handoff.log') });
    this.server = null;
    this.port = 0;
    this.hub = new Hub(this);
    this.uploadCount = 0;
  }

  async start({ port = this.state.data.port || DEFAULT_PORT, bind = '0.0.0.0' } = {}) {
    if (this.server) return this.port;
    this.server = createPeerServer({
      state: this.state,
      onUpload: (info) => this._noteUpload(info),
      onRename: (info) => this._noteRename(info),
    });
    this.port = await listen(this.server, port, bind);
    this.state.setPort(this.port);
    this.hub.startEnabled();
    this.logger.log('info', `Handoff 已启动，端口 ${this.port}`);
    return this.port;
  }

  _noteUpload({ share, rel, size }) {
    this.uploadCount += 1;
    if (this.uploadCount <= 20 || this.uploadCount % 50 === 0) {
      this.logger.log('ok', `收到 ${rel}（${humanSize(size)}）`, { share: share.id });
    }
  }

  _noteRename({ share, from, to }) {
    this.logger.log('info', `重命名 ${from} → ${to}`, { share: share.id });
  }

  addresses() {
    return localAddresses();
  }

  shareView(share) {
    const addresses = localAddresses();
    const port = this.port || this.state.data.port || DEFAULT_PORT;
    return {
      ...share,
      stats: { ...share.stats },
      pair: addresses.length ? makePairCode(addresses, port, share.id, share.token) : null,
    };
  }

  getState() {
    const snapshot = this.state.snapshot();
    const addresses = localAddresses();
    const port = this.port || snapshot.port;
    return {
      version: this.version,
      node: snapshot.nodeName,
      port,
      addresses,
      dataDir: this.dataDir,
      shares: snapshot.shares.map((share) => ({
        ...share,
        stats: { ...share.stats },
        pair: addresses.length ? makePairCode(addresses, port, share.id, share.token) : null,
      })),
      links: snapshot.links,
    };
  }

  logsSince(seq) {
    return this.logger.since(Number(seq) || 0);
  }

  /* ---------------------------------------------------------------- shares */

  createShare(payload = {}) {
    const raw = String(payload.path || '').trim();
    if (!raw) throw new Error('请选择要授权的文件夹');
    const target = path.resolve(raw);
    if (target === path.parse(target).root) throw new Error('不能共享磁盘根目录');
    if (isInside(target, this.dataDir) || isInside(this.dataDir, target)) {
      throw new Error('不能共享程序数据目录或其父目录');
    }
    try {
      fs.mkdirSync(target, { recursive: true });
    } catch (error) {
      throw new Error(`无法创建文件夹：${error.message}`);
    }
    if (!fs.statSync(target).isDirectory()) throw new Error('该路径不是文件夹');

    const name = String(payload.name || '').trim() || path.basename(target);
    const share = this.state.addShare({
      name,
      sharePath: target,
      allowDelete: Boolean(payload.allowDelete),
      allowMkdir: payload.allowMkdir !== false,
    });
    this.logger.log('ok', `新建共享：${share.name} → ${share.path}`, { share: share.id });
    return this.shareView(share);
  }

  deleteShare(shareId) {
    if (!this.state.removeShare(shareId)) throw new Error('授权不存在');
    this.logger.log('info', '已删除共享', { share: shareId });
  }

  rotateShare(shareId) {
    const share = this.state.rotateShare(shareId);
    if (!share) throw new Error('授权不存在');
    this.logger.log('info', '已重置授权码，旧授权码立即失效', { share: shareId });
    return this.shareView(share);
  }

  updateShare(shareId, payload = {}) {
    const share = this.state.getShare(shareId);
    if (!share) throw new Error('授权不存在');

    const rawPath = String(payload.path ?? share.path).trim();
    if (!rawPath) throw new Error('请选择文件夹');
    const target = path.resolve(rawPath);
    if (target === path.parse(target).root) throw new Error('不能使用磁盘根目录');
    if (isInside(target, this.dataDir) || isInside(this.dataDir, target)) {
      throw new Error('不能使用程序数据目录');
    }
    try {
      fs.mkdirSync(target, { recursive: true });
    } catch (error) {
      throw new Error(`无法使用该文件夹：${error.message}`);
    }
    if (!fs.statSync(target).isDirectory()) throw new Error('该路径不是文件夹');

    const name = String(payload.name ?? share.name).trim() || path.basename(target);
    const updated = this.state.updateShare(shareId, {
      name,
      path: target,
      allowDelete: payload.allowDelete !== undefined ? Boolean(payload.allowDelete) : share.allowDelete,
      allowMkdir: payload.allowMkdir !== undefined ? Boolean(payload.allowMkdir) : share.allowMkdir,
    });
    this.logger.log('ok', `已更新共享：${updated.name}`, { share: shareId });
    return this.shareView(updated);
  }

  openSharePath(shareId) {
    const share = this.state.getShare(shareId);
    if (!share) throw new Error('授权不存在');
    return share.path;
  }

  /* ----------------------------------------------------------------- links */

  async createLink(payload = {}) {
    let hosts;
    let port;
    let shareId;
    let token;

    const pairText = String(payload.pair || '').trim();
    if (pairText) {
      const pair = parsePairCode(pairText);
      hosts = pair.hosts;
      port = pair.port;
      shareId = pair.shareId;
      token = pair.token;
    } else {
      const host = String(payload.host || '').trim();
      shareId = String(payload.shareId || '').trim();
      token = String(payload.token || '').trim();
      port = Number(payload.port);
      if (!host || !shareId || !token || !Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error('请粘贴授权码，或填写地址、端口、共享 ID 和令牌');
      }
      hosts = [host];
    }

    const errors = [];
    let reachable = null;
    for (const host of hosts) {
      try {
        const peer = new Peer({ host, port, shareId, token, timeout: 5000 });
        const info = await peer.ping();
        reachable = { host, info };
        break;
      } catch (error) {
        errors.push(`${host}：${error.message}`);
      }
    }
    if (!reachable) throw new Error(`连接失败：${errors.slice(0, 3).join('；')}`);

    const rawLocal = String(payload.localDir || '').trim();
    if (!rawLocal) throw new Error('请选择要发送的文件夹');
    const localDir = path.resolve(rawLocal);
    if (localDir === path.parse(localDir).root) throw new Error('不能使用磁盘根目录');
    if (isInside(localDir, this.dataDir) || isInside(this.dataDir, localDir)) {
      throw new Error('不能使用程序数据目录');
    }
    try {
      fs.mkdirSync(localDir, { recursive: true });
    } catch (error) {
      throw new Error(`无法创建本地文件夹：${error.message}`);
    }
    if (!fs.statSync(localDir).isDirectory()) throw new Error('本地路径不是文件夹');

    let remoteSubdir;
    try {
      remoteSubdir = normalizeRel(payload.remoteSubdir || '');
    } catch (error) {
      throw new Error(`远端子目录：${error.message}`);
    }

    let excludes = normalizeExcludes(payload.excludes);

    const shareName = reachable.info && reachable.info.share ? reachable.info.share.name : shareId;
    const name = String(payload.name || '').trim() || `同步到 ${shareName}`;
    const link = this.state.addLink({
      name,
      host: reachable.host,
      port,
      shareId,
      token,
      localDir,
      remoteSubdir,
      mirrorDelete: Boolean(payload.mirrorDelete),
      excludes,
    });

    if (link.mirrorDelete && reachable.info && reachable.info.perms && !reachable.info.perms.delete) {
      this.logger.log('warn', '对方共享未开启删除权限，镜像删除不会生效', { link: link.id });
    }
    this.hub.start(link.id);
    this.logger.log('ok', `新建同步：${link.localDir} → ${reachable.host}:${port}/${remoteSubdir || '.'}`, {
      link: link.id,
    });
    return link;
  }

  updateLink(linkId, payload = {}) {
    const link = this.state.getLink(linkId);
    if (!link) throw new Error('同步不存在');

    const rawLocal = String(payload.localDir ?? link.localDir).trim();
    if (!rawLocal) throw new Error('请选择要发送的文件夹');
    const localDir = path.resolve(rawLocal);
    if (localDir === path.parse(localDir).root) throw new Error('不能使用磁盘根目录');
    if (isInside(localDir, this.dataDir) || isInside(this.dataDir, localDir)) {
      throw new Error('不能使用程序数据目录');
    }
    try {
      fs.mkdirSync(localDir, { recursive: true });
    } catch (error) {
      throw new Error(`无法使用该文件夹：${error.message}`);
    }
    if (!fs.statSync(localDir).isDirectory()) throw new Error('该路径不是文件夹');

    let remoteSubdir;
    try {
      remoteSubdir = normalizeRel(payload.remoteSubdir ?? link.remoteSubdir ?? '');
    } catch (error) {
      throw new Error(`子目录：${error.message}`);
    }

    const updated = this.state.updateLink(linkId, {
      name: String(payload.name ?? link.name).trim() || path.basename(localDir),
      localDir,
      remoteSubdir,
      mirrorDelete: payload.mirrorDelete !== undefined ? Boolean(payload.mirrorDelete) : link.mirrorDelete,
      excludes: payload.excludes !== undefined ? normalizeExcludes(payload.excludes) : link.excludes,
    });
    this.hub.restart(linkId);
    if (updated.enabled) this.state.setLinkStatus(linkId, 'connecting');
    this.logger.log('ok', `已更新任务：${updated.name}`, { link: linkId });
    return updated;
  }

  toggleLink(linkId, enabled) {
    const link = this.state.updateLink(linkId, { enabled: Boolean(enabled) });
    if (!link) throw new Error('同步不存在');
    if (link.enabled) {
      this.state.setLinkStatus(linkId, 'connecting');
      this.hub.start(linkId);
    } else {
      this.hub.stop(linkId);
      this.state.setLinkStatus(linkId, 'idle');
    }
    return link;
  }

  deleteLink(linkId) {
    this.hub.stop(linkId);
    if (!this.state.removeLink(linkId)) throw new Error('同步不存在');
    try {
      fs.rmSync(path.join(this.dataDir, `link-index-${linkId}.json`), { force: true });
    } catch {
      /* index cleanup is best effort */
    }
    this.logger.log('info', '已删除同步', { link: linkId });
  }

  syncLink(linkId) {
    if (!this.state.getLink(linkId)) throw new Error('同步不存在');
    this.hub.restart(linkId);
    this.state.setLinkStatus(linkId, 'connecting');
  }

  async testLink(linkId) {
    const link = this.state.getLink(linkId);
    if (!link) throw new Error('同步不存在');
    const peer = new Peer({
      host: link.host,
      port: link.port,
      shareId: link.shareId,
      token: link.token,
      timeout: 5000,
    });
    try {
      return await peer.ping();
    } catch (error) {
      throw new Error(`连接失败：${error.message}`);
    }
  }

  async mkdirRemote(linkId, relText) {
    const link = this.state.getLink(linkId);
    if (!link) throw new Error('同步不存在');
    const rel = normalizeRel(relText || '');
    if (!rel) throw new Error('请填写文件夹名');
    const target = joinRel(link.remoteSubdir, rel);
    const peer = new Peer({
      host: link.host,
      port: link.port,
      shareId: link.shareId,
      token: link.token,
      timeout: 10000,
    });
    try {
      await peer.mkdir(target);
    } catch (error) {
      throw new Error(`创建失败：${error.message}`);
    }
    this.logger.log('ok', `已在对方新建文件夹：${target}`, { link: linkId });
    return target;
  }

  stop() {
    this.hub.stopAll();
    if (this.server) {
      this.server.closeAllConnections?.();
      this.server.close();
      this.server = null;
    }
    this.state.close();
    this.logger.close();
  }
}

module.exports = { HandoffService };
