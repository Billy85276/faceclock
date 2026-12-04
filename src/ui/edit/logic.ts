/**
 * 版面編輯器的純函式（無 DOM；vitest 直接測試）。
 *
 * 座標約定：
 *  - 元件座標 x / y = 「中心點」占舞台寬 / 高的百分比（0–100），與 Settings.idle|confirm.*.x/y 相同。
 *  - 本檔的 PctRect 也是舞台百分比；PxRect 是視窗像素。
 */
import type { DeepPartial, Settings } from '../../contracts';

export const SCALE_MIN = 0.2;
export const SCALE_MAX = 6;
export const SCALE_STEP = 0.05;
/** 對齊輔助線：左右上下邊界（%） */
export const SNAP_MARGIN_PCT = 5;
/** 復原堆疊深度（需 ≥ 30） */
export const HISTORY_LIMIT = 60;

/* ───────────────────────── 數值 ───────────────────────── */

export function clamp(v: number, min: number, max: number): number {
  if (!Number.isFinite(v)) return min;
  return v < min ? min : v > max ? max : v;
}

export function roundTo(v: number, digits = 2): number {
  const k = 10 ** digits;
  return Math.round(v * k) / k;
}

export function clampPct(v: number): number {
  return clamp(v, 0, 100);
}

export function clampScale(s: number): number {
  return roundTo(clamp(s, SCALE_MIN, SCALE_MAX), 3);
}

/** 按鈕 − / ＋：每步 0.05 */
export function stepScale(s: number, dir: 1 | -1): number {
  return clampScale(roundTo(s + dir * SCALE_STEP, 3));
}

/**
 * 把元件中心夾在「整個元件框都留在舞台內」的範圍。
 * halfPct = 元件框的半寬（或半高）百分比。框比舞台還大時無解 → 置中（50）。
 */
export function clampCenter(c: number, halfPct: number): number {
  const half = Math.max(0, Number.isFinite(halfPct) ? halfPct : 0);
  const lo = half;
  const hi = 100 - half;
  if (lo > hi) return 50;
  return clamp(c, lo, hi);
}

export function distance(a: { x: number; y: number }, b: { x: number; y: number }): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

/** 雙指捏合：新倍率 = 起始倍率 × 目前指距 / 起始指距（夾 SCALE_MIN–SCALE_MAX） */
export function pinchScale(startScale: number, startDist: number, curDist: number): number {
  if (!(startDist > 0) || !(curDist >= 0)) return clampScale(startScale);
  return clampScale(startScale * (curDist / startDist));
}

/** 拖曳角把手：以元件中心為基準，倍率 = 起始倍率 × (指到中心距離 / 起始指到中心距離) */
export function handleScale(startScale: number, center: { x: number; y: number }, startPt: { x: number; y: number }, curPt: { x: number; y: number }): number {
  const d0 = Math.max(6, distance(startPt, center));
  const d1 = distance(curPt, center);
  return clampScale(startScale * (d1 / d0));
}

/* ───────────────────────── 矩形 / 單位換算 ───────────────────────── */

export interface PxRect {
  l: number;
  t: number;
  w: number;
  h: number;
}
export interface PctRect {
  l: number;
  t: number;
  r: number;
  b: number;
}

/** 視窗像素矩形 → 舞台百分比矩形 */
export function pxRectToPct(r: PxRect, stage: PxRect): PctRect {
  const w = stage.w > 0 ? stage.w : 1;
  const h = stage.h > 0 ? stage.h : 1;
  return {
    l: ((r.l - stage.l) / w) * 100,
    t: ((r.t - stage.t) / h) * 100,
    r: ((r.l + r.w - stage.l) / w) * 100,
    b: ((r.t + r.h - stage.t) / h) * 100
  };
}

/** 以中心 + 半尺寸（%）組出矩形 */
export function rectAround(cx: number, cy: number, hw: number, hh: number): PctRect {
  return { l: cx - hw, r: cx + hw, t: cy - hh, b: cy + hh };
}

/* ───────────────────────── 吸附 ───────────────────────── */

export interface Guide {
  axis: 'x' | 'y';
  /** 位置（舞台 %） */
  pos: number;
  kind: 'center' | 'margin' | 'item';
}

export interface SnapOptions {
  /** 吸附門檻（%，分別給 x / y 軸；通常以固定像素換算，使兩軸手感一致） */
  thrX: number;
  thrY: number;
  margin?: number;
  enabled?: boolean;
}

export interface SnapResult {
  dx: number;
  dy: number;
  guides: Guide[];
  snappedX: boolean;
  snappedY: boolean;
}

interface Cand {
  /** 自己的哪個點 */
  own: number;
  /** 對齊目標 */
  target: number;
  kind: Guide['kind'];
}

