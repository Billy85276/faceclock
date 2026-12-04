// 待機（休眠）轉場動畫驗證（zoom 縮放 / pulse 脈衝 / iris 圓形光圈 / blur 景深模糊 / none 無動畫）
//   node tests/e2e/standby-transitions.mjs
// 會在 5191 埠啟動 vite（若尚未在跑），結束時關閉自己啟動的進程。
// 輸出：tests/e2e/out/standby-transitions/tx-<方案>.png（每種方案一張對照圖：上排「進入待機」、下排「離開待機」，各 0/25/50/75/100%）
//       tests/e2e/out/standby-transitions/tx-results.json
//
// 取樣方式：把轉場時長拉到 1500ms，用 page.clock 凍結計時器，再把頁面上所有 CSS transition / animation
// 暫停並設定 currentTime = 進度 × 時長，所以每個時間點都是「決定性」的畫面（不靠真實時間）。
import { launchBrowser, newKioskContext } from '../helpers/browser.mjs';
import { mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { spawn, execSync } from 'node:child_process';
import https from 'node:https';

const PORT = Number(process.env.SC_PORT || 5191);
const BASE = `https://localhost:${PORT}`;
const OUT = 'tests/e2e/out/standby-transitions';
// 只剩 4 種動畫 + none（順序同 TRANSITIONS：zoom, pulse, iris, blur, none）。rise/flip/curtain 已刪除。
const STYLES = ['zoom', 'pulse', 'iris', 'blur'];
const POINTS = [0, 0.25, 0.5, 0.75, 1];
const T = 1500;
const FIXED = new Date('2026-12-03T21:41:07+08:00');
const ONLY = process.env.STANDBY_ONLY ? process.env.STANDBY_ONLY.split(',') : null;

const results = [];
let failed = 0;
function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok, detail });
  if (!ok) failed++;
  console.log(`${ok ? '  ✓' : '  ✗ FAIL'} ${name}${detail ? '  — ' + detail : ''}`);
}

