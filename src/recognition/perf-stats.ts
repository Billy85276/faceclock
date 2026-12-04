/**
 * 效能檢測用的純函式：統計、排名（倍率 / 推薦）、瓶頸診斷文字。
 * 沒有任何 DOM / tfjs 相依，可直接單元測試。
 */
import type { BackendBenchResult, GateState, PaceInfo } from '../contracts';
import { minYieldMs } from './pacing';

export interface SampleStats {
  n: number;
  avg: number;
  median: number;
  p95: number;
  min: number;
  max: number;
  /** 1000 / avg */
  fps: number;
}

const round1 = (v: number) => Math.round(v * 10) / 10;

/** 百分位（最近排名法，與常見 p95 表格一致）；samples 需已排序 */
function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return NaN;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

/** 對一組毫秒取樣算平均 / 中位數 / p95 / 最小 / 最大 / 可達 fps。空陣列回傳 null。 */
export function summarizeSamples(samples: readonly number[]): SampleStats | null {
  const v = samples.filter((x) => Number.isFinite(x) && x >= 0);
  if (!v.length) return null;
  const sorted = [...v].sort((a, b) => a - b);
  const avg = v.reduce((a, b) => a + b, 0) / v.length;
  const mid = sorted.length >> 1;
  const median = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return {
    n: v.length,
    avg: round1(avg),
    median: round1(median),
    p95: round1(percentile(sorted, 95)),
    min: round1(sorted[0]),
    max: round1(sorted[sorted.length - 1]),
    fps: avg > 0 ? round1(1000 / avg) : 0
  };
}

/** 把 summarizeSamples 的結果填進 BackendBenchResult 的統計欄位 */
export function withStats(base: Pick<BackendBenchResult, 'backend'> & Partial<BackendBenchResult>, samples: readonly number[]): BackendBenchResult {
  const s = summarizeSamples(samples);
  return {
    supported: true,
    frames: samples.length,
    ...base,
    ...(s ? { avgMs: s.avg, medianMs: s.median, p95Ms: s.p95, minMs: s.min, maxMs: s.max, fps: s.fps } : {})
  };
}

export interface RankedResult extends BackendBenchResult {
  /** 排名（1 = 最快；不支援 / 無有效量測者為 0） */
  rank: number;
  /** 相對「最慢的有效後端」快幾倍（最慢者 = 1） */
  speedup?: number;
  /** 相對目前使用的後端快幾倍（>1 表示比目前快） */
  vsCurrent?: number;
  recommended: boolean;
  /** 無效原因（例如量測畫面偵測不到臉 → 數字不具代表性） */
  invalid?: string;
}

export interface Ranking {
  rows: RankedResult[];
  /** 推薦後端（最快且有效）；沒有有效結果為 null */
  best: BackendBenchResult['backend'] | null;
  slowest: BackendBenchResult['backend'] | null;
  /** 推薦者比目前使用的快幾倍；推薦者就是目前使用的（或差距 < 10%）則為 1 */
  bestVsCurrent: number;
  /** 目前使用的後端已經是最佳（或與最佳差距 < 10%） */
  currentIsBest: boolean;
}

/** 平均耗時差距小於此比例視為「一樣快」（避免量測抖動造成的誤導推薦） */
export const TIE_RATIO = 0.1;

/**
 * 排名與倍率。有效 = supported 且量到至少 1 幀、avgMs 有限、且不是 faces===0（量測畫面沒臉，只跑偵測器，數字偏低不可比）。
 * 以 avgMs 排序；最快者標 recommended。若最快者與「目前使用的後端」差距 < 10%，推薦仍給最快者但 currentIsBest=true。
 */
