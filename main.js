import { WebContainer } from '@webcontainer/api';
import { createFS } from 'idb-vfs';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WindowManager } from 'deskpane';
import { openDB } from 'idb'; // activeFileId の永続化用

import 'deskpane/styles/deskpane.css';
import 'deskpane/styles/deskpane-desktop.css';
import 'deskpane/styles/deskpane-workspace.css';
import 'deskpane/styles/deskpane-taskview.css';
import 'deskpane/themes/light.css';
import '@xterm/xterm/css/xterm.css';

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

// activeFileId を保存するための IndexedDB
const stateDb = openDB('web-os-state', 1, {
  upgrade(db) { db.createObjectStore('state'); },
});

async function main() {
  // 1. VFS 初期化
  vfs = await createFS({ sessionId: 'web-os' });

  // 2. デフォルトファイルの投入（既存ならスキップ）
  for (const [path, contents] of Object.entries(DEFAULT_FILES)) {
    try {
      const file = await vfs.createFile(path, contents);
      if (path === '/index.js') activeFileId = file.id;
    } catch (e) {
      console.warn(`File ${path} already exists, skipping creation.`);
      // 既存ファイルのIDを IndexedDB から復元
      const db = await stateDb;
      const savedId = await db.get('state', `id:${path}`);
      if (savedId) {
        if (path === '/index.js') activeFileId = savedId;
      }
    }
  }

  // 新規作成したファイルのIDを保存
  const db = await stateDb;
  if (activeFileId) {
    await db.put('state', activeFileId, 'id:/index.js');
  }

  // 3. WebContainer 起動
  webcontainerInstance = await WebContainer.boot();

  // 4. VFSの内容をWebContainerにマウント
  await syncVfsToWebContainer();

  // 5. deskpane 初期化
  wm = new WindowManager({
    container: document.querySelector('#desktop'),
    isolated: true,
  });

  // 6. エクスプローラウィンドウ
  const explorerEl = await createExplorerElement();
  wm.open({
    id: 'explorer',
    title: 'Explorer',
    content: explorerEl,
    x: 20, y: 20,
    width: 300, height: 500,
  });

  // 7. エディタウィンドウ
  const editorEl = await createEditorElement();
  wm.open({
    id: 'editor',
    title: 'Editor',
    content: editorEl,
    x: 340, y: 20,
    width: 640, height: 500,
  });

  // 8. プレビューウィンドウ
  const previewEl = document.createElement('div');
  previewEl.className = 'preview-window';
  const iframe = document.createElement('iframe');
  iframe.id = 'preview-iframe';
  previewEl.appendChild(iframe);
  wm.open({
    id: 'preview',
    title: 'Preview',
    content: previewEl,
    x: 1000, y: 20,
    width: 640, height: 500,
  });

  // 9. ターミナルウィンドウ
  const terminalEl = createTerminalElement();
  wm.open({
    id: 'terminal',
    title: 'Terminal',
    content: terminalEl,
    x: 340, y: 540,
    width: 640, height: 280,
  });

  // 10. Run ボタン
  editorEl.querySelector('#run-btn').addEventListener('click', async () => {
    const installProcess = await webcontainerInstance.spawn('npm', ['install']);
    installProcess.output.pipeTo(new WritableStream({ write() {} }));
    if (await installProcess.exit !== 0) return;

    await webcontainerInstance.spawn('npm', ['start']);
    webcontainerInstance.on('server-ready', (port, url) => {
      iframe.src = url;
    });
  });

  // 11. VFSイベント → WebContainer 同期
  vfs.on('FILE_CREATED', async (e) => {
    const content = await vfs.readFile(e.detail.file.id);
    await webcontainerInstance.fs.writeFile(e.detail.file.path, content);
    refreshExplorer();
  });
  vfs.on('FILE_UPDATED', async (e) => {
    const content = await vfs.readFile(e.detail.file.id);
    await webcontainerInstance.fs.writeFile(e.detail.file.path, content);
  });
  vfs.on('FILE_DELETED', async (e) => {
    await webcontainerInstance.fs.rm(e.detail.file.path).catch(() => {});
    refreshExplorer();
  });
  vfs.on('FOLDER_CREATED', async (e) => {
    await webcontainerInstance.fs.mkdir(e.detail.folder.path, { recursive: true }).catch(() => {});
    refreshExplorer();
  });
  vfs.on('FOLDER_DELETED', async (e) => {
    await webcontainerInstance.fs.rm(e.detail.folder.path, { recursive: true }).catch(() => {});
    refreshExplorer();
  });
}

