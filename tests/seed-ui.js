'use strict';

/* Creates a demo config + files so the Electron UI can be screenshotted. */

const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const value = probe.address().port;
      probe.close(() => resolve(value));
    });
  });
}

async function main() {
  const base = path.resolve(__dirname, '..', '.artifacts', 'ui-demo');
  fs.rmSync(base, { recursive: true, force: true });
  const shareDir = path.join(base, 'project');
  const artDir = path.join(base, 'library');
  const workDir = path.join(base, 'outbox');
  const dataDir = path.join(base, 'data');
  for (const dir of [shareDir, artDir, workDir, dataDir]) fs.mkdirSync(dir, { recursive: true });

  function write(relative, content) {
    const target = path.join(workDir, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, 'utf8');
  }

  write('文档/说明.md', '# 项目说明\n\n示例内容。\n');
  write('文档/更新记录.md', '## 1.0\n\n- 初始版本\n');
  write('素材/logo.svg', '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"/>\n');
  write('README.md', '# 项目\n');
  write('功能/说明.md', '功能说明\n');

  const shareA = {
    id: 'sh_demo0001',
    name: '小王的项目',
    path: shareDir,
    token: 'demotokenA_0123456789abcdef',
    allowDelete: false,
    allowMkdir: true,
    createdAt: new Date().toISOString(),
    stats: { files: 0, bytes: 0, lastAt: null },
  };
  const shareB = {
    id: 'sh_demo0002',
    name: '共享资料',
    path: artDir,
    token: 'demotokenB_0123456789abcdef',
    allowDelete: false,
    allowMkdir: true,
    createdAt: new Date().toISOString(),
    stats: { files: 0, bytes: 0, lastAt: null },
  };

  const port = await freePort();
  const config = {
    version: 1,
    nodeName: 'Alice 的工作站',
    port,
    shares: [shareA, shareB],
    links: [
      {
        id: 'ln_demo0001',
        name: '推给小王',
        host: '127.0.0.1',
        port,
        shareId: shareA.id,
        token: shareA.token,
        localDir: workDir,
        remoteSubdir: 'from-alice',
        enabled: true,
        mirrorDelete: false,
        excludes: [],
        createdAt: new Date().toISOString(),
        stats: { files: 0, bytes: 0, lastAt: null },
        status: { state: 'idle', lastError: null },
      },
    ],
  };

  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify(config, null, 2), 'utf8');
  console.log(JSON.stringify({ port, dataDir, shareDir, workDir }, null, 2));
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
