// 白話命名 / 自動預設 / 自動檢測主鈕 / 結果表（星等＋說明）/ 套用並重新整理 / 發燙說明 的 UI 驗證（用假的 runBenchmark，不真的跑檢測，所以很快）
//   node tests/e2e/perf-basics.mjs
// 專用埠 5303（PERF_PORT 可改；建議 PERF_DIST=<NODE_ENV=development vite build 的資料夾> 走 preview 建置版）（沒有 vite 就啟動，結束時關閉；不碰 5173）。使用 ?mockCam=1 合成鏡頭。
// 截圖：tests/e2e/out/perf-basics/*.png（384x726、360x640、915x412）
import { mkdirSync } from 'node:fs';
import { spawn, execSync } from 'node:child_process';
import https from 'node:https';
import { launchBrowser, newKioskContext } from '../helpers/browser.mjs';
import { startPreviewServer } from '../helpers/preview-server.mjs';

const PORT = Number(process.env.PERF_PORT || 5303);
// 若設定 PERF_DIST（vite build --outDir 的資料夾），改用 vite preview 的建置版（較快、無 HMR 重載）；否則啟動 dev server
const DIST = process.env.PERF_DIST;
const BASE = `https://localhost:${PORT}`;
const OUT = 'tests/e2e/out/c-verify';
mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const KEY = 'faceclock.perf.lastBench.v1';

let failed = 0;
const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok });
  if (!ok) failed++;
  console.log(`${ok ? '  ✓' : '  ✗ FAIL'} ${name}${!ok && detail ? '  ← ' + detail : ''}`);
}
const LOAD_TIMEOUT = Number(process.env.PERF_LOAD_TIMEOUT || 360000);
const info = (m) => console.log(`  · ${m}`);

