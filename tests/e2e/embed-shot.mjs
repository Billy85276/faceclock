import { launchBrowser, newKioskContext } from '../helpers/browser.mjs';
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
mkdirSync('tests/e2e/out/embed', { recursive: true });
const srv = spawn(process.execPath, ['node_modules/vite/bin/vite.js', 'preview', '--bypass-lock', '--port', '5311', '--strictPort'], { stdio: 'ignore' });
await new Promise((r) => setTimeout(r, 12000));
const b = await launchBrowser();
for (const vp of [{ n: 'portrait', width: 384, height: 726 }, { n: 'landscape', width: 915, height: 412 }]) {
  const ctx = await newKioskContext(b, { viewport: { width: vp.width, height: vp.height } });
  const page = await ctx.newPage();
  await page.route('**/api/dev-*', (r) => r.abort());
  await page.goto('https://localhost:5311/?mockCam=1&nogate=1', { waitUntil: 'load' });
  await page.waitForFunction(() => window.__faceclock && window.__faceclock.ctx.recognition.runState === 'running', null, { timeout: 120000 });
  const c = await page.evaluate(() => { const r = document.querySelector('[data-layout-id="faceIcon"]').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; });
  await page.mouse.move(c.x, c.y); await page.mouse.down(); await page.waitForTimeout(800); await page.mouse.up();
  await page.waitForTimeout(1800);
  await page.evaluate(() => window.__faceclock.ctx.kiosk.showConfirm({ variant: 'in', name: '王阿明', badgeText: '上班', ts: Date.now(), durationMs: 20000 }));
  await page.waitForTimeout(900);
  await page.screenshot({ path: `tests/e2e/out/embed/${vp.n}.png` });
  console.log(vp.n, 'cf', await page.evaluate(() => document.querySelector('.sc-kiosk').hasAttribute('data-cf')));
  await ctx.close();
}
await b.close();
srv.kill();
