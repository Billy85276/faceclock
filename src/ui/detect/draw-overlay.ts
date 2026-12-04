/**
 * 鏡頭畫面上的疊圖（canvas 2D）：臉框四角括號、3D 網格線框（依深度明暗）、虹膜十字準星＋視線小箭頭、頭部姿態三軸。
 *
 * 效能守則：
 *  - 只在「有新網格 / 新 telemetry」時由呼叫端呼叫（不自己跑 rAF）。
 *  - 邊的深度分桶用重用的 Uint8Array；每桶一次 beginPath/stroke（共 4~5 次 stroke），不配置 Path2D / 新陣列。
 *  - 全部以 CSS 像素繪製；dpr 縮放由呼叫端用 setTransform 處理。
 */
import type { FaceMeshSnapshot } from '../../contracts';
import { EdgeBuckets, IDX, type HeadFrame, type ViewRot, makeViewRot } from './geometry';

export type RGB = readonly [number, number, number];

/** 色調（與 detect-stage 的 DetectTone 對應）。灰=待機/無臉、藍=掃描、琥珀=未對齊、紅=眼睛未對準、青=保持、綠=OK、紅橘=未登錄 */
export const TONE_RGB: Record<string, RGB> = {
  idle: [150, 160, 176],
  scan: [77, 163, 255],
  warn: [255, 176, 32],
  bad: [255, 90, 79],
  hold: [47, 214, 208],
  ok: [61, 220, 132],
  unknown: [255, 122, 69]
};

export const rgba = (c: RGB, a: number) => `rgba(${c[0]},${c[1]},${c[2]},${a})`;
const mix = (c: RGB, t: number): RGB => [Math.round(c[0] + (255 - c[0]) * t), Math.round(c[1] + (255 - c[1]) * t), Math.round(c[2] + (255 - c[2]) * t)];

/** 畫面（相機 frame）→ 螢幕（stage 內）的映射 */
export interface View {
  /** stage 的 CSS 寬高 */
  cw: number;
  ch: number;
  /** frame 顯示後的左上角與寬高 */
  ox: number;
  oy: number;
  w: number;
  h: number;
  fit: 'cover' | 'contain';
}
export function makeView(): View {
  return { cw: 0, ch: 0, ox: 0, oy: 0, w: 0, h: 0, fit: 'cover' };
}

/**
 * 計算映射。aspect = frame 寬 ÷ 高。
 * cover 會裁掉一部分畫面：若可見比例太低（< 0.72，例如直式手機＋橫向畫面）就改用 contain，避免臉被裁掉。
 */
export function computeView(cw: number, ch: number, aspect: number, out: View, prefer: 'auto' | 'cover' | 'contain' = 'auto'): View {
  const a = aspect > 0 ? aspect : 4 / 3;
  const sCover = Math.max(cw / a, ch);
  const sContain = Math.min(cw / a, ch);
  const visible = (cw * ch) / (a * sCover * sCover);
  const fit = prefer === 'auto' ? (visible < 0.72 ? 'contain' : 'cover') : prefer;
  const s = fit === 'cover' ? sCover : sContain;
  out.cw = cw;
  out.ch = ch;
  out.w = a * s;
  out.h = s;
  out.ox = (cw - out.w) / 2;
  out.oy = (ch - out.h) / 2;
  out.fit = fit;
  return out;
}

/* ───────────── 臉框四角括號 ───────────── */
function brackets(g: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, arm: number, color: string, lw: number) {
  g.strokeStyle = color;
  g.lineWidth = lw;
  g.lineCap = 'round';
  g.lineJoin = 'round';
  g.beginPath();
  g.moveTo(x, y + arm);
  g.lineTo(x, y);
  g.lineTo(x + arm, y);
  g.moveTo(x + w - arm, y);
  g.lineTo(x + w, y);
  g.lineTo(x + w, y + arm);
  g.moveTo(x + w, y + h - arm);
  g.lineTo(x + w, y + h);
  g.lineTo(x + w - arm, y + h);
  g.moveTo(x + arm, y + h);
  g.lineTo(x, y + h);
  g.lineTo(x, y + h - arm);
  g.stroke();
}

