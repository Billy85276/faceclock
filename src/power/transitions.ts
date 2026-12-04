import type { Settings } from '../contracts';

/**
 * 待機（休眠）轉場動畫的元資料與純函式（無 DOM，可用 vitest 測試）。
 *
 * 設計核心：進入待機 = 畫面縮小/收合；離開待機 = 畫面從小放大進入。
 * 實作見 overlay.ts（狀態機）與 styles/power.css（各方案的 CSS 變數表）。
 */

export type TransitionId = NonNullable<Settings['power']['transition']>;

export interface TransitionInfo {
  id: TransitionId;
  /** 後台顯示的中文名稱 */
  name: string;
  /** 一句話說明（進入 → 離開） */
  desc: string;
}

/** 轉場清單（順序即後台顯示順序；第一個為預設） */
export const TRANSITIONS: readonly TransitionInfo[] = [
  { id: 'zoom', name: '縮放', desc: '進入：畫面縮成圓角小卡後淡出；離開：從小卡放大回滿版' },
  { id: 'pulse', name: '脈衝', desc: '進入：整個畫面往內縮一下；離開：由內往外展開（沒有光暈）' },
  { id: 'iris', name: '圓形光圈', desc: '進入：像相機光圈由四周收合成一點；離開：光圈由中心向外展開' },
  { id: 'blur', name: '景深模糊', desc: '進入：畫面縮小並失焦淡出；離開：由模糊小畫面對焦放大' },
  { id: 'none', name: '無動畫', desc: '直接切換，不做轉場' }
] as const;

/* ───────────── 轉場曲線（速度變化 / 貝茲曲線） ───────────── */

export type CurveId = NonNullable<Settings['power']['transitionCurve']>;
export type Bezier = readonly [number, number, number, number];

export interface CurveInfo {
  id: CurveId;
  name: string;
  /** 一句話白話說明 */
  desc: string;
  /** 進入待機（縮小）用的曲線 */
  in: Bezier;
  /** 離開待機（放大）用的曲線 */
  out: Bezier;
}

/** 曲線預設組（順序即後台顯示順序；custom 的 in/out 由使用者的 4 個數值決定，這裡只放預設值） */
export const CURVES: readonly CurveInfo[] = [
  { id: 'soft', name: '柔順', desc: '起步輕、收尾柔，最耐看（預設）', in: [0.45, 0, 0.2, 1], out: [0.16, 0.84, 0.3, 1] },
  { id: 'ease', name: '緩入緩出', desc: '頭尾都慢、中間快，標準的平滑感', in: [0.65, 0, 0.35, 1], out: [0.65, 0, 0.35, 1] },
  { id: 'out', name: '快進慢收', desc: '一開始很快、尾端慢慢停下，俐落', in: [0.05, 0.7, 0.1, 1], out: [0.05, 0.7, 0.1, 1] },
  { id: 'spring', name: '彈性', desc: '進入前先微微反向、離開時稍微衝過頭再回彈', in: [0.36, 0, 0.66, -0.4], out: [0.34, 1.45, 0.64, 1] },
  { id: 'linear', name: '等速', desc: '速度不變（比較機械）', in: [0, 0, 1, 1], out: [0, 0, 1, 1] },
  { id: 'custom', name: '自訂', desc: '自己調 4 個控制點（進入與離開共用）', in: [0.4, 0, 0.2, 1], out: [0.4, 0, 0.2, 1] }
] as const;

export const DEFAULT_CURVE: CurveId = 'soft';
export const DEFAULT_CUSTOM_BEZIER: Bezier = [0.4, 0, 0.2, 1];

const CURVE_IDS = new Set<string>(CURVES.map((c) => c.id));

export function resolveCurveId(v: unknown): CurveId {
  return typeof v === 'string' && CURVE_IDS.has(v) ? (v as CurveId) : DEFAULT_CURVE;
}

/** 夾住貝茲控制點：x 必須在 0–1（CSS 規定），y 允許 −1–2（可做出回彈/衝過頭） */
export function clampBezier(b: ReadonlyArray<unknown>): Bezier {
  const f = (v: unknown, lo: number, hi: number, d: number): number => {
    const n = typeof v === 'number' ? v : Number(v);
    return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d;
  };
  return [f(b[0], 0, 1, 0.4), f(b[1], -1, 2, 0), f(b[2], 0, 1, 0.2), f(b[3], -1, 2, 1)];
}

const r3 = (n: number): string => String(Math.round(n * 1000) / 1000);
export function bezierCss(b: Bezier): string {
  return `cubic-bezier(${r3(b[0])}, ${r3(b[1])}, ${r3(b[2])}, ${r3(b[3])})`;
}

