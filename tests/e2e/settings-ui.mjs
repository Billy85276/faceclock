// 後台「外觀與行為」新增項目驗證（小時補零 / 待機時鐘大小 / 待機轉場選擇與預覽 / 轉場時長）
//   node tests/e2e/settings-ui.mjs
// 使用 dev/admin-harness-panels.html（真實 kiosk + power + admin 外殼），會在 5191 埠啟動 vite（若尚未在跑）。
// 截圖：tests/e2e/out/settings-ui/settings-*.png
import { mkdirSync, rmSync } from 'node:fs';
import { spawn, execSync } from 'node:child_process';
import https from 'node:https';
import { launchBrowser, newKioskContext } from '../helpers/browser.mjs';

const PORT = Number(process.env.SC_PORT || 5191);
const BASE = `https://localhost:${PORT}`;
const OUT = 'tests/e2e/out/settings-ui';
mkdirSync(OUT, { recursive: true });
for (const f of ['settings-light-915.png']) rmSync(`${OUT}/${f}`, { force: true });

const results = [];
let failed = 0;
function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok, detail });
  if (!ok) failed++;
  console.log(`${ok ? '  ✓' : '  ✗ FAIL'} ${name}${!ok && detail ? '  ← ' + detail : ''}`);
}

function ping() {
  return new Promise((resolve) => {
    const req = https.get(`${BASE}/dev/admin-harness-panels.html`, { rejectUnauthorized: false, timeout: 2000 }, (res) => {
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
  server = spawn('node', ['node_modules/vite/bin/vite.js', '--bypass-lock'], { env: { ...process.env, FACECLOCK_PORT: String(PORT) }, stdio: 'ignore', windowsHide: true });
  for (let i = 0; i < 60; i++) {
    if (await ping()) return;
    await new Promise((r) => setTimeout(r, 500));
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

const errors = [];
async function openPage(browser, { w = 915, h = 412, theme = 'light' } = {}) {
  const ctx = await newKioskContext(browser, { viewport: { width: w, height: h }, deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  page.on('console', (m) => {
    if (m.type() !== 'error') return;
    const u = m.location()?.url || '';
    if (/Failed to load resource/.test(m.text()) && u.includes('127.0.0.1:9')) return;
    errors.push(`${m.type()}: ${m.text()}`);
  });
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  await page.goto(`${BASE}/dev/admin-harness-panels.html?nohmr=1&tab=settings&theme=${theme}`);
  await page.waitForSelector('.sc-admin-main .sc-pn-root', { timeout: 20000 });
  await page.waitForTimeout(400);
  await page.evaluate(() => document.querySelectorAll('details.sc-pn-fold').forEach((d) => (d.open = true)));
  page.__ctx = ctx;
  return page;
}
const S = (page) => page.evaluate(() => JSON.parse(JSON.stringify(window.__panelsHarness.ctx.settings.get())));
const adminHidden = (page) => page.evaluate(() => getComputedStyle(document.querySelector('.sc-admin')).visibility === 'hidden');
const kioskState = (page) =>
  page.evaluate(() => {
    const k = document.querySelector('.sc-kiosk');
    return { sb: k.dataset.sb ?? null, tx: k.dataset.tx ?? null, mode: window.__panelsHarness.ctx.power.mode, layer: getComputedStyle(document.querySelector('.sc-idle')).transform };
  });

async function main(browser) {
  const page = await openPage(browser);

  /* ── 外觀：小時補零 ── */
  const padSw = page.locator('[data-path="timeConfig.hourPad"] input[type=checkbox]');
  check('外觀：有「小時補零」開關，預設開啟', (await padSw.count()) === 1 && (await padSw.isChecked()));
  await padSw.scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${OUT}/settings-appearance-hourpad.png` });
  await padSw.uncheck();
  await page.waitForTimeout(150);
  check('關閉小時補零 → settings.timeConfig.hourPad=false', (await S(page)).timeConfig.hourPad === false);
  await padSw.check();
  await page.waitForTimeout(150);
  check('再開啟 → true', (await S(page)).timeConfig.hourPad === true);

  /* ── 電源：待機時鐘大小 ── */
  const scaleRange = page.locator('[data-path="power.sleepClockScale"] input[type=range]');
  await scaleRange.scrollIntoViewIfNeeded();
  check('待機時鐘大小滑桿範圍 0.5–6、預設 2.2', (await scaleRange.getAttribute('min')) === '0.5' && (await scaleRange.getAttribute('max')) === '6' && (await scaleRange.inputValue()) === '2.2');
  const pvSize = () => page.evaluate(() => parseFloat(document.querySelector('.sc-pn-sleeppv-clock').style.fontSize));
  const sMid = await pvSize();
  await scaleRange.evaluate((el) => {
    el.value = '4';
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await page.waitForTimeout(150);
  const s4 = await pvSize();
  check('拖到 4× → settings 更新、即時預覽字級變大', (await S(page)).power.sleepClockScale === 4 && s4 > sMid * 1.4, `${sMid} → ${s4}`);
  await scaleRange.evaluate((el) => {
    el.value = '6';
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await page.waitForTimeout(150);
  const pvFit = await page.evaluate(() => {
    const box = document.querySelector('.sc-pn-sleeppv').getBoundingClientRect();
    const c = document.querySelector('.sc-pn-sleeppv-clock').getBoundingClientRect();
    return { inside: c.left >= box.left && c.right <= box.right && c.top >= box.top && c.bottom <= box.bottom, bw: box.width, cw: c.width };
  });
  check('6× 時預覽時鐘不超出預覽框', pvFit.inside, JSON.stringify(pvFit));
  await page.screenshot({ path: `${OUT}/settings-light-915-clockscale6.png` });
  await scaleRange.evaluate((el) => {
    el.value = '2.2';
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });

  /* ── 電源：轉場時長 ── */
  const msRange = page.locator('[data-path="power.transitionMs"] input[type=range]');
  check('轉場時長滑桿範圍 300–1500、預設 700', (await msRange.getAttribute('min')) === '300' && (await msRange.getAttribute('max')) === '1500' && (await msRange.inputValue()) === '700');
  await msRange.evaluate((el) => {
    el.value = '400';
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await page.waitForTimeout(120);
  check('轉場時長 400 → settings.power.transitionMs=400', (await S(page)).power.transitionMs === 400);

  /* ── 電源：轉場選擇器（點選即預覽） ── */
  const btns = await page.locator('.sc-pn-txbtn').evaluateAll((els) => els.map((e) => ({ id: e.dataset.value, name: e.querySelector('b').textContent, checked: e.getAttribute('aria-checked') })));
  check('轉場選擇器：4 種動畫 + 無動畫（zoom,pulse,iris,blur,none），每種有中文名稱', btns.length === 5 && btns.every((b) => /[一-鿿]/.test(b.name)) && btns.map((b) => b.id).join() === 'zoom,pulse,iris,blur,none', JSON.stringify(btns));
  check('已刪除的 rise / flip / curtain 不再出現在選擇器', ['rise', 'flip', 'curtain'].every((id) => !btns.some((b) => b.id === id)));
  check('預設選中「縮放」(zoom)', btns.find((b) => b.checked === 'true')?.id === 'zoom');
  await page.locator('.sc-pn-txgrid').scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${OUT}/settings-light-915-txgrid.png` });

  for (const id of ['iris', 'blur', 'pulse']) {
    await page.locator('.sc-pn-txgrid').scrollIntoViewIfNeeded();
    await page.evaluate(() => {
      window.__panelsHarness.powerCalls.length = 0;
    });
    await page.click(`[data-testid="tx-pick-${id}"]`);
    await page.waitForTimeout(120);
    check(`[${id}] 點選 → 立即套用到設定`, (await S(page)).power.transition === id);
    check(`[${id}] 預覽期間：後台隱藏、所有轉場/測試按鈕鎖定`, (await adminHidden(page)) && (await page.locator('[data-testid="tx-pick-zoom"]').isDisabled()) && (await page.locator('[data-testid="test-sleep"]').isDisabled()));
    check(`[${id}] 預覽：呼叫 forceMode('sleep')`, (await page.evaluate(() => window.__panelsHarness.powerCalls.map((c) => c.mode))).includes('sleep'));
    await page.waitForTimeout(250);
    const mid = await kioskState(page);
    check(`[${id}] 進入待機轉場進行中（kiosk 帶有 data-sb 與 data-tx=${id}）`, mid.tx === id && (mid.sb === 'in' || mid.sb === 'on'), JSON.stringify(mid));
    await page.screenshot({ path: `${OUT}/settings-preview-${id}-entering.png` });
    // 等待進入完成 → 離開
    await page.waitForFunction(() => window.__panelsHarness.powerCalls.some((c) => c.mode === null), null, { timeout: 8000 });
    await page.waitForTimeout(150);
    const leaving = await kioskState(page);
    check(`[${id}] 離開待機：forceMode(null) 後進入 out / clean`, leaving.sb === 'out' || leaving.sb === null, JSON.stringify(leaving));
    await page.waitForFunction(() => getComputedStyle(document.querySelector('.sc-admin')).visibility !== 'hidden', null, { timeout: 8000 });
    await page.waitForTimeout(200);
    const end = await kioskState(page);
    check(`[${id}] 預覽結束：後台還原、kiosk 乾淨（無殘留屬性/transform）、按鈕解鎖`, end.sb === null && end.tx === null && end.layer === 'none' && end.mode === 'active' && (await page.locator('[data-testid="tx-pick-zoom"]').isEnabled()) && (await page.locator('[data-testid="test-sleep"]').isEnabled()), JSON.stringify(end));
  }

  // none：不動畫，但仍會預覽一次進入 → 離開
  await page.evaluate(() => (window.__panelsHarness.powerCalls.length = 0));
  await page.click('[data-testid="tx-pick-none"]');
  await page.waitForTimeout(300);
  const noneMid = await kioskState(page);
  check('[none] 預覽：瞬間進入待機（data-sb=on）', noneMid.sb === 'on' && noneMid.tx === 'none', JSON.stringify(noneMid));
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.sc-admin')).visibility !== 'hidden', null, { timeout: 8000 });
  await page.waitForTimeout(150);
  const noneEnd = await kioskState(page);
  check('[none] 預覽結束：乾淨', noneEnd.sb === null && noneEnd.mode === 'active', JSON.stringify(noneEnd));

  // 新增：獨立的「預覽一次」按鈕（不改款式，只重播目前的轉場；改曲線/時長後用）
  await page.locator('.sc-pn-txgrid').scrollIntoViewIfNeeded();
  await page.click('[data-testid="tx-pick-zoom"]');
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.sc-admin')).visibility !== 'hidden', null, { timeout: 8000 });
  await page.waitForTimeout(200);
  await page.evaluate(() => (window.__panelsHarness.powerCalls.length = 0));
  await page.click('[data-testid="tx-preview"]');
  await page.waitForTimeout(250);
  check('tx-preview：點下去 → 後台隱藏、呼叫 forceMode(sleep)、款式不變（zoom）', (await adminHidden(page)) && (await page.evaluate(() => window.__panelsHarness.powerCalls.map((c) => c.mode))).includes('sleep') && (await S(page)).power.transition === 'zoom');
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.sc-admin')).visibility !== 'hidden', null, { timeout: 8000 });
  await page.waitForTimeout(200);
  const pvEnd = await kioskState(page);
  check('tx-preview：結束後 kiosk 乾淨、按鈕解鎖', pvEnd.sb === null && pvEnd.mode === 'active' && (await page.locator('[data-testid="tx-preview"]').isEnabled()), JSON.stringify(pvEnd));

  // 預覽到一半關閉後台：必須立刻還原（不殘留休眠）
  await page.locator('.sc-pn-txgrid').scrollIntoViewIfNeeded();
  await page.evaluate(() => (window.__panelsHarness.powerCalls.length = 0));
  await page.click('[data-testid="tx-pick-zoom"]');
  await page.waitForTimeout(400);
  await page.evaluate(() => window.__panelsHarness.admin.close());
  await page.waitForTimeout(150);
  check('預覽途中關閉後台 → 立即 forceMode(null)', (await page.evaluate(() => window.__panelsHarness.powerCalls.slice(-1)[0]?.mode)) === null);
  await page.waitForTimeout(1300);
  const closed = await kioskState(page);
  check('預覽途中關閉後台 → kiosk 回到乾淨 active（無殘留）', closed.sb === null && closed.mode === 'active' && closed.layer === 'none', JSON.stringify(closed));

  // 重新開啟後台，確認 UI 重建後狀態正確
  await page.evaluate(() => window.__panelsHarness.admin.open('settings'));
  await page.waitForSelector('[data-testid=tab-settings]');
  await page.evaluate(() => document.querySelectorAll('details.sc-pn-fold').forEach((d) => (d.open = true)));
  const reopened = await page.locator('.sc-pn-txbtn[aria-checked="true"]').getAttribute('data-value');
  check('重新開啟後台：選中的轉場方案 = 設定值（zoom）', reopened === 'zoom', reopened);

  await page.locator('[data-path="power.sleepClockScale"]').scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${OUT}/settings-light-915-power.png` });
  await page.__ctx.close();

  // 窄螢幕 / 暗色
  for (const [w, h, theme] of [[667, 375, 'dark'], [390, 760, 'light']]) {
    const p = await openPage(browser, { w, h, theme });
    await p.locator('[data-path="power.sleepClockScale"]').scrollIntoViewIfNeeded();
    await p.screenshot({ path: `${OUT}/settings-${theme}-${w}-clock.png` });
    await p.locator('.sc-pn-txgrid').scrollIntoViewIfNeeded();
    await p.screenshot({ path: `${OUT}/settings-${theme}-${w}-txgrid.png` });
    const overflow = await p.evaluate(() => {
      const root = document.querySelector('.sc-admin-main');
      return { sw: root.scrollWidth, cw: root.clientWidth };
    });
    check(`[${w}px ${theme}] 設定頁無橫向捲動`, overflow.sw <= overflow.cw + 1, JSON.stringify(overflow));
    await p.__ctx.close();
  }
}

let browser;
try {
  await ensureServer();
  browser = await launchBrowser();
  await main(browser);
  check('無 console / page 錯誤', errors.length === 0, errors.join(' | '));
} catch (e) {
  console.error(e);
  check('測試腳本本身無例外', false, String(e));
} finally {
  await browser?.close().catch(() => {});
  killServer();
  console.log(`\n結果：${results.length - failed}/${results.length} 通過，${failed} 失敗`);
}
process.exit(failed ? 1 : 0);
