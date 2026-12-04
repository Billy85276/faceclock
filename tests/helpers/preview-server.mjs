// 以 vite preview 提供「已建置版本」給 e2e 用（避免 dev server 的 HMR 整頁重載、也比 dev 載入快很多）。
// 用法： const srv = await startPreviewServer({ port: 5303, distDir }); ... await srv.close();
// distDir：用 `NODE_ENV=development npx vite build --outDir <dir>` 建好的資料夾（可放系統暫存區）。
// 注意：window.__faceclock 只在 dev 建置掛上，正式 production 建置不會有，測試腳本需要它時請用上述指令建置。
import { spawn, execSync } from 'node:child_process';
import https from 'node:https';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function ping(base) {
  return new Promise((res) => {
    const req = https.get(`${base}/`, { rejectUnauthorized: false, timeout: 2000 }, (r) => {
      r.resume();
      res(r.statusCode === 200);
    });
    req.on('error', () => res(false));
    req.on('timeout', () => {
      req.destroy();
      res(false);
    });
  });
}

export async function startPreviewServer({ port, distDir }) {
  if (!distDir || !existsSync(join(distDir, 'index.html'))) throw new Error(`找不到建置資料夾：${distDir}（請先 npx vite build --outDir <dir>）`);
  const base = `https://localhost:${port}`;
  if (await ping(base)) throw new Error(`埠 ${port} 已被占用，請換專屬埠`);
  const proc = spawn('node', [join(root, 'node_modules', 'vite', 'bin', 'vite.js'), 'preview', '--outDir', distDir, '--port', String(port), '--strictPort'], {
    cwd: root,
    env: { ...process.env, FACECLOCK_PORT: String(port) },
    stdio: 'ignore',
    windowsHide: true
  });
  let up = false;
  for (let i = 0; i < 80 && !up; i++) {
    up = await ping(base);
    if (!up) await sleep(500);
  }
  const close = async () => {
    try {
      if (process.platform === 'win32') execSync(`taskkill /pid ${proc.pid} /T /F`, { stdio: 'ignore' });
      else proc.kill('SIGTERM');
    } catch {
      /* 已結束 */
    }
  };
  if (!up) {
    await close();
    throw new Error('vite preview 啟動逾時');
  }
  return { url: base, port, close };
}