/** 沒有人臉時的「請站到這裡」參考框（置中、約 3:4）；回傳框的位置供掃描線使用 */
export function guideRect(v: View, out: { x: number; y: number; w: number; h: number }) {
  const h = Math.min(v.ch * 0.66, (v.cw * 0.7) / 0.78);
  const w = h * 0.78;
  out.x = (v.cw - w) / 2;
  out.y = (v.ch - h) / 2 - v.ch * 0.02;
  out.w = w;
  out.h = h;
}

/* ───────────── 網格線框 ───────────── */
const meshBuckets = new EdgeBuckets();
const ALPHAS = [0.14, 0.4, 0.8];
const WIDTHS = [0.6, 0.75, 1];

/** 畫網格線框：3 個深度桶（遠→近），近的更亮更粗；遠的邊不另外加粗。 */
export function drawMesh(g: CanvasRenderingContext2D, v: View, mesh: FaceMeshSnapshot, edges: Uint16Array, tone: RGB) {
  const p = mesh.points;
  const n = Math.min(468, Math.floor(p.length / 3));
  let zmin = Infinity;
  let zmax = -Infinity;
  let xmin = Infinity;
  let xmax = -Infinity;
  for (let i = 0, j = 2; i < n; i++, j += 3) {
    const x = p[j - 2];
    if (x < xmin) xmin = x;
    if (x > xmax) xmax = x;
    const z = p[j];
    if (z < zmin) zmin = z;
    if (z > zmax) zmax = z;
  }
  const span = Math.max(1e-6, zmax - zmin);
  meshBuckets.build(edges, p, 3, 2, zmin, span);
  const { order, start } = meshBuckets;
  const { ox, oy, w, h } = v;
  // 網格太密：只畫「夠長」的邊（約臉寬的 9% 以上），留下疏散的大三角形骨架
  const minLen = (xmax - xmin) * w * 0.09;
  const minLen2 = minLen * minLen;
  for (let bk = 0; bk < 3; bk++) {
    g.beginPath();
    for (let k = start[bk], end = start[bk + 1]; k < end; k++) {
      const e = order[k];
      const a = edges[2 * e] * 3;
      const b = edges[2 * e + 1] * 3;
      const ddx = (p[b] - p[a]) * w;
      const ddy = (p[b + 1] - p[a + 1]) * h;
      if (ddx * ddx + ddy * ddy < minLen2) continue;
      g.moveTo(ox + p[a] * w, oy + p[a + 1] * h);
      g.lineTo(ox + p[b] * w, oy + p[b + 1] * h);
    }
    g.strokeStyle = rgba(bk === 2 ? mix(tone, 0.35) : tone, ALPHAS[bk]);
    g.lineWidth = WIDTHS[bk];
    g.stroke();
  }
}

/** 特徵點（極小的點雲）：每 6 點取 1，用小方塊一次填色（比 arc 便宜很多） */
function drawDots(g: CanvasRenderingContext2D, v: View, mesh: FaceMeshSnapshot, tone: RGB) {
  const p = mesh.points;
  const { ox, oy, w, h } = v;
  g.fillStyle = rgba(mix(tone, 0.5), 0.6);
  g.beginPath();
  for (let i = 0; i < 468; i += 6) {
    const j = i * 3;
    g.rect(ox + p[j] * w - 1, oy + p[j + 1] * h - 1, 2, 2);
  }
  g.fill();
}

/* ───────────── 虹膜十字準星 + 視線箭頭 ───────────── */
function eyeCenter(p: ArrayLike<number>, a: number, b: number, out: { x: number; y: number; w: number }) {
  const ja = a * 3;
  const jb = b * 3;
  out.x = (p[ja] + p[jb]) / 2;
  out.y = (p[ja + 1] + p[jb + 1]) / 2;
  out.w = Math.hypot(p[ja] - p[jb], p[ja + 1] - p[jb + 1]);
}
const tmpEye = { x: 0, y: 0, w: 0 };
const EYE_PAIRS: ReadonlyArray<readonly [number, number]> = [
  [IDX.eyeAOuter, IDX.eyeAInner],
  [IDX.eyeBOuter, IDX.eyeBInner]
];

