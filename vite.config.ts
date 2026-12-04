import { defineConfig } from 'vite';
import basicSsl from '@vitejs/plugin-basic-ssl';
import { VitePWA } from 'vite-plugin-pwa';
import { realpathSync, existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// node_modules 可能是 symlink / junction（例如放在同步資料夾之外），要把真實路徑加入 fs.allow
const nm = resolve(__dirname, 'node_modules');
const nmReal = existsSync(nm) ? realpathSync(nm) : nm;

const PORT = Number(process.env.FACECLOCK_PORT || 5173);
// 預設只綁本機（127.0.0.1）；要讓區網內的手機連入，請設 FACECLOCK_HOST=true（綁 0.0.0.0）或指定 IP。
const HOST: string | boolean = process.env.FACECLOCK_HOST === 'true' ? true : process.env.FACECLOCK_HOST || '127.0.0.1';
const pkg = JSON.parse(readFileSync(resolve(__dirname, 'package.json'), 'utf8')) as { version: string };

export default defineConfig({
  // 每個埠各用一份依賴快取，避免多個 dev server（並行測試）互相踩到 node_modules/.vite
  cacheDir: `node_modules/.vite-${PORT}`,
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
    __BUILD_TIME__: JSON.stringify(new Date().toISOString())
  },
  server: {
    host: HOST,
    port: PORT,
    strictPort: true,
    fs: { allow: [resolve(__dirname), nmReal] },
    watch: { ignored: ['**/logs/**', '**/tests/e2e/out/**'] }
  },
  preview: { host: HOST, port: PORT, strictPort: true },
  build: { target: 'es2022', chunkSizeWarningLimit: 6000, sourcemap: false },
  plugins: [
    basicSsl(), // 內網 HTTPS：非 localhost 才能開啟手機前鏡頭 (getUserMedia)
    VitePWA({
      registerType: 'autoUpdate',
      injectRegister: 'auto',
      devOptions: { enabled: false },
      includeAssets: ['icons/*.png', 'icons/*.svg'],
      manifest: {
        name: 'FaceClock 考勤打卡',
        short_name: 'FaceClock',
        description: '本機臉部辨識考勤打卡機',
        lang: 'zh-TW',
        start_url: '/',
        scope: '/',
        display: 'fullscreen',
        orientation: 'landscape',
        background_color: '#f6f7f9',
        theme_color: '#f6f7f9',
        icons: [
          { src: 'icons/icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: 'icons/icon-512.png', sizes: '512x512', type: 'image/png' },
          { src: 'icons/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' }
        ]
      },
      workbox: {
        globPatterns: ['**/*.{js,css,html,ico,png,svg,webmanifest,json,bin,wasm}'],
        globIgnores: ['**/__fixtures__/**', '**/dev/**'],
        maximumFileSizeToCacheInBytes: 40 * 1024 * 1024,
        navigateFallback: 'index.html',
        navigateFallbackDenylist: [/^\/api\//, /^\/dev\//, /^\/__fixtures__\//],
        cleanupOutdatedCaches: true,
        clientsClaim: true,
        skipWaiting: true
      }
    })
  ]
});
