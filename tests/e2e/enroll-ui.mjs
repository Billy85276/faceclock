// 自動建檔 E2E：以 dev/admin-harness.html（假辨識服務）＋假遙測，驗證「開始錄入 → 6 階段自動擷取 → 自動存檔」。
// 執行：node tests/e2e/enroll-ui.mjs   （自動以 dev/vite.admin.config.ts 在 5292 埠啟動 vite，結束後關閉）
// 截圖：tests/e2e/out/enroll-ui/<視窗>-<序號>-<名稱>.png
import { spawn, execSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import { launchBrowser, newKioskContext } from '../helpers/browser.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const PORT = Number(process.env.ENROLL_PORT || 5292);
const BASE = `http://localhost:${PORT}/dev/admin-harness.html`;
const OUT = join(ROOT, 'tests', 'e2e', 'out', 'enroll-ui');
mkdirSync(OUT, { recursive: true });
const T = (id) => `[data-testid="${id}"]`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const failures = [];
let passes = 0;
const check = (c, m) => (c ? passes++ : (failures.push(m), console.log('  FAIL:', m)));

const ping = () =>
  new Promise((res) => {
    const req = http.get({ host: 'localhost', port: PORT, path: '/dev/admin-harness.html', timeout: 2000 }, (r) => (r.resume(), res(r.statusCode === 200)));
    req.on('error', () => res(false));
    req.on('timeout', () => (req.destroy(), res(false)));
  });
let server = null;
async function ensureServer() {
  if (await ping()) return;
  const vite = join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js');
  server = spawn(process.execPath, [vite, '--config', join(ROOT, 'dev', 'vite.admin.config.ts'), '--bypass-lock', '--strictPort'], {
    cwd: ROOT,
    env: { ...process.env, FACECLOCK_PORT: String(PORT), VITE_CONFIG_NATIVE_IGNORE_WARNING: 'true' },
    stdio: 'ignore',
    windowsHide: true
  });
  for (let i = 0; i < 60; i++) {
    if (await ping()) return;
    await sleep(500);
  }
  throw new Error('vite 啟動逾時');
}
function stopServer() {
  if (!server) return;
  try {
    execSync(`taskkill /pid ${server.pid} /T /F`, { stdio: 'ignore' });
  } catch {
    /* 已結束 */
  }
}

/** 各階段要擺的姿勢（階段 index → 遙測覆寫） */
const POSES = [{}, { yawDeg: -15 }, { yawDeg: 15 }, { pitchDeg: 12 }, { pitchDeg: -12 }, {}];

async function run(browser, vp, tag) {
  const ctx = await newKioskContext(browser, { viewport: vp });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  await page.goto(`${BASE}?theme=light${vp.width < 700 ? '&mirror=1' : ''}`);
  await page.waitForFunction(() => document.documentElement.dataset.ready === '1', null, { timeout: 15000 });
  // 以「可控姿勢」取代假辨識服務的遙測與擷取（同一人向量＝基底＋微小雜訊）
  await page.evaluate(() => {
    const rec = window.__adminHarness.ctx.recognition;
    window.__pose = { yawDeg: 0, pitchDeg: 0, earL: 0.3, earR: 0.3, faceCount: 1, faceSizePct: 48 };
    rec.onTelemetry = (cb) => {
      const id = setInterval(() => cb({ ts: Date.now(), fps: 8, inferenceMs: 30, rollDeg: 0, gazeOffset: 0.1, frontal: true, eyesOpen: true, gazing: true, gateState: 'holding', holdMs: 0, backend: 'fake', ...window.__pose }), 100);
      return () => clearInterval(id);
    };
    const base = Array.from({ length: 64 }, (_, i) => Math.sin(i * 1.7) + 1.5);
    let n = 0;
    window.__mismatch = false;
    rec.captureEnrollment = async () => {
      n++;
      await new Promise((r) => setTimeout(r, 80));
      const emb = window.__mismatch ? base.map((_, i) => Math.cos(i * 0.9 + n)) : base.map((v, i) => v + Math.sin(n * 7 + i) * 0.02);
      return { ok: true, embedding: emb, thumb: undefined };
    };
  });
  await page.locator(T('emp-add')).first().click();
  await page.waitForSelector(T('enroll-screen'), { state: 'visible' });
  await page.fill(T('enroll-name'), '自動建檔測試');
  await page.locator(T('enroll-next')).click();
  await page.waitForSelector(T('enroll-start'), { state: 'visible', timeout: 8000 });
  check((await page.locator(T('enroll-shoot')).count()) === 0, `${tag}: 沒有手動「拍攝第 N 張」按鈕`);
  check((await page.locator(T('enroll-progress')).getAttribute('data-total')) === '6', `${tag}: 進度環總階段 6`);
  await page.screenshot({ path: join(OUT, `${tag}-01-before-start.png`) });
  await page.locator(T('enroll-start')).click();

  let shotTaken = { pause: false, mid: false, ok: false };
  const t0 = Date.now();
  let lastIdx = -1;
  while (Date.now() - t0 < 40000) {
    if (!(await page.locator(T('enroll-screen')).count())) break;
    const idx = Number((await page.locator(T('enroll-stage')).getAttribute('data-stage-index').catch(() => null)) ?? 0);
    const phase = await page.locator(T('enroll-stage')).getAttribute('data-phase').catch(() => null);
    if (idx !== lastIdx) {
      lastIdx = idx;
      await page.evaluate((p) => Object.assign(window.__pose, { yawDeg: 0, pitchDeg: 0, earL: 0.3, earR: 0.3, faceCount: 1 }, p), POSES[idx] ?? {});
      // 第 2 階段（轉頭）途中先閉右眼測試暫停 / 橘紅提示，再恢復
      if (idx === 1 && !shotTaken.pause) {
        await page.evaluate(() => Object.assign(window.__pose, { earR: 0.05 }));
        await page.waitForFunction(() => document.querySelector('[data-testid="enroll-stage"]')?.dataset.phase === 'paused', null, { timeout: 4000 }).catch(() => undefined);
        check((await page.locator(T('enroll-stage')).getAttribute('data-phase')) === 'paused', `${tag}: 閉右眼自動暫停`);
        check(/眼/.test((await page.locator(T('enroll-pause')).textContent()) ?? ''), `${tag}: 暫停提示提到眼睛`);
        await page.screenshot({ path: join(OUT, `${tag}-02-paused-eye.png`) });
        shotTaken.pause = true;
        await page.evaluate(() => Object.assign(window.__pose, { earR: 0.3 }));
      }
    }
    if (idx === 2 && phase === 'running' && !shotTaken.mid) {
      await sleep(150);
      await page.screenshot({ path: join(OUT, `${tag}-03-mid-stage3.png`) });
      shotTaken.mid = true;
    }
    if (!shotTaken.ok && (await page.locator('.scn-ok.go').count())) {
      await page.screenshot({ path: join(OUT, `${tag}-04-ok-flash.png`) });
      shotTaken.ok = true;
    }
    await sleep(60);
  }
  check(!(await page.locator(T('enroll-screen')).count()), `${tag}: 6 階段全自動完成並關閉建檔畫面`);
  await page.waitForSelector(T('emp-list'), { timeout: 8000 }).catch(() => undefined);
  const emps = await page.evaluate(() => window.__adminHarness.ctx.db.listEmployees({ includeInactive: true }));
  const me = emps.find((e) => e.name === '自動建檔測試');
  check(!!me && me.embeddings.length === 6, `${tag}: 員工已存檔且有 6 筆向量（實得 ${me?.embeddings.length}）`);
  check(shotTaken.pause && shotTaken.mid, `${tag}: 暫停 / 中段截圖已取得`);
  check(errors.length === 0, `${tag}: 無 console error ${errors.slice(0, 2).join(' | ')}`);
  await ctx.close();
}

/** 不一致情境：第 2 階段起回傳不同人的向量 → 顯示重來按鈕 */
async function mismatch(browser) {
  const vp = { width: 915, height: 412 };
  const ctx = await newKioskContext(browser, { viewport: vp });
  const page = await ctx.newPage();
  await page.goto(`${BASE}?theme=light`);
  await page.waitForFunction(() => document.documentElement.dataset.ready === '1', null, { timeout: 15000 });
  await page.evaluate(() => {
    const rec = window.__adminHarness.ctx.recognition;
    window.__pose = { yawDeg: 0, pitchDeg: 0, earL: 0.3, earR: 0.3, faceCount: 1, faceSizePct: 48 };
    rec.onTelemetry = (cb) => {
      const id = setInterval(() => cb({ ts: Date.now(), fps: 8, inferenceMs: 30, rollDeg: 0, gazeOffset: 0.1, frontal: true, eyesOpen: true, gazing: true, gateState: 'holding', holdMs: 0, backend: 'fake', ...window.__pose }), 100);
      return () => clearInterval(id);
    };
    let n = 0;
    rec.captureEnrollment = async () => {
      n++;
      return { ok: true, embedding: Array.from({ length: 32 }, (_, i) => (n === 1 ? Math.sin(i) + 1.5 : Math.cos(i * 1.3) )) };
    };
  });
  await page.locator(T('emp-add')).first().click();
  await page.fill(T('enroll-name'), '不一致測試');
  await page.locator(T('enroll-next')).click();
  await page.locator(T('enroll-start')).click();
  await page.waitForFunction(() => window.__pose && document.querySelector('[data-testid="enroll-stage"]')?.dataset.stageIndex === '1', null, { timeout: 8000 });
  await page.evaluate(() => Object.assign(window.__pose, { yawDeg: -15 }));
  await page.waitForSelector(T('enroll-restart'), { state: 'visible', timeout: 8000 }).catch(() => undefined);
  check(await page.locator(T('enroll-restart')).isVisible().catch(() => false), '不一致時出現「重新開始」');
  await page.screenshot({ path: join(OUT, 'land-05-mismatch.png') });
  await ctx.close();
}

try {
  await ensureServer();
  const browser = await launchBrowser();
  try {
    await run(browser, { width: 384, height: 726 }, 'port');
    await run(browser, { width: 915, height: 412 }, 'land');
    await mismatch(browser);
  } finally {
    await browser.close();
  }
} finally {
  stopServer();
}
console.log(`通過 ${passes}，失敗 ${failures.length}`);
if (failures.length) {
  console.log(failures.join('\n'));
  process.exit(1);
}
