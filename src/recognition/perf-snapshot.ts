/**
 * 「上次效能檢測結果」的持久化與摘要（純函式＋可注入 storage，可直接單元測試）。
 *
 * 為什麼存在：
 *  - 效能檢測頁與調參頁的「運算後端」下拉選單要互相對得上：檢測完要能在調參頁看到
 *    「上次檢測推薦：webgl（比目前快 3.2 倍）」並一鍵採用；重新載入頁面後也要還在。
 *  - 存在 localStorage 的專用鍵（不是 settings），所以不會污染「設定匯出 / 匯入」。
 *
 * 另外提供 pendingBackendReload：判斷「設定的後端與實際執行的後端不同，需要重新載入才生效」，
 * 後台外殼用它決定要不要顯示頂端黏住的提示列。
 */
import type { BenchBackend, BenchmarkReport } from '../contracts';
import { rankResults } from './perf-stats';

export const PERF_SNAPSHOT_KEY = 'faceclock.perf.lastBench.v1';

export interface PerfSnapshot {
  v: 1;
  /** 檢測完成時間（ms） */
  at: number;
  /** 當時選的取樣張數（每個後端） */
  frames: number;
  report: BenchmarkReport;
}

type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

function defaultStorage(): StorageLike | null {
  try {
    return (globalThis as { localStorage?: Storage }).localStorage ?? null;
  } catch {
    return null;
  }
}

function isSnapshot(x: unknown): x is PerfSnapshot {
  if (!x || typeof x !== 'object') return false;
  const o = x as Partial<PerfSnapshot>;
  return o.v === 1 && typeof o.at === 'number' && typeof o.frames === 'number' && !!o.report && Array.isArray((o.report as BenchmarkReport).results) && typeof (o.report as BenchmarkReport).current === 'string';
}

export function loadPerfSnapshot(storage: StorageLike | null = defaultStorage()): PerfSnapshot | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(PERF_SNAPSHOT_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    return isSnapshot(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** 上次完整檢測的推薦後端（auto 模式用）；沒有有效結果為 null。可注入 storage 方便測試。 */
export function recommendedBackend(storage: StorageLike | null = defaultStorage()): BenchBackend | null {
  const snap = loadPerfSnapshot(storage);
  return snap ? rankResults(snap.report.results, snap.report.current).best : null;
}

const listeners = new Set<() => void>();
/** 結果更新（或清除）時通知（同一個頁面內的調參頁 / 入口卡片即時刷新） */
export function onPerfSnapshot(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

/** 儲存一次完整（未取消）的檢測結果。已取消或沒有任何有效後端的結果不存（避免用不完整的數字誤導推薦）。 */
export function savePerfSnapshot(snap: PerfSnapshot, storage: StorageLike | null = defaultStorage()): boolean {
  if (snap.report.cancelled) return false;
  if (!rankResults(snap.report.results, snap.report.current).best) return false;
  if (!storage) return false;
  try {
    storage.setItem(PERF_SNAPSHOT_KEY, JSON.stringify(snap));
  } catch {
    return false;
  }
  for (const cb of [...listeners]) {
    try {
      cb();
    } catch {
      /* 訂閱者的錯誤不影響其他人 */
    }
  }
  return true;
}

export function clearPerfSnapshot(storage: StorageLike | null = defaultStorage()): void {
  try {
    storage?.removeItem(PERF_SNAPSHOT_KEY);
  } catch {
    /* ignore */
  }
  for (const cb of [...listeners]) cb();
}

export interface SnapshotSummary {
  has: boolean;
  /** 檢測時間 */
  at: number;
  /** 推薦後端；沒有有效結果為 null */
  best: BenchBackend | null;
  /** 目前實際執行的後端已是最快（或差距 < 10%） */
  liveIsBest: boolean;
  /** 推薦者比目前實際執行的快幾倍（>1 才有意義） */
  vsLive: number;
  /** 各後端實測的可達幀率（只含有效量測） */
  fpsByBackend: Partial<Record<BenchBackend, number>>;
  /** 一句話（顯示在調參頁後端選單旁 / 入口卡片） */
  text: string;
  /** 是否值得顯示「採用」鈕：設定的後端不是推薦者（且不是「auto 而且已經跑在最快的」） */
  canAdopt: boolean;
}

const EMPTY: SnapshotSummary = { has: false, at: 0, best: null, liveIsBest: false, vsLive: 1, fpsByBackend: {}, text: '', canAdopt: false };

/**
 * 以「現在實際執行的後端 live」與「設定的偏好 pref」重新解讀上次檢測結果。
 * 例：「上次檢測推薦：webgl（比目前快 3.2 倍）」「上次檢測：目前使用的 webgl 已是最快」。
 */
export function summarizeSnapshot(snap: PerfSnapshot | null, live: string, pref: string): SnapshotSummary {
  if (!snap) return EMPTY;
  const liveBackend = live || snap.report.current;
  const rank = rankResults(snap.report.results, liveBackend);
  const fpsByBackend: SnapshotSummary['fpsByBackend'] = {};
  for (const r of rank.rows) if (r.rank > 0 && r.fps) fpsByBackend[r.backend] = r.fps;
  const best = rank.best;
  if (!best) return { ...EMPTY, has: true, at: snap.at, text: '上次檢測沒有量到有效的結果。' };
  const vsLive = rank.bestVsCurrent;
  const liveIsBest = rank.currentIsBest;
  let text: string;
  if (liveIsBest && (pref === 'auto' || pref === liveBackend)) {
    text = `上次檢測：目前使用的 ${liveBackend} 已是最快${fpsByBackend[liveBackend as BenchBackend] ? `（約 ${fpsByBackend[liveBackend as BenchBackend]} 幀/秒）` : ''}。`;
  } else if (pref === best && pref !== liveBackend) {
    text = `上次檢測推薦：${best}（已設定，重新載入頁面後生效）。`;
  } else {
    text = `上次檢測推薦：${best}${vsLive > 1 ? `（比目前快 ${vsLive.toFixed(1)} 倍）` : ''}。`;
  }
  const canAdopt = pref !== best && !(pref === 'auto' && liveIsBest);
  return { has: true, at: snap.at, best, liveIsBest, vsLive, fpsByBackend, text, canAdopt };
}

/* ───────────── 「需重新載入才生效」 ───────────── */

let bootPref: string | null = null;
/** 記下「這次頁面載入時」的後端偏好（後台第一次開啟時呼叫；之後的改動才算「待重新載入」） */
export function noteBootBackendPref(pref: string): void {
  if (bootPref === null) bootPref = pref;
}
export function getBootBackendPref(): string | null {
  return bootPref;
}
/** 測試用 */
export function _resetBootBackendPref(): void {
  bootPref = null;
}

/**
 * 設定的後端偏好 pref 自載入以來改過，而且實際執行的後端 live 還不是它 → 需要重新載入才會生效。
 * （pref 改成 auto 時我們不知道 auto 會挑誰，一律視為需重新載入。）
 */
export function pendingBackendReload(pref: string, boot: string | null, live: string): boolean {
  if (boot === null || pref === boot) return false;
  if (pref !== 'auto' && live === pref) return false;
  return true;
}