function arrow(g: CanvasRenderingContext2D, x0: number, y0: number, x1: number, y1: number, head: number) {
  const ang = Math.atan2(y1 - y0, x1 - x0);
  g.beginPath();
  g.moveTo(x0, y0);
  g.lineTo(x1, y1);
  g.moveTo(x1, y1);
  g.lineTo(x1 - head * Math.cos(ang - 0.45), y1 - head * Math.sin(ang - 0.45));
  g.moveTo(x1, y1);
  g.lineTo(x1 - head * Math.cos(ang + 0.45), y1 - head * Math.sin(ang + 0.45));
  g.stroke();
}

function drawIris(g: CanvasRenderingContext2D, v: View, mesh: FaceMeshSnapshot, gazing: boolean, tone: RGB) {
  const p = mesh.points;
  if (p.length < 478 * 3 || !mesh.irisL || !mesh.irisR) return;
  const { ox, oy, w, h } = v;
  const faceH = mesh.box.h * h;
  const r = Math.max(5, faceH * 0.045);
  const col = gazing ? TONE_RGB.ok : TONE_RGB.bad;
  g.lineWidth = 1.4;
  g.lineCap = 'round';
  const irises = [mesh.irisL, mesh.irisR];
  // 眼角：影像左眼 (33,133)、影像右眼 (263,362)；鏡像後哪一隻在左邊不一定，所以每隻都找最近的眼睛中心
  for (const iris of irises) {
    const x = ox + iris.x * w;
    const y = oy + iris.y * h;
    // 十字準星
    g.strokeStyle = rgba(mix(tone, 0.55), 0.95);
    g.beginPath();
    g.arc(x, y, r * 0.55, 0, 6.2832);
    g.moveTo(x - r, y);
    g.lineTo(x - r * 0.25, y);
    g.moveTo(x + r * 0.25, y);
    g.lineTo(x + r, y);
    g.moveTo(x, y - r);
    g.lineTo(x, y - r * 0.25);
    g.moveTo(x, y + r * 0.25);
    g.lineTo(x, y + r);
    g.stroke();
    // 視線方向：虹膜相對所屬眼睛中心的位移
    let best = 1e9;
    let cx = 0;
    let cy = 0;
    let ew = 0;
    for (const pair of EYE_PAIRS) {
      eyeCenter(p, pair[0], pair[1], tmpEye);
      const d = Math.hypot(tmpEye.x - iris.x, tmpEye.y - iris.y);
      if (d < best) {
        best = d;
        cx = tmpEye.x;
        cy = tmpEye.y;
        ew = tmpEye.w;
      }
    }
    const dx = (iris.x - cx) * w;
    const dy = (iris.y - cy) * h;
    const len = Math.hypot(dx, dy);
    const ewPx = Math.max(1, ew * w);
    if (len > 0.5) {
      const k = Math.min(1, len / (ewPx * 0.35)); // 偏移越大箭頭越長
      const L = r * (1.4 + 2.2 * k);
      g.strokeStyle = rgba(col, 0.95);
      g.lineWidth = 1.8;
      arrow(g, x, y, x + (dx / len) * L, y + (dy / len) * L, r * 0.7);
      g.lineWidth = 1.4;
    }
  }
}

/* ───────────── 頭部姿態三軸（左下角小座標） ───────────── */
const GIZMO_VIEW: ViewRot = makeViewRot(-28, 18);
function proj(x: number, y: number, z: number, vr: ViewRot, out: { x: number; y: number }) {
  const x1 = x * vr.cy + z * vr.sy;
  const z1 = -x * vr.sy + z * vr.cy;
  out.x = x1;
  out.y = y * vr.cx - z1 * vr.sx;
}
const pt = { x: 0, y: 0 };
const AXIS_COL = ['#ff6b6b', '#5ee08a', '#6aa8ff'];

