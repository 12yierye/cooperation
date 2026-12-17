'use strict';

const fs = require('node:fs');
const path = require('node:path');

const { Peer } = require('./client');
const { DEFAULT_EXCLUDES, isExcluded, joinRel } = require('./paths');
const { humanSize, formatHostPort } = require('./util');

const SCAN_INTERVAL = 1000;
const STABILITY_PASSES = 2;
const MTIME_TOLERANCE = 1500;

function sameMeta(a, b) {
  return Boolean(a && b && a.size === b.size && a.mtime === b.mtime);
}

function sleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

class LinkWorker {
  constructor(service, linkId) {
    this.service = service;
    this.linkId = linkId;
    this.stopped = false;
    this.warnMessage = '';
    this.warnAt = 0;
    this.indexPayload = '';
  }

  _indexFile() {
    return path.join(this.service.dataDir, `link-index-${this.linkId}.json`);
  }

  async _loadIndex(root) {
    const empty = { files: new Map(), dirs: new Set() };
    try {
      const raw = await fs.promises.readFile(this._indexFile(), 'utf8');
      const data = JSON.parse(raw);
      if (data.root !== root || !data.files || typeof data.files !== 'object') return empty;
      const files = new Map();
      for (const [rel, meta] of Object.entries(data.files)) {
        if (!Array.isArray(meta) || meta.length < 2) continue;
        files.set(rel, {
          size: Number(meta[0]) || 0,
          mtime: Number(meta[1]) || 0,
          ino: Number(meta[2]) || 0,
          dev: Number(meta[3]) || 0,
        });
      }
      const dirs = new Set(Array.isArray(data.dirs) ? data.dirs.filter((item) => typeof item === 'string' && item) : []);
      return { files, dirs };
    } catch {
      return empty;
    }
  }

  async _saveIndex(root, synced, syncedDirs) {
    if (!this._alive()) return;
    const files = {};
    for (const [rel, meta] of synced) {
      files[rel] = [meta.size, meta.mtime, meta.ino || 0, meta.dev || 0];
    }
    const dirs = [...(syncedDirs || [])].sort();
    const payload = JSON.stringify({ root, files, dirs });
    if (payload === this.indexPayload) return;
    this.indexPayload = payload;
    const target = this._indexFile();
    const tmp = `${target}.tmp`;
    try {
      await fs.promises.writeFile(tmp, payload, 'utf8');
      await fs.promises.rename(tmp, target);
    } catch {
      this.indexPayload = '';
    }
  }

  stop() {
    this.stopped = true;
  }

  // 暂停或重启后，旧 worker 可能还在跑完当前一轮；只有仍挂在 Hub 上的 worker 才能写状态和索引
  _alive() {
    if (this.stopped) return false;
    const hub = this.service.hub;
    return !hub || hub.workers.get(this.linkId) === this;
  }

  _status(state, error = null) {
    if (!this._alive()) return;
    this.service.state.setLinkStatus(this.linkId, state, error);
  }

  _log(level, message) {
    this.service.logger.log(level, message, { link: this.linkId });
  }

  _warn(message) {
    const now = Date.now();
    if (message === this.warnMessage && now - this.warnAt < 30000) return;
    this.warnMessage = message;
    this.warnAt = now;
    this._log('warn', message);
  }

  async _scan(root, patterns) {
    const stat = await fs.promises.stat(root).catch(() => null);
    if (!stat || !stat.isDirectory()) throw new Error(`本地文件夹不存在：${root}`);

    const dirs = new Set();
    const files = new Map();

    async function visit(dir, relativeDir) {
      let entries;
      try {
        entries = await fs.promises.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (entry.name.startsWith('.handoff-')) continue;
        const rel = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
        if (isExcluded(rel, patterns)) continue;
        if (entry.isSymbolicLink()) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          dirs.add(rel);
          await visit(full, rel);
        } else if (entry.isFile()) {
          const info = await fs.promises.stat(full).catch(() => null);
          if (info) {
            files.set(rel, {
              size: info.size,
              mtime: Math.round(info.mtimeMs),
              ino: Number(info.ino) || 0,
              dev: Number(info.dev) || 0,
            });
          }
        }
      }
    }

