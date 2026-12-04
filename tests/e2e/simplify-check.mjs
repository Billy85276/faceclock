// 後台「簡易／進階」兩層 E2E
//   node tests/e2e/simplify-check.mjs
// 專屬埠 5301（--strictPort；若已在跑就沿用，否則自己啟動、結束時關閉）。
// 驗證：簡易時各項目可見/隱藏、切進階全部出現、重新整理記住模式、設定匯出不含模式鍵、辨識調參「靈敏度」搬移不重複。
// 截圖：tests/e2e/out/simplify-check/*.png（手機直向 384×726、橫向 915×412）；任何 FAIL → exit 1
import { mkdirSync } from 'node:fs';
import { spawn, execSync } from 'node:child_process';
import https from 'node:https';
import { launchBrowser, newKioskContext } from '../helpers/browser.mjs';

const PORT = Number(process.env.SC_PORT || 5301);
const BASE = `https://localhost:${PORT}`;
const OUT = 'tests/e2e/out/simplify-check';
mkdirSync(OUT, { recursive: true });
const KEY = 'faceclock.adminMode';

let failed = 0;
function check(name, ok, detail = '') {
  if (!ok) failed++;
  console.log(`${ok ? '  PASS' : '  FAIL'} ${name}${!ok && detail ? '  ← ' + detail : ''}`);
}
function ping() {
  return new Promise((resolve) => {
    const req = https.get(`${BASE}/dev/admin-harness-panels.html`, { rejectUnauthorized: false, timeout: 2000 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => (req.destroy(), resolve(false)));
  });
}
let server = null;
async function ensureServer() {
  if (await ping()) return;
  server = spawn(process.execPath, ['node_modules/vite/bin/vite.js', '--port', String(PORT), '--strictPort'], { env: { ...process.env, FACECLOCK_PORT: String(PORT) }, stdio: 'ignore', windowsHide: true });
  for (let i = 0; i < 120; i++) {
    if (await ping()) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error('vite 啟動逾時');
}
function killServer() {
  if (!server) return;
  try {
    if (process.platform === 'win32') execSync(`taskkill /pid ${server.pid} /T /F`, { stdio: 'ignore' });
    else server.kill();
  } catch {}
  server = null;
}

const errors = [];
async function openPage(browser, { w, h, tab = 'settings', theme = 'light', mode }) {
  const ctx = await newKioskContext(browser, { viewport: { width: w, height: h }, deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  page.on('console', (m) => {
    if (m.type() !== 'error') return;
    const u = m.location()?.url || '';
    if (/Failed to load resource/.test(m.text()) && u.includes('127.0.0.1:9')) return;
    errors.push(`${m.type()}: ${m.text()}`);
  });
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  // 先在頁面載入前就寫好模式（用 sessionStorage 旗標避免 reload 時覆寫掉使用者切換）
  if (mode) await page.addInitScript(([k, m]) => { try { if (!sessionStorage.getItem('__seeded')) { localStorage.setItem(k, m); sessionStorage.setItem('__seeded', '1'); } } catch {} }, [KEY, mode]);
  await page.goto(`${BASE}/dev/admin-harness-panels.html?nohmr=1&tab=${tab}&theme=${theme}`);
  await page.waitForSelector('.sc-admin-main .sc-pn-root', { timeout: 20000 });
  await page.waitForTimeout(400);
  return page;
}
const modeAttr = (page) => page.evaluate(() => document.querySelector('.sc-admin').dataset.adminMode);
const vis = (page, sel) => page.evaluate((s) => { const els = [...document.querySelectorAll(s)]; return els.length > 0 && els.some((e) => !!(e.offsetWidth || e.offsetHeight || e.getClientRects().length) && getComputedStyle(e).visibility !== 'hidden'); }, sel);
const cnt = (page, sel) => page.evaluate((s) => document.querySelectorAll(s).length, sel);
const openFolds = (page) => page.evaluate(() => document.querySelectorAll('details.sc-pn-fold').forEach((d) => (d.open = true)));
const noHScroll = (page) => page.evaluate(() => { const m = document.querySelector('.sc-admin-main'); return document.documentElement.scrollWidth <= window.innerWidth + 1 && m.scrollWidth <= m.clientWidth + 1; });
const P = (path) => `[data-path="${path}"]`;

async function main(browser) {
  /* ───────── 設定頁：預設（測試頁 → 進階）、切簡易、切回進階 ───────── */
  console.log('— 外觀與行為：模式切換與可見性（384×726）');
  let page = await openPage(browser, { w: 384, h: 726 });
  check('測試頁（/dev/）沒記住時預設進階（讓既有 e2e 不受影響）', (await modeAttr(page)) === 'advanced');
  check('標題列有「簡易｜進階」切換', (await cnt(page, '[data-testid=admin-mode-simple]')) === 1 && (await cnt(page, '[data-testid=admin-mode-advanced]')) === 1);
  const allAdvPaths = ['theme', 'behavior.aliasMode', 'timeConfig.hour12', 'timeConfig.hourPad', 'timeConfig.secondsScale', 'dateConfig.separator', 'dateConfig.weekdayStyle', 'dateConfig.showYear', 'nameConfig.font', 'nameConfig.autoFit', 'iconConfig.errorBadgeScale', 'progressBar.duration', 'confirmBg.style', 'confirmBg.intensity', 'behavior.cooldownSec', 'progressBar.position', 'progressBar.thickness', 'behavior.voice', 'behavior.voiceTemplate', 'behavior.badgeText.in', 'power.dimEnabled', 'power.idleDimMin', 'power.dimBrightnessPct', 'power.sleepScheduleEnabled', 'power.sleepStart', 'power.sleepShowClock', 'power.sleepShowSeconds', 'power.sleepClockScale', 'power.transition', 'power.transitionMs', 'power.transitionCurve', 'power.pixelShiftEnabled', 'power.pixelShiftIntervalMin', 'power.wakeLock', 'admin.longPressMs', 'behavior.dayStartHour'];
  await openFolds(page);
  let missing = [];
  for (const p of allAdvPaths) if (!(await vis(page, P(p)))) missing.push(p);
  check('進階：所有設定項目都看得到', missing.length === 0, missing.join(','));
  const advTids = ['test-dim', 'test-sleep', 'test-shift', 'preview-confirm', 'pin-set', 'export-settings', 'reset-all', 'voice-test', 'sleep-status', 'sleep-clock-preview', 'tx-preview'];
  missing = [];
  for (const t of advTids) if ((await cnt(page, `[data-testid="${t}"]`)) !== 1) missing.push(t);
  check('進階：既有 data-testid 都在（各 1 個）', missing.length === 0, missing.join(','));
  check('進階：四張群組卡片有標題與說明（待機與省電/動畫/防烙印/效果測試）', (await page.evaluate(() => [...document.querySelectorAll('.sc-pn-group')].map((g) => g.dataset.groupCard + ':' + (g.querySelector('.sc-pn-group-title')?.textContent ?? '') + ':' + ((g.querySelector('.sc-pn-group-desc')?.textContent ?? '').length > 8)).join('|'))) === 'standby:待機與省電:true|anim:動畫（轉場）:true|antiburn:防烙印:true|test:效果測試:true');
  check('進階：動畫款式按鈕都在', (await cnt(page, '[data-testid^="tx-pick-"]')) >= 4);
  check('進階：st-power 內 5 個 block 順序不變 dim,sleep,anim,shift,test', (await page.evaluate(() => [...document.querySelectorAll('[data-fold="st-power"] .sc-pn-block')].map((e) => e.dataset.block).join())) === 'dim,sleep,anim,shift,test');
  check('進階：簡易提示條隱藏', !(await vis(page, '[data-testid=simple-note]')));
  await page.screenshot({ path: `${OUT}/settings-advanced-384.png` });

  await page.click('[data-testid=admin-mode-simple]');
  await page.waitForTimeout(150);
  check('點「簡易」→ 外殼 data-admin-mode=simple', (await modeAttr(page)) === 'simple');
  check('切換即時：localStorage 記住 simple', (await page.evaluate((k) => localStorage.getItem(k), KEY)) === 'simple');
  check('簡易：切換按鈕 aria-checked 同步', (await page.getAttribute('[data-testid=admin-mode-simple]', 'aria-checked')) === 'true');
  await openFolds(page);
  const simpleShown = ['theme', 'behavior.aliasMode', 'timeConfig.hour12', 'timeConfig.hourPad', 'progressBar.duration', 'behavior.cooldownSec', 'behavior.voice', 'power.dimEnabled', 'power.idleDimMin', 'power.dimBrightnessPct', 'power.sleepScheduleEnabled', 'power.sleepStart', 'power.sleepEnd', 'power.sleepShowClock', 'power.wakeLock'];
  missing = [];
  for (const p of simpleShown) if (!(await vis(page, P(p)))) missing.push(p);
  check('簡易：日常項目全看得到（主題/名字/時間制/補零/停留秒數/語音/冷卻/調暗/夜間休眠/時鐘/螢幕恆亮）', missing.length === 0, missing.join(','));
  const simpleHidden = ['timeConfig.secondsScale', 'dateConfig.separator', 'dateConfig.weekdayStyle', 'dateConfig.showYear', 'nameConfig.font', 'nameConfig.autoFit', 'iconConfig.errorBadgeScale', 'confirmBg.style', 'confirmBg.intensity', 'progressBar.position', 'progressBar.thickness', 'behavior.voiceTemplate', 'behavior.badgeText.in', 'power.sleepShowSeconds', 'power.sleepClockScale', 'power.transition', 'power.transitionMs', 'power.transitionCurve', 'power.pixelShiftEnabled', 'power.pixelShiftIntervalMin', 'admin.longPressMs', 'behavior.dayStartHour'];
  missing = [];
  for (const p of simpleHidden) if (await vis(page, P(p))) missing.push(p);
  check('簡易：進階項目都收起來了', missing.length === 0, '仍可見：' + missing.join(','));
  missing = [];
  for (const t of ['test-dim', 'test-sleep', 'test-shift', 'preview-confirm', 'pin-set', 'export-settings', 'reset-all', 'tx-preview']) if (await vis(page, `[data-testid="${t}"]`)) missing.push(t);
  check('簡易：測試／版面／管理／備份按鈕都收起來了', missing.length === 0, missing.join(','));
  check('簡易：版面微調、管理與安全兩張摺疊卡隱藏；外觀/確認畫面/待機與省電可見', !(await vis(page, '[data-fold=st-layout]')) && !(await vis(page, '[data-fold=st-admin]')) && (await vis(page, '[data-fold=st-appearance]')) && (await vis(page, '[data-fold=st-confirm]')) && (await vis(page, '[data-fold=st-power]')));
  check('簡易：有提示條說明只顯示常用項目', await vis(page, '[data-testid=simple-note]'));
  check('簡易：待機卡片只有「待機與省電」群組', (await page.evaluate(() => [...document.querySelectorAll('.sc-pn-group')].filter((g) => g.offsetParent !== null).map((g) => g.dataset.groupCard).join())) === 'standby');
  check('簡易：頁面不橫向捲動', await noHScroll(page));
  await page.evaluate(() => document.querySelector('.sc-admin-main').scrollTo(0, 0));
  await page.screenshot({ path: `${OUT}/settings-simple-384-top.png` });
  await page.locator('[data-fold=st-power]').scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${OUT}/settings-simple-384-power.png` });

  // 重新整理 → 記住簡易
  await page.reload();
  await page.waitForSelector('.sc-admin-main .sc-pn-root', { timeout: 20000 });
  await page.waitForTimeout(300);
  check('重新整理後記住「簡易」', (await modeAttr(page)) === 'simple' && (await page.getAttribute('[data-testid=admin-mode-simple]', 'aria-checked')) === 'true');
  // 設定匯出不含模式鍵
  const exp = await page.evaluate(() => window.__panelsHarness.ctx.settings.exportJSON());
  check('設定匯出不含模式鍵（adminMode / faceclock.adminMode）', !/adminMode/i.test(exp) && !exp.includes('faceclock.adminMode'));
  check('settings 物件內沒有模式欄位', !/adminMode/i.test(JSON.stringify(await page.evaluate(() => window.__panelsHarness.ctx.settings.get()))));
  // 切進階 → 全部出現；重新整理 → 記住進階
  await page.click('[data-testid=admin-mode-advanced]');
  await page.waitForTimeout(150);
  await openFolds(page);
  missing = [];
  for (const p of allAdvPaths) if (!(await vis(page, P(p)))) missing.push(p);
  check('切回進階：全部項目又出現', missing.length === 0, missing.join(','));
  await page.reload();
  await page.waitForSelector('.sc-admin-main .sc-pn-root', { timeout: 20000 });
  check('重新整理後記住「進階」', (await modeAttr(page)) === 'advanced' && (await page.evaluate((k) => localStorage.getItem(k), KEY)) === 'advanced');

  /* ───────── 辨識調參 ───────── */
  console.log('— 辨識調參：靈敏度精簡區（384×726）');
  await page.click('[data-testid=admin-tab-tuning]');
  await page.waitForSelector('[data-testid=tab-tuning]', { timeout: 10000 });
  await page.waitForTimeout(500);
  const sensPaths = ['recognition.matchThreshold', 'recognition.minFaceSizePct', 'recognition.gazeHoldMs'];
  const advOnly = ['recognition.matchMargin', 'recognition.maxYawDeg', 'recognition.maxPitchDeg', 'recognition.earMin', 'recognition.gazeMaxOffset', 'recognition.graceMs', 'recognition.rearmAbsentMs', 'recognition.unknownCooldownMs', 'recognition.detectFps', 'recognition.idleDetectFps', 'recognition.camera.mirror'];
  missing = [];
  for (const p of [...sensPaths, ...advOnly, 'recognition.backend']) if (!(await vis(page, P(p)))) missing.push(p);
  check('調參・進階：所有參數都看得到', missing.length === 0, missing.join(','));
  check('調參・進階：每個控制項只有一份（沒因搬移而重複）', (await Promise.all(sensPaths.map((p) => cnt(page, P(p))))).every((n) => n === 1));
  check('調參・進階：「靈敏度」精簡卡隱藏、即時數據/光線檢測可見', !(await vis(page, '[data-testid=tuning-sensitivity]')) && (await vis(page, '[data-testid=tuning-stats]')) && (await vis(page, '[data-testid=light-card]')));
  check('調參・進階：三項在原本卡片內（不在靈敏度卡內）', (await page.evaluate(() => document.querySelectorAll('[data-testid=tuning-sensitivity] [data-path]').length)) === 0);
  await page.screenshot({ path: `${OUT}/tuning-advanced-384.png` });

  await page.click('[data-testid=admin-mode-simple]');
  await page.waitForTimeout(200);
  missing = [];
  for (const p of [...sensPaths, 'recognition.backend']) if (!(await vis(page, P(p)))) missing.push(p);
  check('調參・簡易：靈敏度三項＋運算後端看得到', missing.length === 0, missing.join(','));
  check('調參・簡易：三項都在「靈敏度」卡片內', (await page.evaluate((ps) => ps.every((p) => !!document.querySelector(`[data-testid=tuning-sensitivity] [data-path="${p}"]`)), sensPaths)));
  check('調參・簡易：效能入口卡片（效能檢測）看得到', await vis(page, '[data-testid=perf-entry]'));
  missing = [];
  for (const p of advOnly) if (await vis(page, P(p))) missing.push(p);
  check('調參・簡易：其餘參數都收起來了', missing.length === 0, '仍可見：' + missing.join(','));
  check('調參・簡易：即時數據／光線檢測／三條件診斷收起來', !(await vis(page, '[data-testid=tuning-stats]')) && !(await vis(page, '[data-testid=light-card]')) && !(await vis(page, '[data-testid=tuning-reset-all]')));
  check('調參・簡易：預覽與閘門狀態晶片仍在', (await vis(page, '[data-testid=tuning-preview]')) && (await vis(page, '[data-testid=gate-chip]')));
  check('調參・簡易：不橫向捲動', await noHScroll(page));
  // 簡易下調相似度門檻 → 真的寫進 settings
  const thr = page.locator(`${P('recognition.matchThreshold')} input[type=range]`);
  const before = await page.evaluate(() => window.__panelsHarness.ctx.settings.get().recognition.matchThreshold);
  await thr.evaluate((el) => { el.value = '0.77'; el.dispatchEvent(new Event('input', { bubbles: true })); });
  await page.waitForTimeout(200);
  check('調參・簡易：靈敏度滑桿可調並寫入設定', (await page.evaluate(() => window.__panelsHarness.ctx.settings.get().recognition.matchThreshold)) === 0.77 && before !== 0.77, String(before));
  await page.evaluate(() => document.querySelector('.sc-admin-main').scrollTo(0, 0));
  await page.screenshot({ path: `${OUT}/tuning-simple-384-top.png` });
  // 切回進階 → 三項回到原位
  await page.click('[data-testid=admin-mode-advanced]');
  await page.waitForTimeout(200);
  check('調參：切回進階後三項回到原卡片且各只有一份', (await Promise.all(sensPaths.map((p) => cnt(page, P(p))))).every((n) => n === 1) && (await page.evaluate(() => document.querySelectorAll('[data-testid=tuning-sensitivity] [data-path]').length)) === 0);

  /* ───────── 測試工具 ───────── */
  console.log('— 測試工具');
  await page.click('[data-testid=admin-tab-tools]');
  await page.waitForSelector('[data-testid=tab-tools]', { timeout: 10000 });
  await page.waitForTimeout(300);
  check('工具・進階：卡片都在、簡易提示隱藏', (await vis(page, '.sc-pn-tools')) && !(await vis(page, '[data-testid=simple-note]')));
  await page.click('[data-testid=admin-mode-simple]');
  await page.waitForTimeout(150);
  check('工具・簡易：只顯示說明（收起測試卡片）', !(await vis(page, '.sc-pn-tools')) && (await vis(page, '[data-testid=simple-note]')));
  await page.screenshot({ path: `${OUT}/tools-simple-384.png` });
  await page.click('[data-testid=simple-note-adv]');
  await page.waitForTimeout(150);
  check('工具：提示條上的「切到進階」可直接切換', (await modeAttr(page)) === 'advanced' && (await vis(page, '.sc-pn-tools')));
  await page.context().close();

  /* ───────── 橫向 915×412（簡易）───────── */
  console.log('— 橫向 915×412（簡易）');
  for (const [tab, name] of [['settings', 'settings'], ['tuning', 'tuning']]) {
    page = await openPage(browser, { w: 915, h: 412, tab, mode: 'simple' });
    await openFolds(page);
    check(`橫向 ${name}：簡易模式生效、不橫向捲動`, (await modeAttr(page)) === 'simple' && (await noHScroll(page)));
    await page.screenshot({ path: `${OUT}/${name}-simple-915.png` });
    if (tab === 'settings') {
      await page.locator('[data-fold=st-power]').scrollIntoViewIfNeeded();
      await page.screenshot({ path: `${OUT}/settings-simple-915-power.png` });
      await page.click('[data-testid=admin-mode-advanced]');
      await page.waitForTimeout(200);
      await page.evaluate(() => document.querySelector('.sc-admin-main').scrollTo(0, 0));
      await page.screenshot({ path: `${OUT}/settings-advanced-915.png` });
      check('橫向 settings・進階：不橫向捲動', await noHScroll(page));
    }
    await page.context().close();
  }
  // 暗色主題
  page = await openPage(browser, { w: 384, h: 726, tab: 'settings', theme: 'dark', mode: 'advanced' });
  await openFolds(page);
  await page.locator('[data-fold=st-power]').scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${OUT}/settings-advanced-384-dark.png` });
  await page.context().close();
  check('整段沒有 console error / pageerror', errors.length === 0, errors.slice(0, 3).join(' | '));
}

let browser;
try {
  await ensureServer();
  browser = await launchBrowser();
  await main(browser);
} catch (e) {
  console.error(e);
  failed++;
} finally {
  await browser?.close().catch(() => {});
  killServer();
}
console.log(failed ? `\n${failed} 項失敗` : '\n全部通過');
process.exit(failed ? 1 : 0);
