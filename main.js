import { WebContainer } from '@webcontainer/api';
import { createFS } from 'idb-vfs';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WindowManager } from 'deskpane';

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

// デフォルトのファイル群（初回のみVFSに投入）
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

async function main() {
  // 1. VFS 初期化
  vfs = await createFS({ sessionId: 'web-os' });

  // 2. 既存ファイルのマイグレーション（VFSが空の場合のみ）
// 2. 既存ファイルのマイグレーション（VFSが空の場合のみ）
// listChildren(null) は使わず、直接 createFile を試みる
for (const [path, contents] of Object.entries(DEFAULT_FILES)) {
  try {
    const file = await vfs.createFile(path, contents);
    if (path === '/index.js') activeFileId = file.id;
  } catch (e) {
    // 既に存在する場合は、既存ファイルのIDを取得する必要がある
    // ここでは簡易的に、パスからファイルを探す処理を入れる
    console.warn(`File ${path} already exists, skipping creation.`);
  }
} else {
    // 既存の /index.js を探す
    const findIndex = rootChildren.find(c => c.name === 'index.js');
    if (findIndex) activeFileId = findIndex.id;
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

  // 10. Run ボタン（エディタ内）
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
async function syncVfsToWebContainer() {
  const allPaths = await getAllVfsPaths();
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
  for (const path of allPaths) {
    if (path.endsWith('/')) continue; // フォルダはスキップ（mkdirで別途処理）
    const node = await findNodeByPath(path);
    if (node && node.type === 'file') {
      const content = await vfs.readFile(node.id);
      mountFiles[path.slice(1)] = { file: { contents: content } };
    }
  }
  await webcontainerInstance.mount(mountFiles);
  // フォルダ構造をmkdirで作成
  for (const path of allPaths) {
    if (path.endsWith('/')) {
      await webcontainerInstance.fs.mkdir(path.slice(0, -1), { recursive: true }).catch(() => {});
    }
  }
}

// VFS内の全パスを再帰的に取得
async function getAllVfsPaths(folderId = null, prefix = '/') {
  const paths = [];
  const children = await vfs.listChildren(folderId);
  for (const child of children) {
    const childPath = prefix + child.name;
    if (child.type === 'folder') {
      paths.push(childPath + '/');
      paths.push(...await getAllVfsPaths(child.id, childPath + '/'));
    } else {
      paths.push(childPath);
    }
  }
  return paths;
}

async function findNodeByPath(path) {
  const parts = path.split('/').filter(Boolean);
  let currentId = null;
  for (let i = 0; i < parts.length; i++) {
    const children = await vfs.listChildren(currentId);
    const found = children.find(c => c.name === parts[i]);
    if (!found) return null;
    if (i === parts.length - 1) return found;
    currentId = found.id;
  }
  return null;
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
    await vfs.createFile(path, '');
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

async function refreshExplorerList(listEl) {
  listEl.innerHTML = '';
  const children = await vfs.listChildren(null);
  for (const child of children) {
    const li = document.createElement('li');
    li.textContent = (child.type === 'folder' ? '📁 ' : '📄 ') + child.name;
    li.style.cursor = 'pointer';
    li.style.padding = '0.25rem 0.5rem';
    if (child.id === activeFileId) li.style.background = '#094771';
    li.addEventListener('dblclick', async () => {
      if (child.type === 'file') {
        activeFileId = child.id;
        activeFilePath = '/' + child.name;
        const content = await vfs.readFile(child.id);
        const textarea = document.querySelector('#editor-textarea');
        if (textarea) textarea.value = content;
        const filenameSpan = document.querySelector('#editor-filename');
        if (filenameSpan) filenameSpan.textContent = child.name;
        await refreshExplorerList(listEl);
      }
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

// ターミナル（既存と同じ）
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
