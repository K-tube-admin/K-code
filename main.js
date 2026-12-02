import { WebContainer } from '@webcontainer/api';
import { createFS } from 'idb-vfs';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { Desktop } from 'deskpane/desktop';
import { WindowManager } from 'deskpane';
import { openDB } from 'idb';

import 'deskpane/styles/deskpane.css';
import 'deskpane/styles/deskpane-desktop.css';
import 'deskpane/styles/deskpane-workspace.css';
import 'deskpane/themes/light.css';
import '@xterm/xterm/css/xterm.css';
import './style.css';

const ICONS = {
  explorer: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M3 7v10a2 2 0 002 2h14a2 2 0 002-2V9a2 2 0 00-2-2h-6l-2-2H5a2 2 0 00-2 2z"/></svg>`,
  cmd: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 9l3 3-3 3M13 15h4"/></svg>`,
  browser: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.5 2.5 4 5.5 4 9s-1.5 6.5-4 9c-2.5-2.5-4-5.5-4-9s1.5-6.5 4-9z"/></svg>`,
  file: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M6 2h8l6 6v14a2 2 0 01-2 2H6a2 2 0 01-2-2V4a2 2 0 012-2z"/><path d="M14 2v6h6"/></svg>`,
  folder: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M3 7v10a2 2 0 002 2h14a2 2 0 002-2V9a2 2 0 00-2-2h-6l-2-2H5a2 2 0 00-2 2z"/></svg>`,
};

let webcontainerInstance, wm, desktop, vfs;
let activeFileId = null;
let activeFilePath = '/index.js';
let cmdTerminal = null;
let cmdShellProcess = null;
let browserIframe = null;

const DEFAULT_FILES = {
  '/index.js': `
import { createServer } from 'node:http';
const server = createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end('<h1>Hello from WebContainer Server!</h1>');
});
server.listen(3000, () => {
  console.log('Server running at http://localhost:3000');
});
`.trim(),
};

const stateDb = openDB('web-os-state', 1, {
  upgrade(db) { db.createObjectStore('state'); },
});

async function main() {
  vfs = await createFS({ sessionId: 'web-os' });

  for (const [path, contents] of Object.entries(DEFAULT_FILES)) {
    try {
      const file = await vfs.createFile(path, contents);
      if (path === '/index.js') activeFileId = file.id;
    } catch (e) {
      const db = await stateDb;
      const savedId = await db.get('state', `id:${path}`);
      if (savedId && path === '/index.js') activeFileId = savedId;
    }
  }
  const db = await stateDb;
  if (activeFileId) await db.put('state', activeFileId, 'id:/index.js');

  webcontainerInstance = await WebContainer.boot();
  await syncVfsToWebContainer();

  // ★ deskpane 正しい初期化
  desktop = new Desktop({
    container: document.querySelector('#desktop'),
    dock: { position: 'bottom' },
    iconSnap: true,
  });

  wm = new WindowManager({
    container: desktop.getElement(),
    isolated: true,
    injectStyles: false,
  });

  // ★ Dock とウィンドウを同期（これがグレー画面の直接原因）
  desktop.syncDockWithWindows(wm);

  // Dock にアイコンを追加
  desktop.addIcon({
    id: 'explorer',
    label: 'エクスプローラー',
    icon: ICONS.explorer,
    action: () => openExplorer(),
  });
  desktop.addIcon({
    id: 'cmd',
    label: 'コマンド プロンプト',
    icon: ICONS.cmd,
    action: () => openCmd(),
  });
  desktop.addIcon({
    id: 'browser',
    label: 'ブラウザ',
    icon: ICONS.browser,
    action: () => openBrowser(),
  });

  // 初期ウィンドウを開く
  openExplorer();
  openCmd();
  openBrowser();

  // server-ready でブラウザの iframe に URL をセット
  webcontainerInstance.on('server-ready', (port, url) => {
    if (browserIframe) browserIframe.src = url;
  });

  // VFSイベント → WebContainer 同期
  vfs.on('FILE_CREATED', async (e) => {
    const content = await vfs.readFile(e.detail.file.id);
    await webcontainerInstance.fs.writeFile(e.detail.file.path, content);
    refreshExplorer();
  });
  vfs.on('FILE_UPDATED', async (e) => {
    const content = await vfs.readFile(e.detail.file.id);
    await webcontainerInstance.fs.writeFile(e.detail.file.path, content);
  });
}

async function syncVfsToWebContainer() {
  const mountFiles = {
    'package.json': {
      file: { contents: JSON.stringify({ name: 'web-os-app', type: 'module', scripts: { start: 'node index.js' } }, null, 2) },
    },
  };
  if (activeFileId) {
    const content = await vfs.readFile(activeFileId);
    mountFiles['index.js'] = { file: { contents: content } };
  }
  await webcontainerInstance.mount(mountFiles);
}

// エクスプローラー
async function openExplorer() {
  if (wm.getState('explorer')) { wm.focus('explorer'); return; }

  const wrapper = document.createElement('div');
  wrapper.className = 'explorer-window';

  const sidebar = document.createElement('div');
  sidebar.className = 'explorer-sidebar';
  sidebar.innerHTML = `<div class="explorer-sidebar-item active">${ICONS.folder} ルート</div>`;

  const mainPane = document.createElement('div');
  mainPane.className = 'explorer-main';
  mainPane.id = 'explorer-file-list';

  wrapper.appendChild(sidebar);
  wrapper.appendChild(mainPane);
  await refreshExplorerList(mainPane);

  wm.open({
    id: 'explorer',
    title: 'エクスプローラー',
    content: wrapper,
    x: 40, y: 40, width: 560, height: 420,
  });
}

