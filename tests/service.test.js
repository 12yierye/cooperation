'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const { HandoffService } = require('../electron/service');
const { makePairCode, parsePairCode, parseHostInput, formatHostPort } = require('../electron/service/util');

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeout = 30000, label = 'condition') {
  const deadline = Date.now() + timeout;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      if (await predicate()) return;
    } catch (error) {
      lastError = error;
    }
    await sleep(200);
  }
  throw new Error(`timeout waiting for ${label}: ${lastError ? lastError.message : ''}`);
}

function request(port, method, urlPath, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === null ? null : Buffer.from(body);
    const requestHeaders = { ...headers };
    if (payload) requestHeaders['Content-Length'] = payload.length;
    const req = http.request(
      { host: '127.0.0.1', port, path: urlPath, method, headers: requestHeaders },
      (response) => {
        const chunks = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('end', () => {
          resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString('utf8') });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-test-'));
  const shareDir = path.join(root, 'share');
  const localDir = path.join(root, 'local');
  fs.mkdirSync(shareDir);
  fs.mkdirSync(localDir);

  const serviceA = new HandoffService({ dataDir: path.join(root, 'data-a'), version: 'test' });
  const serviceB = new HandoffService({ dataDir: path.join(root, 'data-b'), version: 'test' });
  let serviceB2 = null;
  let serviceC = null;

  try {
    const portA = await serviceA.start({ port: await freePort(), bind: '127.0.0.1' });
    const share = serviceA.createShare({ name: 'e2e', path: shareDir });
    assert.ok(share.id && share.token);
    assert.ok(share.pair);

    const portB = await serviceB.start({ port: await freePort(), bind: '127.0.0.1' });

    const link = await serviceB.createLink({
      name: 'to-a',
      host: '127.0.0.1',
      port: portA,
      shareId: share.id,
      token: share.token,
      localDir,
      remoteSubdir: 'from-b',
      excludes: ['*.psd'],
    });
    assert.ok(link.id);

    fs.writeFileSync(path.join(localDir, 'hello.txt'), 'hello handoff', 'utf8');
    fs.mkdirSync(path.join(localDir, 'sub'));
    fs.writeFileSync(path.join(localDir, 'sub', 'nested.txt'), 'nested', 'utf8');
    fs.mkdirSync(path.join(localDir, 'feature', 'combat'), { recursive: true });
    fs.writeFileSync(path.join(localDir, 'feature', 'combat', 'skill.gd'), 'extends Node\n', 'utf8');
    fs.mkdirSync(path.join(localDir, 'empty-dir'));
    fs.mkdirSync(path.join(localDir, '功能'));
    fs.writeFileSync(path.join(localDir, '功能', '战斗.gd'), 'extends Node\n', 'utf8');
    fs.writeFileSync(path.join(localDir, 'empty.txt'), '');
    fs.writeFileSync(path.join(localDir, 'skip.psd'), 'should not sync');
    fs.mkdirSync(path.join(localDir, '.godot'));
    fs.writeFileSync(path.join(localDir, '.godot', 'cache.bin'), 'cache');
    const blob = Buffer.from(Array.from({ length: 1024 * 1024 }, () => Math.floor(Math.random() * 256)));
    fs.writeFileSync(path.join(localDir, 'blob.bin'), blob);

    const remote = path.join(shareDir, 'from-b');
    const expected = [
      'hello.txt',
      'blob.bin',
      'sub/nested.txt',
      'feature/combat/skill.gd',
      '功能/战斗.gd',
      'empty.txt',
      '.godot/cache.bin',
    ];
    await waitFor(
      () => expected.every((rel) => fs.existsSync(path.join(remote, ...rel.split('/'))))
        && fs.existsSync(path.join(remote, 'empty-dir')),
      30000,
      'initial sync',
    );

    assert.strictEqual(fs.readFileSync(path.join(remote, 'hello.txt'), 'utf8'), 'hello handoff');
    assert.ok(fs.readFileSync(path.join(remote, 'blob.bin')).equals(blob));
    assert.strictEqual(fs.readFileSync(path.join(remote, 'sub', 'nested.txt'), 'utf8'), 'nested');
    assert.ok(fs.existsSync(path.join(remote, 'feature', 'combat', 'skill.gd')));
    assert.strictEqual(fs.readFileSync(path.join(remote, '功能', '战斗.gd'), 'utf8'), 'extends Node\n');
    assert.strictEqual(fs.readFileSync(path.join(remote, 'empty.txt'), 'utf8'), '');
    assert.ok(fs.existsSync(path.join(remote, 'empty-dir')));
    assert.ok(fs.existsSync(path.join(remote, '.godot', 'cache.bin')), 'no default exclude should be applied');
    assert.ok(!fs.existsSync(path.join(remote, 'skip.psd')));

    fs.writeFileSync(path.join(localDir, 'hello.txt'), 'hello v2', 'utf8');
    await waitFor(
      () => fs.readFileSync(path.join(remote, 'hello.txt'), 'utf8') === 'hello v2',
      30000,
      'update sync',
    );

    fs.renameSync(path.join(localDir, 'hello.txt'), path.join(localDir, 'renamed.txt'));
    await waitFor(
      () => fs.existsSync(path.join(remote, 'renamed.txt')) && !fs.existsSync(path.join(remote, 'hello.txt')),
      30000,
      'rename sync',
    );
    assert.strictEqual(fs.readFileSync(path.join(remote, 'renamed.txt'), 'utf8'), 'hello v2');

    const editedShare = serviceA.updateShare(share.id, {
      name: 'e2e-edited',
      path: shareDir,
      allowDelete: false,
      allowMkdir: true,
    });
    assert.strictEqual(editedShare.name, 'e2e-edited');
    const editedLink = serviceB.updateLink(link.id, {
      name: 'to-a-edited',
      localDir,
      remoteSubdir: 'from-b',
      mirrorDelete: false,
      excludes: ['*.psd'],
    });
    assert.strictEqual(editedLink.name, 'to-a-edited');
    await sleep(2500);

    fs.unlinkSync(path.join(localDir, 'sub', 'nested.txt'));
    await sleep(3000);
    assert.ok(fs.existsSync(path.join(remote, 'sub', 'nested.txt')), 'delete leaked without mirrorDelete');

    const created = await serviceB.mkdirRemote(link.id, 'feature/ui');
    assert.strictEqual(created, 'from-b/feature/ui');
    assert.ok(fs.existsSync(path.join(remote, 'feature', 'ui')));

    const manifest = await request(portA, 'GET', `/api/v1/shares/${share.id}/manifest`, null, {
      Authorization: `Bearer ${share.token}`,
    });
    assert.strictEqual(manifest.status, 200);
    const files = JSON.parse(manifest.body).files;
    assert.ok(files['from-b/renamed.txt']);

    const unauthorized = await request(portA, 'GET', `/api/v1/shares/${share.id}/manifest`, null, {
      Authorization: 'Bearer wrong-token',
    });
    assert.strictEqual(unauthorized.status, 401);

    const traversal = await request(
      portA,
      'PUT',
      `/api/v1/shares/${share.id}/file?path=..%2Fescape.txt`,
      'x',
      { Authorization: `Bearer ${share.token}`, 'X-Handoff-Mtime': '0' },
    );
    assert.strictEqual(traversal.status, 400);
    assert.ok(!fs.existsSync(path.join(root, 'escape.txt')));

    const forbiddenDelete = await request(
      portA,
      'DELETE',
      `/api/v1/shares/${share.id}/file?path=from-b%2Frenamed.txt`,
      null,
      { Authorization: `Bearer ${share.token}` },
    );
    assert.strictEqual(forbiddenDelete.status, 403);
    assert.ok(fs.existsSync(path.join(remote, 'renamed.txt')));

    const state = serviceB.getState();
    assert.ok(state.links.length === 1);
    assert.ok(state.links[0].stats.files > 0);
    assert.ok(serviceB.logsSince(0).length > 0);
    // 本机地址：应有路由探测出的主地址，并能给出与对端同网卡的本地地址
    assert.ok(state.displayAddress && state.addresses.includes(state.displayAddress));
    assert.strictEqual(state.links[0].localAddress, '127.0.0.1');
    const stateA = serviceA.getState();
    assert.ok(stateA.displayAddress && stateA.addresses.includes(stateA.displayAddress));
    assert.ok(stateA.settings && stateA.settings.theme === 'dark');

    serviceB.stop();
    fs.renameSync(path.join(localDir, 'renamed.txt'), path.join(localDir, 'renamed2.txt'));
    serviceB2 = new HandoffService({ dataDir: path.join(root, 'data-b'), version: 'test' });
    await serviceB2.start({ port: await freePort(), bind: '127.0.0.1' });
    await waitFor(
      () => fs.existsSync(path.join(remote, 'renamed2.txt')) && !fs.existsSync(path.join(remote, 'renamed.txt')),
      30000,
      'rename after restart',
    );

    // 镜像删除：开启后本地删除要同步到对方
    const mirrorDir = path.join(root, 'mirror');
    const mirrorLocal = path.join(root, 'mirror-local');
    fs.mkdirSync(mirrorLocal);
    fs.mkdirSync(path.join(mirrorLocal, 'sub'));
    fs.writeFileSync(path.join(mirrorLocal, 'keep.txt'), 'keep', 'utf8');
    fs.writeFileSync(path.join(mirrorLocal, 'drop.txt'), 'drop', 'utf8');
    fs.writeFileSync(path.join(mirrorLocal, 'sub', 'inner.txt'), 'inner', 'utf8');

    const savedSettings = serviceB2.updateSettings({
      theme: 'light',
      closeAction: 'quit',
      trayTipDismissed: true,
      nodeName: '测试发送端',
    });
    assert.strictEqual(savedSettings.theme, 'light');
    assert.strictEqual(savedSettings.closeAction, 'quit');
    assert.strictEqual(savedSettings.trayTipDismissed, true);
    assert.strictEqual(savedSettings.nodeName, '测试发送端');
    assert.throws(() => serviceB2.updateSettings({ theme: 'blue' }), /主题/);
    assert.throws(() => serviceB2.updateSettings({ closeAction: 'hide' }), /关闭行为/);
    assert.throws(() => serviceB2.updateSettings({ nodeName: '   ' }), /节点名称/);
    assert.strictEqual(serviceB2.getState().settings.nodeName, '测试发送端');

    const mirrorShare = serviceA.createShare({ name: 'mirror', path: mirrorDir, allowDelete: true });
    await serviceB2.createLink({
      name: 'mirror',
      host: '127.0.0.1',
      port: portA,
      shareId: mirrorShare.id,
      token: mirrorShare.token,
      localDir: mirrorLocal,
      mirrorDelete: true,
    });
    await waitFor(
      () => fs.existsSync(path.join(mirrorDir, 'keep.txt'))
        && fs.existsSync(path.join(mirrorDir, 'drop.txt'))
        && fs.existsSync(path.join(mirrorDir, 'sub', 'inner.txt')),
      30000,
      'mirror initial sync',
    );

    // 日志里要记录是谁发来的
    assert.ok(
      serviceA.logsSince(0).some((record) => record.by === '测试发送端' && /来自 测试发送端/.test(record.msg)),
      'receive log should carry sender name',
    );

    fs.unlinkSync(path.join(mirrorLocal, 'drop.txt'));
    await waitFor(() => !fs.existsSync(path.join(mirrorDir, 'drop.txt')), 30000, 'mirror delete');
    assert.ok(fs.existsSync(path.join(mirrorDir, 'keep.txt')));

    // 空文件夹也要跟随删除
    fs.rmSync(path.join(mirrorLocal, 'sub'), { recursive: true, force: true });
    await waitFor(() => !fs.existsSync(path.join(mirrorDir, 'sub')), 30000, 'mirror dir delete');
    assert.ok(fs.existsSync(path.join(mirrorDir, 'keep.txt')));

    // 授权码 + 指定地址：应先用指定地址握手，不再先扫授权码里的地址
    const prioLocal = path.join(root, 'prio-local');
    fs.mkdirSync(prioLocal);
    const pairWithDeadHost = makePairCode(['192.0.2.1', '127.0.0.1'], portA, share.id, share.token);
    const startedAt = Date.now();
    const prioLink = await serviceB2.createLink({ pair: pairWithDeadHost, host: '127.0.0.1', localDir: prioLocal });
    const elapsed = Date.now() - startedAt;
    assert.strictEqual(prioLink.host, '127.0.0.1');
    assert.ok(elapsed < 3000, `指定地址应优先握手，耗时 ${elapsed}ms`);
    assert.ok(parsePairCode(pairWithDeadHost).hosts.includes('192.0.2.1'));
    assert.strictEqual(formatHostPort('::1', 8787), '[::1]:8787');
    assert.deepStrictEqual(parseHostInput('[2001:db8::1]:9000'), { host: '2001:db8::1', port: 9000 });
    assert.deepStrictEqual(parseHostInput('192.168.1.9:8787'), { host: '192.168.1.9', port: 8787 });
    assert.deepStrictEqual(parseHostInput('http://192.168.1.9/'), { host: '192.168.1.9', port: null });

    // IPv6 对端：双栈 / IPv6 监听与连接
    serviceC = new HandoffService({ dataDir: path.join(root, 'data-c'), version: 'test' });
    try {
      const portC = await serviceC.start({ port: await freePort(), bind: '::1' });
      const shareC = serviceC.createShare({ name: 'v6', path: path.join(root, 'share6') });
      const v6Local = path.join(root, 'v6-local');
      fs.mkdirSync(v6Local);
      const v6Link = await serviceB2.createLink({
        host: '[::1]',
        port: portC,
        shareId: shareC.id,
        token: shareC.token,
        localDir: v6Local,
      });
      assert.strictEqual(v6Link.host, '::1');
      fs.writeFileSync(path.join(v6Local, 'v6.txt'), 'ipv6 ok', 'utf8');
      await waitFor(() => fs.existsSync(path.join(root, 'share6', 'v6.txt')), 30000, 'ipv6 sync');
      const info = await serviceB2.testLink(v6Link.id);
      assert.strictEqual(info.ok, true);
    } catch (error) {
      if (error.code === 'EAFNOSUPPORT' || error.code === 'EADDRNOTAVAIL') {
        console.log('SKIP ipv6 test:', error.code);
      } else {
        throw error;
      }
    }

    console.log('ALL SERVICE TESTS PASSED');
  } finally {
    serviceC?.stop();
    serviceB2?.stop();
    serviceB.stop();
    serviceA.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
