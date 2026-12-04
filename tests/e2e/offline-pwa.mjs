// 離線 PWA 驗收：對「正式建置 + vite preview」載入一次，Service Worker 預快取完成後，
// 把瀏覽器切成離線並重新載入，確認 App 與 AI 模型仍可啟動、可建檔後打卡、紀錄寫入本機。
// 注意：測試需要 window.__faceclock，而它只在 dev 模式掛上，所以要用 `NODE_ENV=development npx vite build` 建置（正式 build 不暴露它）。
// 用法：NODE_ENV=development npx vite build；node node_modules/vite/bin/vite.js preview；node tests/e2e/offline-pwa.mjs
import { launchBrowser, newKioskContext } from '../helpers/browser.mjs';
import { mkdirSync } from 'node:fs';

const BASE = process.env.SC_URL || 'https://localhost:5173';
const OUT = 'tests/e2e/out/main';
mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const ok = (name, cond, detail = '') => {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
};

const b = await launchBrowser();
const ctx = await newKioskContext(b);
const page = await ctx.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));

try {
  await page.goto(`${BASE}/?mockCam=1&nogate=1&device=e2e-offline`, { waitUntil: 'load' });
  await page.waitForFunction(() => window.__faceclock, null, { timeout: 30000 });
  await page.waitForFunction(() => window.__faceclock.ctx.recognition.runState === 'running', null, { timeout: 90000 });
  ok('線上首次載入：辨識模型就緒', true);

  // 等 Service Worker 啟用並完成預快取
  const sw = await page.evaluate(async () => {
    if (!('serviceWorker' in navigator)) return { supported: false };
    const reg = await Promise.race([navigator.serviceWorker.ready, new Promise((r) => setTimeout(() => r(null), 20000))]);
    const keys = await caches.keys();
    let cached = 0;
    for (const k of keys) cached += (await (await caches.open(k)).keys()).length;
    return { supported: true, active: !!reg?.active, controller: !!navigator.serviceWorker.controller, cacheNames: keys, cached };
  });
  ok('Service Worker 已註冊並啟用', sw.active, JSON.stringify(sw));
  ok('預快取檔案數 ≥ 15（含 AI 模型）', sw.cached >= 15, `cached=${sw.cached}`);

  // 重新載入一次，讓頁面被 SW 控制
  await page.reload({ waitUntil: 'load' });
  await page.waitForFunction(() => navigator.serviceWorker.controller, null, { timeout: 15000 }).catch(() => {});

  // 離線！
  await ctx.setOffline(true);
  await page.goto(`${BASE}/?mockCam=1&nogate=1&device=e2e-offline`, { waitUntil: 'load' }).catch((e) => console.log('  goto offline error:', String(e).slice(0, 100)));
  const boot = await page.waitForFunction(() => window.__faceclock, null, { timeout: 30000 }).then(() => true, () => false);
  ok('離線狀態重新載入：App 仍能啟動', boot);
  if (boot) {
    const run = await page.waitForFunction(() => window.__faceclock.ctx.recognition.runState === 'running', null, { timeout: 90000 }).then(() => true, () => false);
    ok('離線：AI 模型從快取載入、辨識執行中', run);
    await page.evaluate(() => window.__faceclock.ctx.db.clearAll());
    // 建一位示範員工（無向量）並模擬打卡，驗證「離線先寫本機」
    const id = await page.evaluate(async () => {
      const c = window.__faceclock.ctx;
      const now = Date.now();
      const e = { id: crypto.randomUUID(), name: '離線測試', active: true, embeddings: [], embeddingModel: 'demo', createdAt: now, updatedAt: now };
      await c.db.putEmployee(e);
      return e.id;
    });
    const out = await page.evaluate((id) => window.__faceclock.ctx.punch.simulate(id, { ignoreCooldown: true }).then((o) => o.kind), id);
    ok('離線：打卡立刻寫入本機', out === 'punched');
    const total = await page.evaluate(() => window.__faceclock.ctx.db.countPunches());
    ok('離線：紀錄已存在本機', total >= 1, String(total));
    await sleep(1200);
    await page.screenshot({ path: `${OUT}/12-offline-confirm.png` });
  }
} catch (e) {
  ok('測試腳本例外', false, String(e.stack || e));
}
ok('無 pageerror', errors.length === 0, JSON.stringify(errors.slice(0, 3)));
const fails = results.filter((r) => !r.pass);
console.log(`\n結果：${results.length - fails.length} 通過 / ${fails.length} 失敗`);
await Promise.race([b.close(), sleep(8000)]).catch(() => {});
process.exit(fails.length ? 1 : 0);
