import { WebContainer } from '@webcontainer/api';
import { openDB } from 'idb';

/** @type {WebContainer} */
let webcontainerInstance;

/** @type {HTMLTextAreaElement} */
const codeEditor = document.querySelector('#code-editor');
/** @type {HTMLIFrameElement} */
const previewIframe = document.querySelector('#preview-iframe');
/** @type {HTMLButtonElement} */
const runBtn = document.querySelector('#run-btn');

// デフォルトのコード（IndexedDBに何も保存されていない場合に使用）
const DEFAULT_CODE = `
import { createServer } from 'node:http';
const server = createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end('<h1>Hello from WebContainer Server!</h1>');
});
server.listen(3000, () => {
  console.log('Server running at http://localhost:3000');
});
`.trim();

// IndexedDB データベースを開く（バージョン1、settingsストアを作成）
const dbPromise = openDB('web-os-db', 1, {
  upgrade(db) {
    db.createObjectStore('settings');
  },
});

async function main() {
  // 1. IndexedDB から保存済みコードを読み出す（なければデフォルト）
  const db = await dbPromise;
  const savedCode = (await db.get('settings', 'code')) || DEFAULT_CODE;

  // 2. エディタに反映
  codeEditor.value = savedCode;

  // 3. WebContainer を起動
  webcontainerInstance = await WebContainer.boot();

  // 4. 初期ファイルをマウント（index.js は保存済みコードを使用）
  const files = {
    'package.json': {
      file: {
        contents: JSON.stringify({
          name: 'web-os-app',
          type: 'module',
          scripts: {
            start: 'node index.js',
          },
        }, null, 2),
      },
    },
    'index.js': {
      file: {
        contents: savedCode,
      },
    },
  };
  await webcontainerInstance.mount(files);

  // 5. エディタの内容を IndexedDB と WebContainer の両方に同期
  codeEditor.addEventListener('input', async () => {
    const currentCode = codeEditor.value;
    // IndexedDB に保存
    await db.put('settings', currentCode, 'code');
    // WebContainer のファイルシステムにも書き込み
    await webcontainerInstance.fs.writeFile('/index.js', currentCode);
  });

  // 6. 「Run」ボタンで npm install → npm start を実行
  runBtn.addEventListener('click', async () => {
    // 依存関係のインストール
    const installProcess = await webcontainerInstance.spawn('npm', ['install']);
    installProcess.output.pipeTo(new WritableStream({
      write(data) {
        console.log('[npm install]', data);
      },
    }));

    const installExitCode = await installProcess.exit;
    if (installExitCode !== 0) {
      console.error('npm install failed');
      return;
    }

    // サーバー起動（出力も拾う）
    const startProcess = await webcontainerInstance.spawn('npm', ['start']);
    startProcess.output.pipeTo(new WritableStream({
      write(data) {
        console.log('[npm start]', data);
      },
    }));

    // サーバーが準備できたらプレビューを表示
    webcontainerInstance.on('server-ready', (port, url) => {
      console.log(`Server ready at ${url}`);
      previewIframe.src = url;
    });
  });
}

main().catch(console.error);
