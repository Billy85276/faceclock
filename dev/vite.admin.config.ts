/**
 * harness 專用 Vite 設定（只供 `dev/admin-harness.html` 與 tests/e2e/enroll-ui.mjs 使用）。
 *
 * 與主 vite.config.ts 的差異：關閉檔案監看與 HMR（多位開發者同時改檔時，頁面不會被「全頁重新載入」打斷 E2E）、
 * 不用 HTTPS / PWA（harness 不需要相機，localhost 本身就是安全環境）、獨立的 cacheDir（不跟其他 dev server 搶預打包快取）。
 * 啟動：FACECLOCK_PORT=5193 npx vite --config dev/vite.admin.config.ts --bypass-lock
 */
import { defineConfig } from 'vite';
import { existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const nm = resolve(root, 'node_modules');
const nmReal = existsSync(nm) ? realpathSync(nm) : nm;
const PORT = Number(process.env.FACECLOCK_PORT || 5193);

export default defineConfig({
  root,
  logLevel: 'warn',
  cacheDir: join(tmpdir(), 'faceclock-admin-vite-cache'),
  server: {
    host: '127.0.0.1',
    port: PORT,
    strictPort: true,
    hmr: false,
    watch: null,
    fs: { allow: [root, nmReal] }
  }
});
