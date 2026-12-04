/**
 * Kiosk 版面純函式（無 DOM，可用 vitest 測試）。
 *
 * 基準單位 --u：
 *   u = min(舞台高 / 10, 舞台寬 / 22)
 * 由 spec v4.0 預設版面反推：confirmTime 位於 x=21.6%（可用寬度只有 2×21.6% = 43.2% 舞台寬），
 * 且 scale=2.38，其「HH:mm」＋小字秒數約 3.3em 寬，所以 u 不可大於 ≈ 5%×舞台寬；
 * 取 W/22（≈4.5%）留出邊距。高度端用 H/10 避免在較高的螢幕（16:10 等）上字級過大。
 */
export function computeUnit(stageW: number, stageH: number): number {
  if (!(stageW > 0) || !(stageH > 0)) return 0;
  return Math.min(stageH / 10, stageW / 22);
}

/**
 * 名字可用寬度：以名字中心 x（舞台寬 %）到「最近的視窗邊界」距離的 2 倍，再扣掉兩側安全邊距。
 * 名字以中心點為錨，所以左右對稱地展開；取較近邊界才不會超出右（或左）邊界。
 */
export function availableNameWidth(centerXPct: number, stageW: number, marginPx: number): number {
  const x = Math.min(100, Math.max(0, centerXPct));
  const nearest = (Math.min(x, 100 - x) / 100) * stageW;
  return Math.max(0, 2 * (nearest - marginPx));
}

export interface Box {
  l: number;
  r: number;
  t: number;
  b: number;
}

/**
 * 名字左側「障礙物」（徽章 / 時間 / 日期…）限制的最大寬度。
 * 名字以中心 x 為錨左右對稱展開；只有「垂直範圍與名字重疊、且整個位於名字中心左側」的元件會擋到名字的左緣。
 * 無障礙物 → Infinity。
 */
export function widthLimitByLeftObstacles(centerX: number, nameTop: number, nameBottom: number, obstacles: Box[], gap: number): number {
  let limitLeft = -Infinity;
  for (const o of obstacles) {
    if (o.b <= nameTop || o.t >= nameBottom) continue; // 垂直方向沒有重疊
    if (o.r > centerX) continue; // 橫跨/在名字中心右側：版面本身重疊，無法靠縮字解決
    limitLeft = Math.max(limitLeft, o.r);
  }
  if (limitLeft === -Infinity) return Infinity;
  return Math.max(0, 2 * (centerX - limitLeft - gap));
}

/** 安全邊距：舞台寬的 3.5%（至少 8px） */
export function nameSafeMargin(stageW: number): number {
  return Math.max(8, stageW * 0.035);
}

/**
 * 等比縮小倍率（只縮不放）。結果向下取到 3 位小數，避免四捨五入造成 1px 溢出。
 * @param naturalWidth 以「倍率 1」排版時名字的實際寬度（px）
 * @param available   可用寬度（px）
 */
export function fitFactor(naturalWidth: number, available: number, minFactor = 0.12): number {
  if (!(naturalWidth > 0)) return 1;
  if (!(available > 0)) return minFactor;
  if (naturalWidth <= available) return 1;
  const f = Math.floor((available / naturalWidth) * 1000) / 1000;
  return Math.max(minFactor, Math.min(1, f));
}

/* ───────────── 倒數進度條發光：多段漸層羽化 ───────────── */

const GLOW_BLUR_MUL = [0.6, 1.4, 2.6, 4.2] as const;
const GLOW_ALPHA_MUL = [0.95, 0.6, 0.35, 0.18] as const;

export interface GlowLayer {
  blurPx: number;
  alpha: number;
}

/**
 * 回傳 4 層（由濃到淡、由小到大）的發光層。
 * @param glow 基準模糊半徑 px（0 = 無發光）
 * @param softness 0–100，越高每層擴散越大（更柔）
 * @param opacity 0–100，整體發光不透明度
 */
export function glowLayers(glow: number, softness: number, opacity: number): GlowLayer[] {
  const g = Math.max(0, glow);
  const o = Math.min(100, Math.max(0, opacity)) / 100;
  if (g <= 0 || o <= 0) return [];
  const soft = 0.5 + Math.min(100, Math.max(0, softness)) / 100;
  return GLOW_BLUR_MUL.map((m, i) => ({
    blurPx: round1(g * m * soft),
    alpha: round3(o * GLOW_ALPHA_MUL[i]!)
  }));
}

/** 產生 box-shadow 字串；顏色取自 CSS 變數 --vc（"r g b" 三元組，隨 variant 變色） */
export function glowBoxShadow(glow: number, softness: number, opacity: number): string {
  const layers = glowLayers(glow, softness, opacity);
  if (!layers.length) return 'none';
  return layers.map((l) => `0 0 ${l.blurPx}px rgb(var(--vc) / ${l.alpha})`).join(', ');
}

/* ───────────── 確認畫面 edge-aura：四周柔和光暈 ───────────── */

export interface AuraLayer {
  /** 以 --u 為單位 */
  blurU: number;
  spreadU: number;
  alpha: number;
}

const AURA_DEF = [
  { blurU: 0.9, spreadU: 0.0, a: 0.62 },
  { blurU: 2.2, spreadU: 0.25, a: 0.42 },
  { blurU: 4.4, spreadU: 0.5, a: 0.28 },
  { blurU: 7.6, spreadU: 0.7, a: 0.17 }
] as const;

/** intensity 0–100。0 → 無層 */
export function auraLayers(intensity: number): AuraLayer[] {
  const k = Math.min(100, Math.max(0, intensity)) / 100;
  if (k <= 0) return [];
  return AURA_DEF.map((d) => ({ blurU: d.blurU, spreadU: d.spreadU, alpha: round3(d.a * k * 1.45) }));
}

export function auraBoxShadow(intensity: number): string {
  const layers = auraLayers(intensity);
  if (!layers.length) return 'none';
  return layers
    .map((l) => `inset 0 0 calc(var(--u) * ${l.blurU}) calc(var(--u) * ${l.spreadU}) rgb(var(--vc) / ${Math.min(1, l.alpha)})`)
    .join(', ');
}

/* ───────────── 冷卻倒數 ───────────── */

/** 剩餘毫秒 → 顯示秒數（向上取整，最小 0） */
export function remainingSeconds(remainingMs: number): number {
  if (!(remainingMs > 0)) return 0;
  return Math.ceil(remainingMs / 1000);
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}
function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}
