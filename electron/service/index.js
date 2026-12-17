'use strict';

const fs = require('node:fs');
const path = require('node:path');

const { Peer } = require('./client');
const { State, DEFAULT_PORT } = require('./state');
const { createPeerServer } = require('./server');
const { Hub } = require('./watcher');
const { Logger, humanSize, localAddresses, localAddressFor, makePairCode, parsePairCode, parseHostInput, formatHostPort } = require('./util');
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
    this.net = { addresses: localAddresses(), primary: null, peers: new Map(), at: 0 };
    this.lastSeenLocal = null;
    this._refreshing = false;
  }

  async start({ port = this.state.data.port || DEFAULT_PORT, bind = '::' } = {}) {
    if (this.server) return this.port;
    this.server = createPeerServer({
      state: this.state,
      onUpload: (info) => this._noteUpload(info),
      onRename: (info) => this._noteRename(info),
    });
    try {
      this.port = await listen(this.server, port, bind);
    } catch (error) {
      // 系统禁用 IPv6 时退回纯 IPv4 监听
      if (bind === '::' && ['EAFNOSUPPORT', 'EADDRNOTAVAIL', 'EINVAL'].includes(error.code)) {
        this.port = await listen(this.server, port, '0.0.0.0');
      } else {
        throw error;
      }
    }
    this.state.setPort(this.port);
    await this.refreshNetwork().catch(() => {});
    this.hub.startEnabled();
    this.logger.log('info', `Handoff 已启动，端口 ${this.port}`);
    return this.port;
  }

  /* --------------------------------------------------------------- network */

  // 根据路由探测“访问某个对端时本机实际使用的网卡地址”，避免多网卡 / VPN 下显示错网段 IP
  async refreshNetwork() {
    const addresses = localAddresses();
    const probes = ['223.5.5.5', '8.8.8.8', '1.1.1.1', '2400:3200::1', '2001:4860:4860::8888'];
    const probeResults = await Promise.all(probes.map((probe) => localAddressFor(probe, 500)));
    const primary = probeResults.find(Boolean) || null;
    const ordered = primary && addresses.includes(primary)
      ? [primary, ...addresses.filter((item) => item !== primary)]
      : addresses.slice();
    const hosts = [...new Set((this.state.data.links || []).map((link) => link.host).filter(Boolean))];
    const peerResults = await Promise.all(hosts.map((host) => localAddressFor(host, 600)));
    const peers = new Map();
    hosts.forEach((host, index) => {
      if (peerResults[index]) peers.set(host, peerResults[index]);
    });
    this.net = { addresses: ordered, primary: primary || ordered[0] || null, peers, at: Date.now() };
    return this.net;
  }

  _refreshNetworkSoon() {
    if (this._refreshing) return;
    if (Date.now() - this.net.at < 5000) return;
    this._refreshing = true;
    this.refreshNetwork()
      .catch(() => {})
      .finally(() => {
        this._refreshing = false;
      });
  }

  orderAddresses(preferred) {
    const base = this.net.addresses || [];
    if (!preferred) return base.slice();
    return [preferred, ...base.filter((item) => item !== preferred)];
  }

  displayAddressFor(links) {
    const linked = (links || []).find((link) => {
      if (!link.enabled || !link.localAddress) return false;
      return !link.localAddress.startsWith('127.') && !link.localAddress.startsWith('::1');
    });
    if (linked) return linked.localAddress;
    if (this.lastSeenLocal) return this.lastSeenLocal;
    return this.net.primary || (this.net.addresses || [])[0] || null;
  }

  _viewAddresses() {
    const links = (this.state.data.links || []).map((link) => ({
      enabled: link.enabled !== false,
      localAddress: this.net.peers.get(link.host) || null,
    }));
    return this.orderAddresses(this.displayAddressFor(links));
  }

  _noteUpload({ share, rel, size, by, localAddress }) {
    // 记住对方实际连进来的本机地址：之后左下角显示的就是与发送方同局域网的那个 IP
    if (localAddress && !localAddress.startsWith('127.') && localAddress !== '::1') {
      this.lastSeenLocal = localAddress;
    }
    this.uploadCount += 1;
    if (this.uploadCount <= 20 || this.uploadCount % 50 === 0) {
      const suffix = by ? ` · 来自 ${by}` : '';
      this.logger.log('ok', `收到 ${rel}（${humanSize(size)}）${suffix}`, { share: share.id, by: by || null });
    }
  }

  _noteRename({ share, from, to, by }) {
    const suffix = by ? `（来自 ${by}）` : '';
    this.logger.log('info', `重命名 ${from} → ${to}${suffix}`, { share: share.id, by: by || null });
  }

  addresses() {
    return this._viewAddresses();
  }

  shareView(share) {
    const addresses = this._viewAddresses();
    const port = this.port || this.state.data.port || DEFAULT_PORT;
    return {
      ...share,
      stats: { ...share.stats },
      pair: addresses.length ? makePairCode(addresses, port, share.id, share.token) : null,
    };
  }

  getState() {
    this._refreshNetworkSoon();
    const snapshot = this.state.snapshot();
    const port = this.port || snapshot.port;
    const links = snapshot.links.map((link) => ({
      ...link,
      stats: { ...link.stats },
      localAddress: this.net.peers.get(link.host) || null,
    }));
    const displayAddress = this.displayAddressFor(links);
    const addresses = this.orderAddresses(displayAddress);
    return {
      version: this.version,
      node: snapshot.nodeName,
      port,
      addresses,
      displayAddress,
      dataDir: this.dataDir,
      settings: this.state.settingsView(),
      shares: snapshot.shares.map((share) => ({
        ...share,
        stats: { ...share.stats },
        pair: addresses.length ? makePairCode(addresses, port, share.id, share.token) : null,
      })),
      links,
    };
  }

  logsSince(seq) {
    return this.logger.since(Number(seq) || 0);
  }

  /* -------------------------------------------------------------- settings */

  updateSettings(payload = {}) {
    const before = this.state.data.nodeName;
    const view = this.state.updateSettings(payload);
    if (view.nodeName !== before) {
      // 让发送方标识立即生效
      this.hub.restartAll();
    }
    this.logger.log('info', '设置已更新');
    return view;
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
    const pairText = String(payload.pair || '').trim();
    const hostInput = parseHostInput(payload.host);
    const portInput = Number(payload.port);
    const manualPort = Number.isInteger(portInput) && portInput >= 1 && portInput <= 65535 ? portInput : null;

    let shareId;
    let token;
    const candidates = [];

    if (pairText) {
      const pair = parsePairCode(pairText);
      shareId = pair.shareId;
      token = pair.token;
      if (hostInput.host) {
        // 指定了地址：不扫 IP，先用它握手，成功就直接使用；失败再按授权码里的地址逐个尝试
        candidates.push({ host: hostInput.host, port: hostInput.port || manualPort || pair.port, manual: true });
        for (const host of pair.hosts) {
          if (host !== hostInput.host) candidates.push({ host, port: pair.port, manual: false });
        }
      } else {
        for (const host of pair.hosts) candidates.push({ host, port: pair.port, manual: false });
      }
    } else {
      const port = hostInput.port || manualPort;
      shareId = String(payload.shareId || '').trim();
      token = String(payload.token || '').trim();
      if (!hostInput.host || !shareId || !token || !port) {
        throw new Error('请粘贴授权码，或填写地址、端口、共享 ID 和令牌');
      }
      candidates.push({ host: hostInput.host, port, manual: true });
    }

    const errors = [];
    let reachable = null;
    for (const candidate of candidates) {
      try {
        const peer = new Peer({
          host: candidate.host,
          port: candidate.port,
          shareId,
          token,
          timeout: candidate.manual ? 4000 : 5000,
        });
        const info = await peer.ping();
        reachable = { host: candidate.host, port: candidate.port, info };
        break;
      } catch (error) {
        errors.push(`${formatHostPort(candidate.host, candidate.port)}：${error.message}`);
      }
    }
    if (!reachable) throw new Error(`连接失败：${errors.slice(0, 3).join('；')}`);
    const port = reachable.port;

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
    this.logger.log('ok', `新建同步：${link.localDir} → ${formatHostPort(reachable.host, port)}/${remoteSubdir || '.'}`, {
      link: link.id,
    });
    this.refreshNetwork().catch(() => {});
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
    this.refreshNetwork().catch(() => {});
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