export function rankResults(results: readonly BackendBenchResult[], current?: string): Ranking {
  const valid = (r: BackendBenchResult) => r.supported && r.frames > 0 && Number.isFinite(r.avgMs) && (r.avgMs as number) > 0 && r.faces !== 0;
  const ok = results.filter(valid).sort((a, b) => (a.avgMs as number) - (b.avgMs as number));
  const slowest = ok.length ? ok[ok.length - 1] : undefined;
  const fastest = ok[0];
  const cur = current ? ok.find((r) => r.backend === current) : undefined;
  const rows: RankedResult[] = results.map((r) => {
    const i = ok.indexOf(r);
    const base: RankedResult = { ...r, rank: i >= 0 ? i + 1 : 0, recommended: false };
    if (i >= 0 && slowest) base.speedup = Math.round(((slowest.avgMs as number) / (r.avgMs as number)) * 10) / 10;
    if (i >= 0 && cur) base.vsCurrent = Math.round(((cur.avgMs as number) / (r.avgMs as number)) * 10) / 10;
    if (r.supported && r.frames > 0 && r.faces === 0) base.invalid = '量測畫面偵測不到人臉，數字不具代表性';
    if (i === 0) base.recommended = true;
    return base;
  });
  const bestVsCurrent = fastest && cur ? Math.round(((cur.avgMs as number) / (fastest.avgMs as number)) * 10) / 10 : 1;
  // 有指定 current 卻沒有它的有效量測（例如它被取消）→ 不能說「已是最佳」
  const currentIsBest = !!fastest && (current === undefined || (!!cur && (cur === fastest || (cur.avgMs as number) / (fastest.avgMs as number) < 1 + TIE_RATIO)));
  return { rows, best: fastest?.backend ?? null, slowest: slowest?.backend ?? null, bestVsCurrent, currentIsBest };
}

/** 「比 cpu 快 6.2 倍」之類的短句；最慢者與無效者回空字串 */
export function speedupText(row: RankedResult, slowestLabel: string | null): string {
  if (!row.speedup || !slowestLabel || row.backend === slowestLabel) return '';
  return `比 ${slowestLabel} 快 ${row.speedup.toFixed(1)} 倍`;
}

/* ───────────── 瓶頸診斷 ───────────── */

export interface PaceDiagInput {
  /** 目前實際幀率（telemetry.fps） */
  fps: number;
  /** 平均單幀推論毫秒（telemetry.inferenceMs） */
  inferenceMs: number;
  detectFps: number;
  idleDetectFps?: number;
  backend: string;
  /** 沒有 pace 資訊（舊版 / 尚未取得）時只做簡易診斷 */
  pace?: PaceInfo;
  cameraResolution?: string;
  /** 目前是否在「有臉」狀態（沒臉時推論較快，數字偏低） */
  hasFace?: boolean;
}

export interface PaceDiagnosis {
  /** 一句話結論（顯示在說明列） */
  headline: string;
  /** 補充建議 */
  tips: string[];
  /** 受誰限制 */
  limiter: 'inference' | 'setting' | 'load' | 'unknown';
  /** 純推論可達的最高幀率（1000/(推論+估計開銷)） */
  maxFps: number;
}

const fmt1 = (v: number) => (Number.isFinite(v) ? v.toFixed(1) : '—');

/**
 * 解讀「為什麼幀率上不去」。例：推論 110ms → 最多約 9 fps，調高偵測頻率無效，建議換更快的後端或降低相機解析度。
 * 開銷（取幀＋閘門）以 pace.busyMs − inferenceMs 估計；沒有 pace 時用 8ms。
 */
export function diagnosePace(i: PaceDiagInput): PaceDiagnosis {
  const inf = Math.max(1, i.inferenceMs);
  const overhead = i.pace ? Math.max(0, i.pace.busyMs - inf) : 8;
  const maxFps = 1000 / (inf + Math.min(overhead, inf)); // 開銷最多算一倍推論時間（避免離譜估計）
  const tips: string[] = [];
  const backendNote = i.backend === 'cpu' ? '目前用 cpu（純 JS，最慢）：先到「辨識調參 → 偵測與效能 → 開始效能檢測」找更快的後端。' : '';
  const limiter: PaceDiagnosis['limiter'] = i.pace ? i.pace.limit : i.inferenceMs > 1000 / Math.max(1, i.detectFps) * 0.9 ? 'inference' : 'setting';

  if (!(i.fps > 0) || !(i.inferenceMs > 0)) {
    return { headline: '尚無即時數據（辨識尚未跑起來或相機未就緒）', tips: [], limiter: 'unknown', maxFps };
  }

  if (limiter === 'inference') {
    const boosted = i.pace?.boosted;
    const headline = `幀率由推論時間決定：${Math.round(inf)} ms ≈ 最多 ${fmt1(maxFps)} fps${boosted ? '（已是全速）' : ''}，把偵測頻率調高無效。`;
    if (backendNote) tips.push(backendNote);
    tips.push('建議換更快的後端（到「辨識調參 → 偵測與效能 → 開始效能檢測」實測）或降低相機解析度（例如 480×360）。');
    if (!i.hasFace) tips.push('目前畫面沒有人臉：有臉時還要多跑臉部網格與虹膜模型，推論會更久。');
    return { headline, tips, limiter, maxFps };
  }
  if (limiter === 'load') {
    const pct = i.pace?.maxLoadPct ?? 100;
    tips.push(`最大佔用比例為 ${pct}%：調高可提升幀率，但會更耗電、更燙。`);
    return { headline: `幀率受「最大佔用比例 ${pct}%」限制（推論只需 ${Math.round(inf)} ms，最高可達約 ${fmt1(maxFps)} fps）。`, tips, limiter, maxFps };
  }
  // setting
  const target = i.pace && i.pace.targetFps > 0 ? i.pace.targetFps : i.detectFps;
  tips.push(
    maxFps > target * 1.2
      ? `推論還有餘裕（最高約 ${fmt1(maxFps)} fps）：調高偵測頻率，或開啟「有人臉時加速」讓有人臉時自動全速。`
      : '已接近推論極限，再調高偵測頻率幫助有限。'
  );
  return { headline: `幀率受偵測頻率設定限制：目標 ${fmt1(target)} fps（推論 ${Math.round(inf)} ms，最高可達約 ${fmt1(maxFps)} fps）。`, tips, limiter, maxFps };
}

