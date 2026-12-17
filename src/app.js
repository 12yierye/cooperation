'use strict';

const bridge = window.handoff;
const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => Array.from(document.querySelectorAll(selector));

const app = {
  data: null,
  info: null,
  logs: [],
  lastSeq: 0,
  filter: 'all',
  view: 'receive',
  modal: null,
  modalCleanup: null,
  settingsDraft: null,
  themeMode: 'dark',
  menu: null,
  online: null,
  unread: false,
  logsPrimed: false,
  logsSignature: '',
  shareSig: '',
  linkSig: '',
  sharePending: false,
  linkPending: false,
};

const VIEWS = {
  receive: {
    title: '我授权的文件夹',
    desc: '对方凭授权码写入这些文件夹。',
    primary: '授权文件夹',
    icon: '#i-inbox',
  },
  send: {
    title: '我同步给对方的文件夹',
    desc: '本地改动自动发送到对方文件夹。',
    primary: '添加同步',
    icon: '#i-send',
  },
  logs: {
    title: '传输记录',
    desc: '接收、发送和异常。',
    primary: null,
    icon: '#i-terminal',
  },
};

const STATUS = {
  watching: { text: '同步中', pill: 'live' },
  connecting: { text: '连接中', pill: 'warn' },
  error: { text: '需要处理', pill: 'bad' },
  idle: { text: '已暂停', pill: 'idle' },
};

/* ------------------------------------------------------------------ helpers */

function icon(name, extra = '') {
  return `<svg class="icon ${extra}" aria-hidden="true"><use href="${name}"></use></svg>`;
}

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[char]));
}

function fmtSize(value) {
  let size = Number(value || 0);
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let index = 0;
  while (size >= 1024 && index < units.length - 1) {
    size /= 1024;
    index += 1;
  }
  return index === 0 ? `${Math.round(size)} B` : `${size.toFixed(1)} ${units[index]}`;
}

