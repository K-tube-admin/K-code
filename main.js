import { WebContainer } from '@webcontainer/api';
import { openDB } from 'idb';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WindowManager } from 'deskpane';

// deskpane と xterm の CSS
import 'deskpane/styles/deskpane.css';
import 'deskpane/styles/deskpane-desktop.css';
import 'deskpane/styles/deskpane-workspace.css';
import 'deskpane/styles/deskpane-taskview.css';
import 'deskpane/themes/light.css';
import '@xterm/xterm/css/xterm.css';

/** @type {WebContainer} */
let webcontainerInstance;
/** @type {WindowManager} */
let wm;

const DEFAULT_FILES = {
  'index.js': `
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

const dbPromise = openDB('web-os-db', 1, {
  upgrade(db) { db.createObjectStore('settings'); },
});

let files = { ...DEFAULT_FILES };
let activeFile = 'index.js';

async function saveFiles() {
  const db = await dbPromise;
  await db.put('settings', files, 'files');
  await db.put('settings', activeFile, 'activeFile');
}

async function main() {
  // 1. IndexedDB復元
  const db = await dbPromise;
  const savedFiles = await db.get('settings', 'files');
  const savedActive = await db.get('settings', 'activeFile');
  if (savedFiles) files = savedFiles;
  if (savedActive && files[savedActive] !== undefined) activeFile = savedActive;
  else if (!files[activeFile]) activeFile = Object.keys(files)[0];

  // 2. WebContainer 起動
  webcontainerInstance = await WebContainer.boot();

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
  for (const [name, contents] of Object.entries(files)) {
    mountFiles[name] = { file: { contents } };
  }
  await webcontainerInstance.mount(mountFiles);

  // 3. deskpane 初期化
  wm = new WindowManager({
    container: document.querySelector('#desktop'),
    isolated: true,
  });

  // 4. エディタウィンドウを開く
  const editorEl = createEditorElement();
  wm.open({
    id: 'editor',
    title: 'Editor',
    content: editorEl,
    x: 40, y: 40,
    width: 640, height: 480,
  });

  // 5. プレビューウィンドウを開く
  const previewEl = document.createElement('div');
  previewEl.className = 'preview-window';
  const iframe = document.createElement('iframe');
  iframe.id = 'preview-iframe';
  previewEl.appendChild(iframe);
  wm.open({
    id: 'preview',
    title: 'Preview',
    content: previewEl,
    x: 720, y: 40,
    width: 640, height: 480,
  });

  // 6. ターミナルウィンドウを開く
  const terminalEl = createTerminalElement();
  wm.open({
    id: 'terminal',
    title: 'Terminal',
    content: terminalEl,
    x: 40, y: 560,
    width: 640, height: 320,
  });

  // 7. Run ボタン
  editorEl.querySelector('#run-btn').addEventListener('click', async () => {
    const installProcess = await webcontainerInstance.spawn('npm', ['install']);
    installProcess.output.pipeTo(new WritableStream({
      write(data) { /* ターミナルにも流すならここでwrite */ },
    }));
    if (await installProcess.exit !== 0) return;

    await webcontainerInstance.spawn('npm', ['start']);
    webcontainerInstance.on('server-ready', (port, url) => {
      iframe.src = url;
    });
  });
}

function createEditorElement() {
  const wrapper = document.createElement('div');
  wrapper.className = 'editor-window';

  const toolbar = document.createElement('div');
  toolbar.className = 'editor-toolbar';

  const filenameSpan = document.createElement('span');
  filenameSpan.textContent = activeFile;
  filenameSpan.style.flex = '1';

  const runBtn = document.createElement('button');
  runBtn.id = 'run-btn';
  runBtn.textContent = 'Run';

  toolbar.appendChild(filenameSpan);
  toolbar.appendChild(runBtn);

  const textarea = document.createElement('textarea');
  textarea.value = files[activeFile] ?? '';
  textarea.addEventListener('input', async () => {
    files[activeFile] = textarea.value;
    await saveFiles();
    await webcontainerInstance.fs.writeFile(`/${activeFile}`, textarea.value);
  });

  wrapper.appendChild(toolbar);
  wrapper.appendChild(textarea);
  return wrapper;
}

function createTerminalElement() {
  const wrapper = document.createElement('div');
  wrapper.className = 'terminal-window';

  const terminal = new Terminal({
    convertEol: true,
    cursorBlink: true,
  });
  const fitAddon = new FitAddon();
  terminal.loadAddon(fitAddon);
  terminal.open(wrapper);
  fitAddon.fit();

  // jsh シェル起動 → ターミナル接続
  startShell(terminal).catch(console.error);

  // リサイズ対応
  const ro = new ResizeObserver(() => fitAddon.fit());
  ro.observe(wrapper);

  return wrapper;
}

async function startShell(terminal) {
  const shellProcess = await webcontainerInstance.spawn('jsh', {
    terminal: { cols: terminal.cols, rows: terminal.rows },
  });

  shellProcess.output.pipeTo(
    new WritableStream({
      write(data) { terminal.write(data); },
    })
  );

  const input = shellProcess.input.getWriter();
  terminal.onData((data) => input.write(data));
}

main().catch(console.error);
