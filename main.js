import { WebContainer } from '@webcontainer/api';
import { createFS } from 'idb-vfs';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WindowManager } from 'deskpane';
import { openDB } from 'idb';

import 'deskpane/dist/styles/deskpane.css';
import 'deskpane/dist/styles/deskpane-desktop.css';
import 'deskpane/dist/styles/deskpane-workspace.css';
import 'deskpane/dist/styles/deskpane-taskview.css';
import 'deskpane/dist/themes/light.css';
import '@xterm/xterm/css/xterm.css';
import './style.css';

// --- SVGアイコン（Windows 11 Fluent System Icons 風）---
const ICONS = {
  explorer: `<svg viewBox="0 0 24 24" fill="none" stroke="#1a1a1a" stroke-width="1.5"><path d="M3 7v10a2 2 0 002 2h14a2 2 0 002-2V9a2 2 0 00-2-2h-6l-2-2H5a2 2 0 00-2 2z"/></svg>`,
  cmd: `<svg viewBox="0 0 24 24" fill="none" stroke="#1a1a1a" stroke-width="1.5"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 9l3 3-3 3M13 15h4"/></svg>`,
  browser: `<svg viewBox="0 0 24 24" fill="none" stroke="#1a1a1a" stroke-width="1.5"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.5 2.5 4 5.5 4 9s-1.5 6.5-4 9c-2.5-2.5-4-5.5-4-9s1.5-6.5 4-9z"/></svg>`,
  file: `<svg viewBox="0 0 24 24" fill="none" stroke="#1a1a1a" stroke-width="1.5"><path d="M6 2h8l6 6v14a2 2 0 01-2 2H6a2 2 0 01-2-2V4a2 2 0 012-2z"/><path d="M14 2v6h6"/></svg>`,
};

let webcontainerInstance;
let wm;
let vfs;
let activeFileId = null;
let activeFilePath = '/index.js';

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

  // デフォルトファイル投入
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

  wm = new WindowManager({
    container: document.querySelector('#desktop'),
    isolated: true,
    injectStyles: false,
  });

  // タスクバーを自前で追加
  createTaskbar();

  // エクスプローラー
  const explorerEl = await createExplorerElement();
  wm.open({ id: 'explorer', title: 'エクスプローラー', content: explorerEl, x: 40, y: 40, width: 560, height: 420 });

  // コマンドプロンプト
  const cmdEl = createCmdElement();
  wm.open({ id: 'cmd', title: 'コマンド プロンプト', content: cmdEl, x: 200, y: 140, width: 640, height: 400 });

  // ブラウザ
  const browserEl = createBrowserElement();
  wm.open({ id: 'browser', title: 'ブラウザ', content: browserEl, x: 360, y: 240, width: 700, height: 480 });

  // VFSイベント → WebContainer同期（既存のまま）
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

// タスクバー
function createTaskbar() {
  const bar = document.createElement('div');
  bar.className = 'win11-taskbar';
  const apps = [
    { id: 'explorer', icon: ICONS.explorer, title: 'エクスプローラー' },
    { id: 'cmd', icon: ICONS.cmd, title: 'コマンド プロンプト' },
    { id: 'browser', icon: ICONS.browser, title: 'ブラウザ' },
  ];
  for (const app of apps) {
    const btn = document.createElement('div');
    btn.className = 'win11-taskbar-icon';
    btn.innerHTML = app.icon;
    btn.title = app.title;
    btn.addEventListener('click', () => {
      // 既存ウィンドウをフォーカス（簡易実装）
      const existing = document.querySelector(`[data-window-id="${app.id}"]`);
      if (existing) existing.click();
    });
    bar.appendChild(btn);
  }
  document.body.appendChild(bar);
}

// エクスプローラー
async function createExplorerElement() {
  const wrapper = document.createElement('div');
  wrapper.className = 'explorer-window';

  const sidebar = document.createElement('div');
  sidebar.className = 'explorer-sidebar';
  const rootItem = document.createElement('div');
  rootItem.className = 'explorer-sidebar-item active';
  rootItem.textContent = 'ルート';
  sidebar.appendChild(rootItem);

  const main = document.createElement('div');
  main.className = 'explorer-main';
  main.id = 'explorer-file-list';

  wrapper.appendChild(sidebar);
  wrapper.appendChild(main);
  await refreshExplorerList(main);
  return wrapper;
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
      // エディタは今回は非表示だが、将来的に開く連携を維持
      await refreshExplorerList(container);
    });
    container.appendChild(item);
  }
}

// コマンドプロンプト
function createCmdElement() {
  const wrapper = document.createElement('div');
  wrapper.className = 'cmd-window';
  const terminal = new Terminal({
    convertEol: true,
    cursorBlink: true,
    theme: { background: '#0c0c0c', foreground: '#cccccc' },
  });
  const fitAddon = new FitAddon();
  terminal.loadAddon(fitAddon);
  terminal.open(wrapper);
  fitAddon.fit();
  startShell(terminal).catch(console.error);
  const ro = new ResizeObserver(() => fitAddon.fit());
  ro.observe(wrapper);
  return wrapper;
}

async function startShell(terminal) {
  const shellProcess = await webcontainerInstance.spawn('jsh', {
    terminal: { cols: terminal.cols, rows: terminal.rows },
  });
  shellProcess.output.pipeTo(new WritableStream({
    write(data) { terminal.write(data); },
  }));
  const input = shellProcess.input.getWriter();
  terminal.onData((data) => input.write(data));
}

// ブラウザ
function createBrowserElement() {
  const wrapper = document.createElement('div');
  wrapper.className = 'browser-window';

  const toolbar = document.createElement('div');
  toolbar.className = 'browser-toolbar';

  const urlInput = document.createElement('input');
  urlInput.className = 'browser-url-input';
  urlInput.placeholder = 'URL を入力（iframe 許可サイトのみ）';
  urlInput.value = 'https://example.com';

  const goBtn = document.createElement('button');
  goBtn.textContent = '移動';
  goBtn.style.cssText = 'padding:6px 16px;border:1px solid var(--win11-border);border-radius:4px;cursor:pointer;background:rgba(255,255,255,0.8);';

  const iframe = document.createElement('iframe');
  iframe.className = 'browser-iframe';
  iframe.src = 'https://example.com';

  goBtn.addEventListener('click', () => {
    iframe.src = urlInput.value;
  });
  urlInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') iframe.src = urlInput.value;
  });

  toolbar.appendChild(urlInput);
  toolbar.appendChild(goBtn);
  wrapper.appendChild(toolbar);
  wrapper.appendChild(iframe);
  return wrapper;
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

main().catch(console.error);