/** 檢測結論的一句話（顯示在結果表上方） */
export function conclusionText(rank: Ranking, current: string, labels: Record<string, string>): string {
  if (!rank.best) return '沒有量到有效的結果（所有後端都不支援或量測失敗）。';
  const label = (b: string) => labels[b] ?? b;
  if (rank.currentIsBest) {
    return rank.rows.filter((r) => r.rank > 0).length > 1
      ? `目前使用的 ${label(current)} 已是最快（或與最快者差距 < 10%），不需要更換。`
      : `只有 ${label(rank.best)} 可用。`;
  }
  if (!rank.rows.some((r) => r.backend === current && r.rank > 0)) return `最快的是 ${label(rank.best)}；建議套用（目前使用的 ${label(current)} 沒有量到有效結果）。`;
  return `最快的是 ${label(rank.best)}，比目前使用的 ${label(current)} 快 ${rank.bestVsCurrent.toFixed(1)} 倍；建議套用。`;
}

/* ───────────── 檢測用語：取樣張數（不是辨識速度，也不是資源佔用） ───────────── */

export interface SamplePreset {
  value: 'few' | 'mid' | 'many';
  /** 下拉選單文字 */
  label: string;
  /** 每個運算後端取樣幾張畫面 */
  frames: number;
}

/** 「取樣張數」選項。張數只決定檢測要花多久、結果準不準，不影響平常的辨識速度與佔用。 */
export const SAMPLE_PRESETS: readonly SamplePreset[] = [
  { value: 'few', label: '少（12 張・較快做完）', frames: 12 },
  { value: 'mid', label: '中（24 張）', frames: 24 },
  { value: 'many', label: '多（48 張・結果最穩）', frames: 48 }
];

export const SAMPLE_HELP =
  '「取樣張數」＝檢測時，每個運算後端各拿幾張畫面來量速度。張數越多，結果越穩、檢測越久。只影響「檢測要花多久、準不準」，不影響平常的辨識速度與佔用。';

/* ───────────── 幀率上限（依推論時間） ───────────── */

/** 偵測頻率設定的絕對上限（與設定滑桿一致）。30 對這類手機已綽綽有餘，推論速度才是瓶頸 */
export const DETECT_FPS_MAX = 30;

/**
 * 依推論時間算出「實際最高幀率」＝1000 ÷（每幀忙碌毫秒＋最低讓出時間）。
 * busyMs 有值（取幀＋推論＋閘門的牆鐘時間）就以它為準，否則用推論毫秒。回傳小數 1 位；沒有有效推論時間回傳 0。
 */
export function fpsCeiling(inferenceMs: number, busyMs?: number): number {
  if (!Number.isFinite(inferenceMs) || inferenceMs <= 0) return 0;
  const busy = Math.max(inferenceMs, Number.isFinite(busyMs as number) ? (busyMs as number) : 0);
  return Math.round((1000 / (busy + minYieldMs(inferenceMs))) * 10) / 10;
}

export interface FpsCapAdvice {
  /** 依目前推論時間的實際上限（幀/秒）；沒資料為 0 */
  ceiling: number;
  /** 建議把偵測頻率設在多少以內（1–30 的整數） */
  suggested: number;
  /** 使用者設的偵測頻率是否超過實際上限（設更高也不會更快） */
  over: boolean;
  /** 一句話（直接顯示在介面） */
  text: string;
}