export function drawGizmo(g: CanvasRenderingContext2D, cx: number, cy: number, size: number, hf: HeadFrame | null) {
  const L = size * 0.42;
  g.save();
  g.lineCap = 'round';
  g.font = `700 ${Math.max(9, size * 0.17)}px system-ui,sans-serif`;
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  // 底板
  g.fillStyle = 'rgba(8,12,18,.55)';
  g.beginPath();
  g.arc(cx, cy, size * 0.55, 0, 6.2832);
  g.fill();
  const axes: Array<[number, number, number, string]> = [
    [1, 0, 0, 'X'],
    [0, 1, 0, 'Y'],
    [0, 0, 1, 'Z']
  ];
  // 參考（鏡頭座標、細灰線）
  g.lineWidth = 1;
  g.strokeStyle = 'rgba(200,210,225,.35)';
  for (const [ax, ay, az] of axes) {
    proj(ax, ay, az, GIZMO_VIEW, pt);
    g.beginPath();
    g.moveTo(cx, cy);
    g.lineTo(cx + pt.x * L, cy + pt.y * L);
    g.stroke();
  }
  if (hf) {
    const vecs: Array<[number, number, number]> = [
      [hf.exx, hf.exy, hf.exz],
      [hf.eyx, hf.eyy, hf.eyz],
      [hf.ezx, hf.ezy, hf.ezz]
    ];
    for (let i = 0; i < 3; i++) {
      proj(vecs[i][0], vecs[i][1], vecs[i][2], GIZMO_VIEW, pt);
      g.strokeStyle = AXIS_COL[i];
      g.lineWidth = 2.2;
      g.beginPath();
      g.moveTo(cx, cy);
      g.lineTo(cx + pt.x * L, cy + pt.y * L);
      g.stroke();
      g.fillStyle = AXIS_COL[i];
      g.fillText(axes[i][3], cx + pt.x * (L + size * 0.14), cy + pt.y * (L + size * 0.14));
    }
  }
  g.restore();
}

/* ───────────── 主繪製 ───────────── */
export interface OverlayDrawInput {
  view: View;
  mesh: FaceMeshSnapshot | null;
  edges: Uint16Array | null;
  headFrame: HeadFrame | null;
  tone: RGB;
  showMesh: boolean;
  gazing: boolean;
  /** 沒有臉時是否畫「請站到這裡」的參考框 */
  guide: boolean;
}

const gRect = { x: 0, y: 0, w: 0, h: 0 };
export interface OverlayDrawResult {
  /** 臉框（含邊距）在 stage 內的 CSS 像素，供掃描線 DOM 定位；沒有臉時為參考框 */
  box: { x: number; y: number; w: number; h: number };
  hasFace: boolean;
}
const resultBox = { x: 0, y: 0, w: 0, h: 0 };
const result: OverlayDrawResult = { box: resultBox, hasFace: false };

export function drawOverlay(g: CanvasRenderingContext2D, inp: OverlayDrawInput): OverlayDrawResult {
  const { view: v, mesh, tone } = inp;
  g.clearRect(0, 0, v.cw, v.ch);
  g.lineCap = 'round';
  g.lineJoin = 'round';
  if (!mesh) {
    result.hasFace = false;
    if (inp.guide) {
      guideRect(v, gRect);
      g.setLineDash([6, 6]);
      brackets(g, gRect.x, gRect.y, gRect.w, gRect.h, Math.min(gRect.w, gRect.h) * 0.2, rgba(TONE_RGB.idle, 0.55), 2.5);
      g.setLineDash([]);
    }
    // （右下角座標軸指南針已移除：使用者不需要）
    resultBox.x = gRect.x;
    resultBox.y = gRect.y;
    resultBox.w = gRect.w;
    resultBox.h = gRect.h;
    return result;
  }
  result.hasFace = true;
  // 網格
  if (inp.showMesh && inp.edges) {
    drawMesh(g, v, mesh, inp.edges, tone);
    drawDots(g, v, mesh, tone);
  }
  // 虹膜
  if (inp.showMesh) drawIris(g, v, mesh, inp.gazing, tone);
  // 臉框括號
  const b = mesh.box;
  const padX = b.w * 0.08;
  const padY = b.h * 0.08;
  const x = v.ox + (b.x - padX) * v.w;
  const y = v.oy + (b.y - padY) * v.h;
  const w = (b.w + padX * 2) * v.w;
  const h = (b.h + padY * 2) * v.h;
  const arm = Math.max(10, Math.min(w, h) * 0.2);
  brackets(g, x, y, w, h, arm, rgba(tone, 0.95), 3);
  resultBox.x = x;
  resultBox.y = y;
  resultBox.w = w;
  resultBox.h = h;
  // （右下角座標軸指南針已移除）
  return result;
}
