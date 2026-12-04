/**
 * harness 專用 Vite 設定（只供 `dev/editor-harness.html` 與 tests/e2e/layout-editor.mjs 使用）。
 * 仿 dev/vite.admin.config.ts：關閉 HMR / 檔案監看（多位開發者同時改檔時，頁面不會被全頁重新載入打斷 E2E）、
 * 不用 HTTPS / PWA、獨立 cacheDir。
 * 啟動：FACECLOCK_PORT=5192 node node_modules/vite/bin/vite.js --config dev/vite.editor.config.ts
 */
import { defineConfig } from 'vite';
import { existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const nm = resolve(root, 'node_modules');
const nmReal = existsSync(nm) ? realpathSync(nm) : nm;
const PORT = Number(process.env.FACECLOCK_PORT || 5192);

export default defineConfig({
  root,
  logLevel: 'warn',
  cacheDir: join(tmpdir(), 'faceclock-editor-vite-cache'),
  define: { __APP_VERSION__: JSON.stringify('editor'), __BUILD_TIME__: JSON.stringify('editor') },
  server: {
    host: '127.0.0.1',
    port: PORT,
    strictPort: true,
    hmr: false,
    watch: null,
    fs: { allow: [root, nmReal] }
  }
});