function ping() {
  return new Promise((resolve) => {
    const req = https.get(`${BASE}/dev/kiosk-sandbox.html`, { rejectUnauthorized: false, timeout: 2000 }, (res) => {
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
  if (await ping()) {
    console.log(`(使用既有的 ${PORT} 埠伺服器)`);
    return;
  }
  console.log(`啟動 vite @ ${PORT} …`);
  server = spawn('node', ['node_modules/vite/bin/vite.js', '--bypass-lock'], {
    env: { ...process.env, FACECLOCK_PORT: String(PORT) },
    stdio: 'ignore',
    windowsHide: true
  });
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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 開沙盒；frozen=true 時凍結計時器（page.clock），供決定性取樣 */
async function openStage(browser, { w = 915, h = 412, theme = 'light', tx = 'zoom', ms = T, frozen = false, fake = true, patch = {} } = {}) {
  const ctx = await newKioskContext(browser, { viewport: { width: w, height: h }, deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => {
    if (m.type() === 'error' && !/404/.test(m.text())) errors.push(m.text());
  });
  if (fake) await page.clock.install({ time: FIXED });
  await page.goto(`${BASE}/dev/kiosk-sandbox.html?stage=1`);
  await page.waitForFunction(() => !!window.__sb);
  await page.evaluate(
    ([theme, tx, ms, patch]) => {
      window.__sb.patch({ theme, power: { transition: tx, transitionMs: ms, ...patch } });
    },
    [theme, tx, ms, patch]
  );
  if (frozen) {
    await page.clock.pauseAt(new Date(FIXED.getTime() + 1000));
  }
  await page.waitForTimeout(300);
  return { ctx, page, errors };
}

/** 目前 kiosk 與覆蓋層的「轉場殘留」狀態 */
function leftoverState(page) {
  return page.evaluate(() => {
    const k = document.querySelector('.sc-kiosk');
    const layers = [...document.querySelectorAll('.sc-idle, .sc-confirm')].map((el) => {
      const cs = getComputedStyle(el);
      return { transform: cs.transform, filter: cs.filter, clipPath: cs.clipPath, anim: cs.animationName };
    });
    const sleep = document.querySelector('.sc-sleep');
    return {
      sb: k.dataset.sb ?? null,
      tx: k.dataset.tx ?? null,
      pop: k.dataset.pop ?? null,
      txMs: k.style.getPropertyValue('--tx-ms'),
      kioskBg: getComputedStyle(k).backgroundColor,
      layers,
      sleepOpacity: +getComputedStyle(sleep).opacity,
      runningAnims: document.getAnimations().filter((a) => a.playState === 'running').length,
      mode: window.__sb.power.mode
    };
  });
}
const isClean = (st) =>
  st.sb === null &&
  st.tx === null &&
  st.pop === null &&
  st.txMs === '' &&
  st.layers.every((l) => l.transform === 'none' && l.filter === 'none' && l.clipPath === 'none' && l.anim === 'none') &&
  st.sleepOpacity === 0;

/** 暫停所有動畫並設定到某進度（全域時間 = p × T），回傳動畫數 */
function seek(page, p) {
  return page.evaluate(
    ([p, T]) => {
      const anims = document.getAnimations();
      for (const a of anims) {
        a.pause();
        a.currentTime = p * T;
      }
      return anims.length;
    },
    [p, T]
  );
}

async function captureDirection(page, tx, dir, frames) {
  // dir: 'in' | 'out'
  await page.evaluate((dir) => window.__sb.setMode(dir === 'in' ? 'sleep' : null), dir);
  const n = await seek(page, 0);
  check(`[${tx}] ${dir === 'in' ? '進入' : '離開'}待機：產生了 CSS 轉場動畫（${n} 個）`, n > 0);
  for (const p of POINTS) {
    await seek(page, p);
    await page.waitForTimeout(60);
    const path = `${OUT}/frames/${tx}-${dir}-${Math.round(p * 100)}.png`;
    await page.screenshot({ path });
    frames.push({ dir, p, path });
  }
}

async function makeSheet(browser, file, title, rows) {
  const cols = POINTS.length;
  const cellW = 440;
  const ctx = await browser.newContext({ viewport: { width: cols * (cellW + 10) + 10, height: 600 } });
  const p = await ctx.newPage();
  const html = rows
    .map(
      (r) =>
        `<h2>${r.label}</h2><div class="g">` +
        r.frames.map((f) => `<figure><img src="data:image/png;base64,${readFileSync(f.path).toString('base64')}"><figcaption>${Math.round(f.p * 100)}%</figcaption></figure>`).join('') +
        `</div>`
    )
    .join('');
  await p.setContent(
    `<style>body{margin:0;padding:10px;background:#777;font:12px/1.3 system-ui,sans-serif;color:#fff}
     h1{font-size:15px;margin:0 0 6px}h2{font-size:13px;margin:10px 0 4px}.g{display:grid;grid-template-columns:repeat(${cols},${cellW}px);gap:10px}
     figure{margin:0}img{width:${cellW}px;display:block;border:1px solid #222}figcaption{padding:2px 0;text-align:center}</style><h1>${title}</h1>${html}`
  );
  await p.screenshot({ path: file, fullPage: true });
  await ctx.close();
}

/** 以像素檢查截圖：回傳整張的平均亮度、與「非黑像素占比」 */
async function frameStats(analysis, path) {
  const b64 = readFileSync(path).toString('base64');
  return analysis.evaluate(async (b64) => {
    const img = new Image();
    img.src = 'data:image/png;base64,' + b64;
    await img.decode();
    const c = document.createElement('canvas');
    c.width = img.width;
    c.height = img.height;
    const g = c.getContext('2d');
    g.drawImage(img, 0, 0);
    const d = g.getImageData(0, 0, c.width, c.height).data;
    let sum = 0;
    let lit = 0;
    const n = d.length / 4;
    for (let i = 0; i < d.length; i += 4) {
      const l = (d[i] + d[i + 1] + d[i + 2]) / 3;
      sum += l;
      if (l > 40) lit++;
    }
    return { mean: +(sum / n).toFixed(1), lit: +(lit / n).toFixed(3) };
  }, b64);
}

/* ═══════════════ 1. 每種方案：進入/離開 5 點取樣 ═══════════════ */
async function perStyle(browser, analysis, theme = 'light', styles = STYLES) {
  for (const tx of styles) {
    console.log(`\n■ 方案 ${tx}（${theme}）`);
    const { ctx, page, errors } = await openStage(browser, { tx, frozen: true, theme });
    const rows = [];
    const inF = [];
    const outF = [];

    const before = await leftoverState(page);
    check(`[${tx}] 起始為乾淨狀態`, isClean(before) && before.mode === 'active', JSON.stringify(before).slice(0, 160));
    const legacy = await page.evaluate(() => document.querySelectorAll('.sc-curtain, .sc-ring').length);
    check(`[${tx}] DOM 不含已刪除的 .sc-curtain / .sc-ring 元素`, legacy === 0, `count=${legacy}`);

    await captureDirection(page, tx, 'in', inF);
    // 結束進入：讓計時器跑完 → 終態 on
    await page.clock.runFor(T + 400);
    const onSt = await leftoverState(page);
    check(`[${tx}] 進入完成 → data-sb=on、黑幕不透明度 1、無執行中動畫`, onSt.sb === 'on' && onSt.sleepOpacity === 1 && onSt.runningAnims === 0, JSON.stringify({ sb: onSt.sb, so: onSt.sleepOpacity, ra: onSt.runningAnims }));
    const onPath = `${OUT}/frames/${tx}-on.png`;
    await page.screenshot({ path: onPath });
    const onStats = await frameStats(analysis, onPath);
    check(`[${tx}] 待機終態：畫面幾乎全黑（只剩暗時鐘）`, onStats.lit < 0.08 && onStats.mean < 12, JSON.stringify(onStats));

    await captureDirection(page, tx, 'out', outF);
    await page.clock.runFor(T + 400);
    const clean = await leftoverState(page);
    check(`[${tx}] 離開完成 → 乾淨（無 data-sb/tx、無殘留 transform/filter/clip-path/動畫、黑幕 0）`, isClean(clean) && clean.mode === 'active', JSON.stringify(clean).slice(0, 300));
    await page.screenshot({ path: `${OUT}/frames/${tx}-after.png` });

    // 離開終態 = 與起始畫面相同（逐像素近似：與進入 0% 的畫面比較）
    const s0 = await frameStats(analysis, inF[0].path);
    const sEnd = await frameStats(analysis, `${OUT}/frames/${tx}-after.png`);
    check(`[${tx}] 離開後畫面回到與起始相同（平均亮度差 ≤ 1.5）`, Math.abs(s0.mean - sEnd.mean) <= 1.5, `${s0.mean} vs ${sEnd.mean}`);

    // 縮小/放大感：進入中途畫面的「亮面積」應比起始小；離開中途比終態小
    const sIn50 = await frameStats(analysis, inF[2].path);
    const sOut50 = await frameStats(analysis, outF[2].path);
    check(`[${tx}] 進入 50%：亮面積小於 0%（有縮小/收合感）`, sIn50.lit < s0.lit - 0.02 || sIn50.mean < s0.mean - 5 || (theme === 'dark' && sIn50.mean < s0.mean), JSON.stringify({ s0, sIn50 }));
    check(`[${tx}] 離開 50%：亮面積小於終態（從小放大進入）`, sOut50.lit < sEnd.lit - 0.02 || sOut50.mean < sEnd.mean - 5 || (theme === 'dark' && sOut50.mean < sEnd.mean), JSON.stringify({ sOut50, sEnd }));

    rows.push({ label: `進入待機（forceMode('sleep')）→ ${tx}`, frames: inF });
    rows.push({ label: `離開待機（forceMode(null)）→ ${tx}`, frames: outF });
    await makeSheet(browser, `${OUT}/tx-${tx}${theme === 'light' ? '' : '-' + theme}.png`, `FaceClock 待機轉場：${tx}（${theme}，915×412，T=${T}ms）`, rows);
    check(`[${tx}] 無 console / page 錯誤`, errors.length === 0, errors.join(' | '));
    await ctx.close();
  }
}

/* ═══════════════ 2. none：瞬間切換 ═══════════════ */
async function noneStyle(browser, analysis) {
  console.log('\n■ 方案 none');
  const { ctx, page, errors } = await openStage(browser, { tx: 'none', ms: 700 });
  await page.evaluate(() => window.__sb.setMode('sleep'));
  const st = await leftoverState(page);
  check('[none] 進入：立即 data-sb=on、黑幕不透明度 1（無動畫）', st.sb === 'on' && st.sleepOpacity === 1 && st.runningAnims === 0, JSON.stringify({ sb: st.sb, so: st.sleepOpacity, ra: st.runningAnims }));
  await page.evaluate(() => window.__sb.setMode(null));
  const st2 = await leftoverState(page);
  check('[none] 離開：立即乾淨', isClean(st2), JSON.stringify(st2).slice(0, 240));
  check('[none] 無錯誤', errors.length === 0, errors.join(' | '));
  await ctx.close();
}

/* ═══════════════ 3. 快速連續切換 / 中途反向 ═══════════════ */
async function rapidToggle(browser) {
  console.log('\n■ 快速連續切換與中途反向（真實時間，T=700）');
  for (const tx of [...STYLES, 'none']) {
    const { ctx, page, errors } = await openStage(browser, { tx, ms: 700, fake: false });
    const seq = [60, 200, 90, 350, 40, 500, 120, 240, 30, 400];
    let want = false;
    for (const d of seq) {
      want = !want;
      await page.evaluate((w) => window.__sb.setMode(w ? 'sleep' : null), want);
      await page.waitForTimeout(d);
    }
    // 最後一次是 want（10 次切換 → false，即 active）
    await page.waitForTimeout(1000);
    const st = await leftoverState(page);
    check(`[${tx}] 連續切換 10 次後（最終 active）：乾淨、無卡死`, isClean(st) && st.mode === 'active', JSON.stringify(st).slice(0, 260));

    // 再切到 sleep → 立刻（中途）反向 → 再 sleep，最終停在 sleep
    await page.evaluate(() => window.__sb.setMode('sleep'));
    await page.waitForTimeout(300);
    await page.evaluate(() => window.__sb.setMode(null));
    await page.waitForTimeout(200);
    await page.evaluate(() => window.__sb.setMode('sleep'));
    await page.waitForTimeout(1000);
    const s2 = await leftoverState(page);
    check(`[${tx}] 進入中途反向再進入：最終 on（黑幕 1）`, s2.sb === 'on' && s2.sleepOpacity === 1 && s2.mode === 'sleep', JSON.stringify({ sb: s2.sb, so: s2.sleepOpacity, m: s2.mode }));
    await page.evaluate(() => window.__sb.setMode(null));
    await page.waitForTimeout(1000);
    const s3 = await leftoverState(page);
    check(`[${tx}] 離開後：乾淨`, isClean(s3), JSON.stringify(s3).slice(0, 260));
    check(`[${tx}] 快速切換無錯誤`, errors.length === 0, errors.join(' | '));
    await ctx.close();
  }
}

/* ═══════════════ 4. 轉場期間觸控 / admin 手勢不被擋住 ═══════════════ */
async function touchDuringTransition(browser) {
  console.log('\n■ 轉場期間觸控與長按手勢');
  const { ctx, page, errors } = await openStage(browser, { tx: 'zoom', ms: 1500, fake: false });
  const center = await page.evaluate(() => {
    const r = document.querySelector('.sc-it-time').getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  });
  await page.evaluate(() => {
    window.__sb.adminCount = 0;
    window.__sb.touchCount = 0;
  });
  await page.evaluate(() => window.__sb.setMode('sleep'));
  await page.waitForTimeout(700); // 進入到一半：時間元件已被縮小移位
  const moved = await page.evaluate(() => {
    const r = document.querySelector('.sc-it-time').getBoundingClientRect();
    return { w: r.width };
  });
  const full = await page.evaluate(() => document.querySelector('.sc-it-time').offsetWidth);
  check('進入中途：時間元件確實已被縮小（轉場進行中）', moved.w < full * 0.97, `rect.w=${moved.w.toFixed(0)} layout.w=${full}`);
  await page.mouse.move(center.x, center.y);
  await page.mouse.down();
  await page.waitForTimeout(80);
  check('轉場進行中觸控：onTouch 仍被捕獲', (await page.evaluate(() => window.__sb.touchCount)) === 1);
  await page.waitForTimeout(3100);
  await page.mouse.up();
  check('轉場／待機期間在「時間」原位置長按 3 秒：onAdminGesture 觸發（未被轉場擋住）', (await page.evaluate(() => window.__sb.adminCount)) === 1, `count=${await page.evaluate(() => window.__sb.adminCount)}`);
  check('無錯誤', errors.length === 0, errors.join(' | '));
  await ctx.close();
}

/* ═══════════════ main ═══════════════ */
rmSync(OUT, { recursive: true, force: true });
mkdirSync(`${OUT}/frames`, { recursive: true });
let browser;
try {
  await ensureServer();
  browser = await launchBrowser();
  const actx = await browser.newContext();
  const analysis = await actx.newPage();
  const styles = ONLY ?? STYLES;
  await perStyle(browser, analysis, 'light', styles);
  if (!ONLY) {
    await perStyle(browser, analysis, 'dark', ['zoom', 'iris']);
    await noneStyle(browser, analysis);
    await rapidToggle(browser);
    await touchDuringTransition(browser);
  }
} catch (e) {
  console.error('測試執行錯誤：', e);
  check('測試腳本本身無例外', false, String(e));
} finally {
  await browser?.close().catch(() => {});
  killServer();
  writeFileSync(`${OUT}/tx-results.json`, JSON.stringify({ failed, total: results.length, results }, null, 2));
  console.log(`\n結果：${results.length - failed}/${results.length} 通過，${failed} 失敗  →  ${OUT}/tx-results.json`);
}
process.exit(failed ? 1 : 0);
