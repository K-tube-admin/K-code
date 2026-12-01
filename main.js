import { WebContainer } from '@webcontainer/api';
import { openDB } from 'idb';

/** @type {WebContainer} */
let webcontainerInstance;

const codeEditor = document.querySelector('#code-editor');
const previewIframe = document.querySelector('#preview-iframe');
const runBtn = document.querySelector('#run-btn');
const fileListEl = document.querySelector('#file-list');
const currentFilenameEl = document.querySelector('#current-filename');
const newFileBtn = document.querySelector('#new-file-btn');
const deleteFileBtn = document.querySelector('#delete-file-btn');

// デフォルトのファイル群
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

// IndexedDB
const dbPromise = openDB('web-os-db', 1, {
  upgrade(db) {
    db.createObjectStore('settings');
  },
});

// 状態
let files = { ...DEFAULT_FILES };
let activeFile = 'index.js';

async function saveFiles() {
  const db = await dbPromise;
  await db.put('settings', files, 'files');
  await db.put('settings', activeFile, 'activeFile');
}

function renderFileList() {
  fileListEl.innerHTML = '';
  for (const name of Object.keys(files)) {
    const li = document.createElement('li');
    li.textContent = name;
    if (name === activeFile) li.classList.add('active');
    li.addEventListener('click', () => selectFile(name));
    fileListEl.appendChild(li);
  }
}

async function selectFile(name) {
  // 現在のエディタ内容をファイル群に反映
  files[activeFile] = codeEditor.value;
  activeFile = name;
  codeEditor.value = files[name] ?? '';
  currentFilenameEl.textContent = name;
  renderFileList();
  await saveFiles();
  // WebContainer にも書き込み（起動済みなら）
  if (webcontainerInstance) {
    await webcontainerInstance.fs.writeFile(`/${name}`, codeEditor.value);
  }
}

async function main() {
  // IndexedDB から読み出し
  const db = await dbPromise;
  const savedFiles = await db.get('settings', 'files');
  const savedActive = await db.get('settings', 'activeFile');
  if (savedFiles) files = savedFiles;
  if (savedActive && files[savedActive] !== undefined) activeFile = savedActive;
  else if (!files[activeFile]) activeFile = Object.keys(files)[0];

  codeEditor.value = files[activeFile] ?? '';
  currentFilenameEl.textContent = activeFile;
  renderFileList();

  // WebContainer 起動
  webcontainerInstance = await WebContainer.boot();

  // マウント用にファイルを変換
  const mountFiles = {
    'package.json': {
      file: {
        contents: JSON.stringify({
          name: 'web-os-app',
          type: 'module',
          scripts: { start: 'node index.js' },
        }, null, 2),
      },
    },
  };
  for (const [name, contents] of Object.entries(files)) {
    mountFiles[name] = { file: { contents } };
  }
  await webcontainerInstance.mount(mountFiles);

  // エディタ入力 → 保存 + WebContainer 同期
  codeEditor.addEventListener('input', async () => {
    files[activeFile] = codeEditor.value;
    await saveFiles();
    await webcontainerInstance.fs.writeFile(`/${activeFile}`, codeEditor.value);
  });

  // 新規ファイル作成
  newFileBtn.addEventListener('click', async () => {
    const name = prompt('New file name:');
    if (!name || files[name] !== undefined) return;
    files[name] = '';
    await selectFile(name);
  });

  // ファイル削除
  deleteFileBtn.addEventListener('click', async () => {
    if (Object.keys(files).length <= 1) return;
    if (!confirm(`Delete ${activeFile}?`)) return;
    await webcontainerInstance.fs.rm(`/${activeFile}`).catch(() => {});
    delete files[activeFile];
    activeFile = Object.keys(files)[0];
    codeEditor.value = files[activeFile] ?? '';
    currentFilenameEl.textContent = activeFile;
    renderFileList();
    await saveFiles();
  });

  // Run
  runBtn.addEventListener('click', async () => {
    const installProcess = await webcontainerInstance.spawn('npm', ['install']);
    installProcess.output.pipeTo(new WritableStream({
      write(data) { console.log('[npm install]', data); },
    }));
    if (await installProcess.exit !== 0) {
      console.error('npm install failed');
      return;
    }

    const startProcess = await webcontainerInstance.spawn('npm', ['start']);
    startProcess.output.pipeTo(new WritableStream({
      write(data) { console.log('[npm start]', data); },
    }));

    webcontainerInstance.on('server-ready', (port, url) => {
      console.log(`Server ready at ${url}`);
      previewIframe.src = url;
    });
  });
}

main().catch(console.error);