function ping() {
  return new Promise((resolve) => {
    const req = https.get(`${BASE}/`, { rejectUnauthorized: false, timeout: 2000 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });
}
let server = null;
let previewSrv = null;
async function ensureServer() {
  if (DIST) {
    previewSrv = await startPreviewServer({ port: PORT, distDir: DIST });
    return;
  }
  if (await ping()) return;
  server = spawn('node', ['node_modules/vite/bin/vite.js', '--port', String(PORT), '--strictPort'], { env: { ...process.env, FACECLOCK_PORT: String(PORT) }, stdio: 'ignore', windowsHide: true });
  for (let i = 0; i < 80; i++) {
    if (await ping()) return;
    await sleep(500);
  }
  throw new Error('vite 啟動逾時');
}
function killServer() {
  if (previewSrv) void previewSrv.close();
  previewSrv = null;
  if (!server) return;
  try {
    if (process.platform === 'win32') execSync(`taskkill /pid ${server.pid} /T /F`, { stdio: 'ignore' });
    else server.kill('SIGTERM');
  } catch {
    /* 已結束 */
  }
  server = null;
}

const issues = [];
async function openApp(browser, { w, h }) {
  const ctx = await newKioskContext(browser, { viewport: { width: w, height: h }, deviceScaleFactor: 1, isMobile: w < 700, context: { serviceWorkers: 'block' } });
  const page = await ctx.newPage();
  page.on('console', (m) => {
    if (m.type() === 'error') {
      const u = m.location()?.url || '';
      if (/Failed to load resource/.test(m.text()) && u.includes('/models/wasm/')) return;
      issues.push(`console.error: ${m.text()}`);
    }
  });
  page.on('pageerror', (e) => issues.push(`pageerror: ${e.message}`));
  await page.goto(`${BASE}/?mockCam=1&mockScene=empty&nohmr=1`);
  await page.waitForFunction(() => window.__faceclock?.ctx, null, { timeout: Number(process.env.PERF_LOAD_TIMEOUT || 360000) });
  page.__ctx = ctx;
  return page;
}

/** 假的檢測：webgl 113ms / webgpu 67ms / wasm 不支援 / cpu 2235ms（取自實機 log），目前使用的後端取實際值 */
async function installFakeBench(page) {
  return page.evaluate(() => {
    const rec = window.__faceclock.ctx.recognition;
    const live = rec.diagnostics().backend || 'webgl';
    const r = (backend, avg, extra = {}) => ({ backend, supported: true, frames: 24, avgMs: avg, medianMs: avg - 0.2, p95Ms: avg + 9, minMs: avg - 5, maxMs: avg + 12, fps: Math.round((1000 / avg) * 10) / 10, faces: 1, loadMs: 2200, ...extra });
    rec.runBenchmark = async (opts) => {
      for (let i = 1; i <= 4; i++) {
        opts?.onProgress?.({ phase: 'measure', backend: 'webgl', index: 1, total: 4, frame: i, frames: 4, message: `webgl 量測 ${i}/4` });
        await new Promise((res) => setTimeout(res, 120));
      }
      const results = [r('webgl', 113.2), r('webgpu', 67.3), { backend: 'wasm', supported: false, frames: 0, reason: '缺少 tfjs-backend-wasm-simd.wasm（請放到 public/models/wasm/）' }, r('cpu', 2235, { frames: 12, truncated: true, loadMs: 5043 })];
      results.forEach((x) => (x.current = x.backend === live));
      return { startedAt: Date.now(), durationMs: 50308, input: 'camera', inputSize: '640×480', current: live, cancelled: false, results, restored: true };
    };
    return live;
  });
}

const shot = (page, name) => page.screenshot({ path: `${OUT}/perf-basics-${name}.png` });
const settingsOf = (page) => page.evaluate(() => JSON.parse(JSON.stringify(window.__faceclock.ctx.settings.get().recognition)));
const scrollTo = (page, sel, block = 'start') => page.evaluate(([s, b]) => document.querySelector(s)?.scrollIntoView({ block: b }), [sel, block]);
const overflowOf = (page) =>
  page.evaluate(() => {
    const main = document.querySelector('.sc-admin-main');
    const mr = main.getBoundingClientRect();
    const wide = [...main.querySelectorAll('*')].filter((e) => {
      if (e.closest('.sc-perf-tablewrap')) return false;
      const r = e.getBoundingClientRect();
      return r.width > 0 && r.right > mr.right + 1;
    });
    return { scrollW: main.scrollWidth, clientW: main.clientWidth, wide: wide.slice(0, 4).map((e) => `${e.tagName}.${e.className}`) };
  });


const LABELS = { webgpu: '新一代顯示晶片加速（實驗）', webgl: '顯示晶片加速（GPU）', wasm: '處理器加速（CPU）', cpu: '處理器基本模式（最慢）' };

async function scenario(page, tag) {
  console.log(`\n── ${tag} ──`);
  const live = await page.evaluate(() => window.__faceclock.ctx.recognition.diagnostics().backend);
  await page.evaluate((k) => localStorage.removeItem(k), KEY);
  await page.evaluate(() => window.__faceclock.ctx.settings.set({ recognition: { backend: 'auto' } }));
  await page.evaluate(() => {
    window.__faceclock.ctx.admin.close?.();
    window.__faceclock.ctx.admin.open('perf');
  });
  await page.waitForSelector('[data-testid="tab-perf"]');
  await sleep(500);

  const s0 = await settingsOf(page);
  check(`[${tag}] 預設 maxLoadPct=60、boostOnFace=true、idleDetectFps=2、detectFps=6`, s0.maxLoadPct === 60 && s0.boostOnFace === true && s0.idleDetectFps === 2 && s0.detectFps === 6, JSON.stringify(s0));
  const bsel = page.locator('[data-testid="tab-perf"] [data-path="recognition.backend"] select');
  check(`[${tag}] 後端設定預設為「自動」`, (await bsel.inputValue()) === 'auto');
  const opts = await page.$$eval('[data-testid="tab-perf"] [data-path="recognition.backend"] select option', (os) => os.map((o) => o.textContent));
  info('選項：' + opts.join(' | '));
  check(`[${tag}] 選項用白話命名（顯示晶片加速 / 處理器加速 / 新一代…）`, opts.some((t) => t.includes('自動')) && opts.some((t) => t.includes(LABELS.webgl)) && opts.some((t) => t.includes(LABELS.webgpu)) && opts.some((t) => t.includes(LABELS.wasm)) && opts.some((t) => t.includes(LABELS.cpu)), opts.join('|'));
  const auto = page.locator('[data-testid="perf-autodetect"]');
  check(`[${tag}] 後端區最上方有主色「自動檢測」大按鈕`, (await auto.count()) === 1 && /自動檢測/.test(await auto.innerText()) && (await auto.evaluate((e) => e.classList.contains('sc-btn-primary'))));
  const firstCard = await page.$eval('[data-testid="tab-perf"] section.sc-card', (e) => e.dataset.testid);
  check(`[${tag}] 後端設定卡片排在最前面`, firstCard === 'perf-backend-card', firstCard);
  const heat = await page.locator('[data-testid="perf-heat-card"]').innerText();
  check(`[${tag}] 有「手機發燙怎麼辦」白話段落（降低加速時最大佔用、避免長時間連續檢測）`, /手機發燙怎麼辦/.test(heat) && /加速時最大佔用/.test(heat) && /避免長時間連續/.test(heat), heat.slice(0, 100));
  check(`[${tag}] 檢測區標示「檢測期間手機會較燙，約 1 分鐘，請勿長時間重複執行」`, /檢測期間手機會較燙，約 1 分鐘，請勿長時間重複執行/.test(await page.locator('[data-testid="perf-heat-note"]').innerText()));
  await shot(page, `1-top-${tag}`);
  let ov = await overflowOf(page);
  check(`[${tag}] 檢測前沒有橫向溢出`, ov.scrollW <= ov.clientW + 1 && ov.wide.length === 0, JSON.stringify(ov));

  /* 按「自動檢測」→ 進度 → 彈窗 */
  await auto.click();
  await page.waitForSelector('[data-testid="perf-progress"]:not([hidden])', { timeout: 5000 });
  await shot(page, `2-running-${tag}`);
  await page.waitForSelector('[data-testid="confirm-cancel"]', { timeout: 15000 });
  const modal = await page.locator('.sc-modal').innerText();
  info('彈窗：' + modal.replace(/\s+/g, ' ').slice(0, 200));
  check(`[${tag}] 彈窗：「發現最佳方案：新一代顯示晶片加速（實驗）」＋比現在快 N 倍＋要套用並重新整理嗎`, /發現最佳方案：新一代顯示晶片加速（實驗）/.test(modal) && /比現在快 1\.7 倍/.test(modal) && /要套用並重新整理嗎/.test(modal), modal);
  check(`[${tag}] 彈窗按鈕［套用並重新整理］［先不要］`, (await page.locator('[data-testid="confirm-ok"]').innerText()).includes('套用並重新整理') && (await page.locator('[data-testid="confirm-cancel"]').innerText()).includes('先不要'));
  const mbox = await page.locator('.sc-modal').boundingBox();
  const vp = page.viewportSize();
  check(`[${tag}] 彈窗完整在畫面內`, !!mbox && mbox.y >= 0 && mbox.y + mbox.height <= vp.height + 1 && mbox.x >= 0 && mbox.x + mbox.width <= vp.width + 1, JSON.stringify({ mbox, vp }));
  await shot(page, `3-modal-${tag}`);
  check(`[${tag}] 還沒按確認前，設定仍是 auto（不先偷改）`, (await settingsOf(page)).backend === 'auto');

  /* 先不要 → 維持現狀，不重新載入 */
  await page.evaluate(() => (window.__n1Mark = 'alive'));
  await page.click('[data-testid="confirm-cancel"]');
  await sleep(500);
  check(`[${tag}] 「先不要」→ 彈窗消失、設定不變、頁面沒重新載入`, (await page.locator('.sc-modal').count()) === 0 && (await settingsOf(page)).backend === 'auto' && (await page.evaluate(() => window.__n1Mark)) === 'alive');

  /* 結果表 */
  const look = await page.locator('[data-testid="perf-lookhere"]').innerText();
  info('看這裡就好：' + look);
  check(`[${tag}] 表格上方一句話「看這裡就好：推薦＝X，比你現在用的快 N 倍」`, /^看這裡就好：推薦＝新一代顯示晶片加速（實驗）.*比你現在用的快 1\.7 倍/.test(look), look);
  const rows = await page.$$eval('[data-testid="perf-table"] tbody tr', (rs) => rs.map((r) => ({ b: r.dataset.backend, t: r.innerText.replace(/\s+/g, ' ') })));
  info('列：' + rows.map((r) => r.t.slice(0, 80)).join(' | '));
  check(`[${tag}] 每列都用白話名＋說明（這是什麼、適合誰）`, rows.length === 4 && rows.every((r) => r.t.includes(LABELS[r.b]) && /適合：/.test(r.t)), JSON.stringify(rows.map((r) => r.b)));
  const stars = await page.evaluate(() => Object.fromEntries([...document.querySelectorAll('[data-testid^="perf-stars-"]')].map((e) => [e.dataset.testid.replace('perf-stars-', ''), e.textContent])));
  info('星等：' + JSON.stringify(stars));
  check(`[${tag}] 速度星等：webgpu ★★★、webgl ★★（或以上）、cpu ★☆☆`, stars.webgpu === '★★★' && /^★★/.test(stars.webgl) && stars.cpu === '★☆☆', JSON.stringify(stars));
  const tableText = await page.locator('[data-testid="perf-table"]').innerText();
  check(`[${tag}] 表格內不再單獨出現生硬的「WebGL / WebGPU / WASM」當主名稱（只在括號內）`, !/(^|\n)\s*(webgl|webgpu|wasm|cpu)\s*(\n|$)/i.test(tableText));
  check(`[${tag}] 推薦列標「推薦」`, /推薦/.test(rows.find((r) => r.b === 'webgpu')?.t ?? ''));
  await scrollTo(page, '[data-testid="perf-lookhere"]');
  await sleep(250);
  await shot(page, `4-result-${tag}`);
  await scrollTo(page, '[data-testid="perf-table"]');
  await sleep(250);
  await shot(page, `5-table-${tag}`);
  ov = await overflowOf(page);
  check(`[${tag}] 結果後沒有橫向溢出`, ov.scrollW <= ov.clientW + 1 && ov.wide.length === 0, JSON.stringify(ov));
  const snap = await page.evaluate((k) => JSON.parse(localStorage.getItem(k) || 'null'), KEY);
  check(`[${tag}] 結果存進 localStorage（auto 會用它）`, !!snap && snap.v === 1);

  /* 套用並重新整理：location.reload 在 Chrome 無法被覆寫，所以改用「真的發生導覽（重新載入）」來驗證 */
  const reopenPerf = async () => {
    await page.waitForFunction(() => window.__faceclock?.ctx, null, { timeout: LOAD_TIMEOUT });
    await installFakeBench(page);
    await page.evaluate(() => {
      window.__faceclock.ctx.admin.close?.();
      window.__faceclock.ctx.admin.open('perf');
    });
    await page.waitForSelector('[data-testid="tab-perf"]');
  };
  await scrollTo(page, '[data-testid="perf-autodetect"]');
  await page.click('[data-testid="perf-autodetect"]');
  await page.waitForSelector('[data-testid="confirm-ok"]', { timeout: 15000 });
  let nav = page.waitForNavigation({ timeout: 20000 }).then(() => true, () => false);
  await page.click('[data-testid="confirm-ok"]');
  const reloaded1 = await nav;
  await reopenPerf();
  check(`[${tag}] 按「套用並重新整理」→ 頁面真的重新載入（window 標記消失），auto 時設定維持 auto`, reloaded1 && (await page.evaluate(() => window.__n1Mark)) === undefined && (await settingsOf(page)).backend === 'auto', JSON.stringify({ reloaded1 }));

  /* 非 auto 時套用 → 設成最佳後端 */
  await page.evaluate(() => window.__faceclock.ctx.settings.set({ recognition: { backend: 'cpu' } }));
  await sleep(800); // 設定變更會讓分頁重畫，等重畫完再點（避免點到舊按鈕）
  await scrollTo(page, '[data-testid="perf-autodetect"]');
  await page.click('[data-testid="perf-autodetect"]');
  await page.waitForSelector('[data-testid="confirm-ok"]', { timeout: 15000 });
  nav = page.waitForNavigation({ timeout: 20000 }).then(() => true, () => false);
  await page.click('[data-testid="confirm-ok"]');
  const reloaded2 = await nav;
  await reopenPerf();
  check(`[${tag}] 設定原為 cpu 時按套用 → 設定改為 webgpu 並重新整理`, reloaded2 && (await settingsOf(page)).backend === 'webgpu', JSON.stringify({ reloaded2, s: await settingsOf(page) }));
  await page.evaluate(() => window.__faceclock.ctx.settings.set({ recognition: { backend: 'auto' } }));

  /* 已是最佳 → 不彈窗，顯示「目前就是最佳，不需要更動」 */
  await page.evaluate(() => {
    const rec = window.__faceclock.ctx.recognition;
    const raw = rec.diagnostics().backend;
    const live = ['webgl', 'webgpu', 'wasm', 'cpu'].includes(raw) ? raw : 'webgl';
    // mock 鏡頭時目前實際後端是 none（沒有 GPU 可用）：這裡把診斷改成回報 live，才能模擬「目前已是最佳」
    const origDiag = rec.diagnostics.bind(rec);
    rec.diagnostics = () => ({ ...origDiag(), backend: live }); // 實機 diagnostics 可能回 humangl 等內部名；檢測結果只會有這四種
    rec.runBenchmark = async () => ({ startedAt: Date.now(), durationMs: 1000, input: 'camera', inputSize: '640×480', current: live, cancelled: false, restored: true, results: [{ backend: live, supported: true, frames: 24, avgMs: 40, medianMs: 40, p95Ms: 45, minMs: 38, maxMs: 50, fps: 25, faces: 1, current: true }, { backend: 'cpu', supported: true, frames: 12, avgMs: 900, medianMs: 900, p95Ms: 950, minMs: 800, maxMs: 990, fps: 1.1, faces: 1 }].filter((x, i, a) => a.findIndex((y) => y.backend === x.backend) === i) });
  });
  await page.click('[data-testid="perf-autodetect"]');
  await sleep(1800);
  const toastText = await page.evaluate(() => document.body.innerText);
  check(`[${tag}] 已是最佳 → 不彈窗，顯示「目前就是最佳，不需要更動」`, (await page.locator('.sc-modal').count()) === 0 && /目前就是最佳，不需要更動/.test(toastText));
  await shot(page, `6-already-best-${tag}`);
  await scrollTo(page, '[data-testid="perf-heat-card"]');
  await sleep(250);
  await shot(page, `7-heat-${tag}`);
}

async function main() {
  await ensureServer();
  const browser = await launchBrowser();
  try {
    const sizes = [
      { w: 384, h: 726, tag: '384x726' },
      { w: 915, h: 412, tag: '915x412' }
    ];
    for (const sz of sizes) {
      const page = await openApp(browser, sz);
      await page.waitForFunction(() => window.__faceclock?.ctx?.recognition?.runState === 'running' && window.__faceclock.ctx.recognition.diagnostics().modelsLoaded, null, { timeout: Number(process.env.PERF_LOAD_TIMEOUT || 360000) });
      await installFakeBench(page);
      await scenario(page, sz.tag);
      await page.__ctx.close();
    }
    check('沒有未預期的 console.error / pageerror', issues.length === 0, issues.slice(0, 3).join(' | '));
  } finally {
    await browser.close().catch(() => undefined);
  }
}

try {
  await main();
} catch (e) {
  failed++;
  console.error('\n測試中斷：', e);
} finally {
  killServer();
}
console.log(`\n${results.filter((r) => r.ok).length}/${results.length} 通過`);
process.exit(failed ? 1 : 0);
