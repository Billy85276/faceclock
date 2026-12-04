import type { PowerMode } from '../contracts';

/**
 * 電源 / 防烙印的純函式（無 DOM、無全域時鐘，可注入 now / rng，vitest 可直接測）。
 */

/** 休眠中被喚醒後，無活動多久回到休眠（ms） */
export const TEMP_WAKE_MS = 20_000;

/** "HH:mm" → 當日第幾分鐘（0–1439）。格式錯誤回傳 fallback。 */
export function parseHHmm(s: string, fallback = 0): number {
  const m = /^\s*(\d{1,2}):(\d{2})\s*$/.exec(s ?? '');
  if (!m) return fallback;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return fallback;
  return h * 60 + min;
}

/** epoch ms → 本地時區「當日第幾分鐘」 */
export function minutesOfDay(ts: number): number {
  const d = new Date(ts);
  return d.getHours() * 60 + d.getMinutes();
}

/**
 * 現在是否落在休眠時段 [start, end)。支援跨午夜（start > end，例 22:00 → 07:00）。
 * start === end 視為「空時段」→ false（避免整天休眠）。
 */
export function isInSleepWindow(nowMinutes: number, startMinutes: number, endMinutes: number): boolean {
  if (startMinutes === endMinutes) return false;
  if (startMinutes < endMinutes) return nowMinutes >= startMinutes && nowMinutes < endMinutes;
  return nowMinutes >= startMinutes || nowMinutes < endMinutes;
}

/** 調暗遮罩不透明度 = 1 − 亮度%（亮度上限 100、下限 0；遮罩不超過 0.97 以免與休眠混淆） */
export function dimOverlayOpacity(brightnessPct: number): number {
  const b = Math.min(100, Math.max(0, Number.isFinite(brightnessPct) ? brightnessPct : 100));
  return Math.min(0.97, Math.max(0, Math.round((1 - b / 100) * 1000) / 1000));
}

export interface Shift {
  dx: number;
  dy: number;
}

/** 累計位移上限 = 3 × 每次位移像素 */
export function pixelShiftLimit(px: number): number {
  return 3 * px;
}

/**
 * 下一次像素微移：向 8 個方位之一（隨機）平移 px。
 * 任一軸累計位移若會超過 ±limit，該軸改為反向（碰邊界時反向）。保證至少有一軸變動、且絕不超出 ±limit。
 */
export function nextPixelShift(prev: Shift, px: number, limit: number, rng: () => number): Shift {
  const step = Math.max(0, px);
  const lim = Math.max(0, limit);
  if (step === 0) return { dx: prev.dx, dy: prev.dy };
  // 8 方位（排除 0,0）
  const dirs: Array<[number, number]> = [
    [-1, -1], [0, -1], [1, -1],
    [-1, 0], [1, 0],
    [-1, 1], [0, 1], [1, 1]
  ];
  const r = rng();
  const idx = Math.min(dirs.length - 1, Math.max(0, Math.floor((Number.isFinite(r) ? r : 0) * dirs.length)));
  const [ux, uy] = dirs[idx]!;
  const axis = (p: number, u: number): number => {
    if (u === 0) return p;
    let n = p + u * step;
    if (Math.abs(n) > lim) n = p - u * step; // 碰邊界 → 反向
    return Math.abs(n) > lim ? Math.max(-lim, Math.min(lim, n)) : n;
  };
  return { dx: axis(prev.dx, ux), dy: axis(prev.dy, uy) };
}

export interface ModeInput {
  nowMs: number;
  /** 最近一次活動（presence / touch / punch）時間 */
  lastActivityMs: number;
  /** 休眠時段中被喚醒後，維持「暫時喚醒」到此時間 */
  tempWakeUntilMs: number;
  /** 排程已啟用且現在處於休眠時段 */
  inSleepWindow: boolean;
  dimEnabled: boolean;
  idleDimMin: number;
}

/** 依輸入決定目前電源模式（不含 forceMode） */
export function computeMode(i: ModeInput): PowerMode {
  if (i.inSleepWindow) return i.nowMs < i.tempWakeUntilMs ? 'active' : 'sleep';
  if (i.dimEnabled && i.idleDimMin > 0 && i.nowMs - i.lastActivityMs >= i.idleDimMin * 60_000) return 'dim';
  return 'active';
}

/** 下一次「可能改變模式」的時間（ms，絕對時間）；無則 undefined（排程邊界由 30 秒輪詢處理） */
export function nextModeChangeAt(mode: PowerMode, i: ModeInput): number | undefined {
  if (i.inSleepWindow) return i.tempWakeUntilMs > i.nowMs ? i.tempWakeUntilMs : undefined;
  if (mode === 'active' && i.dimEnabled && i.idleDimMin > 0) return i.lastActivityMs + i.idleDimMin * 60_000;
  return undefined;
}

export function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n));
}