// VFS全体をWebContainerに反映（マウント用）
// listChildren(null) を使わず、既知のファイルのみを対象にする
async function syncVfsToWebContainer() {
  const mountFiles = {
    'package.json': {
      file: {
        contents: JSON.stringify({
          name: 'web-os-app', type: 'module',
          scripts: { start: 'node index.js' },
        }, null, 2),
      },
    },
  };

  // 既知のパスについて、VFSに存在するか try/catch で確認
  for (const path of Object.keys(DEFAULT_FILES)) {
    try {
      // パスからファイルを探す手段がないため、activeFileId 経由で読む
      if (path === '/index.js' && activeFileId) {
        const content = await vfs.readFile(activeFileId);
        mountFiles['index.js'] = { file: { contents: content } };
      }
    } catch (e) {
      console.warn(`Could not read ${path} for mounting`, e);
    }
  }

  await webcontainerInstance.mount(mountFiles);
}

// エクスプローラ
async function createExplorerElement() {
  const wrapper = document.createElement('div');
  wrapper.className = 'explorer-window';
  wrapper.id = 'explorer-window';

  const toolbar = document.createElement('div');
  toolbar.className = 'explorer-toolbar';
  const newFileBtn = document.createElement('button');
  newFileBtn.textContent = '+ File';
  newFileBtn.addEventListener('click', async () => {
    const name = prompt('File name:');
    if (!name) return;
    const path = '/' + name;
    try {
      const file = await vfs.createFile(path, '');
      const db = await stateDb;
      await db.put('state', file.id, `id:${path}`);
    } catch (e) {
      alert(`Could not create file: ${e.message}`);
    }
  });
  toolbar.appendChild(newFileBtn);
  wrapper.appendChild(toolbar);

  const listEl = document.createElement('ul');
  listEl.id = 'explorer-list';
  listEl.className = 'explorer-list';
  wrapper.appendChild(listEl);

  await refreshExplorerList(listEl);
  return wrapper;
}

async function refreshExplorer() {
  const listEl = document.querySelector('#explorer-list');
  if (listEl) await refreshExplorerList(listEl);
}

// listChildren(null) を使わない簡易版：既知のファイルのみ表示
async function refreshExplorerList(listEl) {
  listEl.innerHTML = '';
  const db = await stateDb;
  const keys = await db.getAllKeys('state');
  const knownPaths = keys
    .filter(k => k.startsWith('id:'))
    .map(k => k.slice(3));

  for (const path of knownPaths) {
    const li = document.createElement('li');
    li.textContent = '📄 ' + path.slice(1);
    li.style.cursor = 'pointer';
    li.style.padding = '0.25rem 0.5rem';
    const id = await db.get('state', `id:${path}`);
    if (id === activeFileId) li.style.background = '#094771';
    li.addEventListener('dblclick', async () => {
      activeFileId = id;
      activeFilePath = path;
      const content = await vfs.readFile(id);
      const textarea = document.querySelector('#editor-textarea');
      if (textarea) textarea.value = content;
      const filenameSpan = document.querySelector('#editor-filename');
      if (filenameSpan) filenameSpan.textContent = path.slice(1);
      await refreshExplorerList(listEl);
    });
    listEl.appendChild(li);
  }
}

// エディタ
async function createEditorElement() {
  const wrapper = document.createElement('div');
  wrapper.className = 'editor-window';

  const toolbar = document.createElement('div');
  toolbar.className = 'editor-toolbar';
  const filenameSpan = document.createElement('span');
  filenameSpan.id = 'editor-filename';
  filenameSpan.textContent = 'index.js';
  filenameSpan.style.flex = '1';
  const runBtn = document.createElement('button');
  runBtn.id = 'run-btn';
  runBtn.textContent = 'Run';
  toolbar.appendChild(filenameSpan);
  toolbar.appendChild(runBtn);

  const textarea = document.createElement('textarea');
  textarea.id = 'editor-textarea';
  if (activeFileId) {
    textarea.value = await vfs.readFile(activeFileId);
  }
  textarea.addEventListener('input', async () => {
    if (activeFileId) {
      await vfs.updateFile(activeFileId, textarea.value);
    }
  });

  wrapper.appendChild(toolbar);
  wrapper.appendChild(textarea);
  return wrapper;
}

// ターミナル
function createTerminalElement() {
  const wrapper = document.createElement('div');
  wrapper.className = 'terminal-window';
  const terminal = new Terminal({ convertEol: true, cursorBlink: true });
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

main().catch(console.error);
