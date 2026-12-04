// 產生 PWA 圖示：public/icons/icon-192.png、icon-512.png、icon-maskable-512.png、favicon.svg
// 不依賴任何 npm 套件：自己用 node:zlib 寫 PNG encoder，並以 3×3 超取樣的距離場繪製（抗鋸齒）。
// 主題：App 主色（#1d6fe8 家族）圓角方底 ＋ 白色「人臉掃描框」四角 ＋ 薄荷綠「勾」。
// 用法：node scripts/make-icons.mjs
import { deflateSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(root, 'public', 'icons');
mkdirSync(outDir, { recursive: true });

/* ───────────── 設計參數（單位：圖示邊長 = 1） ───────────── */
const BG_TOP = [0x3b, 0x87, 0xf5];
const BG_BOTTOM = [0x15, 0x58, 0xcc];
const FRAME_COLOR = [255, 255, 255];
const CHECK_COLOR = [0x5e, 0xea, 0xa0];
const G = {
  half: 0.285, // 掃描框半邊長（框中心在 0.5,0.5）
  arm: 0.17, // 每個角的「臂長」
  r: 0.075, // 角的圓角半徑
  sw: 0.054, // 框線寬
  checkSw: 0.078,
  check: [
    [-0.125, 0.012],
    [-0.028, 0.112],
    [0.145, -0.095]
  ],
  bgRadius: 0.225 // 圓角方底的圓角
};

/* ───────────── 幾何：折線 ＋ 距離 ───────────── */
function arc(cx, cy, r, a0, a1, n = 14) {
  const pts = [];
  for (let i = 0; i <= n; i++) {
    const a = a0 + ((a1 - a0) * i) / n;
    pts.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]);
  }
  return pts;
}

function bracketPolylines(cx, cy, half, arm, r) {
  const x0 = cx - half, x1 = cx + half, y0 = cy - half, y1 = cy + half;
  const P = Math.PI;
  return [
    // 左上
    [[x0, y0 + arm], [x0, y0 + r], ...arc(x0 + r, y0 + r, r, P, 1.5 * P), [x0 + arm, y0]],
    // 右上
    [[x1 - arm, y0], [x1 - r, y0], ...arc(x1 - r, y0 + r, r, 1.5 * P, 2 * P), [x1, y0 + arm]],
    // 右下
    [[x1, y1 - arm], [x1, y1 - r], ...arc(x1 - r, y1 - r, r, 0, 0.5 * P), [x1 - arm, y1]],
    // 左下
    [[x0 + arm, y1], [x0 + r, y1], ...arc(x0 + r, y1 - r, r, 0.5 * P, P), [x0, y1 - arm]]
  ];
}

function distSeg(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay;
  const l2 = dx * dx + dy * dy;
  let t = l2 === 0 ? 0 : ((px - ax) * dx + (py - ay) * dy) / l2;
  t = Math.max(0, Math.min(1, t));
  const cx = ax + t * dx, cy = ay + t * dy;
  return Math.hypot(px - cx, py - cy);
}
function distPoly(px, py, pts) {
  let d = Infinity;
  for (let i = 0; i < pts.length - 1; i++) d = Math.min(d, distSeg(px, py, pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1]));
  return d;
}