    await visit(root, '');
    return { dirs, files };
  }

  _detectRenames(synced, files) {
    const removed = [...synced.keys()].filter((rel) => !files.has(rel));
    const added = [...files.keys()].filter((rel) => !synced.has(rel));
    if (!removed.length || !added.length) return [];

    const pairs = [];
    const usedOld = new Set();
    const usedNew = new Set();
    const oldByIdentity = new Map();
    for (const rel of removed) {
      const meta = synced.get(rel);
      if (Number(meta.ino) > 0) oldByIdentity.set(`${meta.dev}:${meta.ino}`, rel);
    }
    for (const rel of added) {
      const meta = files.get(rel);
      if (Number(meta.ino) <= 0) continue;
      const oldRel = oldByIdentity.get(`${meta.dev}:${meta.ino}`);
      if (!oldRel || usedOld.has(oldRel) || usedNew.has(rel)) continue;
      pairs.push([oldRel, rel]);
      usedOld.add(oldRel);
      usedNew.add(rel);
    }

    const groupBySignature = (entries) => {
      const groups = new Map();
      for (const [rel, meta] of entries) {
        const key = `${meta.size}:${meta.mtime}`;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(rel);
      }
      return groups;
    };
    const removedGroups = groupBySignature(
      removed
        .filter((rel) => !usedOld.has(rel) && Number(synced.get(rel).ino) <= 0)
        .map((rel) => [rel, synced.get(rel)]),
    );
    const addedGroups = groupBySignature(
      added
        .filter((rel) => !usedNew.has(rel) && Number(files.get(rel).ino) <= 0)
        .map((rel) => [rel, files.get(rel)]),
    );
    for (const [key, olds] of removedGroups) {
      const next = addedGroups.get(key);
      if (olds.length !== 1 || !next || next.length !== 1) continue;
      pairs.push([olds[0], next[0]]);
      usedOld.add(olds[0]);
      usedNew.add(next[0]);
    }
    return pairs;
  }

  async run() {
    try {
      await this._run();
    } catch (error) {
      this._log('error', `同步异常：${error.message}`);
      this._status('error', error.message);
    } finally {
      const link = this.service.state.getLink(this.linkId);
      const failed = link && link.status && link.status.state === 'error';
      if (link && !failed) this._status('idle');
    }
  }

  async _run() {
    const link = this.service.state.getLink(this.linkId);
    if (!link || !link.enabled) return;

    this._status('connecting');
    this._log('info', `开始同步 ${link.localDir} → ${formatHostPort(link.host, link.port)}`);

    const peer = new Peer({
      host: link.host,
      port: link.port,
      shareId: link.shareId,
      token: link.token,
      timeout: 30000,
      node: this.service.state.data.nodeName,
    });

    let remote = null;
    let remoteTruncated = false;
    try {
      const manifest = await peer.manifest();
      remote = manifest.files;
      remoteTruncated = manifest.truncated;
      this._log('info', `对方已有 ${Object.keys(remote).length} 个文件${remoteTruncated ? '（清单超出上限，仅比对前部）' : ''}`);
    } catch (error) {
      // 读不到清单时保留本地索引，只跳过远端比对，避免整目录重传
      this._log('warn', `读取对方文件失败，跳过远端比对：${error.message}`);
      remote = null;
    }

    const loaded = await this._loadIndex(path.resolve(link.localDir));
    let synced = loaded.files;
    let syncedDirs = loaded.dirs;
    if (remote && !remoteTruncated) {
      const prefix = link.remoteSubdir || '';
      for (const [rel, meta] of [...synced]) {
        const remoteRel = joinRel(prefix, rel);
        const found = remote[remoteRel];
        if (!found || found[0] !== meta.size || Math.abs(found[1] - meta.mtime) >= MTIME_TOLERANCE) {
          synced.delete(rel);
        }
      }
    }
    let pending = new Map();
    const knownDirs = new Set(syncedDirs);

    while (!this.stopped) {
      const current = this.service.state.getLink(this.linkId);
      if (!current || !current.enabled) break;
      const patterns = [...DEFAULT_EXCLUDES, ...(current.excludes || [])];

      let scan;
      try {
        scan = await this._scan(current.localDir, patterns);
      } catch (error) {
        this._status('error', error.message);
        this._warn(`扫描失败：${error.message}`);
        await sleep(5000);
        continue;
      }

      const newDirs = [...scan.dirs]
        .filter((dir) => !knownDirs.has(dir))
        .sort((a, b) => a.split('/').length - b.split('/').length);
      for (const dir of newDirs) {
        if (this.stopped) break;
        try {
          await peer.mkdir(joinRel(current.remoteSubdir, dir));
          knownDirs.add(dir);
        } catch (error) {
          this._warn(`创建远端文件夹失败 ${dir}：${error.message}`);
        }
      }

      for (const [oldRel, newRel] of this._detectRenames(synced, scan.files)) {
        if (this.stopped) break;
        const previous = synced.get(oldRel);
        try {
          await peer.rename(joinRel(current.remoteSubdir, oldRel), joinRel(current.remoteSubdir, newRel));
          synced.delete(oldRel);
          synced.set(newRel, previous);
          pending.delete(oldRel);
          pending.delete(newRel);
          this._log('info', `已重命名 ${oldRel} → ${newRel}`);
        } catch (error) {
          this._warn(`重命名失败 ${oldRel} → ${newRel}：${error.message}`);
        }
      }

      const nextSynced = new Map();
      let sent = 0;
      let failures = 0;
      let failed = false;
      let interrupted = false;

      for (const rel of [...scan.files.keys()].sort()) {
        if (this.stopped) {
          interrupted = true;
          break;
        }
        const meta = scan.files.get(rel);
        const remoteRel = joinRel(current.remoteSubdir, rel);

        if (synced.has(rel) && sameMeta(synced.get(rel), meta)) {
          nextSynced.set(rel, meta);
          pending.delete(rel);
          continue;
        }
        if (remote && remote[remoteRel]) {
          const [size, mtime] = remote[remoteRel];
          if (size === meta.size && Math.abs(mtime - meta.mtime) < MTIME_TOLERANCE) {
            nextSynced.set(rel, meta);
            pending.delete(rel);
            continue;
          }
        }

        const previous = pending.get(rel);
        const count = previous && sameMeta(previous.meta, meta) ? previous.count + 1 : 1;
        pending.set(rel, { meta, count });
        if (count < STABILITY_PASSES) continue;

        try {
          await peer.upload(remoteRel, path.join(current.localDir, ...rel.split('/')));
        } catch (error) {
          failures += 1;
          failed = true;
          pending.set(rel, { meta, count: 0 });
          this._status('error', error.message);
          this._warn(`发送 ${rel} 失败：${error.message}`);
          if (failures >= 3) break;
          continue;
        }

        nextSynced.set(rel, meta);
        pending.delete(rel);
        sent += 1;
        this.service.state.touchLink(this.linkId, meta.size);
        if (sent <= 10 || sent % 100 === 0) {
          this._log('ok', `已发送 ${remoteRel}（${humanSize(meta.size)}）`);
        }
      }

      remote = null;
      for (const key of [...pending.keys()]) {
        if (!scan.files.has(key)) pending.delete(key);
      }

      // 中途被暂停或重启：不写索引，避免把没来得及处理的文件当成新文件重传
      if (interrupted) break;

      let nextDirs = new Set(scan.dirs);
      if (current.mirrorDelete && synced.size) {
        const gone = [...synced.keys()].filter((rel) => !scan.files.has(rel));
        const limit = Math.max(20, Math.floor(synced.size * 0.5));
        if (!gone.length) {
          /* 没有需要删除的文件 */
        } else if (!scan.files.size) {
          for (const rel of gone) nextSynced.set(rel, synced.get(rel));
          this._warn('本地文件夹已空，本轮不删除对方文件；确认要清空请分批删除');
        } else if (gone.length > limit) {
          for (const rel of gone) nextSynced.set(rel, synced.get(rel));
          this._warn(`本地一次减少 ${gone.length} 个文件，超过单轮上限 ${limit}，本轮跳过同步删除；分批删除可全部同步`);
        } else {
          let removed = 0;
          for (const rel of gone) {
            if (this.stopped) {
              interrupted = true;
              break;
            }
            try {
              await peer.deleteFile(joinRel(current.remoteSubdir, rel));
              removed += 1;
            } catch (error) {
              nextSynced.set(rel, synced.get(rel));
              this._warn(`删除远端文件失败 ${rel}：${error.message}`);
            }
          }
          if (removed) this._log('info', `已同步删除 ${removed} 个远端文件`);
          if (interrupted) break;
        }
      }

      // 文件夹在文件之后删，从深到浅；非空（含对方自己的文件）会失败并留到下一轮
      if (current.mirrorDelete && syncedDirs.size) {
        const pendingDirs = new Set([...syncedDirs].filter((dir) => !scan.dirs.has(dir)));
        if (pendingDirs.size) {
          const dirLimit = Math.max(20, Math.floor(syncedDirs.size * 0.5));
          if (pendingDirs.size > dirLimit) {
            for (const dir of pendingDirs) nextDirs.add(dir);
            this._warn(`本地一次减少 ${pendingDirs.size} 个文件夹，超过单轮上限 ${dirLimit}，本轮跳过同步删除`);
          } else {
            const list = [...pendingDirs].sort((a, b) => b.split('/').length - a.split('/').length);
            let removedDirs = 0;
            for (const dir of list) {
              if (this.stopped) {
                interrupted = true;
                break;
              }
              try {
                await peer.rmdir(joinRel(current.remoteSubdir, dir));
                removedDirs += 1;
              } catch (error) {
                nextDirs.add(dir);
                this._warn(`删除远端文件夹失败：${error.message}`);
              }
            }
            if (removedDirs) this._log('info', `已同步删除 ${removedDirs} 个远端文件夹`);
            if (interrupted) break;
          }
        }
      }

      synced = nextSynced;
      syncedDirs = nextDirs;
      await this._saveIndex(path.resolve(current.localDir), synced, syncedDirs);
      if (!failed) this._status('watching');
      if (sent > 10) this._log('info', `本轮共发送 ${sent} 个文件`);

      await sleep(failed ? 5000 : SCAN_INTERVAL);
    }

    this._log('info', '同步已停止');
  }
}

class Hub {
  constructor(service) {
    this.service = service;
    this.workers = new Map();
  }

  start(linkId) {
    if (this.workers.has(linkId)) return;
    const link = this.service.state.getLink(linkId);
    if (!link || !link.enabled) return;
    const worker = new LinkWorker(this.service, linkId);
    this.workers.set(linkId, worker);
    worker.run().finally(() => {
      if (this.workers.get(linkId) === worker) this.workers.delete(linkId);
    });
  }

  stop(linkId) {
    const worker = this.workers.get(linkId);
    if (worker) {
      worker.stop();
      this.workers.delete(linkId);
    }
  }

  restart(linkId) {
    this.stop(linkId);
    this.start(linkId);
  }

  startEnabled() {
    for (const link of this.service.state.data.links) {
      if (link.enabled) this.start(link.id);
    }
  }

  restartAll() {
    for (const link of this.service.state.data.links) {
      if (link.enabled) this.restart(link.id);
    }
  }

  stopAll() {
    for (const worker of this.workers.values()) worker.stop();
    this.workers.clear();
  }
}

module.exports = { LinkWorker, Hub };