/** 「依你目前的推論時間，實際上限約 N 幀/秒，設更高不會更快」 */
export function fpsCapAdvice(i: { detectFps: number; inferenceMs: number; busyMs?: number }): FpsCapAdvice {
  const ceiling = fpsCeiling(i.inferenceMs, i.busyMs);
  if (!(ceiling > 0)) {
    return { ceiling: 0, suggested: DETECT_FPS_MAX, over: false, text: '等辨識跑起來後，這裡會依推論時間算出「實際上限」。' };
  }
  const suggested = Math.max(1, Math.min(DETECT_FPS_MAX, Math.floor(ceiling)));
  const over = i.detectFps > ceiling * 1.1;
  const head = `依你目前的推論時間（${Math.round(i.inferenceMs)} ms），實際上限約 ${ceiling.toFixed(1)} 幀/秒，設更高不會更快。`;
  const tail = over ? `你設的 ${i.detectFps} 已超過上限，建議 ${suggested} 以內。` : `你設的 ${i.detectFps} 沒有超過。`;
  return { ceiling, suggested, over, text: `${head}${tail}` };
}

/* ───────────── 目前配速狀態（待命 / 全速） ───────────── */

export interface PaceStateInput {
  fps: number;
  pace?: PaceInfo;
  gateState?: GateState;
  faceCount?: number;
  detectFps: number;
  boostOnFace?: boolean;
}
export interface PaceState {
  mode: 'boost' | 'standby' | 'unknown';
  /** 例：「全速中 9.1 幀/秒 · 實際占用約 78%（上限 80%）」「待命 6.0 幀/秒」 */
  text: string;
  /** 實際占用（忙碌時間占比，%）；全速以外為 undefined */
  loadPct?: number;
}

/** 把 telemetry 的 pace 翻成白話：現在是「待命」還是「全速中」，全速時實際占用多少 */
export function describePaceState(i: PaceStateInput): PaceState {
  if (!(i.fps > 0) || !i.pace) return { mode: 'unknown', text: '—（辨識尚未跑起來或相機未就緒）' };
  const fps = i.fps.toFixed(1);
  if (i.pace.boosted) {
    const load = Math.max(0, Math.min(100, Math.round((i.fps * i.pace.busyMs) / 10)));
    return { mode: 'boost', loadPct: load, text: `全速中 ${fps} 幀/秒 · 實際占用約 ${load}%（上限 ${i.pace.maxLoadPct}%）` };
  }
  if ((i.faceCount ?? 0) > 0 && i.boostOnFace === false) return { mode: 'standby', text: `一般速度 ${fps} 幀/秒（「有人臉時加速」已關閉，一律照偵測頻率 ${i.detectFps}）` };
  if (i.gateState === 'locked') return { mode: 'standby', text: `待命 ${fps} 幀/秒（剛打完卡，等人離開鏡頭，不全速）` };
  return { mode: 'standby', text: `待命 ${fps} 幀/秒（沒有人臉時照偵測頻率 ${i.detectFps}）` };
}

/* ───────────── 白話版結果：星等與「看這裡就好」 ───────────── */

/** 速度星等：相對「本次最快者」的可達 fps。≥ 60% → ★★★；≥ 30% → ★★；其餘 ★；無效 0 */
export function speedStars(fps: number | undefined, maxFps: number): 0 | 1 | 2 | 3 {
  if (!fps || !(fps > 0) || !(maxFps > 0)) return 0;
  const r = fps / maxFps;
  return r >= 0.6 ? 3 : r >= 0.3 ? 2 : 1;
}
export const starsText = (n: number): string => (n <= 0 ? '—' : '★'.repeat(n) + '☆'.repeat(3 - n));

/**
 * 表格上方的一句話「看這裡就好」：推薦＝X，比你現在用的快 N 倍（或已是最佳 / 沒有有效結果）。
 * labels 傳白話名稱表（BACKEND_LABEL）。
 */
export function lookHereText(rank: Ranking, current: string, labels: Record<string, string>): string {
  if (!rank.best) return '看這裡就好：這次沒有量到有效的結果，維持原本設定即可。';
  const label = (b: string) => labels[b] ?? b;
  if (rank.currentIsBest) return `看這裡就好：推薦＝${label(rank.best)}，就是你現在用的，不需要更動。`;
  const times = rank.bestVsCurrent > 1 ? `，比你現在用的快 ${rank.bestVsCurrent.toFixed(1)} 倍` : '';
  return `看這裡就好：推薦＝${label(rank.best)}${times}（你現在用的是 ${label(current)}）。`;
}
