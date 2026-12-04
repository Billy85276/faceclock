// Kiosk UI 視覺 + 行為驗證
//   node tests/e2e/kiosk-visual.mjs
// 會自動在 5191 埠啟動 vite（若尚未在跑），結束時關閉自己啟動的進程。
// 輸出：tests/e2e/out/B/*.png（單張與 sheet-*.png 拼圖）、results.json
import { launchBrowser, newKioskContext } from '../helpers/browser.mjs';
import { mkdirSync, writeFileSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { spawn, execSync } from 'node:child_process';
import https from 'node:https';

const PORT = Number(process.env.SC_PORT || 5191);
const BASE = `https://localhost:${PORT}`;
const OUT = 'tests/e2e/out/B';
const VIEWPORTS = [
  ['20x9', 915, 412],
  ['19.5x9', 844, 390],
  ['18x9', 780, 360],
  ['16x9', 667, 375]
];
const THEMES = ['light', 'dark'];
const NAMES = ['王阿明', '王小明明', 'Alexander', 'Samantha 示範', 'Maximilian Alexander'];
const FIXED = new Date('2026-12-03T09:41:07+08:00');
const FIXED_TS = FIXED.getTime();
const ONLY = process.env.B_ONLY; // 例如 B_ONLY=behavior 只跑行為測試

const results = [];
let failed = 0;
function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok, detail });
  if (!ok) failed++;
  console.log(`${ok ? '  ✓' : '  ✗ FAIL'} ${name}${detail ? '  — ' + detail : ''}`);
}

/* ───────────── 伺服器 ───────────── */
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
  server = spawn('npx', ['vite', '--config', 'vite.config.ts'], {
    shell: true,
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

/* ───────────── 共用 ───────────── */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function openStage(browser, { w, h, theme = 'light', query = '', dsf = 1, fixedTime = true, initScript } = {}) {
  const ctx = await newKioskContext(browser, { viewport: { width: w, height: h }, deviceScaleFactor: dsf });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => {
    if (m.type() === 'error' && !/404/.test(m.text())) errors.push(m.text());
  });
  if (initScript) await page.addInitScript(initScript);
  await page.goto(`${BASE}/dev/kiosk-sandbox.html?stage=1${query}`);
  await page.waitForFunction(() => !!window.__sb);
  if (fixedTime) await page.clock.setFixedTime(FIXED);
  await page.evaluate((t) => window.__sb.setTheme(t), theme);
  await page.waitForTimeout(350);
  return { ctx, page, errors };
}

/** 回報目前畫面（idle 或 confirm）所有可見元件是否都在視窗內 */
async function layoutReport(page, layer) {
  return page.evaluate((layer) => {
    const W = innerWidth;
    const H = innerHeight;
    const out = { W, H, bad: [], items: {} };
    const root = document.querySelector(layer === 'confirm' ? '.sc-confirm' : '.sc-idle');
    const els = [...root.querySelectorAll('.sc-it, .sc-pill, .sc-cd, .sc-ico-badge, .sc-name-text')];
    for (const el of els) {
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || el.closest('[hidden]')) continue;
      const r = el.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) continue;
      const key = el.className.split(' ').filter((c) => c.startsWith('sc-') && c !== 'sc-it' && c !== 'sc-num')[0] + (el.dataset.kind ? ':' + el.dataset.kind : '');
      out.items[key] = { l: +r.left.toFixed(1), t: +r.top.toFixed(1), r: +r.right.toFixed(1), b: +r.bottom.toFixed(1) };
      if (r.left < -0.5 || r.top < -0.5 || r.right > W + 0.5 || r.bottom > H + 0.5) out.bad.push(key);
    }
    return out;
  }, layer);
}

function intersects(a, b, pad = 0) {
  return a.l < b.r - pad && a.r > b.l + pad && a.t < b.b - pad && a.b > b.t + pad;
}

/* ───────────── 像素分析：光暈是否平滑（無生硬切割） ───────────── */
async function pixelProfile(analysisPage, png, spec) {
  return analysisPage.evaluate(
    async ({ b64, spec }) => {
      const img = new Image();
      img.src = 'data:image/png;base64,' + b64;
      await img.decode();
      const c = document.createElement('canvas');
      c.width = img.width;
      c.height = img.height;
      const g = c.getContext('2d');
      g.drawImage(img, 0, 0);
      const px = (x, y) => g.getImageData(x, y, 1, 1).data;
      const lum = (p) => (p[0] + p[1] + p[2]) / 3;
      const vals = [];
      const { x0, y0, dx, dy, n } = spec;
      for (let i = 0; i < n; i++) vals.push(lum(px(Math.round(x0 + dx * i), Math.round(y0 + dy * i))));
      let maxStep = 0;
      for (let i = 1; i < vals.length; i++) maxStep = Math.max(maxStep, Math.abs(vals[i] - vals[i - 1]));
      return { maxStep: +maxStep.toFixed(2), first: +vals[0].toFixed(1), last: +vals[vals.length - 1].toFixed(1), w: img.width, h: img.height };
    },
    { b64: png.toString('base64'), spec }
  );
}

/* ───────────── 拼圖（contact sheet） ───────────── */
async function makeSheet(browser, file, title, entries, cols = 3, cellW = 600) {
  const ctx = await browser.newContext({ viewport: { width: cols * (cellW + 12) + 12, height: 800 } });
  const p = await ctx.newPage();
  const cells = entries
    .map(([label, path]) => {
      const b64 = readFileSync(path).toString('base64');
      return `<figure><img src="data:image/png;base64,${b64}"><figcaption>${label}</figcaption></figure>`;
    })
    .join('');
  await p.setContent(
    `<style>body{margin:0;padding:12px;background:#777;font:12px/1.3 system-ui,sans-serif;color:#fff}
     h1{font-size:14px;margin:0 0 8px}.g{display:grid;grid-template-columns:repeat(${cols},${cellW}px);gap:12px}
     figure{margin:0}img{width:${cellW}px;display:block;border:1px solid #333}figcaption{padding:2px 0}</style>
     <h1>${title}</h1><div class="g">${cells}</div>`
  );
  await p.screenshot({ path: file, fullPage: true });
  await ctx.close();
}