/** 圓角矩形（單位方形內）有號距離 */
function sdRoundRect(px, py, r) {
  const qx = Math.abs(px - 0.5) - (0.5 - r);
  const qy = Math.abs(py - 0.5) - (0.5 - r);
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

/* ───────────── 繪製 ───────────── */
/**
 * @param {number} size  像素邊長
 * @param {{maskable?: boolean}} opt  maskable：滿版方底（由系統裁切），內容縮進安全區（直徑 80% 的圓內）
 */
function render(size, { maskable = false } = {}) {
  const k = maskable ? 0.78 : 1; // 內容縮放（以中心為準）
  const half = G.half * k, arm = G.arm * k, r = G.r * k, sw = G.sw * k, csw = G.checkSw * k;
  const frame = bracketPolylines(0.5, 0.5, half, arm, r);
  const check = G.check.map(([x, y]) => [0.5 + x * k, 0.5 + y * k]);
  const SS = 3;
  const buf = Buffer.alloc(size * size * 4);

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let R = 0, Gc = 0, B = 0, A = 0; // 預乘累加
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const u = (x + (sx + 0.5) / SS) / size;
          const v = (y + (sy + 0.5) / SS) / size;
          // 底
          let a = 1;
          let c;
          if (!maskable && sdRoundRect(u, v, G.bgRadius) > 0) {
            a = 0;
            c = [0, 0, 0];
          } else {
            // 垂直漸層 ＋ 左上微亮
            const t = v;
            const hl = Math.max(0, 1 - Math.hypot(u - 0.3, v - 0.2) / 0.75) * 0.1;
            c = [0, 1, 2].map((i) => Math.min(255, (BG_TOP[i] + (BG_BOTTOM[i] - BG_TOP[i]) * t) * (1 + hl)));
          }
          if (a > 0) {
            // 掃描框
            let inFrame = false;
            for (const p of frame) if (distPoly(u, v, p) <= sw / 2) { inFrame = true; break; }
            if (inFrame) c = FRAME_COLOR;
            // 勾
            if (distPoly(u, v, check) <= csw / 2) c = CHECK_COLOR;
          }
          R += c[0] * a; Gc += c[1] * a; B += c[2] * a; A += a;
        }
      }
      const n = SS * SS;
      const o = (y * size + x) * 4;
      if (A === 0) {
        buf[o] = buf[o + 1] = buf[o + 2] = buf[o + 3] = 0;
      } else {
        buf[o] = Math.round(R / A);
        buf[o + 1] = Math.round(Gc / A);
        buf[o + 2] = Math.round(B / A);
        buf[o + 3] = Math.round((A / n) * 255);
      }
    }
  }
  return buf;
}

/* ───────────── PNG encoder（RGBA, 8-bit, 無交錯） ───────────── */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function encodePng(w, h, rgba) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const stride = w * 4;
  const raw = Buffer.alloc((stride + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (stride + 1)] = 0; // filter: None
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

/* ───────────── favicon.svg（由同一組幾何參數產生） ───────────── */
function faviconSvg() {
  const S = 64;
  const f = (n) => +(n * S).toFixed(2);
  const x0 = 0.5 - G.half, x1 = 0.5 + G.half, y0 = x0, y1 = x1;
  const { arm, r } = G;
  const d = [
    `M${f(x0)} ${f(y0 + arm)}V${f(y0 + r)}A${f(r)} ${f(r)} 0 0 1 ${f(x0 + r)} ${f(y0)}H${f(x0 + arm)}`,
    `M${f(x1 - arm)} ${f(y0)}H${f(x1 - r)}A${f(r)} ${f(r)} 0 0 1 ${f(x1)} ${f(y0 + r)}V${f(y0 + arm)}`,
    `M${f(x1)} ${f(y1 - arm)}V${f(y1 - r)}A${f(r)} ${f(r)} 0 0 1 ${f(x1 - r)} ${f(y1)}H${f(x1 - arm)}`,
    `M${f(x0 + arm)} ${f(y1)}H${f(x0 + r)}A${f(r)} ${f(r)} 0 0 1 ${f(x0)} ${f(y1 - r)}V${f(y1 - arm)}`
  ].join('');
  const c = G.check.map(([x, y]) => `${f(0.5 + x)} ${f(0.5 + y)}`);
  const hex = (a) => '#' + a.map((n) => n.toString(16).padStart(2, '0')).join('');
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${S} ${S}">` +
    `<defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${hex(BG_TOP)}"/><stop offset="1" stop-color="${hex(BG_BOTTOM)}"/></linearGradient></defs>` +
    `<rect width="${S}" height="${S}" rx="${f(G.bgRadius)}" fill="url(#g)"/>` +
    `<path d="${d}" fill="none" stroke="#fff" stroke-width="${f(G.sw)}" stroke-linecap="round" stroke-linejoin="round"/>` +
    `<path d="M${c[0]}L${c[1]}L${c[2]}" fill="none" stroke="${hex(CHECK_COLOR)}" stroke-width="${f(G.checkSw)}" stroke-linecap="round" stroke-linejoin="round"/>` +
    `</svg>\n`
  );
}

/* ───────────── 輸出 ───────────── */
const jobs = [
  ['icon-192.png', 192, {}],
  ['icon-512.png', 512, {}],
  ['icon-maskable-512.png', 512, { maskable: true }]
];
for (const [name, size, opt] of jobs) {
  const png = encodePng(size, size, render(size, opt));
  writeFileSync(join(outDir, name), png);
  console.log(`✓ ${name} (${size}x${size}, ${png.length} bytes)`);
}
writeFileSync(join(outDir, 'favicon.svg'), faviconSvg());
console.log('✓ favicon.svg');
