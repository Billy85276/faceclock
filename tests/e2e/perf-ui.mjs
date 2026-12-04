// 效能檢測「入口 / 同步 / 對話框 / 用語 / 版面」的 UI 驗證（用假的 runBenchmark，不真的跑檢測，所以很快）
//   node tests/e2e/perf-ui.mjs
// 專用埠 5283（沒有 vite 就啟動，結束時關閉；不碰 5173）。使用 ?mockCam=1 合成鏡頭。
// 截圖：tests/e2e/out/perf-ui/*.png（384x726、360x640、915x412）
import { mkdirSync } from 'node:fs';
import { spawn, execSync } from 'node:child_process';
import https from 'node:https';
import { launchBrowser, newKioskContext } from '../helpers/browser.mjs';

const PORT = Number(process.env.PERF_UI_PORT || 5283);
const BASE = `https://localhost:${PORT}`;
const OUT = 'tests/e2e/out/perf-ui';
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
async function ensureServer() {
  if (await ping()) return;
  server = spawn('node', ['node_modules/vite/bin/vite.js', '--port', String(PORT), '--strictPort'], { env: { ...process.env, FACECLOCK_PORT: String(PORT) }, stdio: 'ignore', windowsHide: true });
  for (let i = 0; i < 80; i++) {
    if (await ping()) return;
    await sleep(500);
  }
  throw new Error('vite 啟動逾時');
}
function killServer() {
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
  const ctx = await newKioskContext(browser, { viewport: { width: w, height: h }, deviceScaleFactor: 1, isMobile: w < 700 });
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
  await page.waitForFunction(() => window.__faceclock?.ctx, null, { timeout: 30000 });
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

const shot = (page, name) => page.screenshot({ path: `${OUT}/${name}.png` });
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

async function scenario(page, tag) {
  console.log(`\n── ${tag} ──`);
  const live = await page.evaluate(() => window.__faceclock.ctx.recognition.diagnostics().backend);
  await page.evaluate((k) => localStorage.removeItem(k), KEY);
  await page.evaluate(() => window.__faceclock.ctx.settings.set({ recognition: { backend: 'auto' } }));
  await page.evaluate(() => {
    window.__faceclock.ctx.admin.close?.();
    window.__faceclock.ctx.admin.open('tuning');
  });
  await page.waitForSelector('[data-testid="tab-tuning"]');
  await sleep(500);

  /* 1. 導覽列沒有效能檢測；調參頁有入口卡片 */
  check(`[${tag}] 左側導覽沒有「效能檢測」分頁`, (await page.locator('[data-testid="admin-tab-perf"]').count()) === 0);
  check(`[${tag}] 導覽仍有 辨識調參 / 檢測模式 等其他分頁`, (await page.locator('.sc-admin-nav button').count()) === 9, String(await page.locator('.sc-admin-nav button').count()));
  const entry = page.locator('[data-testid="perf-entry"]');
  check(`[${tag}] 「偵測與效能」區有「⚡ 開始效能檢測 ›」入口卡片`, (await entry.count()) === 1 && /開始效能檢測/.test(await entry.innerText()) && /還沒檢測過/.test(await entry.innerText()), await entry.innerText());
  check(`[${tag}] 入口卡片在「偵測與效能」那組裡`, await page.evaluate(() => !!document.querySelector('[data-testid="perf-entry"]')?.closest('section.sc-card')?.querySelector('.sc-card-title')?.textContent.includes('偵測與效能')));
  await scrollTo(page, '[data-perf-entry]', 'center');
  await sleep(250);
  await shot(page, `1-tuning-entry-${tag}`);

  /* 2. 速度階層說明 / 即時狀態 / 上限提示 */
  const rel = await page.locator('[data-testid="perf-relation"]').innerText();
  check(`[${tag}] 白話說明「待命→何時全速→全速多猛」且寫明兩者不衝突`, /不衝突/.test(rel) && /何時/.test(rel) && /多猛/.test(rel), rel);
  const treeText = await page.locator('[data-testid="perf-tree"]').innerText();
  check(`[${tag}] 階層：待命速度＝偵測頻率 / 有人臉時加速 / 加速時最大佔用`, /待命速度＝偵測頻率/.test(treeText) && /有人臉時加速/.test(treeText) && /加速時最大佔用/.test(treeText), treeText.slice(0, 120));
  check(`[${tag}] 舊名稱「觸發時全速」「最大佔用比例」已不出現在畫面`, !/觸發時全速/.test(await page.locator('[data-testid="tab-tuning"]').innerText()));
  const sub = await page.evaluate(() => !!document.querySelector('[data-testid="perf-tree"] .sc-perf-sub [data-path="recognition.maxLoadPct"]'));
  check(`[${tag}] 「加速時最大佔用」縮排在「有人臉時加速」之下`, sub);
  await page.waitForFunction(() => /待命|全速|一般速度/.test(document.querySelector('[data-testid="perf-state"]')?.textContent ?? ''), null, { timeout: 30000 }).catch(() => {});
  info('目前狀態：' + (await page.locator('[data-testid="perf-state"]').innerText()).replace(/\s+/g, ' '));
  check(`[${tag}] 即時顯示「目前狀態：待命 / 全速中 ○ 幀/秒」`, /目前狀態：.*(待命|全速中|一般速度).*幀\/秒/.test(await page.locator('[data-testid="perf-state"]').innerText()));
  await page.waitForFunction(() => /實際上限約/.test(document.querySelector('[data-testid="perf-capnote"]')?.textContent ?? ''), null, { timeout: 30000 }).catch(() => {});
  const cap = await page.locator('[data-testid="perf-capnote"]').innerText();
  info('上限提示：' + cap);
  check(`[${tag}] 偵測頻率下方動態顯示「依你目前的推論時間，實際上限約 N 幀/秒，設更高不會更快」`, /依你目前的推論時間.*實際上限約 [\d.]+ 幀\/秒.*設更高不會更快/.test(cap), cap);
  await scrollTo(page, '[data-testid="perf-tree"]');
  await sleep(250);
  await shot(page, `2-tuning-tree-${tag}`);
  let ov = await overflowOf(page);
  check(`[${tag}] 調參頁「偵測與效能」沒有橫向溢出`, ov.scrollW <= ov.clientW + 1 && ov.wide.length === 0, JSON.stringify(ov));

  /* 3. 後端選單：尚無檢測結果時的狀態 */
  const bsel = page.locator('[data-testid="tab-tuning"] [data-path="recognition.backend"] select');
  check(`[${tag}] 後端選單預設 auto，下方顯示「目前實際執行」`, (await bsel.inputValue()) === 'auto' && /目前實際執行/.test(await page.locator('[data-testid="backend-assist"]').innerText()));
  check(`[${tag}] 還沒檢測過 → 不顯示「上次檢測推薦」`, await page.locator('[data-testid="backend-rec"]').isHidden());

  /* 4. 點入口 → 進入效能檢測頁 */
  await scrollTo(page, '[data-perf-entry]', 'center');
  await entry.click();
  await page.waitForSelector('[data-testid="tab-perf"]');
  check(`[${tag}] 點入口跳到效能檢測頁`, true);
  check(`[${tag}] 導覽列仍標示「辨識調參」為選取（效能檢測是它的子頁）`, (await page.locator('[data-testid="admin-tab-tuning"]').getAttribute('aria-selected')) === 'true');
  const back = page.locator('[data-testid="perf-back"]');
  check(`[${tag}] 頁面頂端有明顯的「‹ 返回辨識調參」`, (await back.count()) === 1 && /返回辨識調參/.test(await back.innerText()));
  const backBox = await back.boundingBox();
  check(`[${tag}] 返回鈕在畫面可視範圍內、夠大（高 ≥ 40）`, !!backBox && backBox.height >= 40 && backBox.y >= 0, JSON.stringify(backBox));
  await shot(page, `3-perf-top-${tag}`);

  /* 5. 用語：取樣張數 */
  const presets = await page.$$eval('[data-testid="perf-preset"] option', (os) => os.map((o) => o.textContent));
  info('取樣張數選項：' + presets.join(' / '));
  check(`[${tag}] 取樣張數選項以「張」命名（12 / 24 / 48 張）`, presets.length === 3 && presets.every((t) => /張/.test(t)) && /12 張/.test(presets[0]) && /24 張/.test(presets[1]) && /48 張/.test(presets[2]));
  const pageText = await page.locator('[data-testid="tab-perf"]').innerText();
  check(`[${tag}] 畫面上沒有「快速／標準／精準」字眼`, !/快速|標準|精準/.test(pageText), (pageText.match(/.{6}(快速|標準|精準).{6}/) ?? [''])[0]);
  check(`[${tag}] 寫明「只影響檢測要花多久與準不準，不影響平常辨識速度與佔用」`, /只影響「檢測要花多久、準不準」，不影響平常的辨識速度與佔用/.test(await page.locator('[data-testid="perf-sample-help"]').innerText()));
  const ans = await page.locator('[data-testid="perf-fps-answer"]').innerText();
  check(`[${tag}] 明確回答「上限 30 已足夠、推論速度才是瓶頸；48 是取樣張數」`, /不用/.test(ans) && /30 已經足夠/.test(ans) && /推論速度/.test(ans) && /48/.test(ans) && /取樣張數/.test(ans), ans.slice(0, 200));
  ov = await overflowOf(page);
  check(`[${tag}] 效能檢測頁（檢測前）沒有橫向溢出`, ov.scrollW <= ov.clientW + 1 && ov.wide.length === 0, JSON.stringify(ov));

  /* 6. 跑（假的）檢測 → 彈出對話框 */
  await page.click('[data-testid="perf-start"]');
  await page.waitForSelector('[data-testid="perf-progress"]:not([hidden])', { timeout: 5000 });
  await shot(page, `4-perf-running-${tag}`);
  await page.waitForSelector('[data-testid="confirm-cancel"]', { timeout: 15000 });
  const modal = await page.locator('.sc-modal').innerText();
  info('對話框：' + modal.replace(/\s+/g, ' ').slice(0, 200));
  check(`[${tag}] 檢測完成後「直接彈出」對話框：發現最佳方案＋詢問是否套用並重新整理`, /發現最佳方案：新一代顯示晶片加速（實驗）/.test(modal) && /要套用並重新整理嗎/.test(modal), modal.slice(0, 120));
  check(`[${tag}] 對話框有［套用並重新整理］［先不要］`, (await page.locator('[data-testid="confirm-ok"]').innerText()).includes('套用並重新整理') && (await page.locator('[data-testid="confirm-cancel"]').innerText()).includes('先不要'));
  const mbox = await page.locator('.sc-modal').boundingBox();
  const vp = page.viewportSize();
  check(`[${tag}] 對話框完整在畫面內（不用捲動就看得到按鈕）`, !!mbox && mbox.y >= 0 && mbox.y + mbox.height <= vp.height + 1 && mbox.x >= 0 && mbox.x + mbox.width <= vp.width + 1, JSON.stringify({ mbox, vp }));
  const okBox = await page.locator('[data-testid="confirm-ok"]').boundingBox();
  check(`[${tag}] 按鈕在可視範圍`, !!okBox && okBox.y + okBox.height <= vp.height);
  const reloadedBefore = await page.evaluate(() => (window.__p1ReloadMark = 'alive'));
  await shot(page, `5-modal-${tag}`);
  // 檢測完成 → 不會自動改設定（仍為 auto），要在對話框按「套用並重新整理」才會改
  const s1 = await settingsOf(page);
  check(`[${tag}] 檢測完成後運算後端設定不自動改（仍為 auto）`, s1.backend === 'auto', s1.backend);
  const perfSel = page.locator('[data-testid="tab-perf"] [data-path="recognition.backend"] select');
  check(`[${tag}] 效能檢測頁的後端下拉選單仍為 auto`, (await perfSel.inputValue()) === 'auto');

  /* 7. 先不要 → 維持現狀（不重新載入、不出現提示列） */
  const bar = page.locator('[data-testid="reload-bar"]');
  await page.click('[data-testid="confirm-cancel"]');
  await sleep(350);
  check(`[${tag}] 按「先不要」後對話框消失、頁面沒有重新載入`, (await page.locator('.sc-modal').count()) === 0 && (await page.evaluate(() => window.__p1ReloadMark)) === 'alive');
  check(`[${tag}] 按「先不要」後不出現「需重新載入」提示列（設定仍為 auto）`, await bar.isHidden());

  /* 8. 結果頁：目前使用 / 推薦 / 已設定 標籤一致 */
  const rows = await page.$$eval('[data-testid="perf-table"] tbody tr', (rs) => rs.map((r) => ({ b: r.dataset.backend, t: r.querySelector('td')?.innerText.replace(/\s+/g, ' ') })));
  info('列：' + rows.map((r) => r.t).join(' | '));
  const liveRow = rows.find((r) => r.b === live);
  check(`[${tag}] 結果表：目前實際執行的 ${live} 標「目前使用」`, /目前使用/.test(liveRow?.t ?? ''), liveRow?.t);
  check(`[${tag}] 結果表：webgpu（新一代顯示晶片加速）標「推薦」`, /推薦/.test(rows.find((r) => r.b === 'webgpu')?.t ?? '') && /新一代顯示晶片加速/.test(rows.find((r) => r.b === 'webgpu')?.t ?? ''), rows.find((r) => r.b === 'webgpu')?.t);
  const saved = await page.evaluate((k) => localStorage.getItem(k), KEY);
  check(`[${tag}] 結果寫進 localStorage 專用鍵`, !!saved && JSON.parse(saved).v === 1);
  const exported = await page.evaluate(() => window.__faceclock.ctx.settings.exportJSON());
  check(`[${tag}] 設定匯出沒有被污染（不含檢測結果）`, !/lastBench|faceclock\.perf|avgMs/.test(exported));
  await scrollTo(page, '[data-testid="perf-bench-card"]');
  await sleep(200);
  await shot(page, `6-perf-result-${tag}`);
  await scrollTo(page, '[data-testid="perf-table"]');
  await sleep(200);
  await shot(page, `7-perf-table-${tag}`);
  await scrollTo(page, '[data-testid="perf-backend-card"]');
  await sleep(200);
  await shot(page, `8-perf-backend-${tag}`);
  await scrollTo(page, '[data-testid="perf-diag"]');
  await sleep(200);
  await shot(page, `9-perf-fps-${tag}`);
  ov = await overflowOf(page);
  check(`[${tag}] 效能檢測頁（結果後）沒有橫向溢出`, ov.scrollW <= ov.clientW + 1 && ov.wide.length === 0, JSON.stringify(ov));

  /* 9. 返回辨識調參：下拉選單與推薦提示同步 */
  await page.evaluate(() => document.querySelector('.sc-admin-main').scrollTo(0, 0));
  await page.click('[data-testid="perf-back"]');
  await page.waitForSelector('[data-testid="tab-tuning"]');
  await sleep(500);
  check(`[${tag}] 返回後回到辨識調參頁`, (await page.locator('[data-testid="tab-perf"]').count()) === 0);
  const tsel = page.locator('[data-testid="tab-tuning"] [data-path="recognition.backend"] select');
  check(`[${tag}] 調參頁後端下拉選單仍為 auto（檢測後未自動改）`, (await tsel.inputValue()) === 'auto');
  const optTexts = await page.$$eval('[data-testid="tab-tuning"] [data-path="recognition.backend"] select option', (os) => os.map((o) => o.textContent));
  info('選項：' + optTexts.join(' | '));
  check(`[${tag}] 選項標出實測幀率與「★推薦」（白話名）`, optTexts.some((t) => /新一代顯示晶片加速（實驗） · 14\.9 幀\/秒 ★推薦/.test(t)) && optTexts.some((t) => /顯示晶片加速（GPU） · 8\.8 幀\/秒/.test(t)), optTexts.join('|'));
  const assist = await page.locator('[data-testid="backend-assist"]').innerText();
  info('後端提示：' + assist.replace(/\s+/g, ' '));
  check(`[${tag}] 選單旁顯示「上次檢測推薦：新一代顯示晶片加速（實驗）…」`, /上次檢測推薦：新一代顯示晶片加速（實驗）/.test(assist), assist);
  check(`[${tag}] 設定為 auto（非推薦者）→ 顯示「採用」鈕`, await page.locator('[data-testid="backend-adopt"]').isVisible());
  check(`[${tag}] 調參頁頂端提示列目前隱藏（設定與載入中後端一致）`, await bar.isHidden());
  const entryText = await entry.innerText();
  check(`[${tag}] 入口卡片顯示上次檢測推薦後端`, /新一代顯示晶片加速/.test(entryText) && /上次檢測推薦/.test(entryText), entryText);
  await scrollTo(page, '[data-perf-entry]', 'center');
  await sleep(250);
  await shot(page, `10-tuning-after-${tag}`);
  await scrollTo(page, '[data-path="recognition.backend"]', 'center');
  await sleep(250);
  await shot(page, `11-tuning-backend-${tag}`);

  /* 10. 一鍵採用 → 下拉選單立刻變 webgpu、設定同步、出現需重新載入提示列；改回 auto → 提示列消失 */
  await page.click('[data-testid="backend-adopt"]');
  await sleep(300);
  check(`[${tag}] 一鍵採用 → 下拉選單立刻 webgpu、設定同步`, (await tsel.inputValue()) === 'webgpu' && (await settingsOf(page)).backend === 'webgpu');
  check(`[${tag}] 採用後出現「需重新載入才能生效」提示列`, await bar.isVisible());
  check(`[${tag}] 已採用推薦者 → 不再顯示「採用」鈕`, await page.locator('[data-testid="backend-adopt"]').isHidden());
  await tsel.selectOption('auto');
  await sleep(300);
  check(`[${tag}] 改回 auto（等於載入時的設定）→ 提示列消失`, await bar.isHidden());
  await page.evaluate(() => window.__faceclock.ctx.settings.set({ recognition: { backend: 'auto' } }));
}

async function main() {
  await ensureServer();
  const browser = await launchBrowser();
  try {
    const sizes = [
      { w: 384, h: 726, tag: '384x726' },
      { w: 360, h: 640, tag: '360x640' },
      { w: 915, h: 412, tag: '915x412' }
    ];
    for (const sz of sizes) {
      const page = await openApp(browser, sz);
      await page.waitForFunction(() => window.__faceclock?.ctx?.recognition?.runState === 'running' && window.__faceclock.ctx.recognition.diagnostics().modelsLoaded, null, { timeout: 90000 });
      await installFakeBench(page);
      await scenario(page, sz.tag);
      if (sz.tag === '384x726') {
        /* 重新載入後：結果還在、「目前使用」改以實際後端為準 */
        console.log('\n── 重新載入後仍保留上次結果 ──');
        await page.evaluate(() => window.__faceclock.ctx.settings.set({ recognition: { backend: 'webgpu' } }));
        await page.evaluate(() => window.__faceclock.ctx.settings.flush?.());
        await sleep(600);
        await page.reload();
        await page.waitForFunction(() => window.__faceclock?.ctx, null, { timeout: 30000 });
        await page.evaluate(() => window.__faceclock.ctx.admin.open('perf'));
        await page.waitForSelector('[data-testid="tab-perf"]');
        await sleep(600);
        const meta = await page.locator('[data-testid="perf-meta"]').innerText();
        check('重新載入後效能檢測頁仍顯示上次結果（標明「這是上次的檢測結果」）', /這是上次的檢測結果/.test(meta), meta);
        await shot(page, '12-perf-after-reload-384x726');
        await page.evaluate(() => window.__faceclock.ctx.settings.set({ recognition: { backend: 'auto' } }));
      }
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
