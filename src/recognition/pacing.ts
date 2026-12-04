/**
 * 推論迴圈配速（純函式，時間由呼叫端注入，可完整單元測試）。
 *
 * 每處理完一幀，迴圈要決定「休息多久再取下一幀」。三個因素取最大者：
 *   1. 頻率設定：目標週期 1000/fps − 這一幀已花的時間（detectFps / idleDetectFps；boost 時視為 0 = 不限）
 *   2. 最大佔用比例（maxLoadPct，10–100）：忙碌占比 ≤ p% → 休息 ≥ busy × (1−p)/p
 *   3. 最低讓出時間（minYield）：至少讓 UI 執行緒喘口氣，8–60ms（依推論時間）
 *
 * 「忙碌時間」= 取幀＋推論＋閘門＋觸發處理的牆鐘時間（含等待 GPU 回傳；不含休息）。這是「占比」而不是真正的
 * CPU 使用率（瀏覽器沒有提供），但足以限制連續滿載造成的發燙。
 *
 * 「有人臉就全速」（boostOnFace）：閘門狀態是 far / not-frontal / eyes-closed / not-gazing / holding / matching 其一，
 * 或剛離開不久（BOOST_LINGER_MS 內）。no-face 與 locked（已打完卡、等人離開）都不加速，避免站著不動時整天滿載。
 *
 * 計時精度：閘門的 gazeHoldMs / graceMs / rearmAbsentMs / staleGapMs 全部用毫秒時間戳判斷（不是幀數），
 * 所以提高幀率只會讓判斷更細，不會改變時間語意；幀數相關的平滑（EAR 3 幀平均）改為「至少 3 幀且涵蓋 windowMs」，
 * 見 metrics.ts 的 EarSmoother。
 */
import type { GateState } from '../contracts';

export const MIN_LOAD_PCT = 10;
export const MAX_LOAD_PCT = 100;
/** 臉剛消失後繼續維持全速的毫秒數（臉部短暫被擋、偵測偶爾漏掉時不要立刻降速） */
export const BOOST_LINGER_MS = 1500;
/** 絕對下限：設定值異常時的保底（fps ≥ 0.5） */
const MIN_FPS = 0.5;

export type PaceLimit = 'setting' | 'inference' | 'load';

export interface PaceConfig {
  detectFps: number;
  idleDetectFps: number;
  maxLoadPct?: number;
  boostOnFace?: boolean;
}

/** 把任意輸入整理成合法的佔用比例（未設定 / 非數字 → 100） */
export function normalizeLoadPct(v: unknown): number {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  if (!Number.isFinite(n)) return MAX_LOAD_PCT;
  return Math.min(MAX_LOAD_PCT, Math.max(MIN_LOAD_PCT, n));
}

/** 這個閘門狀態算不算「有人在鏡頭前、值得全速」 */
export function isFaceActiveState(state: GateState): boolean {
  return state !== 'no-face' && state !== 'locked';
}

/** 是否進入全速：boostOnFace 開啟，且（現在有人臉狀態 或 剛離開不到 BOOST_LINGER_MS） */
export function shouldBoost(cfg: Pick<PaceConfig, 'boostOnFace'>, state: GateState, nowMs: number, lastFaceActiveAt: number): boolean {
  if (cfg.boostOnFace === false) return false;
  if (isFaceActiveState(state)) return true;
  return lastFaceActiveAt > 0 && nowMs - lastFaceActiveAt <= BOOST_LINGER_MS;
}

/** 目標幀率（boost 時回傳 0 代表「不設上限」） */
export function targetFps(cfg: PaceConfig, mode: 'active' | 'idle', boosted: boolean): number {
  if (boosted) return 0;
  const raw = mode === 'idle' ? cfg.idleDetectFps : cfg.detectFps;
  return Math.max(MIN_FPS, Number.isFinite(raw) ? raw : MIN_FPS);
}

/** 最低讓出時間：8–60ms，推論越慢讓越多（約推論時間的 10%） */
export function minYieldMs(infEmaMs: number): number {
  const base = Number.isFinite(infEmaMs) ? infEmaMs * 0.1 : 0;
  return Math.min(60, Math.max(8, base));
}

export interface PaceInput {
  cfg: PaceConfig;
  mode: 'active' | 'idle';
  boosted: boolean;
  /** 這一幀從開始到處理完已花的毫秒（忙碌時間） */
  spentMs: number;
  /** 平均推論毫秒（EMA；用來決定最低讓出時間） */
  infEmaMs: number;
}

export interface PaceDecision {
  /** 接下來要休息的毫秒 */
  waitMs: number;
  /** 目標幀率（0 = 不限） */
  targetFps: number;
  boosted: boolean;
  limit: PaceLimit;
  maxLoadPct: number;
}

/** 決定這一幀之後要休息多久，以及目前幀率主要受誰限制。 */
export function decideWait(i: PaceInput): PaceDecision {
  const pct = normalizeLoadPct(i.cfg.maxLoadPct);
  const fps = targetFps(i.cfg, i.mode, i.boosted);
  const spent = Math.max(0, i.spentMs);
  const periodWait = fps > 0 ? 1000 / fps - spent : 0;
  const loadWait = pct >= MAX_LOAD_PCT ? 0 : (spent * (100 - pct)) / pct;
  const yieldWait = minYieldMs(i.infEmaMs);
  const waitMs = Math.max(periodWait, loadWait, yieldWait);
  let limit: PaceLimit = 'inference';
  if (waitMs > yieldWait + 0.5) limit = loadWait >= periodWait ? 'load' : 'setting';
  return { waitMs, targetFps: fps, boosted: i.boosted, limit, maxLoadPct: pct };
}

/**
 * 預測「照目前設定」可達的幀率（說明文字與測試用）。
 * busyMs＝每幀忙碌毫秒；targetFps=0 代表不限。
 */
export function predictFps(opts: { busyMs: number; targetFps: number; maxLoadPct?: number; infMs?: number }): number {
  const busy = Math.max(1, opts.busyMs);
  const d = decideWait({
    cfg: { detectFps: opts.targetFps || 1000, idleDetectFps: opts.targetFps || 1000, maxLoadPct: opts.maxLoadPct },
    mode: 'active',
    boosted: opts.targetFps === 0,
    spentMs: busy,
    infEmaMs: opts.infMs ?? busy
  });
  return 1000 / (busy + d.waitMs);
}
