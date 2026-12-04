// Playwright 啟動輔助：使用本機已安裝的 Chromium（不需另外下載）。
// 用法： import { launchBrowser, newKioskContext } from '../helpers/browser.mjs'
import { chromium } from 'playwright-core';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { acquireBrowserSlot, throttleProcessTree } from './throttle.mjs';

function findChromium() {
  const local = process.env.LOCALAPPDATA || '';
  // 注意：ms-playwright 內的 chromium-1187 無法啟動（損毀或設定不相容），所以優先用系統 Chrome / Edge。
  const candidates = [
    process.env.FACECLOCK_CHROME,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    join(local, 'ms-playwright', 'chromium-1187', 'chrome-win', 'chrome.exe')
  ].filter(Boolean);
  return candidates.find((p) => existsSync(p));
}

/**
 * @param {{headless?: boolean, extraArgs?: string[]}} [opts]
 * 預設 headless。已加：忽略自簽憑證、假的媒體裝置（避免 getUserMedia 跳權限）、SwiftShader(WebGL 軟體渲染)。
 */
export async function launchBrowser(opts = {}) {
  const executablePath = findChromium();
  if (!executablePath) throw new Error('找不到可用的 Chromium/Chrome/Edge，請設定環境變數 FACECLOCK_CHROME');
  // 節流：同一時間只跑 1 個無頭瀏覽器（全域互斥鎖）＋ 行程樹降為低優先權、限制核心數
  const release = await acquireBrowserSlot(process.argv[1] ?? '');
  const b = await chromium.launch({
    executablePath,
    headless: opts.headless ?? true,
    args: [
      '--ignore-certificate-errors',
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      '--use-angle=swiftshader',
      '--enable-unsafe-swiftshader',
      '--ignore-gpu-blocklist',
      '--autoplay-policy=no-user-gesture-required',
      ...(opts.extraArgs ?? [])
    ]
  }).catch((e) => {
    release();
    throw e;
  });
  // 以測試腳本自己（node）為根：瀏覽器、它啟動的 vite 等整棵行程樹都降權
  const stop = throttleProcessTree(process.pid);
  const origClose = b.close.bind(b);
  b.close = async (...a) => {
    stop();
    try {
      return await origClose(...a);
    } finally {
      release();
    }
  };
  b.on?.('disconnected', () => {
    stop();
    release();
  });
  return b;
}

/** 模擬橫版手機（預設 20:9，約 Android 旗艦 CSS 解析度 915x412） */
export async function newKioskContext(browser, opts = {}) {
  return browser.newContext({
    viewport: opts.viewport ?? { width: 915, height: 412 },
    deviceScaleFactor: opts.deviceScaleFactor ?? 2,
    ignoreHTTPSErrors: true,
    permissions: ['camera'],
    isMobile: opts.isMobile ?? false,
    hasTouch: opts.hasTouch ?? true,
    locale: 'zh-TW',
    timezoneId: 'Asia/Taipei',
    ...(opts.context ?? {})
  });
}