/** 依設定算出「進入 / 離開」兩條曲線（CSS cubic-bezier 字串，直接塞進 --e-in / --e-out） */
export function resolveCurve(p: Pick<Settings['power'], 'transitionCurve' | 'curveX1' | 'curveY1' | 'curveX2' | 'curveY2'>): { id: CurveId; inCss: string; outCss: string; bezierIn: Bezier; bezierOut: Bezier } {
  const id = resolveCurveId(p.transitionCurve);
  if (id === 'custom') {
    const b = clampBezier([p.curveX1, p.curveY1, p.curveX2, p.curveY2]);
    return { id, inCss: bezierCss(b), outCss: bezierCss(b), bezierIn: b, bezierOut: b };
  }
  const c = CURVES.find((x) => x.id === id) as CurveInfo;
  return { id, inCss: bezierCss(c.in), outCss: bezierCss(c.out), bezierIn: c.in, bezierOut: c.out };
}

/** 待機時鐘「秒數」的版面係數：與常駐畫面一致（字級 = 分鐘字級 × secondsScale，前方有 0.14em 間距與冒號） */
export const SLEEP_SEC_GAP_EM = 0.18;
/**
 * 待機時鐘（含秒數）的文字寬度 ÷ 字級。mainRatio = 「時:分」那段，colonSecRatio = 「:00」的寬度比。
 * 沒顯示秒數時就是 mainRatio。
 */
export function sleepClockWidthRatio(mainRatio: number, colonSecRatio: number, secScale: number, showSeconds: boolean): number {
  if (!showSeconds) return mainRatio;
  const k = Number.isFinite(secScale) ? Math.min(1, Math.max(0.2, secScale)) : 0.5;
  return mainRatio + k * (colonSecRatio + SLEEP_SEC_GAP_EM);
}

export const DEFAULT_TRANSITION: TransitionId = 'zoom';
export const DEFAULT_TRANSITION_MS = 700;
export const DEFAULT_SLEEP_CLOCK_SCALE = 2.2;

export const TRANSITION_MS_MIN = 300;
export const TRANSITION_MS_MAX = 1500;
export const SLEEP_CLOCK_SCALE_MIN = 0.5;
export const SLEEP_CLOCK_SCALE_MAX = 6;

const IDS = new Set<string>(TRANSITIONS.map((t) => t.id));

export function isTransitionId(v: unknown): v is TransitionId {
  return typeof v === 'string' && IDS.has(v);
}

export function resolveTransition(v: unknown): TransitionId {
  return isTransitionId(v) ? v : DEFAULT_TRANSITION;
}

function clampNum(v: unknown, lo: number, hi: number, fallback: number): number {
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(hi, Math.max(lo, n));
}

export function clampTransitionMs(v: unknown): number {
  return clampNum(v, TRANSITION_MS_MIN, TRANSITION_MS_MAX, DEFAULT_TRANSITION_MS);
}

export function clampClockScale(v: unknown): number {
  return clampNum(v, SLEEP_CLOCK_SCALE_MIN, SLEEP_CLOCK_SCALE_MAX, DEFAULT_SLEEP_CLOCK_SCALE);
}

/** 休眠時鐘的基準字級係數（相對 --u），與舊版 1.15 相同；scale=1 即舊版大小 */
export const SLEEP_CLOCK_BASE_K = 1.15;
/** 時鐘寬度最多占視窗寬度的比例 / 高度最多占視窗高度的比例（含像素微移與字距的餘裕） */
export const SLEEP_CLOCK_MAX_W_FRAC = 0.9;
export const SLEEP_CLOCK_MAX_H_FRAC = 0.62;

/**
 * 計算待機時鐘字級（px）：期望字級 = u × 1.15 × scale，但絕不讓文字寬/高超出視窗。
 * @param unit               kiosk 基準單位 u（px）
 * @param scale              使用者倍率（0.5–6）
 * @param textWidthRatio     該時間字串「寬度 ÷ 字級」（例 5 個字約 2.7）；0/未知則只受高度限制
 * @param boxW / boxH        視窗（覆蓋層）寬高
 */
export function fitClockFontPx(unit: number, scale: number, textWidthRatio: number, boxW: number, boxH: number): number {
  const u = unit > 0 ? unit : 36;
  let px = u * SLEEP_CLOCK_BASE_K * clampClockScale(scale);
  if (boxH > 0) px = Math.min(px, boxH * SLEEP_CLOCK_MAX_H_FRAC);
  if (boxW > 0 && textWidthRatio > 0) px = Math.min(px, (boxW * SLEEP_CLOCK_MAX_W_FRAC) / textWidthRatio);
  return Math.max(8, Math.floor(px * 10) / 10);
}

/** 離開待機時，轉場完成後再多等的緩衝（ms），避免計時器早於 CSS 轉場結束 */
export const TRANSITION_SETTLE_MS = 90;

/** 調暗遮罩的淡入/淡出時長（沿用舊版約 1.5s / 0.25s 的手感，隨轉場時長縮放；none = 瞬間） */
export function dimFadeMs(tx: TransitionId, ms: number, direction: 'darken' | 'wake'): number {
  if (tx === 'none') return 0;
  const t = clampTransitionMs(ms);
  return direction === 'darken' ? Math.round(t * 2) : Math.round(Math.min(400, t * 0.4));
}