/* ═══════════════════════ 視覺矩陣 ═══════════════════════ */
async function visualMatrix(browser, analysis) {
  console.log('\n■ 視覺矩陣（4 視窗 × 2 主題）');
  for (const [vpName, w, h] of VIEWPORTS) {
    for (const theme of THEMES) {
      const tag = `${vpName}-${theme}`;
      const shots = [];
      const shot = async (page, name, label, opt = {}) => {
        const path = `${OUT}/${tag}-${name}.png`;
        await page.screenshot({ path, ...opt });
        shots.push([label, path]);
        return path;
      };

      // —— 常駐畫面 & 4 種確認畫面 & 5 種名字 ——
      const { ctx, page, errors } = await openStage(browser, { w, h, theme });
      const idleRep = await layoutReport(page, 'idle');
      check(`[${tag}] 常駐畫面所有元件在視窗內`, idleRep.bad.length === 0, idleRep.bad.join(','));
      const fpHidden = await page.evaluate(() => getComputedStyle(document.querySelector('.sc-it-icon[data-kind="finger"]')).display === 'none');
      check(`[${tag}] 指紋圖示預設隱藏（未帶 ?showFp=1）`, fpHidden);
      await shot(page, 'idle', `常駐 ${tag} ${w}x${h}`);

      for (const v of ['in', 'out', 'cooldown', 'unknown']) {
        await page.evaluate(([v, ts]) => window.__sb.show(v, '王阿明', { ts, durationMs: 60000, remainingMs: 28000 }), [v, FIXED_TS]);
        await page.waitForTimeout(450);
        const rep = await layoutReport(page, 'confirm');
        check(`[${tag}] 確認畫面 ${v}：元件皆在視窗內`, rep.bad.length === 0, rep.bad.join(','));
        const nm = rep.items['sc-name-text'];
        if (v !== 'unknown') {
          for (const other of ['sc-it-badge', 'sc-pill', 'sc-it-ctime', 'sc-it-cdate']) {
            const o = rep.items[other];
            if (nm && o) check(`[${tag}] ${v}：名字不被「${other}」遮擋`, !intersects(nm, o), JSON.stringify({ nm, o }));
          }
        }
        await shot(page, `confirm-${v}`, `${v} ${tag}`);
      }

      // 5 種名字（variant=in）
      for (let i = 0; i < NAMES.length; i++) {
        const name = NAMES[i];
        await page.evaluate(([n, ts]) => window.__sb.show('in', n, { ts, durationMs: 60000 }), [name, FIXED_TS]);
        await page.waitForTimeout(350);
        const rep = await layoutReport(page, 'confirm');
        const nm = rep.items['sc-name-text'];
        const margin = Math.max(8, w * 0.035);
        check(`[${tag}] 名字「${name}」：不超出右邊界（≥${margin.toFixed(0)}px 邊距內）`, nm && nm.r <= w - margin + 1 && nm.l >= 0, JSON.stringify(nm));
        check(`[${tag}] 名字「${name}」：所有元件在視窗內`, rep.bad.length === 0, rep.bad.join(','));
        for (const other of ['sc-it-badge', 'sc-it-ctime', 'sc-it-cdate']) {
          const o = rep.items[other];
          if (nm && o) check(`[${tag}] 名字「${name}」不被 ${other} 遮擋`, !intersects(nm, o));
        }
        const fit = await page.evaluate(() => getComputedStyle(document.querySelector('.sc-it-name')).getPropertyValue('--fit').trim());
        if (i === 0) check(`[${tag}] 3 字名不縮放（--fit=1）`, Number(fit) === 1, `fit=${fit}`);
        if (i >= 2) check(`[${tag}] 長名「${name}」已等比縮小（--fit<1）`, Number(fit) < 1, `fit=${fit}`);
        await shot(page, `name-${i}`, `名字「${name}」 fit=${Number(fit).toFixed(2)} ${tag}`);
      }
      check(`[${tag}] 無 console / page 錯誤`, errors.length === 0, errors.join(' | '));
      await ctx.close();

      // —— 圖示 4 種狀態（含指紋 ?showFp=1） ——
      const ic = await openStage(browser, { w, h, theme, query: '&showFp=1', dsf: 2 });
      // 模組圖示預設在右下角（y=89.6）→ 截右下角區域
      const clip = { x: Math.round(w * 0.72), y: Math.round(h * 0.74), width: Math.round(w * 0.28), height: Math.round(h * 0.26) };
      {
        const pos = await ic.page.evaluate(() => {
          const r = (k) => {
            const e = document.querySelector(`.sc-it-icon[data-kind="${k}"]`).getBoundingClientRect();
            return { cx: (e.left + e.right) / 2, cy: (e.top + e.bottom) / 2, l: e.left, r: e.right, t: e.top, b: e.bottom };
          };
          const box = (sel) => {
            const e = document.querySelector(sel).getBoundingClientRect();
            return { l: e.left, r: e.right, t: e.top, b: e.bottom };
          };
          // 時間元件本身帶有長按用的 padding；比較「文字本體」（時分＋秒）才是視覺上的重疊
          const hmB = box('.sc-it-time .sc-t-hm');
          const secB = box('.sc-it-time .sc-t-sec');
          const time = { l: Math.min(hmB.l, secB.l), r: Math.max(hmB.r, secB.r), t: Math.min(hmB.t, secB.t), b: Math.max(hmB.b, secB.b) };
          return { face: r('face'), finger: r('finger'), time, date: box('.sc-it-date'), W: innerWidth, H: innerHeight };
        });
        check(`[${tag}] 人臉圖示中心在右下角 (93.1%, 89.6%)`, Math.abs(pos.face.cx / w - 0.931) < 0.004 && Math.abs(pos.face.cy / h - 0.896) < 0.004, `${(pos.face.cx / w * 100).toFixed(1)}%, ${(pos.face.cy / h * 100).toFixed(1)}%`);
        check(`[${tag}] 指紋圖示中心在右下角 (82.8%, 89.6%)`, Math.abs(pos.finger.cx / w - 0.828) < 0.004 && Math.abs(pos.finger.cy / h - 0.896) < 0.004, `${(pos.finger.cx / w * 100).toFixed(1)}%, ${(pos.finger.cy / h * 100).toFixed(1)}%`);
        check(`[${tag}] 兩個圖示完整在視窗內、互不重疊、不壓到時間/日期`, [pos.face, pos.finger].every((i) => i.l >= 0 && i.t >= 0 && i.r <= w && i.b <= h) && !intersects(pos.face, pos.finger) && ![pos.face, pos.finger].some((i) => intersects(i, pos.time) || intersects(i, pos.date)), JSON.stringify(pos));
      }
      for (const st of ['standby', 'sensing', 'success', 'error']) {
        await ic.page.evaluate((s) => {
          window.__sb.setState('face', s);
          window.__sb.setState('finger', s === 'standby' ? 'uninstalled' : s);
        }, st);
        await ic.page.waitForTimeout(st === 'success' ? 700 : 450);
        const info = await ic.page.evaluate(() => {
          const q = (k) => {
            const el = document.querySelector(`.sc-it-icon[data-kind="${k}"]`);
            const cs = getComputedStyle(el.querySelector('.sc-ico-plate'));
            const pr = el.getBoundingClientRect();
            const b = el.querySelector('.sc-ico-badge');
            const br = b.getBoundingClientRect();
            return {
              state: el.dataset.state,
              display: getComputedStyle(el).display,
              plateBg: cs.backgroundColor,
              plateShadow: cs.boxShadow,
              color: cs.color,
              pulse: getComputedStyle(el.querySelector('.sc-ico-pulse')).animationName,
              badgeDisplay: getComputedStyle(b).display,
              badgeRect: { x: br.x + br.width / 2, y: br.y + br.height / 2, d: br.width },
              iconRect: { x: pr.x + pr.width / 2, y: pr.y + pr.height / 2, d: pr.width },
              slash: !!el.querySelector('line, [data-slash]')
            };
          };
          return { face: q('face'), finger: q('finger') };
        });
        const f = info.face;
        const rgb = (s) => (s.match(/[\d.]+/g) || []).map(Number);
        const [r, g, b] = rgb(f.color);
        if (st === 'standby') check(`[${tag}] 圖示 standby：淡綠（非灰）`, g > r && g > b && g - Math.max(r, b) > 20, f.color);
        if (st === 'sensing') {
          check(`[${tag}] 圖示 sensing：亮藍`, b > r + 60 && b > g, f.color);
          check(`[${tag}] 圖示 sensing：有脈衝動畫`, f.pulse !== 'none', f.pulse);
        }
        if (st === 'success') {
          check(`[${tag}] 圖示 success：鮮綠`, g > 180 && g > r + 80, f.color);
          check(`[${tag}] 圖示 success：發光（多層陰影）`, (f.plateShadow.match(/rgba?\(/g) || []).length >= 3, f.plateShadow.slice(0, 80));
        }
        if (st === 'error') {
          check(`[${tag}] 圖示 error：紅色系`, r > 180 && g < 130, f.color);
          check(`[${tag}] 圖示 error：右上角有驚嘆號徽章`, f.badgeDisplay !== 'none' && f.badgeRect.x > f.iconRect.x && f.badgeRect.y < f.iconRect.y, JSON.stringify(f.badgeRect));
          const ratio = f.badgeRect.d / f.iconRect.d;
          check(`[${tag}] 圖示 error：徽章大小隨 errorBadgeScale(2.4)≈0.50×圖示（右上角空間足夠，不被壓縮）`, Math.abs(ratio - 0.504) < 0.03, `ratio=${ratio.toFixed(3)}`);
          for (const [k, o] of [['人臉', f], ['指紋', info.finger]]) {
            const b = o.badgeRect;
            check(`[${tag}] 圖示 error：${k}徽章完整在視窗內（含右上延伸）`, b.x - b.d / 2 >= -0.5 && b.y - b.d / 2 >= -0.5 && b.x + b.d / 2 <= w + 0.5 && b.y + b.d / 2 <= h + 0.5, JSON.stringify(b));
          }
          check(`[${tag}] 圖示 error：無斜線元素`, !f.slash);
          check(`[${tag}] 指紋 error（?showFp=1）：同樣紅底＋徽章`, info.finger.display !== 'none' && info.finger.badgeDisplay !== 'none');
        }
        if (st === 'standby') check(`[${tag}] ?showFp=1 時指紋（uninstalled）顯示為紅底驚嘆號`, info.finger.display !== 'none' && info.finger.badgeDisplay !== 'none' && info.finger.state === 'uninstalled');
        await shot(ic.page, `icons-${st}`, `圖示 ${st} ${tag}`, { clip });
      }
      await ic.ctx.close();

      await makeSheet(browser, `${OUT}/sheet-${tag}.png`, `FaceClock Kiosk — ${tag} (${w}x${h})`, shots, 3, 600);
    }
  }
}

/* ═══════════════════════ 其他外觀變化 ═══════════════════════ */
async function lookVariants(browser, analysis) {
  console.log('\n■ 光暈 / 進度條外觀變化與平滑度');
  const w = 915, h = 412;
  const { ctx, page } = await openStage(browser, { w, h, theme: 'light', dsf: 2 });
  const shots = [];
  const take = async (name, label) => {
    const path = `${OUT}/look-${name}.png`;
    const buf = await page.screenshot({ path });
    shots.push([label, path]);
    return buf;
  };
  const show = (v = 'in') => page.evaluate(([v, ts]) => window.__sb.show(v, '王阿明', { ts, durationMs: 120000 }), [v, FIXED_TS]);

  // 1) 預設 edge-aura 平滑度：沿水平線 y=H/2 從左邊緣往內 90px（DSF2）
  await show('in');
  await page.waitForTimeout(500);
  let buf = await take('aura-default', 'edge-aura 預設(55)');
  let prof = await pixelProfile(analysis, buf, { x0: 0, y0: h, dx: 1, dy: 0, n: 240 });
  check('edge-aura(55) 左緣光暈平滑（相鄰像素亮度差 ≤ 6）', prof.maxStep <= 6, JSON.stringify(prof));
  check('edge-aura 邊緣比內部暗/飽和（有光暈）', prof.first < prof.last - 15, JSON.stringify(prof));
  // 上緣
  prof = await pixelProfile(analysis, buf, { x0: w * 0.6 * 2, y0: 0, dx: 0, dy: 1, n: 200 });
  check('edge-aura(55) 上緣光暈平滑', prof.maxStep <= 6, JSON.stringify(prof));

  // 2) 強度 100 / 20
  for (const inten of [100, 20]) {
    await page.evaluate((i) => window.__sb.patch({ confirmBg: { intensity: i } }), inten);
    await page.waitForTimeout(450);
    buf = await take(`aura-${inten}`, `edge-aura 強度 ${inten}`);
    prof = await pixelProfile(analysis, buf, { x0: 0, y0: h, dx: 1, dy: 0, n: 300 });
    check(`edge-aura(${inten}) 左緣平滑（≤ ${inten >= 100 ? 9 : 4}）`, prof.maxStep <= (inten >= 100 ? 9 : 4), JSON.stringify(prof));
  }
  await page.evaluate(() => window.__sb.patch({ confirmBg: { intensity: 55 } }));

  // 3) 進度條發光：預設（glow 12 / softness 65 / opacity 45）→ 沿 x=0.3W 垂直往上取樣
  await show('out');
  await page.waitForTimeout(450);
  const barTop = (h - 6) * 2;
  buf = await take('glow-default', '進度條發光 預設');
  prof = await pixelProfile(analysis, buf, { x0: w * 2 * 0.5, y0: barTop - 3, dx: 0, dy: -1, n: 140 });
  check('進度條發光(預設) 垂直漸層平滑（相鄰像素亮度差 ≤ 6）', prof.maxStep <= 6, JSON.stringify(prof));
  for (const op of [12, 100]) {
    await page.evaluate((o) => window.__sb.patch({ progressBar: { glowOpacity: o } }), op);
    await page.waitForTimeout(300);
    buf = await take(`glow-op${op}`, `進度條發光 opacity ${op}`);
    prof = await pixelProfile(analysis, buf, { x0: w * 2 * 0.5, y0: barTop - 3, dx: 0, dy: -1, n: 160 });
    check(`進度條發光(opacity ${op}) 平滑（≤ ${op >= 100 ? 12 : 3}）`, prof.maxStep <= (op >= 100 ? 12 : 3), JSON.stringify(prof));
  }
  await page.evaluate(() => window.__sb.patch({ progressBar: { glowOpacity: 45 } }));
  // 進度條尾端放大（把動畫停在 60%，檢查尾端羽化沒有生硬邊）
  for (const op of [45, 12]) {
    await page.evaluate((o) => window.__sb.patch({ progressBar: { glowOpacity: o } }), op);
    await show('in');
    await page.waitForTimeout(450);
    await page.evaluate(() => document.getAnimations().forEach((a) => { if (a.effect?.getTiming) { a.pause(); a.currentTime = 72000; } }));
    await page.waitForTimeout(100);
    const zp = `${OUT}/look-glow-tip-op${op}.png`;
    await page.screenshot({ path: zp, clip: { x: 250, y: h - 100, width: 300, height: 100 } });
    shots.push([`進度條尾端放大 glowOpacity=${op}（60%）`, zp]);
    // 尾端水平剖面：沿著進度條上方 6px 處橫切（通過尾端），不應有 > 閾值的斷崖
    const buf2 = await page.screenshot();
    const tipX = Math.round(w * 0.4 * 2);
    const prof2 = await pixelProfile(analysis, buf2, { x0: tipX - 80, y0: (h - 9) * 2, dx: 1, dy: 0, n: 200 });
    check(`進度條尾端(glowOpacity ${op})水平剖面：通過尾端處無生硬斷崖（相鄰像素亮度差 ≤ 12）`, prof2.maxStep <= 12, JSON.stringify(prof2));
  }
  await page.evaluate(() => window.__sb.patch({ progressBar: { glowOpacity: 45 } }));

  // 4) 進度條靠上 / solid / none / 12 小時制
  await page.evaluate(() => window.__sb.patch({ progressBar: { position: 'top' } }));
  await page.waitForTimeout(300);
  await take('bar-top', '進度條靠上');
  const topY = await page.evaluate(() => document.querySelector('.sc-progress').getBoundingClientRect().top);
  check('進度條 position=top → 貼齊上緣', Math.abs(topY) < 0.5, `top=${topY}`);
  await page.evaluate(() => window.__sb.patch({ progressBar: { position: 'bottom' }, confirmBg: { style: 'solid' } }));
  await page.waitForTimeout(450);
  await take('aura-solid', 'confirmBg solid');
  await page.evaluate(() => window.__sb.patch({ confirmBg: { style: 'none' } }));
  await page.waitForTimeout(450);
  await take('aura-none', 'confirmBg none');
  await page.evaluate(() => window.__sb.patch({ confirmBg: { style: 'edge-aura' }, timeConfig: { hour12: true } }));
  await page.waitForTimeout(450);
  await take('hour12-confirm', '12 小時制 確認畫面');
  await page.evaluate(() => window.__sb.kiosk.hideConfirm());
  await page.waitForTimeout(400);
  await take('hour12-idle', '12 小時制 常駐');
  await page.evaluate(() => window.__sb.patch({ timeConfig: { hour12: false } }));
  // 5) 版面可調：改 confirmName 位置/縮放後即時更新
  await page.evaluate(() => window.__sb.patch({ confirm: { confirmName: { x: 60, scale: 3 } } }));
  await show('in');
  await page.waitForTimeout(400);
  const nmx = await page.evaluate(() => { const r = document.querySelector('.sc-it-name').getBoundingClientRect(); return (r.left + r.right) / 2 / innerWidth * 100; });
  check('版面渲染器：設定變更後名字中心 x≈60%', Math.abs(nmx - 60) < 0.8, `x=${nmx.toFixed(2)}`);
  const repC = await layoutReport(page, 'confirm');
  const nmC = repC.items['sc-name-text'];
  check('自訂版面（name x=60%、scale=3，會與左欄重疊）：名字自動縮小避開時間/日期/徽章', nmC && ['sc-it-badge', 'sc-it-ctime', 'sc-it-cdate'].every((k) => !repC.items[k] || !intersects(nmC, repC.items[k])), JSON.stringify(repC.items));
  check('自訂版面：名字不超出右邊界', nmC && nmC.r <= w, JSON.stringify(nmC));
  await take('layout-custom', '自訂版面 name x=60 scale=3（自動避讓左欄）');
  await ctx.close();

  await makeSheet(browser, `${OUT}/sheet-look.png`, '外觀變化（光暈 / 進度條 / 12 小時制 / 自訂版面）', shots, 3, 600);
}

/* ═══════════════════════ 行為測試 ═══════════════════════ */
async function behavior(browser) {
  console.log('\n■ 行為測試');
  const w = 915, h = 412;

  // 計時器追蹤（只看來自 kiosk / power 的計時器是否在 unmount 後清乾淨）
  const trackTimers = () => {
    const active = new Map();
    const oST = window.setTimeout.bind(window), oSI = window.setInterval.bind(window);
    const oCT = window.clearTimeout.bind(window), oCI = window.clearInterval.bind(window);
    const where = () => (new Error().stack || '').split('\n').slice(2, 6).join(' ');
    window.__timers = active;
    window.setTimeout = (fn, ms, ...a) => {
      const st = where();
      const id = oST((...args) => { active.delete(id); return typeof fn === 'function' ? fn(...args) : undefined; }, ms, ...a);
      active.set(id, { type: 'timeout', st });
      return id;
    };
    window.setInterval = (fn, ms, ...a) => {
      const id = oSI(fn, ms, ...a);
      active.set(id, { type: 'interval', st: where() });
      return id;
    };
    window.clearTimeout = (id) => { active.delete(id); return oCT(id); };
    window.clearInterval = (id) => { active.delete(id); return oCI(id); };
  };

  const { ctx, page, errors } = await openStage(browser, { w, h, fixedTime: false, initScript: trackTimers });

  /* 冷卻畫面 DOM 穩定性：5 秒倒數期間只有數字節點變動 */
  console.log(' · 冷卻畫面 DOM 穩定性');
  await page.evaluate(() => window.__sb.show('cooldown', '王阿明', { durationMs: 9000, remainingMs: 6000 }));
  await page.waitForTimeout(700);
  await page.evaluate(() => {
    const root = document.querySelector('.sc-confirm');
    const num = root.querySelector('.sc-cd-num');
    window.__mut = { rec: [], texts: [], num };
    const mo = new MutationObserver((list) => window.__mut.rec.push(...list.map((m) => ({ type: m.type, target: m.target === num || num.contains(m.target) ? 'num' : (m.target.nodeName + '.' + (m.target.className || '')), attr: m.attributeName }))));
    mo.observe(root, { childList: true, subtree: true, characterData: true, attributes: true });
    window.__mut.mo = mo;
    window.__mut.sample = setInterval(() => window.__mut.texts.push(num.textContent), 200);
    window.__mut.nodeIdBefore = [...root.querySelectorAll('*')].length;
    window.__mut.nameRef = root.querySelector('.sc-it-name');
  });
  await page.waitForTimeout(5000);
  const mut = await page.evaluate(() => {
    clearInterval(window.__mut.sample);
    window.__mut.mo.disconnect();
    const root = document.querySelector('.sc-confirm');
    return {
      rec: window.__mut.rec,
      texts: window.__mut.texts,
      same: window.__mut.nameRef === root.querySelector('.sc-it-name'),
      nodesBefore: window.__mut.nodeIdBefore,
      nodesAfter: root.querySelectorAll('*').length
    };
  });
  const other = mut.rec.filter((r) => r.target !== 'num');
  const childListOutside = mut.rec.filter((r) => r.type === 'childList' && r.target !== 'num');
  check('冷卻 5 秒：除倒數數字外沒有任何 DOM 變動（childList/屬性/文字）', other.length === 0, JSON.stringify(other.slice(0, 4)));
  check('冷卻 5 秒：沒有 childList 變動（卡片未重建）', childListOutside.length === 0);
  check('冷卻 5 秒：節點數不變、名字元素為同一個', mut.nodesBefore === mut.nodesAfter && mut.same, `${mut.nodesBefore}→${mut.nodesAfter}`);
  const uniq = [...new Set(mut.texts)];
  const nums = uniq.map(Number);
  check('冷卻倒數數字逐秒遞減（約 5 個不同值）', nums.length >= 4 && nums.every((v, i) => i === 0 || v < nums[i - 1]), uniq.join(','));
  check('冷卻倒數數字使用 tabular-nums', await page.evaluate(() => getComputedStyle(document.querySelector('.sc-cd-num')).fontVariantNumeric.includes('tabular-nums')));
  await page.evaluate(() => window.__sb.kiosk.hideConfirm());
  await page.waitForTimeout(400);

  /* 連續 showConfirm 3 次：不堆疊、不閃爍 */
  console.log(' · 連續 showConfirm 不堆疊 / 不閃爍');
  await page.evaluate(() => {
    window.__ops = [];
    const el = document.querySelector('.sc-confirm');
    window.__nameEl = document.querySelector('.sc-it-name');
    let running = true;
    const loop = () => {
      if (!running) return;
      window.__ops.push([performance.now(), +getComputedStyle(el).opacity, document.querySelectorAll('.sc-confirm').length]);
      requestAnimationFrame(loop);
    };
    window.__stopOps = () => { running = false; };
    loop();
    window.__sb.show('in', '王阿明', { durationMs: 6000 });
    setTimeout(() => window.__sb.show('out', 'Alexander', { durationMs: 6000 }), 400);
    setTimeout(() => window.__sb.show('cooldown', '王小明明', { durationMs: 6000, remainingMs: 20000 }), 800);
  });
  await page.waitForTimeout(1800);
  const ops = await page.evaluate(() => {
    window.__stopOps();
    return {
      series: window.__ops,
      confirmCount: document.querySelectorAll('.sc-confirm').length,
      nameCount: document.querySelectorAll('.sc-it-name').length,
      sameName: window.__nameEl === document.querySelector('.sc-it-name'),
      variant: document.querySelector('.sc-confirm').dataset.variant,
      nameText: document.querySelector('.sc-name-text').textContent,
      visible: window.__sb.kiosk.isConfirmVisible()
    };
  });
  const op = ops.series.map((s) => s[1]);
  let dips = 0;
  for (let i = 1; i < op.length; i++) if (op[i] < op[i - 1] - 0.01) dips++;
  check('連續 showConfirm×3：容器數量恆為 1', ops.confirmCount === 1 && ops.series.every((s) => s[2] === 1), `count=${ops.confirmCount}`);
  check('連續 showConfirm×3：名字節點為同一個（原地更新）', ops.nameCount === 1 && ops.sameName);
  check('連續 showConfirm×3：透明度不曾回落（無閃爍）', dips === 0, `dips=${dips}, min after peak=${Math.min(...op.slice(op.indexOf(Math.max(...op))))}`);
  check('連續 showConfirm×3：最終內容為最後一次（cooldown / 王小明明）', ops.variant === 'cooldown' && ops.nameText === '王小明明' && ops.visible);
  await page.evaluate(() => window.__sb.kiosk.hideConfirm());
  await page.waitForTimeout(400);

  /* 倒數進度條與自動淡出 */
  console.log(' · 進度條倒數（CSS animation）與自動淡出');
  await page.evaluate(() => window.__sb.show('in', '王阿明', { durationMs: 2000 }));
  await page.waitForTimeout(1000);
  const bar = await page.evaluate(() => {
    const f = document.querySelector('.sc-pb-fill');
    const cs = getComputedStyle(f);
    const m = new DOMMatrixReadOnly(cs.transform);
    return { name: cs.animationName, dur: cs.animationDuration, sx: m.a, visible: window.__sb.kiosk.isConfirmVisible() };
  });
  check('進度條由 CSS animation 驅動（scaleX）', /sc-cd-scale/.test(bar.name) && bar.dur === '2s', JSON.stringify(bar));
  check('進度條約 1 秒時 scaleX≈0.5', bar.sx > 0.35 && bar.sx < 0.65, `scaleX=${bar.sx.toFixed(3)}`);
  await page.waitForTimeout(1500);
  const hidden = await page.evaluate(() => ({ vis: window.__sb.kiosk.isConfirmVisible(), op: +getComputedStyle(document.querySelector('.sc-confirm')).opacity }));
  check('期滿自動 hideConfirm 並淡出', !hidden.vis && hidden.op === 0, JSON.stringify(hidden));

  /* 長按時間 3 秒 */
  console.log(' · 長按「時間」觸發 onAdminGesture');
  const center = await page.evaluate(() => { const r = document.querySelector('.sc-it-time').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; });
  await page.evaluate(() => { window.__sb.adminCount = 0; });
  await page.mouse.move(center.x, center.y);
  await page.mouse.down();
  await page.waitForTimeout(500);
  const fb0 = await page.evaluate(() => document.querySelector('.sc-it-time').classList.contains('is-pressing'));
  await page.waitForTimeout(700);
  const fb1 = await page.evaluate(() => document.querySelector('.sc-it-time').classList.contains('is-pressing'));
  await page.waitForTimeout(1200);
  const early = await page.evaluate(() => window.__sb.adminCount);
  await page.waitForTimeout(900);
  const fired = await page.evaluate(() => window.__sb.adminCount);
  await page.mouse.up();
  check('長按 0.5 秒時還沒有回饋；~1.2 秒出現回饋', fb0 === false && fb1 === true, `fb@0.5=${fb0} fb@1.2=${fb1}`);
  check('長按 ~2.4 秒尚未觸發', early === 0, `count=${early}`);
  check('長按滿 3 秒觸發 onAdminGesture（恰好 1 次）', fired === 1, `count=${fired}`);
  const fbAfter = await page.evaluate(() => document.querySelector('.sc-it-time').classList.contains('is-pressing'));
  check('觸發後回饋消失', fbAfter === false);

  await page.mouse.down();
  await page.waitForTimeout(2500);
  await page.mouse.up();
  await page.waitForTimeout(800);
  check('<3 秒放開不觸發', (await page.evaluate(() => window.__sb.adminCount)) === 1);
  const fbReleased = await page.evaluate(() => document.querySelector('.sc-it-time').classList.contains('is-pressing'));
  check('放開後回饋立即取消', fbReleased === false);

  await page.mouse.down();
  await page.waitForTimeout(600);
  await page.mouse.move(center.x + 30, center.y + 5, { steps: 4 });
  await page.waitForTimeout(3000);
  await page.mouse.up();
  check('移動 >12px 取消長按（不觸發）', (await page.evaluate(() => window.__sb.adminCount)) === 1);

  await page.mouse.move(center.x, center.y);
  await page.mouse.down();
  await page.waitForTimeout(400);
  await page.mouse.move(center.x + 6, center.y + 4, { steps: 3 });
  await page.waitForTimeout(3000);
  await page.mouse.up();
  check('輕微抖動（<12px）不取消，仍可觸發', (await page.evaluate(() => window.__sb.adminCount)) === 2);

  // 點別處長按不觸發
  await page.mouse.move(40, 40);
  await page.mouse.down();
  await page.waitForTimeout(3300);
  await page.mouse.up();
  check('長按非「時間」區域不觸發', (await page.evaluate(() => window.__sb.adminCount)) === 2);

  // 設定 longPressMs
  await page.evaluate(() => window.__sb.patch({ admin: { longPressMs: 1500 } }));
  await page.mouse.move(center.x, center.y);
  await page.mouse.down();
  await page.waitForTimeout(1800);
  await page.mouse.up();
  check('Settings.admin.longPressMs=1500 即時生效', (await page.evaluate(() => window.__sb.adminCount)) === 3);
  await page.evaluate(() => window.__sb.patch({ admin: { longPressMs: 3000 } }));

  /* onTouch */
  console.log(' · onTouch / 啟動閘 / 主題');
  const t0 = await page.evaluate(() => window.__sb.touchCount);
  await page.mouse.click(300, 300);
  await page.waitForTimeout(100);
  check('onTouch：任何 pointerdown 都會觸發', (await page.evaluate(() => window.__sb.touchCount)) === t0 + 1);

  /* 啟動閘 */
  await page.evaluate(() => { window.__gate = window.__sb.kiosk.showStartGate({ message: '測試訊息' }).then(() => (window.__gateDone = true)); });
  await page.waitForTimeout(300);
  const gate = await page.evaluate(() => ({ exists: !!document.querySelector('.sc-gate'), btn: document.querySelector('.sc-gate-btn')?.textContent }));
  check('showStartGate：顯示置中「點擊開始」按鈕', gate.exists && gate.btn === '點擊開始', JSON.stringify(gate));
  await page.screenshot({ path: `${OUT}/start-gate.png` });
  await page.click('.sc-gate-btn');
  await page.waitForTimeout(600);
  const gate2 = await page.evaluate(() => ({ done: !!window.__gateDone, exists: !!document.querySelector('.sc-gate') }));
  check('showStartGate：點擊後 promise resolve、覆蓋層移除（全螢幕/方向鎖失敗不拋錯）', gate2.done && !gate2.exists, JSON.stringify(gate2));

  /* 主題 */
  await page.evaluate(() => window.__sb.setTheme('dark'));
  await page.waitForTimeout(100);
  const th = await page.evaluate(() => ({ t: document.documentElement.dataset.theme, meta: document.querySelector('meta[name="theme-color"]').content, cs: getComputedStyle(document.documentElement).colorScheme }));
  check('主題：dataset.theme=dark、theme-color 與 color-scheme 同步', th.t === 'dark' && th.meta === '#0a0c0f' && th.cs.includes('dark'), JSON.stringify(th));
  await page.evaluate(() => window.__sb.setTheme('light'));
  await page.waitForTimeout(100);
  const th2 = await page.evaluate(() => ({ t: document.documentElement.dataset.theme, meta: document.querySelector('meta[name="theme-color"]').content }));
  check('主題：切回 light', th2.t === 'light' && th2.meta === '#f6f7f9', JSON.stringify(th2));

  /* 禁止選取 / 縮放 / 橡皮筋 */
  const css = await page.evaluate(() => {
    const k = getComputedStyle(document.querySelector('.sc-kiosk'));
    const b = getComputedStyle(document.body);
    return { us: k.userSelect, ta: k.touchAction, ob: b.overscrollBehaviorY, tc: k.webkitTouchCallout };
  });
  check('禁止選取 / 縮放 / 橡皮筋捲動（user-select:none、touch-action:none、overscroll-behavior:none）', css.us === 'none' && css.ta === 'none' && css.ob === 'none', JSON.stringify(css));
  const ctxMenu = await page.evaluate(() => { const e = new MouseEvent('contextmenu', { bubbles: true, cancelable: true }); document.querySelector('.sc-it-time').dispatchEvent(e); return e.defaultPrevented; });
  check('長按選單（contextmenu）被擋下', ctxMenu);

  /* 電源 */
  console.log(' · 電源模式（調暗 / 休眠 / 像素微移）');
  const pw = async (m) => {
    await page.evaluate((m) => window.__sb.setMode(m), m);
    await page.waitForTimeout(m === 'dim' || m === 'sleep' ? 1800 : 500);
    return page.evaluate(() => ({
      mode: window.__sb.power.mode,
      dim: +getComputedStyle(document.querySelector('.sc-dim')).opacity,
      sleep: +getComputedStyle(document.querySelector('.sc-sleep')).opacity,
      // 待機時鐘內含（預設隱藏的）秒數與 AM/PM 節點，textContent 會混進去 → 用 innerText（不含 display:none）只取看得到的「時:分」
      clock: document.querySelector('.sc-sleep-clock')?.innerText.trim(),
      clockOp: +getComputedStyle(document.querySelector('.sc-sleep-clock')).opacity,
      pe: getComputedStyle(document.querySelector('.sc-power')).pointerEvents,
      hitPower: !!document.elementFromPoint(innerWidth / 2, innerHeight / 2)?.closest('.sc-power')
    }));
  };
  const dim = await pw('dim');
  check('forceMode(dim)：遮罩不透明度 = 1 − 20% = 0.8', dim.mode === 'dim' && Math.abs(dim.dim - 0.8) < 0.02 && dim.sleep === 0, JSON.stringify(dim));
  await page.screenshot({ path: `${OUT}/power-dim.png` });
  const tt = await page.evaluate(() => window.__sb.touchCount);
  await page.mouse.click(400, 200);
  await page.waitForTimeout(100);
  check('調暗遮罩 pointer-events:none → 觸控穿透且被 onTouch 捕獲', dim.pe === 'none' && !dim.hitPower && (await page.evaluate(() => window.__sb.touchCount)) === tt + 1);
  await page.evaluate(() => window.__sb.patch({ power: { dimBrightnessPct: 10 } }));
  await page.waitForTimeout(1800);
  check('改亮度 10% 即時生效（不透明度 0.9）', Math.abs((await page.evaluate(() => +getComputedStyle(document.querySelector('.sc-dim')).opacity)) - 0.9) < 0.02);
  await page.evaluate(() => window.__sb.patch({ power: { dimBrightnessPct: 20 } }));
  const sl = await pw('sleep');
  check('forceMode(sleep)：近乎全黑且保留很暗的時鐘', sl.mode === 'sleep' && sl.sleep === 1 && sl.clockOp === 1 && /^\d{2}:\d{2}$/.test(sl.clock), JSON.stringify(sl));
  await page.screenshot({ path: `${OUT}/power-sleep-clock.png` });
  await page.evaluate(() => window.__sb.patch({ power: { sleepShowClock: false } }));
  await page.waitForTimeout(400);
  check('sleepShowClock=false → 全黑（時鐘隱藏）', (await page.evaluate(() => +getComputedStyle(document.querySelector('.sc-sleep-clock')).opacity)) === 0);
  await page.screenshot({ path: `${OUT}/power-sleep-black.png` });
  await page.evaluate(() => window.__sb.patch({ power: { sleepShowClock: true } }));
  await page.waitForTimeout(500);
  const ac = await pw('active');
  check('forceMode(active)：遮罩全部消失', ac.mode === 'active' && ac.dim === 0 && ac.sleep === 0, JSON.stringify(ac));
  await page.evaluate(() => window.__sb.setMode(null));

  // 像素微移（把間隔調到 3 秒觀察）
  await page.evaluate(() => window.__sb.patch({ power: { pixelShiftEnabled: true, pixelShiftIntervalMin: 0.05, pixelShiftPx: 3 } }));
  const centerOf = () => page.evaluate(() => { const r = document.querySelector('.sc-it-time').getBoundingClientRect(); const s = getComputedStyle(document.querySelector('.sc-kiosk')); return { x: (r.left + r.right) / 2, y: (r.top + r.bottom) / 2, px: parseFloat(s.getPropertyValue('--px')), py: parseFloat(s.getPropertyValue('--py')) }; });
  const base = await centerOf();
  const seen = new Set();
  let maxAbs = 0;
  let nowPos = null;
  let last = `${base.px},${base.py}`;
  let measureAt = Infinity;
  const t0s = Date.now();
  while (Date.now() - t0s < 20000) {
    await page.waitForTimeout(150);
    const c = await centerOf();
    const key = `${c.px},${c.py}`;
    seen.add(key);
    maxAbs = Math.max(maxAbs, Math.abs(c.px), Math.abs(c.py));
    if (key !== last) {
      last = key;
      if (!nowPos && measureAt === Infinity) measureAt = Date.now() + 1800; // 平移動畫 1.5s 結束後再量
    }
    if (!nowPos && Date.now() >= measureAt) nowPos = c;
  }
  check('像素微移：數次後位移值有變動且皆在 ±9px（3×px）內', seen.size > 2 && maxAbs <= 9 && maxAbs > 0, `seen=${[...seen].join(' | ')}`);
  check('像素微移：時間元件實際位置隨 --px/--py 平移（誤差 ≤ 1.5px）', !!nowPos && Math.abs(nowPos.x - base.x - nowPos.px) <= 1.5 && Math.abs(nowPos.y - base.y - nowPos.py) <= 1.5, JSON.stringify({ nowPos, base }));
  const iconMoved = await page.evaluate(() => { const r = document.querySelector('.sc-it-icon[data-kind="face"]').getBoundingClientRect(); return [r.left, r.top]; });
  await page.evaluate(() => window.__sb.patch({ power: { pixelShiftEnabled: false } }));
  await page.waitForTimeout(1800);
  const afterOff = await page.evaluate(() => { const s = getComputedStyle(document.querySelector('.sc-kiosk')); return [s.getPropertyValue('--px').trim(), s.getPropertyValue('--py').trim()]; });
  check('像素微移關閉 → 位移歸零', afterOff[0] === '0px' && afterOff[1] === '0px', afterOff.join(','));
  const iconStill = await page.evaluate(() => { const r = document.querySelector('.sc-it-icon[data-kind="face"]').getBoundingClientRect(); return [r.left, r.top]; });
  check('像素微移只移動時間/日期，不移動圖示', iconMoved[0] === iconStill[0] && iconMoved[1] === iconStill[1]);

  /* mount 冪等 / unmount 完整清理 */
  console.log(' · mount 冪等 / unmount 清理');
  await page.evaluate(() => { const root = document.getElementById('app'); window.__sb.kiosk.mount(root); });
  check('mount 兩次（同一 root）仍只有一個 .sc-kiosk（冪等）', (await page.evaluate(() => document.querySelectorAll('.sc-kiosk').length)) === 1);
  const leftovers = await page.evaluate(async () => {
    const sb = window.__sb;
    sb.power.stop();
    sb.kiosk.unmount();
    await new Promise((r) => setTimeout(r, 50));
    const S0 = new Set([...window.__timers.keys()]);
    const root = document.getElementById('app');
    sb.kiosk.mount(root);
    sb.power.start();
    sb.show('cooldown', '王阿明', { durationMs: 5000, remainingMs: 4000 });
    sb.kiosk.setPixelShift(3, 3);
    await new Promise((r) => setTimeout(r, 300));
    const mid = [...window.__timers.entries()].filter(([id, v]) => !S0.has(id) && /\/src\/(ui\/kiosk|power)\//.test(v.st)).length;
    sb.power.stop();
    sb.kiosk.unmount();
    await new Promise((r) => setTimeout(r, 80));
    const left = [...window.__timers.entries()].filter(([id, v]) => !S0.has(id) && /\/src\/(ui\/kiosk|power)\//.test(v.st));
    const dom = document.querySelectorAll('.sc-kiosk, .sc-power, .sc-gate').length;
    // 還原給後續使用
    sb.kiosk.mount(root);
    sb.power.start();
    return { mid, left: left.map(([id, v]) => v.type + ' ' + v.st.slice(0, 120)), dom };
  });
  check('unmount + power.stop 後 kiosk/power 計時器全數清除、DOM 移除', leftovers.mid > 0 && leftovers.left.length === 0 && leftovers.dom === 0, JSON.stringify(leftovers));

  check('行為測試期間無 console / page 錯誤', errors.length === 0, errors.join(' | '));
  await ctx.close();

  /* 自動調暗（假時鐘快轉）與跨午夜休眠，整合驗證 */
  console.log(' · 自動調暗/休眠（page.clock 快轉）');
  const ctx3 = await newKioskContext(browser, { viewport: { width: w, height: h } });
  const p3 = await ctx3.newPage();
  await p3.clock.install({ time: new Date('2026-12-03T12:00:00+08:00') });
  await p3.goto(`${BASE}/dev/kiosk-sandbox.html?stage=1`);
  await p3.waitForFunction(() => !!window.__sb);
  await p3.evaluate(() => window.__sb.patch({ power: { dimEnabled: true, idleDimMin: 3, sleepScheduleEnabled: true, sleepStart: '22:00', sleepEnd: '07:00' } }));
  await p3.clock.runFor(2 * 60_000 + 50_000);
  check('page.clock：閒置 2:50 仍 active', (await p3.evaluate(() => window.__sb.power.mode)) === 'active');
  await p3.clock.runFor(15_000);
  check('page.clock：閒置滿 3 分鐘 → dim', (await p3.evaluate(() => window.__sb.power.mode)) === 'dim');
  await p3.mouse.click(300, 200);
  check('page.clock：觸控 → 立即回 active', (await p3.evaluate(() => window.__sb.power.mode)) === 'active');
  await p3.clock.runFor(10 * 3600_000 + 5 * 60_000); // 12:00 → 22:05
  const m22 = await p3.evaluate(() => window.__sb.power.mode);
  check('page.clock：22:05 進入 sleep（排程）', m22 === 'sleep', m22);
  await p3.mouse.click(300, 200);
  check('page.clock：sleep 中觸控 → 暫時喚醒 active', (await p3.evaluate(() => window.__sb.power.mode)) === 'active');
  await p3.clock.runFor(21_000);
  check('page.clock：~20 秒無活動 → 回到 sleep', (await p3.evaluate(() => window.__sb.power.mode)) === 'sleep');
  await ctx3.close();
}

/* ═══════════════════════ 待機與顯示改版功能 ═══════════════════════ */
async function displayFeatures(browser, analysis) {
  console.log('\n■ 待機與顯示：冒號 / 小時補零 / layout-id / 常駐確認畫面 / 待機時鐘縮放 / 圖示極端值');
  const w = 915, h = 412;
  const { ctx, page, errors } = await openStage(browser, { w, h, theme: 'light', dsf: 2 });

  // 1) 冒號：實色、與分鐘同色、隨秒數縮小
  const colon = await page.evaluate(() => {
    const clock = document.querySelector('.sc-it-time');
    const sec = clock.querySelector('.sc-t-sec');
    const hm = clock.querySelector('.sc-t-hm');
    const b = getComputedStyle(sec, '::before');
    return { op: b.opacity, color: b.color, hmColor: getComputedStyle(hm).color, secColor: getComputedStyle(sec).color, fs: parseFloat(getComputedStyle(sec).fontSize), hmFs: parseFloat(getComputedStyle(hm).fontSize), bFs: parseFloat(b.fontSize) };
  });
  check('冒號（分:秒）完全不透明（opacity=1）', colon.op === '1', JSON.stringify(colon));
  check('冒號與分鐘數字同色（不被淡化成次要色）', colon.color === colon.hmColor && colon.color !== colon.secColor, JSON.stringify(colon));
  check('冒號只隨秒數縮小（字級 < 時分字級）', colon.bFs < colon.hmFs && Math.abs(colon.bFs - colon.fs) < 0.5, JSON.stringify(colon));
  await page.screenshot({ path: `${OUT}/feat-colon-idle.png`, clip: { x: 170, y: 60, width: 580, height: 200 } });
  const colonCtime = await page.evaluate(() => { window.__sb.show('in', '王阿明', { durationMs: 60000 }); const sec = document.querySelector('.sc-it-ctime .sc-t-sec'); const b = getComputedStyle(sec, '::before'); return { op: b.opacity, color: b.color, fg: getComputedStyle(document.documentElement).getPropertyValue('--fg').trim() }; });
  check('確認畫面打卡時間的冒號同樣完全不透明', colonCtime.op === '1', JSON.stringify(colonCtime));
  await page.evaluate(() => window.__sb.kiosk.hideConfirm());

  // 2) hourPad
  const sixAm = new Date('2026-12-03T06:05:09+08:00');
  await page.clock.setFixedTime(sixAm);
  const hm = async () => {
    await page.waitForTimeout(80);
    return page.evaluate(() => ({ hm: document.querySelector('.sc-it-time .sc-t-hm').textContent, period: document.querySelector('.sc-it-time .sc-t-period').textContent }));
  };
  await page.evaluate(() => window.__sb.patch({ timeConfig: { hour12: false, hourPad: true } }));
  let r = await hm();
  check('24 小時制 hourPad=true：06:05', r.hm === '06:05', JSON.stringify(r));
  await page.screenshot({ path: `${OUT}/feat-hourpad-on.png`, clip: { x: 170, y: 60, width: 580, height: 200 } });
  await page.evaluate(() => window.__sb.patch({ timeConfig: { hourPad: false } }));
  r = await hm();
  check('24 小時制 hourPad=false：6:05（個位數）', r.hm === '6:05', JSON.stringify(r));
  await page.screenshot({ path: `${OUT}/feat-hourpad-off.png`, clip: { x: 170, y: 60, width: 580, height: 200 } });
  await page.evaluate(() => window.__sb.patch({ timeConfig: { hour12: true, hourPad: false } }));
  r = await hm();
  check('12 小時制 hourPad=false：6:05 AM', r.hm === '6:05' && r.period === 'AM', JSON.stringify(r));
  await page.evaluate(() => window.__sb.patch({ timeConfig: { hourPad: true } }));
  r = await hm();
  check('12 小時制 hourPad=true：06:05 AM', r.hm === '06:05' && r.period === 'AM', JSON.stringify(r));
  await page.evaluate(() => window.__sb.patch({ timeConfig: { hour12: false, hourPad: true } }));
  await page.clock.setFixedTime(FIXED);
  await page.waitForTimeout(80);

  // 3) data-layout-id（版面編輯器依賴）
  const ids = await page.evaluate(() => {
    const s = window.__sb.settings.get();
    const out = [];
    for (const g of ['idle', 'confirm']) {
      for (const [k, it] of Object.entries(s[g])) {
        const els = document.querySelectorAll(`[data-layout-id="${it.id}"]`);
        const el = els[0];
        out.push({ group: g, key: k, id: it.id, count: els.length, inLayer: !!el && !!el.closest(g === 'idle' ? '.sc-idle' : '.sc-confirm'), isItem: !!el && el.classList.contains('sc-it') });
      }
    }
    return out;
  });
  check('9 個版面元件的根元素皆帶唯一的 data-layout-id（= LayoutItem.id），且在正確的畫面層', ids.length === 9 && ids.every((x) => x.count === 1 && x.inLayer && x.isItem), JSON.stringify(ids.filter((x) => !(x.count === 1 && x.inLayer && x.isItem))));

  // 4) durationMs <= 0 = 常駐不自動消失
  for (const d of [0, -1]) {
    await page.evaluate((d) => window.__sb.show('in', '王阿明', { durationMs: d }), d);
    await page.waitForTimeout(600);
    const st = await page.evaluate(() => {
      const f = document.querySelector('.sc-pb-fill');
      return { vis: window.__sb.kiosk.isConfirmVisible(), run: document.querySelector('.sc-progress').dataset.run, anim: getComputedStyle(f).animationName, sx: new DOMMatrixReadOnly(getComputedStyle(f).transform).a };
    });
    // 預設走法 progressBar.direction='fill'（由左往右填滿）的起點是空的（scaleX=0）；drain 走法的起點是滿的（scaleX=1）。靜態顯示的是「走法起點」。
    check(`durationMs=${d}：顯示確認畫面、進度條靜態（無倒數動畫、scaleX 為 0 或 1）`, st.vis && st.run === 'static' && st.anim === 'none' && (st.sx === 1 || st.sx === 0), JSON.stringify(st));
    if (st.sx !== 1) console.log(`  WARN  durationMs=${d} 靜態進度條在預設 fill 走法下是空的（原註解「滿格靜態」）：${JSON.stringify(st)}`);
  }
  await page.waitForTimeout(6200);
  check('durationMs<=0：超過預設 5 秒仍不消失', await page.evaluate(() => window.__sb.kiosk.isConfirmVisible()));
  await page.screenshot({ path: `${OUT}/feat-confirm-persistent.png` });
  await page.evaluate(() => window.__sb.kiosk.hideConfirm());
  await page.waitForTimeout(400);
  check('常駐確認畫面：hideConfirm() 後消失', !(await page.evaluate(() => window.__sb.kiosk.isConfirmVisible())));
  await page.evaluate(() => window.__sb.show('in', '王阿明', { durationMs: 700 }));
  await page.waitForTimeout(1300);
  check('常駐後再顯示一般確認畫面：仍會自動消失、進度條恢復倒數', !(await page.evaluate(() => window.__sb.kiosk.isConfirmVisible())));
  check('待機與顯示功能（上半）無 console / page 錯誤', errors.length === 0, errors.join(' | '));
  await ctx.close();

  // 5) 待機時鐘縮放：所有視窗 × 24/12 小時制 × 倍率 0.5–6 都不溢出
  console.log(' · 待機時鐘縮放（不溢出）');
  const VPS = [['20x9', 915, 412], ['19.5x9', 844, 390], ['18x9', 780, 360], ['16x9', 667, 375], ['portrait', 384, 726]];
  const SCALES = [0.5, 1, 2.2, 4, 6];
  for (const [vp, W, H] of VPS) {
    for (const h12 of [false, true]) {
      const c = await openStage(browser, { w: W, h: H, theme: 'light', dsf: 1 });
      await c.page.evaluate(([h12]) => window.__sb.patch({ timeConfig: { hour12: h12, hourPad: true }, power: { transitionMs: 300 } }), [h12]);
      await c.page.evaluate(() => window.__sb.setMode('sleep'));
      await c.page.waitForTimeout(700);
      const widths = {};
      let allIn = true;
      let worst = null;
      for (const sc of SCALES) {
        await c.page.evaluate((sc) => window.__sb.patch({ power: { sleepClockScale: sc } }), sc);
        await c.page.waitForTimeout(120);
        const m = await c.page.evaluate(() => {
          const e = document.querySelector('.sc-sleep-clock-in');
          const r = e.getBoundingClientRect();
          return { l: r.left, r: r.right, t: r.top, b: r.bottom, w: r.width, h: r.height, fs: parseFloat(getComputedStyle(document.querySelector('.sc-sleep-clock')).fontSize), text: e.textContent, W: innerWidth, H: innerHeight, sw: e.scrollWidth, cw: e.clientWidth };
        });
        widths[sc] = m.w;
        const inside = m.l >= 0 && m.r <= W && m.t >= 0 && m.b <= H && m.w <= W * 0.9 + 1;
        if (!inside) {
          allIn = false;
          worst = { sc, m };
        }
        if ((sc === 6 || sc === 2.2 || sc === 1) && !h12 && (vp === '20x9' || vp === 'portrait')) await c.page.screenshot({ path: `${OUT}/feat-sleepclock-${vp}-x${sc}.png` });
        if (sc === 6 && h12 && vp === '20x9') await c.page.screenshot({ path: `${OUT}/feat-sleepclock-${vp}-12h-x6.png` });
      }
      check(`[${vp} ${W}x${H} ${h12 ? '12h' : '24h'}] 待機時鐘倍率 0.5/1/2.2/4/6 皆完整在視窗內`, allIn, JSON.stringify(worst));
      check(`[${vp} ${W}x${H} ${h12 ? '12h' : '24h'}] 倍率越大字越大（0.5<1<2.2，且 6 不小於 2.2）`, widths[0.5] < widths[1] && widths[1] < widths[2.2] && widths[6] >= widths[2.2] - 1, JSON.stringify(widths));
      if (vp === '20x9' && !h12) check('[20x9] 預設 2.2× 的寬度約為 1×（舊版大小）的 2.2 倍', Math.abs(widths[2.2] / widths[1] - 2.2) < 0.15, `${(widths[2.2] / widths[1]).toFixed(2)}`);
      check(`[${vp} ${h12 ? '12h' : '24h'}] 待機時鐘無 console 錯誤`, c.errors.length === 0, c.errors.join(' | '));
      await c.ctx.close();
    }
  }

  // 6) 圖示極端值：errorBadgeScale=4，所有視窗徽章仍完整可見
  console.log(' · errorBadgeScale=4 的徽章（右下角圖示的徽章不被裁切）');
  for (const [vp, W, H] of VPS) {
    const c = await openStage(browser, { w: W, h: H, theme: 'light', dsf: 2, query: '&showFp=1' });
    await c.page.evaluate(() => {
      window.__sb.patch({ iconConfig: { errorBadgeScale: 4 } });
      window.__sb.setState('face', 'error');
      window.__sb.setState('finger', 'error');
    });
    await c.page.waitForTimeout(500);
    const m = await c.page.evaluate(() => {
      const q = (k) => {
        const el = document.querySelector(`.sc-it-icon[data-kind="${k}"]`);
        const b = el.querySelector('.sc-ico-badge').getBoundingClientRect();
        const i = el.getBoundingClientRect();
        return { l: b.left, r: b.right, t: b.top, b: b.bottom, bs: el.style.getPropertyValue('--bs'), icon: { l: i.left, r: i.right, t: i.top, b: i.bottom } };
      };
      return { face: q('face'), finger: q('finger') };
    });
    for (const k of ['face', 'finger']) {
      const b = m[k];
      check(`[${vp} ${W}x${H}] errorBadgeScale=4：${k} 徽章完整在視窗內（有效倍率 ${b.bs}）`, b.l >= -0.5 && b.t >= -0.5 && b.r <= W + 0.5 && b.b <= H + 0.5, JSON.stringify(b));
    }
    check(`[${vp}] errorBadgeScale=4：兩個徽章互不遮蓋對方圖示`, !intersects(m.face, m.finger.icon) && !intersects(m.finger, m.face.icon));
    if (vp === '20x9' || vp === 'portrait') await c.page.screenshot({ path: `${OUT}/feat-badge4-${vp}.png`, clip: { x: Math.round(W * 0.6), y: Math.round(H * 0.6), width: Math.round(W * 0.4), height: Math.round(H * 0.4) } });
    await c.ctx.close();
  }
}

/* ═══════════════════════ PWA 圖示 ═══════════════════════ */
async function iconsSheet(browser) {
  console.log('\n■ PWA 圖示');
  const files = ['icon-192.png', 'icon-512.png', 'icon-maskable-512.png', 'favicon.svg'];
  for (const f of files) check(`public/icons/${f} 存在`, existsSync(`public/icons/${f}`));
  const ctx = await browser.newContext({ viewport: { width: 1000, height: 330 } });
  const p = await ctx.newPage();
  const img = (f, mime) => `data:${mime};base64,${readFileSync(`public/icons/${f}`).toString('base64')}`;
  await p.setContent(`<body style="margin:0;padding:16px;background:#e8eaee;display:flex;gap:20px;align-items:flex-end;font:12px sans-serif">
    <div><img src="${img('icon-192.png', 'image/png')}" width="192"><br>192</div>
    <div><img src="${img('icon-512.png', 'image/png')}" width="256"><br>512 (縮 50%)</div>
    <div style="position:relative"><img src="${img('icon-maskable-512.png', 'image/png')}" width="256" style="border-radius:50%"><br>maskable 圓形裁切</div>
    <div><img src="${img('favicon.svg', 'image/svg+xml')}" width="64"><br>favicon.svg</div>
    <div><img src="${img('favicon.svg', 'image/svg+xml')}" width="32"><br>32px</div></body>`);
  await p.screenshot({ path: `${OUT}/icons-pwa.png` });
  const ok = await p.evaluate(() => [...document.images].every((i) => i.complete && i.naturalWidth > 0));
  check('PWA 圖示（PNG ×3 + SVG）皆可正常解碼顯示', ok);
  await ctx.close();
}

/* ═══════════════════════ main ═══════════════════════ */
rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });
let browser;
let exitCode = 0;
try {
  await ensureServer();
  browser = await launchBrowser();
  const actx = await browser.newContext();
  const analysis = await actx.newPage();
  if (!ONLY || ONLY === 'visual') await visualMatrix(browser, analysis);
  if (!ONLY || ONLY === 'visual') await lookVariants(browser, analysis);
  if (!ONLY || ONLY === 'behavior') await behavior(browser);
  if (!ONLY || ONLY === 'features') await displayFeatures(browser, analysis);
  if (!ONLY || ONLY === 'visual') await iconsSheet(browser);
} catch (e) {
  console.error('測試執行錯誤：', e);
  check('測試腳本本身無例外', false, String(e));
} finally {
  await browser?.close().catch(() => {});
  killServer();
  writeFileSync(`${OUT}/results.json`, JSON.stringify({ failed, total: results.length, results }, null, 2));
  console.log(`\n結果：${results.length - failed}/${results.length} 通過，${failed} 失敗  →  ${OUT}/results.json`);
  exitCode = failed ? 1 : 0;
}
process.exit(exitCode);
