// 快速探索：載入主程式（Mock 鏡頭），印出狀態、console 錯誤並截圖
import { launchBrowser, newKioskContext } from '../helpers/browser.mjs';
import { mkdirSync } from 'node:fs';

const BASE = process.env.SC_URL || 'https://localhost:5173';
const OUT = 'tests/e2e/out/main';
mkdirSync(OUT, { recursive: true });

const b = await launchBrowser();
const ctx = await newKioskContext(b);
const page = await ctx.newPage();
const errors = [];
page.on('console', (m) => { if (['error', 'warning'].includes(m.type())) errors.push(`[${m.type()}] ${m.text()}`); });
page.on('pageerror', (e) => errors.push(`[pageerror] ${e.message}`));

await page.goto(`${BASE}/?mockCam=1&device=explore`, { waitUntil: 'load' });
await page.waitForFunction(() => window.__faceclock, null, { timeout: 30000 });
await page.waitForTimeout(6000);
const st = await page.evaluate(() => window.__faceclock.status());
console.log('STATUS', JSON.stringify(st));
console.log('SCENES', JSON.stringify(await page.evaluate(() => window.__faceclock.ctx.recognition.mock?.scenes())));
await page.screenshot({ path: `${OUT}/explore-idle.png` });
console.log('ERRORS', JSON.stringify(errors, null, 1));
await b.close().catch(() => {});
process.exit(0);