function bestAxis(cands: Cand[], thr: number): { delta: number; won: boolean } {
  let best: Cand | null = null;
  let bestAbs = Infinity;
  for (const c of cands) {
    const d = Math.abs(c.target - c.own);
    // 同距離時先到先得（center / margin 排在 item 之前）
    if (d <= thr && d < bestAbs - 1e-9) {
      best = c;
      bestAbs = d;
    }
  }
  return best ? { delta: best.target - best.own, won: true } : { delta: 0, won: false };
}

function axisCandidates(own: { l: number; c: number; r: number }, others: Array<{ l: number; c: number; r: number }>, margin: number): Cand[] {
  const out: Cand[] = [];
  out.push({ own: own.c, target: 50, kind: 'center' });
  out.push({ own: own.l, target: margin, kind: 'margin' });
  out.push({ own: own.r, target: 100 - margin, kind: 'margin' });
  for (const o of others) {
    out.push({ own: own.c, target: o.c, kind: 'item' });
    out.push({ own: own.l, target: o.l, kind: 'item' });
    out.push({ own: own.r, target: o.r, kind: 'item' });
    out.push({ own: own.l, target: o.r, kind: 'item' });
    out.push({ own: own.r, target: o.l, kind: 'item' });
  }
  return out;
}

function guidesFor(axis: 'x' | 'y', cands: Cand[], delta: number): Guide[] {
  const seen = new Set<string>();
  const out: Guide[] = [];
  for (const c of cands) {
    if (Math.abs(c.own + delta - c.target) > 0.02) continue;
    const key = `${c.target.toFixed(2)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ axis, pos: c.target, kind: c.kind });
  }
  return out;
}

/**
 * 計算移動中元件框（舞台 %）的吸附位移。
 * 對齊對象：視窗水平 / 垂直中線（50%）、左右上下 5% 邊界、其他元件的中心與邊緣。
 * 只有「在門檻內」的軸才會吸附；回傳的 dx/dy 加到目前位置即可。
 */
export function snapRect(box: PctRect, others: PctRect[], opts: SnapOptions): SnapResult {
  const none: SnapResult = { dx: 0, dy: 0, guides: [], snappedX: false, snappedY: false };
  if (opts.enabled === false) return none;
  const margin = opts.margin ?? SNAP_MARGIN_PCT;
  const ox = others.map((o) => ({ l: o.l, c: (o.l + o.r) / 2, r: o.r }));
  const oy = others.map((o) => ({ l: o.t, c: (o.t + o.b) / 2, r: o.b }));
  const cx = axisCandidates({ l: box.l, c: (box.l + box.r) / 2, r: box.r }, ox, margin);
  const cy = axisCandidates({ l: box.t, c: (box.t + box.b) / 2, r: box.b }, oy, margin);
  const bx = bestAxis(cx, opts.thrX);
  const by = bestAxis(cy, opts.thrY);
  const guides: Guide[] = [];
  if (bx.won) guides.push(...guidesFor('x', cx, bx.delta));
  if (by.won) guides.push(...guidesFor('y', cy, by.delta));
  return { dx: bx.delta, dy: by.delta, guides, snappedX: bx.won, snappedY: by.won };
}

/** 吸附門檻：以約 1.2% 的長邊（夾 6–12px）換算成兩軸的 % */
export function snapThresholds(stageW: number, stageH: number): { thrX: number; thrY: number } {
  const px = clamp(0.012 * Math.max(stageW, stageH), 6, 12);
  return { thrX: stageW > 0 ? (px / stageW) * 100 : 1.2, thrY: stageH > 0 ? (px / stageH) * 100 : 1.2 };
}

/** 吸附狀態的識別字串（用於「剛吸上」時才震動一次） */
export function guideKey(guides: Guide[]): string {
  return guides
    .map((g) => `${g.axis}${g.pos.toFixed(2)}`)
    .sort()
    .join('|');
}

/* ───────────────────────── 復原 / 重做 ───────────────────────── */

export interface History<T> {
  /** 目前狀態 */
  current(): T;
  /** 內容有變才推入；回傳是否推入 */
  push(state: T): boolean;
  undo(): T | undefined;
  redo(): T | undefined;
  canUndo(): boolean;
  canRedo(): boolean;
  reset(initial: T): void;
  /** 堆疊內的狀態數（含目前） */
  size(): number;
}

export function createHistory<T>(initial: T, limit = HISTORY_LIMIT, eq: (a: T, b: T) => boolean = (a, b) => JSON.stringify(a) === JSON.stringify(b)): History<T> {
  let stack: T[] = [initial];
  let idx = 0;
  return {
    current: () => stack[idx] as T,
    push(state) {
      if (eq(stack[idx] as T, state)) return false;
      stack = stack.slice(0, idx + 1);
      stack.push(state);
      if (stack.length > limit) stack.shift();
      idx = stack.length - 1;
      return true;
    },
    undo() {
      if (idx <= 0) return undefined;
      idx--;
      return stack[idx];
    },
    redo() {
      if (idx >= stack.length - 1) return undefined;
      idx++;
      return stack[idx];
    },
    canUndo: () => idx > 0,
    canRedo: () => idx < stack.length - 1,
    reset(initial) {
      stack = [initial];
      idx = 0;
    },
    size: () => stack.length
  };
}

/* ───────────────────────── 版面快照 ───────────────────────── */

export type LayoutScope = 'idle' | 'confirm';

export interface ItemGeom {
  x: number;
  y: number;
  scale: number;
  visible: boolean;
}
type GroupGeom = Record<string, ItemGeom>;
/** 橫向（idle / confirm）必有；直向（idleP / confirmP）設定裡有才有 */
export type LayoutSnapshot = Record<LayoutScope, GroupGeom> & Partial<Record<'idleP' | 'confirmP', GroupGeom>>;

type LayoutSource = Pick<Settings, 'idle' | 'confirm'> & Partial<Pick<Settings, 'idleP' | 'confirmP'>>;

const SNAP_KEYS = ['idle', 'confirm', 'idleP', 'confirmP'] as const;

export function takeSnapshot(s: LayoutSource): LayoutSnapshot {
  const out: LayoutSnapshot = { idle: {}, confirm: {} };
  for (const key of SNAP_KEYS) {
    const group = s[key] as unknown as Record<string, { x: number; y: number; scale: number; visible: boolean }> | undefined;
    if (!group) continue; // 直向版面不存在（舊資料）→ 快照不含
    const dst: GroupGeom = {};
    for (const id of Object.keys(group)) {
      const it = group[id]!;
      dst[id] = { x: it.x, y: it.y, scale: it.scale, visible: it.visible };
    }
    out[key] = dst;
  }
  return out;
}

export function snapshotToPatch(snap: LayoutSnapshot): DeepPartial<Settings> {
  const patch: Record<string, GroupGeom> = {};
  for (const key of SNAP_KEYS) {
    const g = snap[key];
    if (!g) continue;
    const dst: GroupGeom = {};
    for (const id of Object.keys(g)) dst[id] = { ...g[id]! };
    patch[key] = dst;
  }
  return patch as unknown as DeepPartial<Settings>;
}

export function snapshotsEqual(a: LayoutSnapshot, b: LayoutSnapshot): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/* ───────────────────────── 工具列位置 ───────────────────────── */

function overlapArea(a: { t: number; b: number }, r: PxRect | null, viewW: number): number {
  if (!r) return 0;
  const top = Math.max(a.t, r.t);
  const bot = Math.min(a.b, r.t + r.h);
  if (bot <= top) return 0;
  return (bot - top) * Math.min(r.w, viewW);
}

/**
 * 工具列貼上緣還是下緣：不要蓋住選取中的元件。
 * 目前位置沒有遮到 → 維持（避免跳動）；遮到 → 換到遮得較少的一側（兩側都遮就選面積較小者）。
 */
export function chooseToolbarSide(sel: PxRect | null, barH: number, viewH: number, viewW: number, current: 'top' | 'bottom'): 'top' | 'bottom' {
  if (!sel) return current;
  const top = overlapArea({ t: 0, b: barH }, sel, viewW);
  const bottom = overlapArea({ t: viewH - barH, b: viewH }, sel, viewW);
  const cur = current === 'top' ? top : bottom;
  if (cur === 0) return current;
  if (top === bottom) return sel.t + sel.h / 2 > viewH / 2 ? 'top' : 'bottom';
  return top < bottom ? 'top' : 'bottom';
}


/** 沒有選取元件時：選一側，使工具列蓋住的元件總面積最小（平手維持目前） */
export function chooseSideForRects(rects: PxRect[], barH: number, viewH: number, viewW: number, current: 'top' | 'bottom'): 'top' | 'bottom' {
  let top = 0;
  let bottom = 0;
  for (const r of rects) {
    top += overlapArea({ t: 0, b: barH }, r, viewW);
    bottom += overlapArea({ t: viewH - barH, b: viewH }, r, viewW);
  }
  if (top === bottom) return current;
  return top < bottom ? 'top' : 'bottom';
}

/* ───────────────────────── 顯示格式 ───────────────────────── */

export function fmtPct(v: number): string {
  return (Math.round(v * 10) / 10).toFixed(1);
}
export function fmtScale(v: number): string {
  return (Math.round(v * 100) / 100).toFixed(2);
}
