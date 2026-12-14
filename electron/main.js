'use strict';

const { app, BrowserWindow, clipboard, dialog, ipcMain, shell } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { HandoffService } = require('./service');

const traceFile = path.join(os.tmpdir(), 'handoff-main.log');
function trace(message) {
  try {
    fs.appendFileSync(traceFile, `[${new Date().toISOString()}] ${message}\n`);
  } catch {
    /* ignore */
  }
}

process.on('uncaughtException', (error) => {
  trace(`uncaught: ${error.stack || error}`);
});

app.setName('Handoff');
// 必须与安装包的 appId 一致，否则任务栏分组和系统通知会对不上
app.setAppUserModelId('com.handoff.desktop');

const hasLock = app.requestSingleInstanceLock();
if (!hasLock) {
  // 已有实例在跑，结束本进程；顶层 return 可以阻止下面继续注册启动流程
  app.quit();
  return;
}

let service = null;
let windowRef = null;
let stopping = false;

function createWindow() {
  windowRef = new BrowserWindow({
    width: 1280,
    height: 880,
    minWidth: 1000,
    minHeight: 680,
    show: false,
    title: 'Handoff',
    icon: path.join(__dirname, '..', 'src', 'icon.png'),
    backgroundColor: '#060a12',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  windowRef.once('ready-to-show', () => windowRef.show());
  windowRef.on('closed', () => {
    windowRef = null;
  });

  if (process.env.HANDOFF_SHOT) {
    windowRef.webContents.once('did-finish-load', () => {
      setTimeout(async () => {
        try {
          if (process.env.HANDOFF_SHOT_VIEW) {
            await windowRef.webContents.executeJavaScript(
              `location.hash = ${JSON.stringify(process.env.HANDOFF_SHOT_VIEW)};`,
            );
            await new Promise((resolve) => setTimeout(resolve, 500));
          }
          if (process.env.HANDOFF_SHOT_JS) {
            const result = await windowRef.webContents.executeJavaScript(process.env.HANDOFF_SHOT_JS);
            trace(`shot js result: ${typeof result === 'string' ? result : JSON.stringify(result)}`);
            await new Promise((resolve) => setTimeout(resolve, 500));
          }
          await windowRef.webContents.executeJavaScript('window.scrollTo(0, 0);');
          await new Promise((resolve) => setTimeout(resolve, 250));
          const metrics = await windowRef.webContents.executeJavaScript(
            `JSON.stringify({
              scrollY: window.scrollY,
              innerHeight: window.innerHeight,
              bodyHeight: document.body.scrollHeight,
              topbarTop: document.querySelector('.topbar')?.getBoundingClientRect().top,
              appTop: document.querySelector('.app')?.getBoundingClientRect().top,
              appHeight: document.querySelector('.app')?.getBoundingClientRect().height,
              appDisplay: getComputedStyle(document.querySelector('.app')).display,
              columnsHeight: document.querySelector('.columns')?.getBoundingClientRect().height,
              columnsScrollHeight: document.querySelector('.columns')?.scrollHeight,
              logsTop: document.querySelector('.logs-panel')?.getBoundingClientRect().top,
              footerTop: document.querySelector('.footer')?.getBoundingClientRect().top
            })`,
          );
          trace(`shot metrics: ${metrics}`);
          fs.writeFileSync(`${process.env.HANDOFF_SHOT}.json`, metrics);
          const image = await windowRef.webContents.capturePage();
          fs.writeFileSync(process.env.HANDOFF_SHOT, image.toPNG());
          trace(`shot written: ${process.env.HANDOFF_SHOT}`);
        } catch (error) {
          trace(`shot failed: ${error.stack || error}`);
        }
        app.exit(0);
      }, Number(process.env.HANDOFF_SHOT_DELAY || 4500));
    });
  }

  windowRef.loadFile(path.join(__dirname, '..', 'src', 'index.html'));

  const closeAfter = Number(process.env.HANDOFF_CLOSE_AFTER || 0);
  if (closeAfter > 0) {
    setTimeout(() => windowRef?.close(), closeAfter);
  }
}

function registerIpc() {
  const handle = (channel, handler) => {
    ipcMain.handle(channel, async (_event, ...args) => handler(...args));
  };

  handle('handoff:get-state', () => service.getState());
  handle('handoff:get-logs', (since) => service.logsSince(since));
  handle('handoff:app-info', () => ({
    version: service.version,
    dataDir: service.dataDir,
    platform: process.platform,
    port: service.port,
  }));

  handle('handoff:pick-folder', async (options = {}) => {
    const result = await dialog.showOpenDialog(windowRef, {
      title: options.title || '选择文件夹',
      defaultPath: options.defaultPath || undefined,
      properties: ['openDirectory', 'createDirectory'],
    });
    return result.canceled ? null : result.filePaths[0];
  });

  handle('handoff:create-share', (payload) => service.createShare(payload));
  handle('handoff:update-share', (shareId, payload) => service.updateShare(shareId, payload));
  handle('handoff:delete-share', (shareId) => service.deleteShare(shareId));
  handle('handoff:rotate-share', (shareId) => service.rotateShare(shareId));
  handle('handoff:open-share', async (shareId) => {
    const target = service.openSharePath(shareId);
    const error = await shell.openPath(target);
    if (error) throw new Error(error);
    return true;
  });

  handle('handoff:create-link', (payload) => service.createLink(payload));
  handle('handoff:update-link', (linkId, payload) => service.updateLink(linkId, payload));
  handle('handoff:toggle-link', (linkId, enabled) => service.toggleLink(linkId, enabled));
  handle('handoff:delete-link', (linkId) => service.deleteLink(linkId));
  handle('handoff:sync-link', (linkId) => {
    service.syncLink(linkId);
    return true;
  });
  handle('handoff:test-link', (linkId) => service.testLink(linkId));
  handle('handoff:mkdir-remote', (linkId, rel) => service.mkdirRemote(linkId, rel));
  handle('handoff:copy-text', (text) => {
    clipboard.writeText(String(text || ''));
    return true;
  });
}

async function boot() {
  trace('boot start');
  const dataDir = process.env.HANDOFF_DATA_DIR || app.getPath('userData');
  fs.mkdirSync(dataDir, { recursive: true });

  service = new HandoffService({ dataDir, version: app.getVersion() });
  const requestedPort = Number(process.env.HANDOFF_PORT || service.state.data.port || 8787);
  const bind = process.env.HANDOFF_BIND || '0.0.0.0';
  const port = await service.start({ port: requestedPort, bind });
  trace(`listening on ${bind}:${port}`);

  registerIpc();
  createWindow();
  trace('window created');
}

app.whenReady().then(boot).catch((error) => {
  trace(`boot failed: ${error.stack || error}`);
  if (process.env.HANDOFF_SHOT) {
    app.exit(1);
    return;
  }
  dialog.showErrorBox('Handoff 启动失败', error.message || String(error));
  app.quit();
});

app.on('second-instance', () => {
  if (windowRef) {
    if (windowRef.isMinimized()) windowRef.restore();
    windowRef.show();
    windowRef.focus();
  }
});

app.on('window-all-closed', () => {
  app.quit();
});

app.on('before-quit', () => {
  trace('before-quit');
  if (stopping) return;
  stopping = true;
  try {
    service?.stop();
  } catch {
    /* shutdown must not block quitting */
  }
});

app.on('web-contents-created', (_event, contents) => {
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-navigate', (event) => event.preventDefault());
});