async function refreshExplorer() {
  const el = document.querySelector('#explorer-file-list');
  if (el) await refreshExplorerList(el);
}

async function refreshExplorerList(container) {
  container.innerHTML = '';
  const db = await stateDb;
  const keys = await db.getAllKeys('state');
  const paths = keys.filter(k => k.startsWith('id:')).map(k => k.slice(3));

  for (const path of paths) {
    const id = await db.get('state', `id:${path}`);
    const item = document.createElement('div');
    item.className = 'explorer-file-item';
    item.innerHTML = `${ICONS.file}<span>${path.slice(1)}</span>`;
    if (id === activeFileId) item.style.background = 'rgba(0,120,212,0.12)';

    item.addEventListener('dblclick', async () => {
      activeFileId = id;
      activeFilePath = path;
      await refreshExplorerList(container);
    });

    item.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      showContextMenu(e.clientX, e.clientY, [
        { label: '開く', action: () => { activeFileId = id; activeFilePath = path; } },
        { label: '名前の変更', action: async () => { alert('未実装'); } },
        { label: '削除', action: async () => { await vfs.deleteFile(id); await db.delete('state', `id:${path}`); refreshExplorerList(container); } },
        { label: 'パスをコピー', action: () => navigator.clipboard.writeText(path) },
        { label: 'このフォルダで cd', action: () => cdToFolder('/home/project') },
      ]);
    });

    container.appendChild(item);
  }
}

function showContextMenu(x, y, items) {
  const existing = document.querySelector('.win11-context-menu');
  if (existing) existing.remove();

  const menu = document.createElement('div');
  menu.className = 'win11-context-menu';
  menu.style.cssText = `position:fixed;left:${x}px;top:${y}px;z-index:99999;background:rgba(255,255,255,0.95);backdrop-filter:blur(20px);border:1px solid rgba(0,0,0,0.08);border-radius:8px;box-shadow:0 8px 32px rgba(0,0,0,0.12);padding:4px;min-width:180px;font-size:13px;`;

  for (const item of items) {
    const el = document.createElement('div');
    el.textContent = item.label;
    el.style.cssText = 'padding:8px 12px;border-radius:4px;cursor:pointer;';
    el.addEventListener('mouseenter', () => el.style.background = 'rgba(0,0,0,0.06)');
    el.addEventListener('mouseleave', () => el.style.background = 'transparent');
    el.addEventListener('click', () => { menu.remove(); item.action(); });
    menu.appendChild(el);
  }

  document.body.appendChild(menu);
  const close = (e) => { if (!menu.contains(e.target)) { menu.remove(); document.removeEventListener('click', close); } };
  setTimeout(() => document.addEventListener('click', close), 0);
}

// コマンドプロンプト
async function openCmd() {
  if (wm.getState('cmd')) { wm.focus('cmd'); return; }

  const wrapper = document.createElement('div');
  wrapper.className = 'cmd-window';

  cmdTerminal = new Terminal({
    convertEol: true,
    cursorBlink: true,
    theme: { background: '#0c0c0c', foreground: '#cccccc' },
  });
  const fitAddon = new FitAddon();
  cmdTerminal.loadAddon(fitAddon);
  cmdTerminal.open(wrapper);
  fitAddon.fit();

  wm.open({
    id: 'cmd',
    title: 'コマンド プロンプト',
    content: wrapper,
    x: 200, y: 140, width: 640, height: 400,
  });

  if (!cmdShellProcess) {
    cmdShellProcess = await webcontainerInstance.spawn('jsh', {
      terminal: { cols: cmdTerminal.cols, rows: cmdTerminal.rows },
    });
    cmdShellProcess.output.pipeTo(new WritableStream({
      write(data) { cmdTerminal.write(data); },
    }));
    const input = cmdShellProcess.input.getWriter();
    cmdTerminal.onData((data) => input.write(data));
  }

  new ResizeObserver(() => fitAddon.fit()).observe(wrapper);
}

async function cdToFolder(folderPath) {
  if (!cmdShellProcess) {
    await openCmd();
    await new Promise(r => setTimeout(r, 500));
  }
  const input = cmdShellProcess.input.getWriter();
  await input.write(`cd ${folderPath}\r`);
  input.releaseLock();
  if (cmdTerminal) cmdTerminal.focus();
}

// ブラウザ
async function openBrowser() {
  if (wm.getState('browser')) { wm.focus('browser'); return; }

  const wrapper = document.createElement('div');
  wrapper.className = 'browser-window';

  const toolbar = document.createElement('div');
  toolbar.className = 'browser-toolbar';

  const urlInput = document.createElement('input');
  urlInput.className = 'browser-url-input';
  urlInput.placeholder = 'WebContainerのURLが自動で入ります';

  const refreshBtn = document.createElement('button');
  refreshBtn.textContent = '更新';
  refreshBtn.style.cssText = 'padding:6px 16px;border:1px solid rgba(0,0,0,0.08);border-radius:4px;cursor:pointer;';
  refreshBtn.addEventListener('click', () => {
    if (browserIframe) browserIframe.src = browserIframe.src;
  });

  browserIframe = document.createElement('iframe');
  browserIframe.className = 'browser-iframe';

  toolbar.appendChild(urlInput);
  toolbar.appendChild(refreshBtn);
  wrapper.appendChild(toolbar);
  wrapper.appendChild(browserIframe);

  wm.open({
    id: 'browser',
    title: 'ブラウザ',
    content: wrapper,
    x: 360, y: 240, width: 700, height: 480,
  });
}

main().catch(console.error);