function relTime(iso) {
  if (!iso) return '—';
  const time = new Date(iso).getTime();
  if (!Number.isFinite(time)) return '—';
  const diff = Date.now() - time;
  if (diff < 45e3) return '刚刚';
  if (diff < 3600e3) return `${Math.floor(diff / 60e3)} 分钟前`;
  if (diff < 86400e3) return `${Math.floor(diff / 3600e3)} 小时前`;
  if (diff < 7 * 86400e3) return `${Math.floor(diff / 86400e3)} 天前`;
  const date = new Date(time);
  const pad = (num) => String(num).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function fmtClock(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '--:--:--';
  return date.toLocaleTimeString('zh-CN', { hour12: false });
}

function fmtHostPort(host, port) {
  const value = String(host || '');
  return value.includes(':') ? `[${value}]:${port}` : `${value}:${port}`;
}

const systemLight = window.matchMedia('(prefers-color-scheme: light)');

function resolveTheme(mode) {
  if (mode === 'light') return 'light';
  if (mode === 'dark') return 'dark';
  return systemLight.matches ? 'light' : 'dark';
}

function applyTheme(mode) {
  app.themeMode = mode || 'dark';
  const resolved = resolveTheme(app.themeMode);
  document.documentElement.dataset.theme = resolved;
  document.documentElement.style.colorScheme = resolved;
}

systemLight.addEventListener('change', () => {
  if (app.themeMode === 'system') applyTheme('system');
});

function cleanError(error) {
  let text = error && error.message ? String(error.message) : String(error);
  const marker = text.lastIndexOf('Error: ');
  if (text.includes('Error invoking remote method') && marker >= 0) {
    text = text.slice(marker + 7);
  }
  return text.trim() || '操作失败';
}

async function call(method, ...args) {
  try {
    return await bridge[method](...args);
  } catch (error) {
    throw new Error(cleanError(error));
  }
}

function toast(message, type = 'info') {
  const node = document.createElement('div');
  node.className = `toast ${type === 'error' ? 'error' : ''}`;
  node.innerHTML = `${icon(type === 'error' ? '#i-alert' : '#i-check')}<span>${esc(message)}</span>`;
  $('#toasts').appendChild(node);
  setTimeout(() => {
    node.style.transition = 'opacity .2s ease';
    node.style.opacity = '0';
    setTimeout(() => node.remove(), 220);
  }, 3000);
}

/* ------------------------------------------------------------------ routing */

function currentView() {
  const hash = location.hash.replace('#', '');
  return VIEWS[hash] ? hash : 'receive';
}

function navigate(view) {
  if (view === 'logs') app.unread = false;
  if (location.hash === `#${view}`) {
    app.view = view;
    renderAll();
    return;
  }
  location.hash = view;
}

window.addEventListener('hashchange', () => {
  app.view = currentView();
  if (app.view === 'logs') app.unread = false;
  $('#main').scrollTop = 0;
  renderAll();
});

function renderAll(force = false) {
  const view = app.view;
  $$('.nav-item').forEach((button) => button.classList.toggle('active', button.dataset.view === view));
  $$('.view').forEach((section) => section.classList.toggle('hidden', section.id !== `view-${view}`));

  const meta = VIEWS[view];
  $('#pageTitle').textContent = meta.title;
  $('#pageDesc').textContent = meta.desc;
  $('#btnPrimary').classList.toggle('hidden', !meta.primary);
  if (meta.primary) $('#btnPrimaryText').textContent = meta.primary;

  const data = app.data;
  $('#countReceive').textContent = data ? data.shares.length : 0;
  $('#countSend').textContent = data ? data.links.length : 0;

  renderHeader();
  renderShares(force);
  renderLinks(force);
  renderLogs();
  renderUnread();
}

function renderHeader() {
  if (app.info) {
    const versionEl = $('#settingsVersion');
    if (versionEl) versionEl.textContent = `v${app.info.version}`;
    document.title = `Handoff v${app.info.version}`;
  }
  const data = app.data;
  if (!data) return;
  $('#nodeName').textContent = data.node || 'Handoff';
  const addresses = data.addresses || [];
  const primary = data.displayAddress || addresses[0] || null;
  const nodeAddr = $('#nodeAddr');
  nodeAddr.textContent = primary ? fmtHostPort(primary, data.port) : `端口 ${data.port}`;
  nodeAddr.title = addresses.length
    ? addresses.map((item) => fmtHostPort(item, data.port)).join('\n')
    : '没有检测到可用的网卡地址';
}

function setOnline(online) {
  if (app.online === online) return;
  app.online = online;
  const dot = $('#dot');
  dot.classList.toggle('online', online);
  dot.classList.toggle('offline', !online);
}

function renderUnread() {
  $('#logDot').classList.toggle('hidden', !app.unread);
}

/* ------------------------------------------------------------------- lists */

function renderShares(force = false) {
  const shares = (app.data && app.data.shares) || [];
  const files = shares.reduce((sum, share) => sum + Number(share.stats?.files || 0), 0);
  const bytes = shares.reduce((sum, share) => sum + Number(share.stats?.bytes || 0), 0);
  $('#receiveSummary').textContent = shares.length
    ? `${shares.length} 个授权文件夹 · 已接收 ${files} 个文件 · ${fmtSize(bytes)}`
    : '';
  $('#shareEmpty').classList.toggle('hidden', shares.length > 0);

  const signature = JSON.stringify(shares);
  if (!force && signature === app.shareSig) return;
  if (!force && document.querySelector('#shareList .card:hover, #shareList .card:focus-within')) {
    app.sharePending = true;
    return;
  }
  app.shareSig = signature;
  app.sharePending = false;

  $('#shareList').innerHTML = shares.map((share) => {
    const stats = share.stats || {};
    const active = Boolean(stats.lastAt);
    const id = esc(share.id);
    const pairDisabled = share.pair ? '' : 'disabled';
    return `
      <article class="card receive">
        <div class="card-top">
          <div class="card-icon">${icon('#i-folder')}</div>
          <div class="card-title">
            <h3>${esc(share.name)}</h3>
            <p class="path" title="${esc(share.path)}">${esc(share.path)}</p>
          </div>
          <span class="pill ${active ? 'ok' : 'idle'}"><span class="pill-dot"></span>${active ? '已接收' : '等待对方'}</span>
        </div>
        <div class="tags">
          <span class="tag ${share.allowMkdir ? 'on' : ''}">${share.allowMkdir ? '可新建文件夹' : '仅上传文件'}</span>
          <span class="tag ${share.allowDelete ? 'warn' : ''}">${share.allowDelete ? '可删除文件' : '不可删除'}</span>
        </div>
        <div class="stats">
          <div class="stat"><strong>${Number(stats.files || 0)}</strong><span>已接收文件</span></div>
          <div class="stat"><strong>${fmtSize(stats.bytes)}</strong><span>总大小</span></div>
          <div class="stat"><strong>${relTime(stats.lastAt)}</strong><span>最近活动</span></div>
        </div>
        <div class="card-actions">
          <button class="btn primary sm" data-action="copyPair" data-id="${id}" ${pairDisabled} title="${share.pair ? '复制授权码' : '没有检测到可用网络地址'}">${icon('#i-copy')}复制授权码</button>
          <button class="btn ghost sm" data-action="openShare" data-id="${id}">${icon('#i-folder')}打开文件夹</button>
          <button class="icon-btn menu-btn" data-action="menuShare" data-id="${id}" title="更多操作">${icon('#i-more')}</button>
        </div>
      </article>`;
  }).join('');
}

function renderLinks(force = false) {
  const links = (app.data && app.data.links) || [];
  const files = links.reduce((sum, link) => sum + Number(link.stats?.files || 0), 0);
  const bytes = links.reduce((sum, link) => sum + Number(link.stats?.bytes || 0), 0);
  $('#sendSummary').textContent = links.length
    ? `${links.length} 个同步 · 已发送 ${files} 个文件 · ${fmtSize(bytes)}`
    : '';
  $('#linkEmpty').classList.toggle('hidden', links.length > 0);

  const signature = JSON.stringify(links);
  if (!force && signature === app.linkSig) return;
  if (!force && document.querySelector('#linkList .card:hover, #linkList .card:focus-within')) {
    app.linkPending = true;
    return;
  }
  app.linkSig = signature;
  app.linkPending = false;

  $('#linkList').innerHTML = links.map((link) => {
    const stats = link.stats || {};
    const status = link.status || { state: 'idle' };
    const meta = STATUS[status.state] || STATUS.idle;
    const remote = link.remoteSubdir
      ? `${fmtHostPort(link.host, link.port)}/${link.remoteSubdir}`
      : fmtHostPort(link.host, link.port);
    const id = esc(link.id);
    const error = status.lastError && status.state === 'error' ? status.lastError : '';
    return `
      <article class="card send">
        <div class="card-top">
          <div class="card-icon">${icon('#i-send')}</div>
          <div class="card-title">
            <h3>${esc(link.name)}</h3>
            <p class="path" title="${esc(link.localDir)}">${esc(link.localDir)}</p>
          </div>
          <span class="pill ${meta.pill}"><span class="pill-dot"></span>${meta.text}</span>
        </div>
        <div class="route">
          <div class="end"><span>本地</span><code title="${esc(link.localDir)}">${esc(link.localDir)}</code></div>
          <div class="arrow">${icon('#i-arrow')}</div>
          <div class="end"><span>远端</span><code title="${esc(remote)}">${esc(remote)}</code></div>
        </div>
        ${error ? `<div class="error-banner">${icon('#i-alert')}<span>${esc(error)}</span></div>` : ''}
        <div class="stats">
          <div class="stat"><strong>${Number(stats.files || 0)}</strong><span>已发送文件</span></div>
          <div class="stat"><strong>${fmtSize(stats.bytes)}</strong><span>总大小</span></div>
          <div class="stat"><strong>${relTime(stats.lastAt)}</strong><span>最近活动</span></div>
        </div>
        <div class="card-actions">
          <button class="btn primary sm" data-action="syncLink" data-id="${id}" ${link.enabled ? '' : 'disabled'}>${icon('#i-refresh')}立即同步</button>
          <button class="btn ghost sm" data-action="mkdirRemote" data-id="${id}">${icon('#i-folder-plus')}新建远端文件夹</button>
          <button class="btn ghost sm" data-action="toggleLink" data-id="${id}">${icon(link.enabled ? '#i-pause' : '#i-play')}${link.enabled ? '暂停' : '继续'}</button>
          <button class="icon-btn menu-btn" data-action="menuLink" data-id="${id}" title="更多操作">${icon('#i-more')}</button>
        </div>
      </article>`;
  }).join('');
}

/* -------------------------------------------------------------------- logs */

function renderLogs() {
  const entries = app.logs.filter((entry) => {
    if (app.filter === 'all') return true;
    if (app.filter === 'error') return entry.level === 'error' || entry.level === 'warn';
    const direction = entry.link ? 'send' : entry.share ? 'receive' : 'system';
    return direction === app.filter;
  });

  const container = $('#logs');
  const signature = `${app.view}|${app.filter}|${entries.length}|${entries[0]?.seq || 0}`;
  if (signature === app.logsSignature) return;
  app.logsSignature = signature;
  const previousTop = container.scrollTop;
  const ordered = entries.slice().reverse();

  container.innerHTML = ordered.map((entry) => {
    const direction = entry.link ? 'send' : entry.share ? 'receive' : 'system';
    const levelClass = entry.level === 'error' ? 'error' : entry.level === 'warn' ? 'warn' : direction;
    const iconName = entry.level === 'error' ? '#i-alert'
      : entry.level === 'warn' ? '#i-alert'
        : direction === 'send' ? '#i-send'
          : direction === 'receive' ? '#i-inbox'
            : '#i-info';
    return `
      <div class="log-row ${levelClass}">
        <span class="log-time">${fmtClock(entry.ts)}</span>
        <span class="log-dir">${icon(iconName)}</span>
        <span class="log-msg">${esc(entry.msg)}</span>
      </div>`;
  }).join('');

  const empty = entries.length === 0 && app.view === 'logs';
  if (empty) {
    const title = $('#logsEmpty').querySelector('h3');
    if (title) title.textContent = app.logs.length ? '没有符合条件的记录' : '还没有记录';
  }
  $('#logsEmpty').classList.toggle('hidden', !empty);
  $('#logs').style.display = empty ? 'none' : '';
  container.scrollTop = previousTop < 40 ? 0 : previousTop;
}

/* ------------------------------------------------------------ context menu */

function closeContextMenu() {
  if (app.menu) {
    app.menu.remove();
    app.menu = null;
  }
}

function openContextMenu(anchor, id, items) {
  closeContextMenu();
  const menu = document.createElement('div');
  menu.className = 'context-menu';
  menu.innerHTML = items.map((item) => `
    <button data-menu-action="${item.action}" class="${item.danger ? 'danger' : ''}">
      ${icon(item.icon)}<span>${esc(item.label)}</span>
    </button>`).join('');
  document.body.appendChild(menu);

  const rect = anchor.getBoundingClientRect();
  const size = menu.getBoundingClientRect();
  const left = Math.max(8, Math.min(rect.right - size.width, window.innerWidth - size.width - 8));
  let top = rect.bottom + 6;
  if (top + size.height > window.innerHeight - 8) top = rect.top - size.height - 6;
  menu.style.left = `${left}px`;
  menu.style.top = `${Math.max(8, top)}px`;

  menu.addEventListener('click', (event) => {
    const button = event.target.closest('[data-menu-action]');
    if (!button) return;
    event.stopPropagation();
    const action = button.dataset.menuAction;
    closeContextMenu();
    handleAction(action, id, anchor);
  });

  app.menu = menu;
}

/* ------------------------------------------------------------------- modal */

function openModal({ title, subtitle = '', iconName = '#i-folder', tone = '', body, okText = '确定', danger = false, hideCancel = false, onOk }) {
  app.modal = { onOk, resolve: null };
  app.modalCleanup = null;
  $('#modalTitle').textContent = title;
  $('#modalSubtitle').textContent = subtitle;
  const iconBox = $('#modalIcon');
  iconBox.className = `modal-icon ${tone}`;
  iconBox.innerHTML = icon(iconName);
  $('#modalBody').innerHTML = `<div class="form-error hidden" id="formError"></div>${body}`;
  $('#modalBody').scrollTop = 0;
  const ok = $('#modalOk');
  ok.textContent = okText;
  ok.className = `btn ${danger ? 'danger' : 'primary'}`;
  ok.disabled = false;
  $('#modalCancel').classList.toggle('hidden', hideCancel);
  $('#modalBackdrop').classList.remove('hidden');
  const first = $('#modalBody input[type="text"], #modalBody textarea');
  if (first) setTimeout(() => first.focus(), 60);
}

function closeModal(result = false) {
  $('#modalBackdrop').classList.add('hidden');
  const modal = app.modal;
  app.modal = null;
  if (!result && app.modalCleanup) {
    const cleanup = app.modalCleanup;
    app.modalCleanup = null;
    try {
      cleanup();
    } catch {
      /* ignore */
    }
  }
  if (modal && modal.resolve) modal.resolve(result);
}

function showFormError(message) {
  const box = $('#formError');
  if (!box) {
    toast(message, 'error');
    return;
  }
  box.textContent = message;
  box.classList.remove('hidden');
  box.scrollIntoView({ block: 'nearest' });
}

function confirmModal({ title, subtitle = '', message, okText = '确定', iconName = '#i-alert' }) {
  return new Promise((resolve) => {
    openModal({
      title,
      subtitle,
      iconName,
      tone: 'danger',
      body: `<p class="modal-text">${esc(message)}</p>`,
      okText,
      danger: true,
      onOk: async () => {
        resolve(true);
        return true;
      },
    });
    if (app.modal) app.modal.resolve = resolve;
  });
}

/* ------------------------------------------------------------------- forms */

async function browse(inputId) {
  const input = document.getElementById(inputId);
  const current = input && input.value.trim();
  const folder = await call('pickFolder', current ? { defaultPath: current } : {});
  if (!folder) return;
  if (input) input.value = folder;
}

function excludeRow(value = '') {
  return `<div class="exclude-row"><input type="text" value="${esc(value)}" placeholder="例如 build" /><button type="button" class="icon-btn" data-remove-exclude title="移除">${icon('#i-x')}</button></div>`;
}

function excludesEditor(values = []) {
  return `
    <div class="field">
      <span>排除规则</span>
      <div class="exclude-list" id="excludeList">${values.map(excludeRow).join('')}</div>
      <button type="button" class="btn ghost sm" data-add-exclude>+ 添加规则</button>
    </div>`;
}

function addExcludeRow(value = '') {
  const list = $('#excludeList');
  if (!list) return;
  list.insertAdjacentHTML('beforeend', excludeRow(value));
  list.lastElementChild?.querySelector('input')?.focus();
}

function collectExcludes() {
  return $$('#excludeList input').map((input) => input.value.trim()).filter(Boolean);
}

function infoRow(label, value, help) {
  return `
    <div class="info-row">
      <div class="info-head">
        <strong>${esc(label)}</strong>
        <button type="button" class="btn ghost sm" data-copy-info>复制</button>
      </div>
      <code>${esc(value)}</code>
      <p class="hint">${esc(help)}</p>
    </div>`;
}

function openShareInfo(share) {
  const data = app.data || {};
  const addresses = data.addresses || [];
  const host = data.displayAddress || addresses[0] || '未检测到地址';
  const port = data.port || '';
  openModal({
    title: '连接信息',
    subtitle: '一般直接发授权码；对方无法粘贴授权码时，才需要手动填写这些信息。',
    iconName: '#i-info',
    hideCancel: true,
    okText: '完成',
    body: `
      ${infoRow('地址', host, '对方连接这台电脑时使用。')}
      ${infoRow('端口', port, '和地址一起填写。')}
      ${infoRow('共享 ID', share.id, '用来定位这个授权的文件夹。')}
      ${infoRow('令牌', share.token, '写入凭证，等同于这个文件夹的密码。')}
      <p class="hint">这些信息和授权码同等重要，只发给要合作的人。重新生成授权码后，令牌会变化。</p>`,
    onOk: async () => true,
  });
}

function openHelp() {
  openModal({
    title: '使用说明',
    subtitle: '两台机器都打开 Handoff。',
    iconName: '#i-help',
    hideCancel: true,
    okText: '知道了',
    body: `
      <div class="help-grid">
        <div class="help-col">
          <h4>${icon('#i-inbox')}别人发给我</h4>
          <ol>
            <li>在「接收」页授权文件夹</li>
            <li>复制授权码发给对方</li>
            <li>对方选择本地文件夹</li>
          </ol>
        </div>
        <div class="help-col send">
          <h4>${icon('#i-send')}我发给别人</h4>
          <ol>
            <li>拿到对方的授权码</li>
            <li>在「发送」页添加同步</li>
            <li>选择本地文件夹</li>
          </ol>
        </div>
      </div>
      <p class="hint">授权码等同于这个文件夹的密码。关闭窗口会最小化到托盘继续同步，可在「设置」里改成直接退出、切换主题或修改节点名称。</p>`,
    onOk: async () => true,
  });
}

function syncSettingsControls() {
  const draft = app.settingsDraft;
  if (!draft) return;
  $$('#s_theme [data-theme-opt]').forEach((btn) => btn.classList.toggle('active', btn.dataset.themeOpt === draft.theme));
  $$('#s_close [data-close-opt]').forEach((btn) => btn.classList.toggle('active', btn.dataset.closeOpt === draft.closeAction));
  const tipRow = $('#s_tipRow');
  if (tipRow) tipRow.classList.toggle('dim', draft.closeAction === 'quit');
}

function openSettings() {
  const data = app.data || {};
  const settings = data.settings || {
    theme: app.themeMode,
    closeAction: 'tray',
    trayTipDismissed: false,
    nodeName: data.node || '',
  };
  const savedTheme = settings.theme || 'dark';
  app.settingsDraft = { theme: savedTheme, closeAction: settings.closeAction || 'tray' };
  const active = (flag) => (flag ? 'active' : '');
  openModal({
    title: '设置',
    subtitle: '外观、关闭行为和本机信息。',
    iconName: '#i-settings',
    okText: '保存',
    body: `
      <div class="form-step">
        <div class="step-head"><div><strong>外观</strong><small>切换主题，立即预览。</small></div></div>
        <div class="step-body">
          <div class="field">
            <span>主题</span>
            <div class="seg" id="s_theme">
              <button type="button" data-theme-opt="dark" class="${active(app.settingsDraft.theme === 'dark')}">深色</button>
              <button type="button" data-theme-opt="light" class="${active(app.settingsDraft.theme === 'light')}">浅色</button>
              <button type="button" data-theme-opt="system" class="${active(app.settingsDraft.theme === 'system')}">跟随系统</button>
            </div>
          </div>
        </div>
      </div>
      <div class="form-step">
        <div class="step-head"><div><strong>窗口</strong><small>点窗口右上角关闭按钮时的行为。</small></div></div>
        <div class="step-body">
          <div class="field">
            <span>关闭窗口时</span>
            <div class="seg" id="s_close">
              <button type="button" data-close-opt="tray" class="${active(app.settingsDraft.closeAction === 'tray')}">最小化到托盘</button>
              <button type="button" data-close-opt="quit" class="${active(app.settingsDraft.closeAction === 'quit')}">直接退出</button>
            </div>
          </div>
          <label class="option-row" id="s_tipRow">
            <span class="option-text"><strong>关闭到托盘时提醒</strong><small>第一次最小化到托盘时弹一次提示，可在提示里勾选不再提醒。</small></span>
            <span class="switch"><input type="checkbox" id="s_tip" ${settings.trayTipDismissed ? '' : 'checked'} /><span class="track"></span></span>
          </label>
        </div>
      </div>
      <div class="form-step">
        <div class="step-head"><div><strong>本机</strong><small>对方收到文件时，日志里会显示这个名称。</small></div></div>
        <div class="step-body">
          <label class="field"><span>节点名称</span><input id="s_node" type="text" maxlength="32" value="${esc(settings.nodeName || '')}" placeholder="例如：小王的电脑" /></label>
        </div>
      </div>
      <div class="form-step">
        <div class="step-head"><div><strong>数据</strong></div></div>
        <div class="step-body">
          <div class="input-row">
            <input id="s_datadir" type="text" value="${esc(data.dataDir || '')}" readonly />
            <button type="button" class="btn ghost" id="s_openDir">打开</button>
          </div>
        </div>
      </div>
      <p class="hint about-line">Handoff <strong>v${esc((app.info && app.info.version) || '')}</strong> · 组网内实时文件直送</p>`,
    onOk: async () => {
      const draft = app.settingsDraft || {};
      const saved = await call('updateSettings', {
        theme: draft.theme,
        closeAction: draft.closeAction,
        trayTipDismissed: !$('#s_tip').checked,
        nodeName: $('#s_node').value.trim(),
      });
      app.settingsDraft = null;
      app.modalCleanup = null;
      applyTheme(saved.theme);
      await refreshState(true);
      toast('设置已保存');
      return true;
    },
  });
  app.modalCleanup = () => {
    app.settingsDraft = null;
    applyTheme(savedTheme);
  };
  syncSettingsControls();
}

function openShareForm(share = null) {
  const editing = Boolean(share);
  openModal({
    title: editing ? '编辑授权' : '授权文件夹',
    subtitle: editing ? '修改文件夹或权限。' : '对方凭授权码写入这个文件夹。',
    iconName: '#i-inbox',
    okText: editing ? '保存' : '创建并复制授权码',
    body: `
      <div class="form-step">
        <div class="step-head">
          <span class="step-num">1</span>
          <div><strong>文件夹</strong><small>对方只能访问这个文件夹。</small></div>
        </div>
        <div class="step-body">
          <div class="input-row">
            <input id="f_path" type="text" value="${esc(share?.path || '')}" placeholder="D:\\要接收的文件夹" />
            <button type="button" class="btn ghost" data-browse="f_path">${icon('#i-folder')}浏览…</button>
          </div>
          <label class="field"><span>名称（可空）</span><input id="f_name" type="text" value="${esc(share?.name || '')}" placeholder="默认使用文件夹名" /></label>
        </div>
      </div>
      <div class="form-step">
        <div class="step-head">
          <span class="step-num">2</span>
          <div><strong>对方权限</strong></div>
        </div>
        <div class="step-body">
          <label class="option-row">
            <span class="option-text"><strong>新建文件夹</strong><small>允许对方在这里建子文件夹。</small></span>
            <span class="switch"><input type="checkbox" id="f_mkdir" ${share?.allowMkdir === false ? '' : 'checked'} /><span class="track"></span></span>
          </label>
          <label class="option-row">
            <span class="option-text"><strong>删除文件</strong><small>允许对方删除这里的文件。</small></span>
            <span class="switch"><input type="checkbox" id="f_del" ${share?.allowDelete ? 'checked' : ''} /><span class="track"></span></span>
          </label>
        </div>
      </div>
      <p class="hint">${editing ? '修改后立即生效。' : '创建后自动复制授权码。'}</p>`,
    onOk: async () => {
      const payload = {
        name: $('#f_name').value.trim(),
        path: $('#f_path').value.trim(),
        allowMkdir: $('#f_mkdir').checked,
        allowDelete: $('#f_del').checked,
      };
      if (editing) {
        await call('updateShare', share.id, payload);
        await refreshState(true);
        toast('已保存');
        return true;
      }
      const created = await call('createShare', payload);
      await refreshState(true);
      if (created && created.pair) {
        try {
          await call('copyText', created.pair);
          toast('已创建，授权码已复制');
        } catch {
          toast('已创建');
        }
      } else {
        toast('已创建');
      }
      return true;
    },
  });
}

function openLinkForm() {
  openModal({
    title: '添加同步',
    subtitle: '粘贴授权码，选择本地文件夹。',
    iconName: '#i-send',
    tone: 'send',
    okText: '开始同步',
    body: `
      <div class="form-step">
        <div class="step-head">
          <span class="step-num">1</span>
          <div><strong>授权码</strong><small>由对方在「接收」页复制。</small></div>
        </div>
        <div class="step-body">
          <textarea id="f_pair" placeholder="粘贴授权码"></textarea>
          <div class="field">
            <span>指定地址（可选）<small>填了就先连它，握手成功直接使用，不再逐个尝试授权码里的地址</small></span>
            <div class="input-row">
              <input id="f_host" type="text" placeholder="留空则自动尝试授权码里的地址" />
              <input id="f_port" type="text" class="port-input" placeholder="端口（可选）" />
            </div>
          </div>
          <details class="advanced">
            <summary>${icon('#i-chevron')}没有授权码？手动填写共享 ID / 令牌</summary>
            <div class="advanced-body">
              <p class="hint">手动连接时：填好上面的地址和端口，再填对方「接收」页卡片「⋯」→「连接信息」里的共享 ID 和令牌。</p>
              <div class="input-row">
                <label class="field" style="flex:1"><span>共享 ID<small>定位授权文件夹</small></span><input id="f_sid" type="text" placeholder="sh_xxxx" /></label>
                <label class="field" style="flex:1"><span>令牌<small>写入凭证</small></span><input id="f_token" type="text" placeholder="令牌" /></label>
              </div>
            </div>
          </details>
        </div>
      </div>
      <div class="form-step">
        <div class="step-head">
          <span class="step-num">2</span>
          <div><strong>本地文件夹</strong><small>这个文件夹的内容会发送给对方。</small></div>
        </div>
        <div class="step-body">
          <div class="input-row">
            <input id="f_local" type="text" placeholder="D:\\要发送的文件夹" />
            <button type="button" class="btn ghost" data-browse="f_local">${icon('#i-folder')}浏览…</button>
          </div>
          <label class="field"><span>名称（可空）</span><input id="f_name" type="text" placeholder="例如：发给小王" /></label>
        </div>
      </div>
      <div class="form-step">
        <div class="step-head">
          <span class="step-num">3</span>
          <div><strong>选项</strong></div>
        </div>
        <div class="step-body">
          <label class="field"><span>子目录（可空）</span><input id="f_sub" type="text" placeholder="可选" /></label>
          <label class="option-row">
            <span class="option-text"><strong>同步删除</strong><small>本地删除时，同时删除对方已同步的文件。</small></span>
            <span class="switch"><input type="checkbox" id="f_mirror" /><span class="track"></span></span>
          </label>
          ${excludesEditor()}
        </div>
      </div>`,
    onOk: async () => {
      const pair = $('#f_pair').value.trim();
      const host = $('#f_host').value.trim();
      const portText = $('#f_port').value.trim();
      const payload = {
        name: $('#f_name').value.trim(),
        localDir: $('#f_local').value.trim(),
        remoteSubdir: $('#f_sub').value.trim(),
        mirrorDelete: $('#f_mirror').checked,
        excludes: collectExcludes(),
      };
      if (pair) payload.pair = pair;
      if (host) payload.host = host;
      if (portText) payload.port = Number(portText);
      if (!pair) {
        payload.shareId = $('#f_sid').value.trim();
        payload.token = $('#f_token').value.trim();
      }
      await call('createLink', payload);
      await refreshState(true);
      toast('已开始同步');
      return true;
    },
  });
}

function openLinkEditForm(link) {
  openModal({
    title: '编辑同步',
    subtitle: '修改文件夹或选项。',
    iconName: '#i-send',
    tone: 'send',
    okText: '保存',
    body: `
      <div class="form-step">
        <div class="step-head">
          <span class="step-num">1</span>
          <div><strong>本地文件夹</strong></div>
        </div>
        <div class="step-body">
          <div class="input-row">
            <input id="f_local" type="text" value="${esc(link.localDir)}" placeholder="D:\\要发送的文件夹" />
            <button type="button" class="btn ghost" data-browse="f_local">${icon('#i-folder')}浏览…</button>
          </div>
          <label class="field"><span>名称（可空）</span><input id="f_name" type="text" value="${esc(link.name)}" placeholder="例如：发给小王" /></label>
        </div>
      </div>
      <div class="form-step">
        <div class="step-head">
          <span class="step-num">2</span>
          <div><strong>选项</strong></div>
        </div>
        <div class="step-body">
          <label class="field"><span>子目录（可空）</span><input id="f_sub" type="text" value="${esc(link.remoteSubdir || '')}" placeholder="可选" /></label>
          <label class="option-row">
            <span class="option-text"><strong>同步删除</strong><small>本地删除时，同时删除对方已同步的文件。</small></span>
            <span class="switch"><input type="checkbox" id="f_mirror" ${link.mirrorDelete ? 'checked' : ''} /><span class="track"></span></span>
          </label>
          ${excludesEditor(link.excludes || [])}
        </div>
      </div>
      <p class="hint">保存后会重新同步。</p>`,
    onOk: async () => {
      await call('updateLink', link.id, {
        name: $('#f_name').value.trim(),
        localDir: $('#f_local').value.trim(),
        remoteSubdir: $('#f_sub').value.trim(),
        mirrorDelete: $('#f_mirror').checked,
        excludes: collectExcludes(),
      });
      await refreshState(true);
      toast('已保存');
      return true;
    },
  });
}

function openMkdirForm(link) {
  openModal({
    title: '新建远端文件夹',
    subtitle: `在「${link.name}」下创建。`,
    iconName: '#i-folder-plus',
    okText: '创建',
    body: `
      <div class="form-step">
        <div class="step-head">
          <span class="step-num">1</span>
          <div><strong>文件夹</strong><small>位置：${esc(link.remoteSubdir || '根目录')}</small></div>
        </div>
        <div class="step-body">
          <input id="f_dir" type="text" placeholder="例如 feature/ui" />
        </div>
      </div>`,
    onOk: async () => {
      await call('mkdirRemote', link.id, $('#f_dir').value.trim());
      toast('已创建');
      return true;
    },
  });
}

/* ----------------------------------------------------------------- actions */

async function handleAction(action, id, anchor) {
  const share = ((app.data && app.data.shares) || []).find((item) => item.id === id);
  const link = ((app.data && app.data.links) || []).find((item) => item.id === id);

  try {
    if (action === 'newShare') {
      openShareForm();
      return;
    }
    if (action === 'newLink') {
      openLinkForm();
      return;
    }
    if (action === 'help') {
      openHelp();
      return;
    }
    if (action === 'shareInfo' && share) {
      openShareInfo(share);
      return;
    }
    if (action === 'editShare' && share) {
      openShareForm(share);
      return;
    }
    if (action === 'editLink' && link) {
      openLinkEditForm(link);
      return;
    }
    if (action === 'copyPair') {
      if (!share || !share.pair) {
        toast('没有可用地址', 'error');
        return;
      }
      await call('copyText', share.pair);
      toast('授权码已复制');
      return;
    }
    if (action === 'openShare') {
      await call('openShare', id);
      return;
    }
    if (action === 'rotateShare') {
      const ok = await confirmModal({
        title: '重新生成授权码？',
        subtitle: '旧授权码会立即失效。',
        message: '用旧授权码的对方需要重新获取新码，才能继续同步。',
        okText: '重新生成',
      });
      if (!ok) return;
      const updated = await call('rotateShare', id);
      await refreshState(true);
      if (updated && updated.pair) {
        try {
          await call('copyText', updated.pair);
          toast('新授权码已生成并复制');
        } catch {
          toast('授权码已重新生成');
        }
      } else {
        toast('授权码已重新生成');
      }
      return;
    }
    if (action === 'deleteShare') {
      const ok = await confirmModal({
        title: '停止授权？',
        subtitle: '不会删除磁盘上的文件。',
        message: '对方将无法再写入这个文件夹，已有文件保留。',
        okText: '停止授权',
      });
      if (!ok) return;
      await call('deleteShare', id);
      await refreshState(true);
      toast('已停止授权');
      return;
    }
    if (action === 'toggleLink' && link) {
      await call('toggleLink', id, !link.enabled);
      await refreshState(true);
      toast(link.enabled ? '已暂停' : '已继续');
      return;
    }
    if (action === 'syncLink') {
      await call('syncLink', id);
      await refreshState(true);
      toast('已重新同步');
      return;
    }
    if (action === 'testLink') {
      const info = await call('testLink', id);
      const name = (info && info.share && info.share.name) || (info && info.node) || '对方';
      toast(`连接正常：${name}`);
      return;
    }
    if (action === 'mkdirRemote' && link) {
      openMkdirForm(link);
      return;
    }
    if (action === 'deleteLink') {
      const ok = await confirmModal({
        title: '删除同步？',
        subtitle: '不会删除任何一端的文件。',
        message: '删除后会停止同步这个本地文件夹。',
        okText: '删除',
      });
      if (!ok) return;
      await call('deleteLink', id);
      await refreshState(true);
      toast('已删除');
      return;
    }
    if (action === 'menuShare' && anchor) {
      openContextMenu(anchor, id, [
        { action: 'shareInfo', label: '连接信息', icon: '#i-info' },
        { action: 'editShare', label: '编辑', icon: '#i-edit' },
        { action: 'rotateShare', label: '重新生成授权码', icon: '#i-refresh' },
        { action: 'deleteShare', label: '停止授权', icon: '#i-trash', danger: true },
      ]);
      return;
    }
    if (action === 'menuLink' && anchor) {
      openContextMenu(anchor, id, [
        { action: 'editLink', label: '编辑', icon: '#i-edit' },
        { action: 'testLink', label: '测试连接', icon: '#i-link' },
        { action: 'deleteLink', label: '删除', icon: '#i-trash', danger: true },
      ]);
    }
  } catch (error) {
    toast(cleanError(error), 'error');
  }
}

/* ------------------------------------------------------------- data loading */

async function refreshState(force = false) {
  try {
    app.data = await call('getState');
    setOnline(true);
    const mode = app.data && app.data.settings && app.data.settings.theme;
    if (mode && !app.settingsDraft && mode !== app.themeMode) applyTheme(mode);
    renderAll(force);
  } catch {
    setOnline(false);
  }
}

async function refreshLogs() {
  try {
    const entries = await call('getLogs', app.lastSeq);
    if (!Array.isArray(entries) || !entries.length) return;
    for (const entry of entries) {
      app.lastSeq = Math.max(app.lastSeq, Number(entry.seq) || 0);
      app.logs.push(entry);
    }
    if (app.logs.length > 1000) app.logs = app.logs.slice(-1000);
    if (!app.logsPrimed) {
      app.logsPrimed = true;
    } else if (app.view !== 'logs') {
      app.unread = true;
    }
    renderLogs();
    renderUnread();
  } catch {
    /* the next tick retries */
  }
}

/* ------------------------------------------------------------------ events */

$('#btnPrimary').addEventListener('click', () => {
  if (app.view === 'receive') openShareForm();
  else if (app.view === 'send') openLinkForm();
});

$('#btnHelp').addEventListener('click', openHelp);
$('#btnSettings').addEventListener('click', openSettings);

function flushPendingCards() {
  if (app.sharePending) renderShares();
  if (app.linkPending) renderLinks();
}

$('#shareList').addEventListener('mouseleave', flushPendingCards);
$('#shareList').addEventListener('focusout', () => setTimeout(flushPendingCards, 0));
$('#linkList').addEventListener('mouseleave', flushPendingCards);
$('#linkList').addEventListener('focusout', () => setTimeout(flushPendingCards, 0));

$$('.nav-item').forEach((button) => {
  button.addEventListener('click', () => navigate(button.dataset.view));
});

$('#logFilters').addEventListener('click', (event) => {
  const button = event.target.closest('[data-filter]');
  if (!button) return;
  app.filter = button.dataset.filter;
  $$('#logFilters .chip').forEach((chip) => chip.classList.toggle('active', chip === button));
  renderLogs();
});

$('#btnClearLogs').addEventListener('click', () => {
  app.logs = [];
  app.logsSignature = '';
  renderLogs();
  toast('已清空');
});

$('#modalCancel').addEventListener('click', () => closeModal(false));
$('#modalClose').addEventListener('click', () => closeModal(false));
$('#modalBackdrop').addEventListener('mousedown', (event) => {
  if (event.target === $('#modalBackdrop')) closeModal(false);
});

$('#modalOk').addEventListener('click', async () => {
  if (!app.modal || !app.modal.onOk) return;
  const button = $('#modalOk');
  button.disabled = true;
  try {
    const result = await app.modal.onOk();
    if (result === false) return;
    closeModal(true);
  } catch (error) {
    showFormError(cleanError(error));
  } finally {
    button.disabled = false;
  }
});

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    if (!$('#modalBackdrop').classList.contains('hidden')) closeModal(false);
    else closeContextMenu();
  }
  if (event.key === 'Enter' && !$('#modalBackdrop').classList.contains('hidden')) {
    const target = event.target;
    if (target && (target.tagName === 'TEXTAREA' || target.tagName === 'BUTTON')) return;
    if (target && target.tagName === 'INPUT') {
      event.preventDefault();
      $('#modalOk').click();
    }
  }
});

