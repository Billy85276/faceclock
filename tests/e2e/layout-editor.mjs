// 版面編輯模式 E2E
//   node tests/e2e/layout-editor.mjs
// 會在 5192 埠啟動 vite（若尚未在跑），結束時關閉自己啟動的進程。
// 輸出：tests/e2e/out/layout-editor/*.png、results.json
import { launchBrowser, newKioskContext } from '../helpers/browser.mjs';
import { mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { spawn, execSync } from 'node:child_process';
import http from 'node:http';

const PORT = 5192;
const BASE = `http://127.0.0.1:${PORT}`;
const URL = `${BASE}/dev/editor-harness.html`;
const OUT = 'tests/e2e/out/layout-editor';
const VIEWPORTS = [
  ['915x412', 915, 412],
  ['667x375', 667, 375],
  ['384x726', 384, 726]
];
const THEMES = ['light', 'dark'];
const ONLY = process.env.LAYOUT_ONLY; // 例如 LAYOUT_ONLY=915x412

const results = [];
let failed = 0;
function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok, detail });
  if (!ok) failed++;
  console.log(`${ok ? '  ✓' : '  ✗ FAIL'} ${name}${detail ? '  — ' + detail : ''}`);
}
const near = (a, b, tol) => Math.abs(a - b) <= tol;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ───────────── 伺服器 ───────────── */
function ping() {
  return new Promise((resolve) => {
    const req = http.get(URL, { timeout: 2000 }, (res) => {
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
  server = spawn(process.execPath, ['node_modules/vite/bin/vite.js', '--config', 'dev/vite.editor.config.ts'], {
    env: { ...process.env, FACECLOCK_PORT: String(PORT) },
    stdio: 'ignore',
    windowsHide: true
  });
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

/* ───────────── 共用 ───────────── */
async function openPage(browser, { w, h, theme = 'light', query = '' }) {
  const ctx = await newKioskContext(browser, { viewport: { width: w, height: h }, deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => {
    if (m.type() === 'error' && !/404|favicon/.test(m.text())) errors.push(m.text());
  });
  await page.goto(`${URL}?theme=${theme}${query}`);
  await page.waitForFunction(() => !!window.__eh);
  await page.waitForTimeout(300);
  const cdp = await ctx.newCDPSession(page);
  return { ctx, page, cdp, errors };
}

const S = (page) => page.evaluate(() => JSON.parse(JSON.stringify({ idle: window.__eh.settings.get().idle, confirm: window.__eh.settings.get().confirm })));
const item = async (page, scope, id) => (await S(page))[scope][id];
const boxRect = (page, id) =>
  page.evaluate((id) => {
    const b = document.querySelector(`.scel-box[data-id="${id}"]`);
    if (!b) return null;
    const r = b.getBoundingClientRect();
    return { l: r.left, t: r.top, r: r.right, b: r.bottom, w: r.width, h: r.height, cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
  }, id);
const elRect = (page, id) =>
  page.evaluate((id) => {
    const e = document.querySelector(`[data-layout-id="${id}"]`);
    if (!e) return null;
    const r = e.getBoundingClientRect();
    return { l: r.left, t: r.top, r: r.right, b: r.bottom, w: r.width, h: r.height, cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
  }, id);
const barRect = (page) =>
  page.evaluate(() => {
    const r = document.querySelector('.scel-bar').getBoundingClientRect();
    return { l: r.left, t: r.top, r: r.right, b: r.bottom, h: r.height, side: document.querySelector('.scel-bar').classList.contains('at-top') ? 'top' : 'bottom' };
  });
const inter = (a, b) => a.l < b.r && a.r > b.l && a.t < b.b && a.b > b.t;
const click = (page, act) => page.click(`.scel-bar [data-act="${act}"]`);

/** 用工具列「›」逐一切換選取（元件被工具列蓋住時也選得到），選到後工具列會自動閃開 */
async function selectViaNav(page, id) {
  for (let i = 0; i < 12; i++) {
    const cur = await page.$eval('.scel-box.is-sel', (b) => b.dataset.id).catch(() => null);
    if (cur === id) break;
    await page.click('.scel-bar [data-act="next"]');
    await page.waitForTimeout(40);
  }
  await page.waitForTimeout(60);
}

/** 目標點被工具列蓋住 → 依序試「⇅ 換邊」「▾ 收合」直到點得到（真人也是這樣操作） */
async function ensureUncovered(page, x, y) {
  const covered = () => page.evaluate(([x, y]) => !!document.elementFromPoint(x, y)?.closest('.scel-bar'), [x, y]);
  for (const act of ['flip', 'collapse']) {
    if (!(await covered())) return true;
    await click(page, act);
    await page.waitForTimeout(80);
  }
  return !(await covered());
}
async function setCollapsed(page, want) {
  const cur = (await page.$eval('.scel-bar', (b) => b.dataset.collapsed)) === '1';
  if (cur !== want) {
    await click(page, 'collapse');
    await page.waitForTimeout(80);
  }
}

async function mouseDrag(page, from, to, { steps = 10, hold = false } = {}) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps });
  await page.waitForTimeout(60);
  if (!hold) {
    await page.mouse.up();
    await page.waitForTimeout(80);
  }
}

async function touch(cdp, type, pts) {
  await cdp.send('Input.dispatchTouchEvent', { type, touchPoints: pts.map((p, i) => ({ x: p.x, y: p.y, id: i })) });
}
async function touchDrag(cdp, page, from, to, steps = 8) {
  await touch(cdp, 'touchStart', [from]);
  for (let i = 1; i <= steps; i++) {
    await touch(cdp, 'touchMove', [{ x: from.x + ((to.x - from.x) * i) / steps, y: from.y + ((to.y - from.y) * i) / steps }]);
    await sleep(16);
  }
  await page.waitForTimeout(60);
  await touch(cdp, 'touchEnd', []);
  await page.waitForTimeout(80);
}

/* ───────────── 截圖 / 拼圖 ───────────── */
async function makeSheet(browser, file, title, entries, cols = 3, cellW = 560) {
  const ctx = await browser.newContext({ viewport: { width: cols * (cellW + 12) + 12, height: 800 } });
  const p = await ctx.newPage();
  const cells = entries
    .map(([label, path]) => `<figure><img src="data:image/png;base64,${readFileSync(path).toString('base64')}"><figcaption>${label}</figcaption></figure>`)
    .join('');
  await p.setContent(
    `<style>body{margin:0;padding:12px;background:#777;font:12px/1.3 system-ui,sans-serif;color:#fff}h1{font-size:14px;margin:0 0 8px}
     .g{display:grid;grid-template-columns:repeat(${cols},${cellW}px);gap:12px;align-items:start}figure{margin:0}img{width:${cellW}px;display:block;border:1px solid #333}figcaption{padding:2px 0}</style>
     <h1>${title}</h1><div class="g">${cells}</div>`
  );
  await p.screenshot({ path: file, fullPage: true });
  await ctx.close();
}

/* ═══════════════════════ 主流程：每個 視窗 × 主題 ═══════════════════════ */
async function matrix(browser) {
  for (const [vp, w, h] of VIEWPORTS) {
    if (ONLY && ONLY !== vp) continue;
    for (const theme of THEMES) {
      const tag = `${vp}-${theme}`;
      console.log(`\n■ ${tag}`);
      const shots = [];
      const { ctx, page, cdp, errors } = await openPage(browser, { w, h, theme });
      const shot = async (name, label) => {
        const path = `${OUT}/${tag}-${name}.png`;
        await page.screenshot({ path });
        shots.push([label, path]);
      };
      const initial = await S(page);

      /* —— 開啟 idle —— */
      await page.evaluate(() => window.__eh.editor.open('idle'));
      await page.waitForTimeout(300);
      check(`[${tag}] isOpen() 為 true、覆蓋層存在`, (await page.evaluate(() => window.__eh.editor.isOpen())) && !!(await page.$('.scel-root')));
      const z = await page.evaluate(() => ({ e: +getComputedStyle(document.querySelector('.scel-root')).zIndex }));
      check(`[${tag}] 覆蓋層 z-index 高於 kiosk(8)、低於後台(9000)`, z.e > 8 && z.e < 9000, `z=${z.e}`);
      const ids = ['time', 'date', 'fpIcon', 'faceIcon'];
      const boxes = await page.$$eval('.scel-box', (b) => b.map((x) => x.dataset.id));
      check(`[${tag}] 常駐畫面 4 個元件各有選取框`, ids.every((i) => boxes.includes(i)), boxes.join(','));

      // 選取框對準元件（已渲染者）
      let aligned = true;
      let alignDetail = '';
      for (const id of ids) {
        const e = await elRect(page, id);
        const b = await boxRect(page, id);
        const rendered = e && e.w > 0;
        if (!rendered) continue;
        const okc = near(e.cx, b.cx, 1.2) && near(e.cy, b.cy, 1.2) && b.w >= e.w - 1.2 && b.h >= e.h - 1.2 && b.w <= Math.max(e.w, 44) + 1.2 && b.h <= Math.max(e.h, 44) + 1.2;
        if (!okc) {
          aligned = false;
          alignDetail += ` ${id}:el=${JSON.stringify(e)} box=${JSON.stringify(b)}`;
        }
      }
      check(`[${tag}] 選取框與元件中心/大小對準（≥44px 觸控下限）`, aligned, alignDetail);
      const fp = await page.$eval('.scel-box[data-id="fpIcon"]', (b) => ({ ghost: b.classList.contains('is-ghost'), rendered: b.dataset.rendered }));
      check(`[${tag}] 未安裝的指紋圖示以幽靈框顯示（點得到）`, fp.ghost && fp.rendered === '0');

      // 工具列：觸控目標 ≥ 44px
      const small = await page.$$eval('.scel-bar button, .scel-bar select, .scel-bar input', (els) =>
        els.filter((e) => e.offsetParent !== null).map((e) => ({ t: e.dataset.act || e.tagName, w: e.getBoundingClientRect().width, h: e.getBoundingClientRect().height })).filter((x) => x.h < 43.5 || x.w < 43.5)
      );
      check(`[${tag}] 工具列按鈕觸控目標 ≥ 44px`, small.length === 0, JSON.stringify(small));

      // 選取 time（點選框中心）
      let tb = await boxRect(page, 'time');
      await page.mouse.click(tb.cx, tb.cy);
      await page.waitForTimeout(80);
      check(`[${tag}] 點選元件 → 加粗選取框 + 4 個角把手`, (await page.$$('.scel-box.is-sel')).length === 1 && (await page.$$('.scel-h')).length === 4 && (await page.$eval('.scel-handles', (e) => !e.hidden)));
      const handlesOk = await page.evaluate(() => {
        const b = document.querySelector('.scel-box.is-sel').getBoundingClientRect();
        return [...document.querySelectorAll('.scel-h')].every((hd) => {
          const r = hd.getBoundingClientRect();
          const cx = r.left + r.width / 2;
          const cy = r.top + r.height / 2;
          return Math.abs(cx - b.left) < 16 + 14 || Math.abs(cx - b.right) < 16 + 14 ? Math.abs(cy - b.top) < 30 || Math.abs(cy - b.bottom) < 30 : false;
        });
      });
      check(`[${tag}] 角把手落在選取框四角`, handlesOk);
      const bar0 = await barRect(page);
      tb = await boxRect(page, 'time');
      check(`[${tag}] 選取 time：工具列不遮住元件（工具列在${bar0.side === 'top' ? '上' : '下'}）`, !inter(bar0, tb), JSON.stringify({ bar0, tb }));
      await shot('idle-selected', `idle 選取 time（工具列 ${bar0.side}）`);

      /* —— 拖曳（關吸附 → 驗證座標精度） —— */
      await page.evaluate(() => localStorage.setItem('x', '1'));
      if ((await page.getAttribute('.scel-bar [data-act="snap"]', 'aria-pressed')) === 'true') await click(page, 'snap');
      let it0 = await item(page, 'idle', 'time');
      tb = await boxRect(page, 'time');
      // 往空間較大的一側拖（直式時 time 幾乎滿寬，不能超過夾制範圍）
      const roomR = w - tb.r;
      const roomL = tb.l;
      const roomB = h - tb.b;
      const roomT = tb.t;
      const dx = (roomR >= roomL ? 1 : -1) * Math.min(60, Math.max(6, 0.6 * Math.max(roomR, roomL)));
      const dy = (roomB >= roomT ? 1 : -1) * Math.min(30, Math.max(6, 0.6 * Math.max(roomB, roomT)));
      await mouseDrag(page, { x: tb.cx, y: tb.cy }, { x: tb.cx + dx, y: tb.cy + dy });
      let it1 = await item(page, 'idle', 'time');
      const ex = it0.x + (dx / w) * 100;
      const ey = it0.y + (dy / h) * 100;
      check(`[${tag}] 滑鼠拖曳：x/y 更新精度（期望 ${ex.toFixed(2)},${ey.toFixed(2)}）`, near(it1.x, ex, 0.02) && near(it1.y, ey, 0.02), `x=${it1.x} y=${it1.y}`);
      const el1 = await elRect(page, 'time');
      const tb1 = await boxRect(page, 'time');
      check(`[${tag}] 拖曳後選取框跟著元件`, near(el1.cx, tb1.cx, 1.5) && near(el1.cy, tb1.cy, 1.5));

      // 夾制：拖到四個角落外，元件仍完整在視窗內
      for (const [name, tx, ty] of [
        ['右下', w - 1, h - 1],
        ['左上', 1, 1],
        ['右上', w - 1, 1],
        ['左下', 1, h - 1]
      ]) {
        const b = await boxRect(page, 'time');
        await mouseDrag(page, { x: b.cx, y: b.cy }, { x: tx, y: ty }, { steps: 12 });
        const e = await elRect(page, 'time');
        const s = await item(page, 'idle', 'time');
        check(`[${tag}] 拖到${name}角落：元件完整留在視窗內（夾制）`, e.l >= -0.5 && e.t >= -0.5 && e.r <= w + 0.5 && e.b <= h + 0.5 && s.x >= 0 && s.x <= 100 && s.y >= 0 && s.y <= 100, JSON.stringify(e));
      }
      await shot('idle-clamped', 'idle 拖到左下角（夾制）');

      // 還原到預設位置，再測吸附
      await click(page, 'reset-item');
      await page.waitForTimeout(100);
      it0 = await item(page, 'idle', 'time');
      check(`[${tag}] 「還原此項」→ time 回預設值`, it0.x === 50 && it0.y === 42.3 && it0.scale === 2.15, JSON.stringify(it0));

      /* —— 吸附 —— */
      await click(page, 'snap');
      check(`[${tag}] 吸附按鈕已開啟`, (await page.getAttribute('.scel-bar [data-act="snap"]', 'aria-pressed')) === 'true');
      // 把 date（x=35）拖向中線，停在差 4px 的位置：應吸到 50 並顯示垂直輔助線
      let db = await boxRect(page, 'date');
      const targetX = w / 2 - 4; // 中心距中線 4px
      await selectViaNav(page, 'date');
      db = await boxRect(page, 'date');
      await mouseDrag(page, { x: db.cx, y: db.cy }, { x: db.cx + (targetX - db.cx), y: db.cy }, { steps: 12, hold: true });
      const guides = await page.$$eval('.scel-guide:not([hidden])', (g) => g.map((e) => ({ v: e.classList.contains('v'), left: e.getBoundingClientRect().left + e.getBoundingClientRect().width / 2, top: e.getBoundingClientRect().top + e.getBoundingClientRect().height / 2 })));
      const midGuide = guides.find((x) => x.v && near(x.left, w / 2, 1.5));
      check(`[${tag}] 拖曳中靠近中線：出現亮色垂直輔助線（x≈視窗中線）`, !!midGuide, JSON.stringify(guides));
      const gcol = await page.$eval('.scel-guide:not([hidden])', (e) => getComputedStyle(e).backgroundColor);
      await shot('idle-snap-guide', 'idle 吸附中（輔助線）');
      await page.mouse.up();
      await page.waitForTimeout(80);
      const dateS = await item(page, 'idle', 'date');
      check(`[${tag}] 吸附：date.x 吸到 50`, near(dateS.x, 50, 0.01), `x=${dateS.x} guide=${gcol}`);
      check(`[${tag}] 放開後輔助線消失`, (await page.$$('.scel-guide:not([hidden])')).length === 0);
      // 關吸附：同一個距離不吸
      await click(page, 'snap');
      db = await boxRect(page, 'date');
      await mouseDrag(page, { x: db.cx, y: db.cy }, { x: db.cx - 30, y: db.cy });
      const dateS2 = await item(page, 'idle', 'date');
      check(`[${tag}] 關閉吸附：不再吸附（x≈${(50 - (30 / w) * 100).toFixed(2)}）`, near(dateS2.x, 50 - (30 / w) * 100, 0.05), `x=${dateS2.x}`);
      await click(page, 'snap'); // 再打開
      await click(page, 'reset-item');

      /* —— 縮放：± 按鈕 / 滑桿 / 角把手 —— */
      await page.mouse.click(...(await boxRect(page, 'time').then((b) => [b.cx, b.cy])));
      await page.waitForTimeout(60);
      it0 = await item(page, 'idle', 'time');
      await click(page, 'scale-plus');
      await click(page, 'scale-plus');
      let s2 = await item(page, 'idle', 'time');
      check(`[${tag}] 「＋」×2：scale +0.10（${it0.scale}→${s2.scale}）`, near(s2.scale, it0.scale + 0.1, 0.001));
      await click(page, 'scale-minus');
      s2 = await item(page, 'idle', 'time');
      check(`[${tag}] 「−」：scale −0.05`, near(s2.scale, it0.scale + 0.05, 0.001));
      // 滑桿到極值
      await page.$eval('.scel-range', (r) => {
        r.value = '6';
        r.dispatchEvent(new Event('input', { bubbles: true }));
        r.dispatchEvent(new Event('change', { bubbles: true }));
      });
      s2 = await item(page, 'idle', 'time');
      check(`[${tag}] 滑桿拉到最大：scale 夾在 6`, near(s2.scale, 6, 0.001), `scale=${s2.scale}`);
      const eBig = await elRect(page, 'time');
      check(`[${tag}] scale=6 時中心被推回、仍在視窗內或置中`, eBig.cx > 0 && eBig.cx < w, JSON.stringify(eBig));
      await page.$eval('.scel-range', (r) => {
        r.value = '0.2';
        r.dispatchEvent(new Event('input', { bubbles: true }));
        r.dispatchEvent(new Event('change', { bubbles: true }));
      });
      s2 = await item(page, 'idle', 'time');
      check(`[${tag}] 滑桿拉到最小：scale 夾在 0.2`, near(s2.scale, 0.2, 0.001), `scale=${s2.scale}`);
      await click(page, 'reset-item');

      // 角把手：拖右下角往外 → 變大；以中心為基準
      await page.waitForTimeout(80);
      const beforeS = (await item(page, 'idle', 'time')).scale;
      tb = await boxRect(page, 'time');
      const hse = await page.$eval('.scel-h[data-handle="se"]', (e) => {
        const r = e.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      });
      await ensureUncovered(page, hse.x, hse.y);
      const hEnd = { x: hse.x + 50, y: hse.y + 30 };
      const d0 = Math.hypot(hse.x - tb.cx, hse.y - tb.cy);
      const d1 = Math.hypot(hEnd.x - tb.cx, hEnd.y - tb.cy);
      await mouseDrag(page, hse, hEnd);
      const afterS = (await item(page, 'idle', 'time')).scale;
      const afterC = await elRect(page, 'time');
      check(`[${tag}] 拖曳角把手放大：scale ≈ 起始×${(d1 / Math.max(6, d0)).toFixed(2)}（${beforeS}→${afterS}）`, near(afterS / beforeS, d1 / Math.max(6, d0), 0.08), `ratio=${(afterS / beforeS).toFixed(3)}`);
      check(`[${tag}] 縮放以元件中心為基準（中心位移 < 3px）`, near(afterC.cx, tb.cx, 3) && near(afterC.cy, tb.cy, 3), `Δ=${(afterC.cx - tb.cx).toFixed(1)},${(afterC.cy - tb.cy).toFixed(1)}`);
      await shot('idle-handle-scaled', 'idle 角把手放大 time');
      await click(page, 'reset-item');

      /* —— 觸控拖曳 + pinch（CDP） —— */
      await page.waitForTimeout(80);
      tb = await boxRect(page, 'time');
      it0 = await item(page, 'idle', 'time');
      await touchDrag(cdp, page, { x: tb.cx, y: tb.cy }, { x: tb.cx - 40, y: tb.cy - 20 });
      it1 = await item(page, 'idle', 'time');
      check(`[${tag}] 觸控拖曳確實移動了元件（吸附開啟時可能被吸附修正）`, Math.abs(it1.x - it0.x) > 1 || Math.abs(it1.y - it0.y) > 1, `x=${it1.x} y=${it1.y}`);

      // pinch：兩指以元件中心為對稱，指距 80 → 160
      await click(page, 'reset-item');
      await page.waitForTimeout(80);
      tb = await boxRect(page, 'time');
      it0 = await item(page, 'idle', 'time');
      const c = { x: tb.cx, y: tb.cy };
      await touch(cdp, 'touchStart', [
        { x: c.x - 20, y: c.y },
        { x: c.x + 20, y: c.y }
      ]);
      for (let i = 1; i <= 8; i++) {
        const half = 20 + (i * 60) / 8; // 20 → 80（指距 40 → 160）
        await touch(cdp, 'touchMove', [
          { x: c.x - half, y: c.y },
          { x: c.x + half, y: c.y }
        ]);
        await sleep(16);
      }
      await page.waitForTimeout(80);
      await touch(cdp, 'touchEnd', []);
      await page.waitForTimeout(100);
      it1 = await item(page, 'idle', 'time');
      check(`[${tag}] 雙指捏合放大：scale ≈ 起始×4（${it0.scale}→${it1.scale}，夾 6）`, near(it1.scale, Math.min(6, it0.scale * 4), 0.15), `scale=${it1.scale}`);
      await shot('idle-pinched', 'idle 雙指捏合後');
      // 縮小
      await click(page, 'reset-item');
      await page.waitForTimeout(80);
      tb = await boxRect(page, 'time');
      await touch(cdp, 'touchStart', [
        { x: tb.cx - 80, y: tb.cy },
        { x: tb.cx + 80, y: tb.cy }
      ]);
      for (let i = 1; i <= 8; i++) {
        const half = 80 - (i * 40) / 8; // 80 → 40（指距減半）
        await touch(cdp, 'touchMove', [
          { x: tb.cx - half, y: tb.cy },
          { x: tb.cx + half, y: tb.cy }
        ]);
        await sleep(16);
      }
      await touch(cdp, 'touchEnd', []);
      await page.waitForTimeout(100);
      it1 = await item(page, 'idle', 'time');
      check(`[${tag}] 雙指捏合縮小：scale ≈ 起始×0.5`, near(it1.scale, 2.15 * 0.5, 0.08), `scale=${it1.scale}`);
      await click(page, 'reset-item');

      /* —— 復原 / 重做 —— */
      await page.waitForTimeout(80);
      const base = await item(page, 'idle', 'time');
      tb = await boxRect(page, 'time');
      await click(page, 'snap'); // 關吸附，位置才精準
      await mouseDrag(page, { x: tb.cx, y: tb.cy }, { x: tb.cx + 50, y: tb.cy + 20 });
      const g1 = await item(page, 'idle', 'time');
      await click(page, 'scale-plus');
      const g2 = await item(page, 'idle', 'time');
      await click(page, 'undo');
      let u = await item(page, 'idle', 'time');
      check(`[${tag}] 上一步：撤銷縮放（scale 回 ${g1.scale}）`, near(u.scale, g1.scale, 0.001) && near(u.x, g1.x, 0.01), JSON.stringify(u));
      await click(page, 'undo');
      u = await item(page, 'idle', 'time');
      check(`[${tag}] 上一步：整段拖曳算一步（回到起點）`, near(u.x, base.x, 0.01) && near(u.y, base.y, 0.01), JSON.stringify(u));
      await click(page, 'redo');
      u = await item(page, 'idle', 'time');
      check(`[${tag}] 下一步：重做拖曳`, near(u.x, g1.x, 0.01) && near(u.y, g1.y, 0.01), JSON.stringify(u));
      await click(page, 'redo');
      u = await item(page, 'idle', 'time');
      check(`[${tag}] 下一步：重做縮放`, near(u.scale, g2.scale, 0.001));
      check(`[${tag}] 重做到底後「下一步」停用`, await page.$eval('.scel-bar [data-act="redo"]', (b) => b.disabled));
      // 至少 30 步
      await click(page, 'reset-item');
      const s0 = (await item(page, 'idle', 'time')).scale;
      for (let i = 0; i < 34; i++) await click(page, 'scale-plus');
      for (let i = 0; i < 30; i++) await click(page, 'undo');
      u = await item(page, 'idle', 'time');
      check(`[${tag}] 復原堆疊 ≥ 30 步（34 次＋後復原 30 次 → scale=${(s0 + 0.2).toFixed(2)}）`, near(u.scale, s0 + 0.2, 0.002), `scale=${u.scale}`);
      await click(page, 'snap'); // 打開
      await click(page, 'reset-item');

      /* —— 顯示 / 隱藏 + 幽靈框 —— */
      await click(page, 'visible');
      let vis = (await item(page, 'idle', 'time')).visible;
      check(`[${tag}] 「顯示」切換 → time 隱藏`, vis === false);
      const ghost = await page.$eval('.scel-box[data-id="time"]', (b) => ({ g: b.classList.contains('is-ghost'), w: b.getBoundingClientRect().width }));
      check(`[${tag}] 隱藏的元件以幽靈框顯示在原座標（寬 ${ghost.w.toFixed(0)}px）`, ghost.g && ghost.w > 40);
      await shot('idle-ghost', 'idle time 隱藏（幽靈框）');
      const gb = await boxRect(page, 'time');
      const geBefore = await elRect(page, 'time');
      check(`[${tag}] 隱藏的 time 幽靈框中心 ≈ 設定座標`, near((gb.cx / w) * 100, 50, 1.2) && near((gb.cy / h) * 100, 42.3, 1.5), `${((gb.cx / w) * 100).toFixed(1)},${((gb.cy / h) * 100).toFixed(1)}`);
      await page.mouse.click(gb.cx, gb.cy);
      await page.waitForTimeout(100);
      vis = (await item(page, 'idle', 'time')).visible;
      check(`[${tag}] 點幽靈框 → 切成顯示`, vis === true);
      void geBefore;

      /* —— 長按時間手勢不干擾 / 時鐘照常走動 —— */
      tb = await boxRect(page, 'time');
      const sec0 = await page.$eval('.sc-it-time .sc-t-sec', (e) => e.textContent);
      await page.mouse.move(tb.cx, tb.cy);
      await page.mouse.down();
      await page.waitForTimeout(3400);
      await page.mouse.up();
      const adm = await page.evaluate(() => window.__eh.adminCount);
      const sec1 = await page.$eval('.sc-it-time .sc-t-sec', (e) => e.textContent);
      check(`[${tag}] 編輯中長按時間 3.4 秒：不觸發後台手勢`, adm === 0, `adminCount=${adm}`);
      check(`[${tag}] 編輯期間時間照常走動（秒 ${sec0}→${sec1}）`, sec0 !== sec1);
      check(`[${tag}] onActivity 有被呼叫（供主程式喚醒/防調暗）`, (await page.evaluate(() => window.__eh.activity)) > 0);

      /* —— 逐一選取每個元件：工具列不遮住 —— */
      let covered = [];
      for (const id of ids) {
        await page.click('.scel-bar [data-act="next"]');
        await page.waitForTimeout(60);
        const sid = await page.$eval('.scel-box.is-sel', (b) => b.dataset.id);
        const b = await boxRect(page, sid);
        const br = await barRect(page);
        if (inter(br, b)) covered.push(`${sid}(bar ${br.side})`);
      }
      check(`[${tag}] 依序選取每個元件：工具列都不遮住選取框`, covered.length === 0, covered.join(' '));

      /* —— 收合工具列 —— */
      const hExpanded = (await barRect(page)).h;
      await click(page, 'collapse');
      const hCollapsed = (await barRect(page)).h;
      check(`[${tag}] 工具列可收合成單列（${hExpanded.toFixed(0)}px → ${hCollapsed.toFixed(0)}px）`, w >= 600 ? hCollapsed <= 62 : hCollapsed < hExpanded - 10);
      await shot('idle-collapsed', 'idle 工具列收合');
      await click(page, 'collapse');

      /* —— 取消：還原到開啟時 —— */
      await page.$eval('.scel-range', (r) => {
        r.value = '3';
        r.dispatchEvent(new Event('input', { bubbles: true }));
        r.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await page.waitForTimeout(80);
      await click(page, 'cancel');
      check(`[${tag}] 取消（有變更）需二次確認：第一次按仍開著`, await page.evaluate(() => window.__eh.editor.isOpen()));
      await shot('idle-cancel-armed', 'idle 取消 → 二次確認');
      await click(page, 'cancel');
      await page.waitForTimeout(150);
      const afterCancel = await S(page);
      check(`[${tag}] 取消：版面完全還原到開啟當下`, JSON.stringify(afterCancel.idle) === JSON.stringify(initial.idle) && JSON.stringify(afterCancel.confirm) === JSON.stringify(initial.confirm));
      check(`[${tag}] 取消後編輯器關閉、onClosed('cancel')`, !(await page.evaluate(() => window.__eh.editor.isOpen())) && (await page.evaluate(() => window.__eh.closed)).at(-1) === 'cancel' && !(await page.$('.scel-root')));

      /* —— 完成 + 持久化 —— */
      await page.evaluate(() => window.__eh.editor.open('idle'));
      await page.waitForTimeout(200);
      await selectViaNav(page, 'faceIcon');
      db = await boxRect(page, 'faceIcon');
      await click(page, 'snap');
      await mouseDrag(page, { x: db.cx, y: db.cy }, { x: db.cx - 70, y: db.cy + 40 });
      const moved = await item(page, 'idle', 'faceIcon');
      await page.evaluate(() => window.__eh.editor.close());
      check(`[${tag}] close() 等同完成、onClosed('done')`, (await page.evaluate(() => window.__eh.closed)).at(-1) === 'done' && !(await page.$('.scel-root')));
      const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('faceclock.settings.v1')).idle.faceIcon);
      check(`[${tag}] 完成後立即寫入 localStorage`, near(stored.x, moved.x, 0.001) && near(stored.y, moved.y, 0.001), JSON.stringify(stored));
      await page.reload();
      await page.waitForFunction(() => !!window.__eh);
      await page.waitForTimeout(300);
      const persisted = await item(page, 'idle', 'faceIcon');
      check(`[${tag}] 重新載入後位置仍在`, near(persisted.x, moved.x, 0.001) && near(persisted.y, moved.y, 0.001), `x=${persisted.x} y=${persisted.y}`);
      const fe = await elRect(page, 'faceIcon');
      check(`[${tag}] 重新載入後 kiosk 畫面套用新位置`, near(((fe.cx) / w) * 100, persisted.x, 0.5) && near((fe.cy / h) * 100, persisted.y, 0.8));

      /* —— 確認畫面範圍 —— */
      await page.evaluate(() => window.__eh.editor.open('confirm'));
      await page.waitForTimeout(500);
      check(`[${tag}] 確認範圍：範例確認畫面已顯示`, await page.evaluate(() => window.__eh.kiosk.isConfirmVisible()));
      const cids = ['confirmTitle', 'confirmName', 'confirmBadge', 'confirmTime', 'confirmDate'];
      const cboxes = await page.$$eval('.scel-box', (b) => b.map((x) => x.dataset.id));
      check(`[${tag}] 確認範圍：5 個元件各有選取框`, cids.every((i) => cboxes.includes(i)), cboxes.join(','));
      const tg = await page.$eval('.scel-box[data-id="confirmTitle"]', (b) => b.classList.contains('is-ghost'));
      check(`[${tag}] 預設隱藏的「完成提示」顯示為幽靈框`, tg);
      await page.waitForTimeout(2500);
      check(`[${tag}] 確認範圍：2.5 秒後範例畫面仍常駐`, await page.evaluate(() => window.__eh.kiosk.isConfirmVisible()));
      // 選取名字
      await selectViaNav(page, 'confirmName');
      let nb = await boxRect(page, 'confirmName');
      const nbar = await barRect(page);
      nb = await boxRect(page, 'confirmName');
      await shot('confirm-name-selected', 'confirm 選取名字');
      let nbar2 = nbar;
      let collapsedNote = '';
      if (inter(nbar, nb)) {
        await click(page, 'collapse');
        await page.waitForTimeout(80);
        nbar2 = await barRect(page);
        collapsedNote = '（展開時遮到，收合後）';
        await shot('confirm-name-collapsed', 'confirm 選取名字（工具列收合）');
      }
      check(`[${tag}] 確認範圍：選取名字時工具列不遮擋${collapsedNote}（工具列在${nbar2.side === 'top' ? '上' : '下'}，高 ${nbar2.h.toFixed(0)}px）`, !inter(nbar2, nb), JSON.stringify({ nbar2, nb }));
      await setCollapsed(page, false);
      // variant 切換
      const variants = [['in', '上班'], ['out', '下班'], ['cooldown', '冷卻'], ['unknown', '未登錄']];
      for (const [v, label] of variants) {
        await click(page, `variant-${v}`);
        await page.waitForTimeout(150);
        const st = await page.evaluate(() => ({ v: document.querySelector('.sc-confirm').dataset.variant, vis: window.__eh.kiosk.isConfirmVisible(), badge: document.querySelector('.sc-pill').textContent }));
        check(`[${tag}] variant → ${label}：確認畫面切換且常駐`, st.v === v && st.vis, JSON.stringify(st));
        if (v === 'cooldown') await shot('confirm-cooldown', 'confirm 冷卻範例');
        if (v === 'unknown') await shot('confirm-unknown', 'confirm 未登錄範例');
      }
      await click(page, 'variant-in');
      // 名字範例
      const names = ['王阿明', '王小明明', 'Alexander', 'Samantha 示範', 'Maximilian Alexander'];
      for (let i = 0; i < names.length; i++) {
        await page.selectOption('.scel-bar select', String(i));
        await page.waitForTimeout(150);
        const t = await page.$eval('.sc-name-text', (e) => e.textContent);
        const ne = await elRect(page, 'confirmName');
        check(`[${tag}] 名字範例「${names[i]}」顯示且在視窗內`, t === names[i] && ne.l >= -0.5 && ne.r <= w + 0.5, `t=${t}`);
        if (i === 4) await shot('confirm-long-name', 'confirm 長名字範例');
      }
      await page.selectOption('.scel-bar select', '0');
      // 在確認範圍拖曳名字
      await click(page, 'snap');
      const idleBefore = JSON.stringify((await S(page)).idle);
      const cn0 = await item(page, 'confirm', 'confirmName');
      nb = await boxRect(page, 'confirmName');
      await ensureUncovered(page, nb.cx, nb.cy);
      await mouseDrag(page, { x: nb.cx, y: nb.cy }, { x: nb.cx - 40, y: nb.cy - 25 });
      await setCollapsed(page, false);
      const cn1 = await item(page, 'confirm', 'confirmName');
      check(`[${tag}] 確認範圍：拖曳名字，座標寫入 confirm.confirmName`, cn1.x < cn0.x - 1 && cn1.y < cn0.y - 1, `${cn0.x},${cn0.y} → ${cn1.x},${cn1.y}`);
      const idleUnchanged = JSON.stringify((await S(page)).idle) === idleBefore;
      check(`[${tag}] 確認範圍的編輯不影響 idle 版面`, idleUnchanged);
      // 點幽靈框 → 顯示完成提示
      await click(page, 'snap');
      await selectViaNav(page, 'confirmTitle');
      const tgb = await boxRect(page, 'confirmTitle');
      await ensureUncovered(page, tgb.cx, tgb.cy);
      await page.mouse.click(tgb.cx, tgb.cy);
      await page.waitForTimeout(150);
      await setCollapsed(page, false);
      check(`[${tag}] 確認範圍：點幽靈框「完成提示」→ 顯示`, (await item(page, 'confirm', 'confirmTitle')).visible === true);
      await shot('confirm-title-shown', 'confirm 完成提示顯示後');
      await click(page, 'undo');
      check(`[${tag}] 確認範圍：復原顯示 → 完成提示再度隱藏`, (await item(page, 'confirm', 'confirmTitle')).visible === false);
      // 若範例畫面被其他原因關閉 → 自動重開
      await page.evaluate(() => window.__eh.kiosk.hideConfirm());
      await page.waitForTimeout(900);
      check(`[${tag}] 範例畫面被關閉後自動重開`, await page.evaluate(() => window.__eh.kiosk.isConfirmVisible()));
      // 範圍切換
      await click(page, 'scope-idle');
      await page.waitForTimeout(500);
      check(`[${tag}] 工具列切到「常駐畫面」→ 範例確認畫面收起、框改為 idle 元件`, !(await page.evaluate(() => window.__eh.kiosk.isConfirmVisible())) && (await page.$$('.scel-box[data-id="time"]')).length === 1 && (await page.$$('.scel-box[data-id="confirmName"]')).length === 0);
      await click(page, 'scope-confirm');
      await page.waitForTimeout(500);
      check(`[${tag}] 切回「確認畫面」→ 範例畫面重新顯示`, await page.evaluate(() => window.__eh.kiosk.isConfirmVisible()));
      // 「還原全部」二次確認
      await click(page, 'reset-all');
      check(`[${tag}] 「全部還原」第一次按：尚未還原（二次確認）`, (await item(page, 'confirm', 'confirmName')).x !== 70.3);
      await shot('confirm-reset-armed', 'confirm 全部還原 → 二次確認');
      const armedText = await page.$eval('.scel-bar [data-act="reset-all"]', (b) => b.textContent);
      await click(page, 'reset-all');
      await page.waitForTimeout(150);
      const allReset = await S(page);
      check(`[${tag}] 「全部還原」第二次按：兩個畫面都回預設（提示文字「${armedText}」）`, allReset.confirm.confirmName.x === 70.3 && allReset.idle.faceIcon.x === 93.1 && allReset.idle.time.y === 42.3, JSON.stringify(allReset.confirm.confirmName));
      await page.evaluate(() => window.__eh.editor.close());
      await page.waitForTimeout(500);
      check(`[${tag}] 結束編輯：範例確認畫面已關閉`, !(await page.evaluate(() => window.__eh.kiosk.isConfirmVisible())));

      check(`[${tag}] 無 console / page 錯誤`, errors.length === 0, errors.join(' | '));
      await ctx.close();
      await makeSheet(browser, `${OUT}/sheet-${tag}.png`, `版面編輯器 — ${tag}`, shots, 3, w > h ? 560 : 300);
    }
  }
}

/* ═══════════════════════ 後台「版面編輯」分頁 ═══════════════════════ */
async function adminTab(browser) {
  console.log('\n■ 後台「版面編輯」分頁');
  const { ctx, page, errors } = await openPage(browser, { w: 915, h: 412, theme: 'light' });
  const out = await page.evaluate(async () => {
    const calls = [];
    await import('/src/ui/admin/admin.css'); // 對話框樣式（正式版由 admin-shell 載入）
    const mod = await import('/src/ui/admin/tabs/layout-editor.ts');
    const tab = mod.layoutEditorTab;
    const settings = window.__eh.settings;
    const ctx = {
      settings,
      admin: { close: () => calls.push('admin.close'), open: () => {}, isOpen: () => true, peek: () => {} },
      layoutEditor: { open: (sc) => calls.push('editor.open:' + sc), close: () => {}, isOpen: () => false }
    };
    const host = document.createElement('div');
    host.id = 'tabhost';
    host.style.cssText = 'position:fixed;inset:0;z-index:9000;background:#fff;overflow:auto;padding:14px';
    document.body.appendChild(host);
    const unmount = tab.mount(host, ctx);
    window.__tab = { calls, host, unmount, settings };
    return { id: tab.id, title: tab.title, hasUnmount: typeof unmount === 'function' };
  });
  check('分頁 id=layout、標題「版面編輯」、mount 回傳卸載函式', out.id === 'layout' && out.title === '版面編輯' && out.hasUnmount, JSON.stringify(out));
  await page.click('[data-testid="edit-idle"]');
  await page.click('[data-testid="edit-confirm"]');
  const calls = await page.evaluate(() => window.__tab.calls);
  check('兩顆大按鈕：先 admin.close() 再 layoutEditor.open(scope)', JSON.stringify(calls) === JSON.stringify(['admin.close', 'editor.open:idle', 'admin.close', 'editor.open:confirm']), JSON.stringify(calls));
  await page.screenshot({ path: `${OUT}/admin-tab.png` });
  // 還原全部預設版面（對話框確認）
  await page.evaluate(() => window.__eh.settings.set({ idle: { time: { x: 11 } }, confirm: { confirmName: { scale: 4 } } }));
  await page.click('[data-testid="layout-reset-all"]');
  await page.waitForSelector('.sc-modal');
  check('還原全部預設：先跳確認對話框、尚未還原', (await page.evaluate(() => window.__eh.settings.get().idle.time.x)) === 11);
  await page.click('.sc-modal-actions .sc-btn-danger');
  await page.waitForTimeout(150);
  const after = await page.evaluate(() => ({ x: window.__eh.settings.get().idle.time.x, s: window.__eh.settings.get().confirm.confirmName.scale }));
  check('還原全部預設：確認後兩個畫面回到預設', after.x === 50 && after.s === 2.5, JSON.stringify(after));
  await page.evaluate(() => window.__tab.unmount());
  check('卸載後分頁內容移除', (await page.evaluate(() => document.querySelector('#tabhost').children.length)) === 0);
  check('分頁測試無 console / page 錯誤', errors.length === 0, errors.join(' | '));
  await ctx.close();
}

/* ═══════════════════════ 主程式 ═══════════════════════ */
if (!ONLY) rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });
let browser;
try {
  await ensureServer();
  browser = await launchBrowser();
  await matrix(browser);
  if (!ONLY || ONLY === 'admin') await adminTab(browser);
} catch (e) {
  console.error('測試執行錯誤：', e);
  check('測試腳本本身無例外', false, String(e));
} finally {
  await browser?.close().catch(() => {});
  killServer();
  writeFileSync(`${OUT}/results.json`, JSON.stringify({ failed, total: results.length, results }, null, 2));
  console.log(`\n結果：${results.length - failed}/${results.length} 通過，${failed} 失敗  →  ${OUT}/results.json`);
}
process.exit(failed ? 1 : 0);
