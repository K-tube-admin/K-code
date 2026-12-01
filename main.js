import { WebContainer } from '@webcontainer/api';

/** @type {WebContainer} */
let webcontainerInstance;

/** @type {HTMLTextAreaElement} */
const codeEditor = document.querySelector('#code-editor');
/** @type {HTMLIFrameElement} */
const previewIframe = document.querySelector('#preview-iframe');
/** @type {HTMLButtonElement} */
const runBtn = document.querySelector('#run-btn');

// 初回起動時のファイルシステム（HTTPサーバーを立てる最小構成）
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
      contents: `
import { createServer } from 'node:http';
const server = createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end('<h1>Hello from WebContainer Server!</h1>');
});
server.listen(3000, () => {
  console.log('Server running at http://localhost:3000');
});
`.trim(),
    },
  },
};

async function main() {
  // 1. WebContainerを起動（プロジェクト内で一度だけ）
  webcontainerInstance = await WebContainer.boot();

  // 2. 初期ファイルをマウント
  await webcontainerInstance.mount(files);

  // 3. エディタの内容をコンテナ内の index.js に同期
  codeEditor.addEventListener('input', async () => {
    await webcontainerInstance.fs.writeFile('/index.js', codeEditor.value);
  });

  // 4. 「Run」ボタンで npm install → npm start を実行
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