document.addEventListener('click', async (event) => {
  if (app.menu && !app.menu.contains(event.target)) closeContextMenu();

  const copyInfo = event.target.closest('[data-copy-info]');
  if (copyInfo) {
    event.preventDefault();
    const value = copyInfo.closest('.info-row')?.querySelector('code')?.textContent || '';
    try {
      await call('copyText', value);
      toast('已复制');
    } catch (error) {
      toast(cleanError(error), 'error');
    }
    return;
  }

  const addRule = event.target.closest('[data-add-exclude]');
  if (addRule) {
    event.preventDefault();
    addExcludeRow('');
    return;
  }

  const removeRule = event.target.closest('[data-remove-exclude]');
  if (removeRule) {
    event.preventDefault();
    removeRule.closest('.exclude-row')?.remove();
    return;
  }

  const browseButton = event.target.closest('[data-browse]');
  if (browseButton) {
    event.preventDefault();
    browse(browseButton.dataset.browse).catch((error) => toast(cleanError(error), 'error'));
    return;
  }

  if (event.target.closest('#s_openDir')) {
    event.preventDefault();
    call('openDataDir').catch((error) => toast(cleanError(error), 'error'));
    return;
  }

  const themeOption = event.target.closest('[data-theme-opt]');
  if (themeOption) {
    event.preventDefault();
    if (!app.settingsDraft) return;
    app.settingsDraft.theme = themeOption.dataset.themeOpt;
    applyTheme(app.settingsDraft.theme);
    syncSettingsControls();
    return;
  }

  const closeOption = event.target.closest('[data-close-opt]');
  if (closeOption) {
    event.preventDefault();
    if (!app.settingsDraft) return;
    app.settingsDraft.closeAction = closeOption.dataset.closeOpt;
    syncSettingsControls();
    return;
  }

  const menuTrigger = event.target.closest('[data-action="menuShare"], [data-action="menuLink"]');
  if (menuTrigger) {
    event.preventDefault();
    handleAction(menuTrigger.dataset.action, menuTrigger.dataset.id, menuTrigger);
    return;
  }

  const trigger = event.target.closest('[data-action]');
  if (!trigger) return;
  event.preventDefault();
  handleAction(trigger.dataset.action, trigger.dataset.id, trigger);
});

/* --------------------------------------------------------------------- boot */

(async function boot() {
  app.view = currentView();
  try {
    app.info = await call('appInfo');
    const versionEl = $('#settingsVersion');
    if (versionEl) versionEl.textContent = `v${app.info.version}`;
    document.title = `Handoff v${app.info.version}`;
  } catch {
    /* keep default */
  }
  renderAll();
  await refreshState();
  await refreshLogs();
  setInterval(refreshState, 1600);
  setInterval(refreshLogs, 1200);
})();
