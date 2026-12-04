/**
 * 檢測模式「辨識階段」推導（純函式，無 DOM；可完整單元測試）。
 *
 * 把 RecognitionTelemetry（閘門狀態、臉數、角度、保持累計…）＋ 電源模式 ＋ 辨識結果，對應成使用者看得懂的階段：
 *
 *   standby   待機中            休眠 / 調暗，畫面中沒有人
 *   ready     待命              已喚醒（有動靜或常駐待命），畫面中沒有人臉
 *   scanning  掃描中            有人臉，但還太遠 / 剛進入畫面 / 多人同框
 *   unaligned 已掃描·未對齊     看到臉了，但不是正臉（轉頭 / 低頭 / 歪頭超標）
 *   eyes      眼睛未對準        正臉，但閉眼 / 看不到眼睛 / 沒看鏡頭
 *   holding   穩定維持中        三條件（正臉＋睜眼＋凝視）成立，正在累計 gazeHoldMs（holdRunning=true）
 *   matching  比對中            保持夠久，正在做 1:N 比對
 *   ok        OK               比對成功（附員工與分數）
 *   unknown   未登錄            通過閘門但比對不到員工
 *   locked    已打卡・等待離開  已觸發過（冷卻中、不是壞了），等臉離開才會重新武裝
 *   loading / error             模型載入中 / 辨識無法運作（相機錯誤…）
 *
 * 「尚未開始計時」與「計時中」：stage 為 unaligned / eyes（或更前面）時，保持倒數尚未開始（holdRunning=false）；
 * stage 為 holding 時才是計時中（holdRunning=true，holdProgress 0..1）。
 *
 * 優先序：辨識狀態（loading/error）→ 剛出爐的比對結果（ok / unknown，顯示 resultHoldMs）→ 待機（非 active 且沒人）→ 閘門狀態。
 */
import type { GateState, PowerMode, RecognitionRunState, RecognitionTelemetry } from '../contracts';
import { checkEyes, DEFAULT_GATE_EYE_ASYMMETRY_MAX, describeEyeFailure, eyeRuleLine } from './eye-check';
import { DEFAULT_EYE_MIN_CONTRAST } from './eye-visibility';

export type DetectStage = 'standby' | 'ready' | 'scanning' | 'unaligned' | 'eyes' | 'holding' | 'matching' | 'ok' | 'unknown' | 'locked' | 'loading' | 'error';

/** 檢測畫面「狀態階梯」顯示的 8 階（依序）。unknown / locked / loading / error 不在階梯內，只出現在標題列。 */
export const STEPPER_STAGES: readonly DetectStage[] = ['standby', 'ready', 'scanning', 'unaligned', 'eyes', 'holding', 'matching', 'ok'];

/** 色調（UI 依此上色）：idle 灰 / scan 藍 / warn 琥珀 / bad 紅 / hold 青 / ok 綠 / unknown 紅橘 */
export type DetectTone = 'idle' | 'scan' | 'warn' | 'bad' | 'hold' | 'ok' | 'unknown';

export interface DetectStageMeta {
  title: string;
  /** 階梯上每一階的固定說明（一句話） */
  hint: string;
  tone: DetectTone;
}

export const STAGE_META: Record<DetectStage, DetectStageMeta> = {
  standby: { title: '待機中', hint: '畫面已調暗或休眠，等待有人靠近', tone: 'idle' },
  ready: { title: '偵測到動靜 · 待命', hint: '已喚醒、保持待命：畫面中還沒有人臉', tone: 'idle' },
  scanning: { title: '掃描中', hint: '看到有人了：請站近一點、單獨站在鏡頭前', tone: 'scan' },
  unaligned: { title: '已掃描到人臉 · 未對齊', hint: '已掃描到人臉：請把臉正對鏡頭', tone: 'warn' },
  eyes: { title: '眼睛未對準', hint: '請看著鏡頭，並睜開眼睛', tone: 'bad' },
  holding: { title: '穩定維持中', hint: '三條件成立：請保持不動，累計滿了就會比對', tone: 'hold' },
  matching: { title: '比對中', hint: '正在比對人臉…', tone: 'hold' },
  ok: { title: 'OK', hint: '辨識成功', tone: 'ok' },
  unknown: { title: '未登錄', hint: '通過檢查，但資料庫中找不到這張臉', tone: 'unknown' },
  locked: { title: '已打卡・等待離開', hint: '已打過卡，鎖定中（不是辨識壞了）：需離開鏡頭一下才會重新偵測', tone: 'idle' },
  loading: { title: '載入中', hint: '正在載入人臉模型與相機…', tone: 'idle' },
  error: { title: '辨識無法運作', hint: '請檢查相機權限或相機是否被其他程式占用', tone: 'bad' }
};

export interface DetectResultInfo {
  kind: 'ok' | 'unknown';
  /** epoch ms（與 `now` 同一個時間基準） */
  ts: number;
  /** 相似度 0..1 */
  score: number;
  /** ok 時的顯示名稱（已套用代稱/原名偏好） */
  name?: string;
}

export interface DetectLimits {
  maxYawDeg: number;
  maxPitchDeg: number;
  maxRollDeg: number;
  /** 以下為選填：提供時，三條件診斷會附上「需要 ≥ / ≤ 多少」的門檻數字 */
  earMin?: number;
  /** 日常閘門的左右眼 EAR 差距上限（|L−R| 超過視為單眼閉合）；提供時診斷會附上差距門檻 */
  eyeAsymmetryMax?: number;
  gazeMaxOffset?: number;
  minFaceSizePct?: number;
  /** 打卡後需離開鏡頭多久才重新武裝（毫秒） */
  rearmAbsentMs?: number;
  eyeMinContrast?: number;
}

export interface DetectStageInput {
  /** 最近一筆 telemetry；null = 還沒收到任何資料 */
  telemetry: RecognitionTelemetry | null;
  /** 電源模式；未提供視為 'active' */
  powerMode?: PowerMode;
  runState?: RecognitionRunState;
  runMessage?: string;
  /** 最近一次比對結果；超過 resultHoldMs 就不再顯示 */
  result?: DetectResultInfo | null;
  /** 目前時間 epoch ms，預設 Date.now() */
  now?: number;
  /** ok / unknown 結果的顯示時間，預設 1500ms */
  resultHoldMs?: number;
  /** 保持目標毫秒（Settings.recognition.gazeHoldMs），預設 300 */
  gazeHoldMs?: number;
  /** 提供時，「未對齊」的提示會指出是哪個角度超標；也用於三條件診斷的門檻數字 */
  limits?: DetectLimits;
  /** locked 期間「臉已離開（無臉或太小）」的累計毫秒（由 LockedAbsenceTracker 提供；未提供視為 0） */
  lockedAbsentMs?: number;
  /**
   * true＝以 now 檢查 telemetry 是否過期（超過數秒沒更新就當作無資料、不顯示舊的 ✓）。
   * UI 要開；單元測試用固定 ts 的假資料時保持預設 false。
   */
  staleCheck?: boolean;
}

export interface DetectStageInfo {
  stage: DetectStage;
  title: string;
  /** 這一刻的提示（一句繁中；依原因而異） */
  hint: string;
  tone: DetectTone;
  /** 在 STEPPER_STAGES 的索引；不在階梯內為 -1 */
  stepIndex: number;
  holdMs: number;
  holdTargetMs: number;
  /** 0..1；holding 為累計比例、matching / ok 為 1，其餘 0 */
  holdProgress: number;
  /** 保持倒數是否「已開始計時」（stage === 'holding'） */
  holdRunning: boolean;
  /** 多人同框導致不觸發（stage 為 scanning） */
  multiFace: boolean;
  /** 底層閘門狀態（沒有 telemetry 時為 'no-face'） */
  gate: GateState;
  result?: DetectResultInfo;
  /** 常駐的三條件診斷（任何階段都有，locked / no-face 也不會消失） */
  diag: GateDiagnosis;
}

export const DEFAULT_RESULT_HOLD_MS = 1500;

/** 「未對齊」時具體指出是哪個方向（沒有 limits 就給通用提示） */
export function describeFrontalIssue(t: Pick<RecognitionTelemetry, 'yawDeg' | 'pitchDeg' | 'rollDeg'>, limits?: DetectLimits): string {
  const base = '已掃描到人臉：請把臉正對鏡頭';
  if (!limits) return base;
  const parts: string[] = [];
  if (Math.abs(t.yawDeg) > limits.maxYawDeg) parts.push('不要左右轉頭');
  if (Math.abs(t.pitchDeg) > limits.maxPitchDeg) parts.push('不要低頭或抬頭');
  if (Math.abs(t.rollDeg) > limits.maxRollDeg) parts.push('不要歪頭');
  return parts.length ? `已掃描到人臉：請${parts.join('、')}，正對鏡頭` : base;
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

/* ───────────── 三條件即時診斷（正臉 / 睜眼 / 視線對準）─────────────
 * 與閘門狀態機（gate.ts）使用同一組判定：frontal / eyesOpen / gazing 直接取 telemetry 的結果，
 * 數值（角度、EAR、視線偏移）取來顯示「差多少」。gate 在 locked（已打卡、等臉離開）期間仍每幀更新這些欄位，
 * 所以 locked 時三條件也是即時的。
 *
 * 另外：
 *  - 「距離／單人」是三條件之外的前置條件（臉太小或多人同框時閘門停在 far），獨立成 prereq 列，
 *    否則會出現「三條件都 ✓ 卻一直不計時」的困惑。
 *  - 資料過期（stale）：telemetry 超過數秒沒更新（辨識暫停、分頁被凍結、相機中斷）時不再顯示舊的綠勾，
 *    一律視為「無資料」，避免把凍結前最後一幀的 ✓ 當成現況。
 *  - 狀態流程（flow）：未偵測到人臉 → 偵測到人臉 → 穩定維持中 → 比對中 → 已打卡・等待離開。 */

export type GateCheckKey = 'frontal' | 'eyes' | 'gaze';
export type GateCheckState = 'ok' | 'bad' | 'na';

export interface GateCheckView {
  key: GateCheckKey;
  label: string;
  state: GateCheckState;
  /** ✓ 成立；✗ 不成立或無法判斷（沒有臉） */
  mark: '✓' | '✗';
  /** 目前量到的數值（例如「yaw 3° · pitch −2° · roll 1°」） */
  value: string;
  /** 門檻（例如「上限 ±18° / ±24° / ±25°」）；沒有 limits 時為空字串 */
  limit: string;
  /** 不成立時的白話原因（含數值與門檻）；成立或無臉時為空字串 */
  reason: string;
  /** 不成立時的精簡缺項（每項含數值與門檻，例如「視線偏移 0.62 超過上限 0.30」）；成立或無臉時為空陣列 */
  issues: string[];
}

/** 前置條件列（臉夠大且單人）；不計入三條件 */
export interface GatePrereqView {
  key: 'size';
  label: string;
  state: GateCheckState;
  mark: '✓' | '✗';
  value: string;
  limit: string;
  reason: string;
  issues: string[];
}

export type GateDiagLevel = 'idle' | 'ok' | 'warn' | 'bad' | 'locked';

export interface GateLockInfo {
  /** 臉是否仍在畫面內（夠大）；true 代表還沒開始「離開」倒數 */
  present: boolean;
  needMs: number | null;
  absentMs: number;
  remainingMs: number | null;
}

/** 狀態流程的 5 個階段（依序） */
export const GATE_FLOW_STEPS = [
  { id: 'noface', label: '未偵測到人臉' },
  { id: 'face', label: '偵測到人臉' },
  { id: 'hold', label: '穩定維持中' },
  { id: 'match', label: '比對中' },
  { id: 'done', label: '已打卡・等待離開' }
] as const;
export type GateFlowStep = 0 | 1 | 2 | 3 | 4;
/** 色調：idle 灰 / warn 琥珀（缺條件）/ ok 綠（保持中才用綠）/ info 藍（比對）/ cool 藍灰（已打卡冷卻，中性） */
export type GateFlowTone = 'idle' | 'warn' | 'ok' | 'info' | 'cool';

export interface GateFlow {
  step: GateFlowStep;
  label: string;
  tone: GateFlowTone;
  /** 第 2 階：還缺哪些條件（每項含數值與門檻）；其餘階段為空 */
  missing: string[];
  holdMs: number;
  holdTargetMs: number;
  /** 0..1：只有第 3 階（穩定維持中）才會 > 0；第 4 / 5 階為 1 */
  holdProgress: number;
  holdSamples: number;
  needSamples: number;
  /** 正在容忍一次眨眼/漏幀（燈號有 ✗ 但仍保持中） */
  grace: boolean;
  /** 進度條上的字，例如「穩定維持中 120 / 300 毫秒」 */
  barText: string;
  barState: 'idle' | 'run' | 'full';
  /** 這一階段的一句白話說明 */
  detail: string;
}

export interface LimitWarning {
  key: 'yaw' | 'pitch' | 'roll' | 'ear' | 'gaze';
  /** warn = 偏寬；bad = 幾乎等於不檢查 */
  level: 'warn' | 'bad';
  text: string;
}

export interface GateDiagnosis {
  /** 臉在畫面內且夠大（≥ 最小臉框） */
  present: boolean;
  faceCount: number;
  checks: GateCheckView[];
  /** 前置條件：臉夠大且單人（閘門的 far 狀態） */
  prereq: GatePrereqView;
  allOk: boolean;
  level: GateDiagLevel;
  /** 一句白話診斷（含數值與門檻；locked 時說明是打卡後的冷卻、不是壞了） */
  text: string;
  locked: boolean;
  lock: GateLockInfo | null;
  /** 三條件摘要，例如「正臉✓ 睜眼✓ 視線✗」 */
  summary: string;
  /** telemetry 太久沒更新（辨識暫停 / 凍結）；為 true 時 checks 全為 na、不顯示舊的 ✓ */
  stale: boolean;
  /** 狀態流程（未偵測到人臉 → … → 已打卡・等待離開） */
  flow: GateFlow;
  /** 目前門檻設得太寬的警示（需要 limits 才會有；空陣列＝沒問題） */
  warnings: LimitWarning[];
}

const MINUS = '−';
const fmtDeg = (v: number): string => {
  const r = Math.round(v);
  return `${r < 0 ? MINUS : ''}${Math.abs(r)}°`;
};
const fmtDeg1 = (v: number): string => `${v < 0 ? MINUS : ''}${Math.abs(v).toFixed(1)}°`;
const fmtSec = (ms: number): string => {
  const v = Math.max(0, ms) / 1000;
  return Number.isInteger(v) ? String(v) : v.toFixed(1);
};

/** telemetry 過期的下限（毫秒）；推論很慢時門檻會隨 inferenceMs 放大 */
export const TELEMETRY_STALE_MIN_MS = 3000;

/** 把臉消失 / 太小的「離開」時間累計起來（locked 期間用；純邏輯，時間由呼叫端提供）。 */
export class LockedAbsenceTracker {
  private since: number | null = null;
  /** 每收到一筆 telemetry 呼叫一次；回傳目前已離開的毫秒數 */
  update(t: RecognitionTelemetry | null, minFaceSizePct: number | undefined, now: number): number {
    if (!t || t.gateState !== 'locked') {
      this.since = null;
      return 0;
    }
    const present = t.faceCount > 0 && (minFaceSizePct === undefined || t.faceSizePct >= minFaceSizePct);
    if (present) this.since = null;
    else if (this.since === null) this.since = now;
    return this.absentMs(now);
  }
  absentMs(now: number): number {
    return this.since === null ? 0 : Math.max(0, now - this.since);
  }
  reset(): void {
    this.since = null;
  }
}

/**
 * 檢查目前的門檻是否設得「幾乎等於不檢查」。數值依據：
 *   - 正視鏡頭的視線偏移實測 ≤ 0.15（實機 log 90% 的幀 ≤ 0.22）、眼睛看旁邊約 0.4–0.5（docs/RECOGNITION.md §3.4）；
 *   - human 的角度本來就偏保守（約真實角度的 0.6 倍），所以角度門檻再放寬就幾乎不會擋人；
 *   - 閉眼 EAR 約 0.08–0.17。
 * 純函式；沒給 limits 回傳空陣列。
 */
export function assessLimits(lim?: DetectLimits): LimitWarning[] {
  if (!lim) return [];
  const out: LimitWarning[] = [];
  const g = lim.gazeMaxOffset;
  if (g !== undefined) {
    if (g >= 0.7) out.push({ key: 'gaze', level: 'bad', text: `你的視線門檻 ${g.toFixed(2)} 幾乎等於不檢查：眼睛看旁邊時偏移通常只有 0.4–0.5，會被直接放行（建議 0.2–0.35）` });
    else if (g > 0.4) out.push({ key: 'gaze', level: 'warn', text: `視線門檻 ${g.toFixed(2)} 偏寬：眼睛看向旁邊（偏移約 0.4–0.5）也可能通過（建議 0.2–0.35）` });
  }
  const angle = (key: 'yaw' | 'pitch' | 'roll', name: string, v: number, warnAt: number, badAt: number) => {
    if (v >= badAt) out.push({ key, level: 'bad', text: `你的${name}容許角度 ±${Math.round(v)}° 幾乎等於不檢查（系統量到的角度本來就偏保守，建議 ±12–25°）` });
    else if (v > warnAt) out.push({ key, level: 'warn', text: `${name}容許角度 ±${Math.round(v)}° 偏寬，稍微歪頭、轉頭也會被判成正臉（建議 ±12–25°）` });
  };
  angle('yaw', '左右轉頭', lim.maxYawDeg, 25, 35);
  angle('pitch', '上下點頭', lim.maxPitchDeg, 28, 40);
  angle('roll', '歪頭', lim.maxRollDeg, 30, 40);
  const e = lim.earMin;
  if (e !== undefined) {
    if (e < 0.1) out.push({ key: 'ear', level: 'bad', text: `睜眼門檻 ${e.toFixed(2)} 幾乎等於不檢查（閉眼的 EAR 約 0.08–0.17，建議 0.14–0.22）` });
    else if (e < 0.14) out.push({ key: 'ear', level: 'warn', text: `睜眼門檻 ${e.toFixed(2)} 偏低，半閉的眼睛也可能通過（建議 0.14–0.22）` });
  }
  return out;
}

export function deriveGateDiagnosis(input: {
  telemetry: RecognitionTelemetry | null;
  limits?: DetectLimits;
  lockedAbsentMs?: number;
  /** 保持目標毫秒（Settings.recognition.gazeHoldMs），預設 300 */
  gazeHoldMs?: number;
  /** 目前時間 epoch ms；有給才會判斷 telemetry 是否過期（沒給＝永不過期，單元測試用固定 ts 時不受影響） */
  nowMs?: number;
}): GateDiagnosis {
  const tRaw = input.telemetry;
  const lim = input.limits;
  const staleLimit = tRaw ? Math.max(TELEMETRY_STALE_MIN_MS, (tRaw.inferenceMs || 0) * 4 + 1000) : 0;
  const staleMs = tRaw && input.nowMs !== undefined ? input.nowMs - tRaw.ts : 0;
  const stale = !!tRaw && input.nowMs !== undefined && staleMs > staleLimit;
  // 過期的資料當作沒有：不顯示舊的 ✓
  const t = stale ? null : tRaw;
  const faceCount = t?.faceCount ?? 0;
  const hasFace = !!t && faceCount > 0;
  const minEyeContrast = lim?.eyeMinContrast ?? DEFAULT_EYE_MIN_CONTRAST;
  const sizeOk = !!t && hasFace && (lim?.minFaceSizePct === undefined || t.faceSizePct >= lim.minFaceSizePct);
  const locked = t?.gateState === 'locked';
  const target = Math.max(1, input.gazeHoldMs ?? 300);

  const mk = (key: GateCheckKey, label: string, ok: boolean, value: string, limit: string, reason: string, issues: string[]): GateCheckView => {
    if (!hasFace) return { key, label, state: 'na', mark: '✗', value: '—（沒有人臉）', limit, reason: '', issues: [] };
    return { key, label, state: ok ? 'ok' : 'bad', mark: ok ? '✓' : '✗', value, limit, reason: ok ? '' : reason, issues: ok ? [] : issues };
  };

  /* 正臉 */
  const frontalLimit = lim ? `上限 ±${Math.round(lim.maxYawDeg)}° / ±${Math.round(lim.maxPitchDeg)}° / ±${Math.round(lim.maxRollDeg)}°` : '';
  let frontal = mk('frontal', '正臉', false, '—', frontalLimit, '', []);
  if (t && hasFace) {
    const parts: string[] = [];
    const issues: string[] = [];
    let yawBad = false;
    let pitchBad = false;
    let rollBad = false;
    if (lim) {
      if (Math.abs(t.yawDeg) > lim.maxYawDeg) {
        yawBad = true;
        parts.push(`左右轉頭太多（yaw ${fmtDeg(t.yawDeg)}，上限 ${fmtDeg(lim.maxYawDeg)}）`);
        issues.push(`左右轉頭 yaw ${fmtDeg(t.yawDeg)} 超過 ±${Math.round(lim.maxYawDeg)}°`);
      }
      if (Math.abs(t.pitchDeg) > lim.maxPitchDeg) {
        pitchBad = true;
        parts.push(`上下角度太大，低頭或抬頭（pitch ${fmtDeg(t.pitchDeg)}，上限 ${fmtDeg(lim.maxPitchDeg)}）`);
        issues.push(`低頭/抬頭 pitch ${fmtDeg(t.pitchDeg)} 超過 ±${Math.round(lim.maxPitchDeg)}°`);
      }
      if (Math.abs(t.rollDeg) > lim.maxRollDeg) {
        rollBad = true;
        parts.push(`頭歪了（roll ${fmtDeg(t.rollDeg)}，上限 ${fmtDeg(lim.maxRollDeg)}）`);
        issues.push(`歪頭 roll ${fmtDeg(t.rollDeg)} 超過 ±${Math.round(lim.maxRollDeg)}°`);
      }
    }
    // 數值字串：不成立的那一軸後面加 ✗，一眼看出是哪個角度超標
    const ax = (name: string, v: number, bad: boolean) => `${name} ${fmtDeg1(v)}${bad ? '✗' : ''}`;
    frontal = mk(
      'frontal',
      '正臉',
      t.frontal,
      `${ax('yaw', t.yawDeg, yawBad)} · ${ax('pitch', t.pitchDeg, pitchBad)} · ${ax('roll', t.rollDeg, rollBad)}`,
      frontalLimit,
      parts.length ? parts.join('；') : '臉沒有正對鏡頭',
      issues.length ? issues : ['臉沒有正對鏡頭']
    );
  }

  /* 睜眼（左右眼各自判斷：任一眼 < earMin → 瞇眼/閉眼；|L−R| > 上限 → 單眼閉合）*/
  const asymLim = lim?.eyeAsymmetryMax;
  const earLimit = lim?.earMin !== undefined ? `需 ≥ ${lim.earMin.toFixed(2)}${asymLim !== undefined ? `，兩眼差 ≤ ${asymLim.toFixed(2)}` : ''}` : '';
  let eyes = mk('eyes', '睜眼', false, '', earLimit, '', []);
  if (t && hasFace) {
    let reason = '眼睛沒有睜開（或看不到眼睛）';
    let issue = '眼睛沒有睜開（或看不到眼睛）';
    const em = lim?.earMin;
    if (em !== undefined) {
      const opts = { earThreshold: em - 1e-9, asymmetryMax: (asymLim ?? DEFAULT_GATE_EYE_ASYMMETRY_MAX) + 1e-9 };
      const chk = checkEyes(t.earL, t.earR, opts);
      if (!chk.ok) {
        const text = describeEyeFailure(t.earL, t.earR, chk, { earThreshold: em, asymmetryMax: asymLim ?? DEFAULT_GATE_EYE_ASYMMETRY_MAX });
        reason = text;
        issue = text;
        if (chk.left === 'bad' && chk.right === 'bad') {
          // 兩眼都不合格：沿用「平均 EAR」的說法，再附左右各自的數值
          const avg = (t.earL + t.earR) / 2;
          void avg;
          // describeEyeFailure 已是「雙眼閉起：守則列」，沿用即可
        }
      } else if (t.eyeContrast !== undefined && t.eyeContrast < minEyeContrast) {
        reason = `看不到眼睛，可能被墨鏡、反光或頭髮遮住（眼睛對比 ${t.eyeContrast.toFixed(0)}，需要 ≥ ${minEyeContrast}）`;
        issue = `眼睛對比 ${t.eyeContrast.toFixed(0)} 低於 ${minEyeContrast}（被遮住？）`;
      }
    } else if (t.eyeFail) {
      const f = t.eyeFail;
      const side = f.reason === 'asymmetry' ? '' : f.left && f.right ? '雙眼' : f.left ? '左眼' : '右眼';
      reason = `${f.reason === 'asymmetry' ? `${t.earL < t.earR ? '左眼' : '右眼'}閉起（單眼閉合）` : `${side}${f.reason === 'closed' ? '閉起' : '瞇起'}`}：${eyeRuleLine(t.earL, t.earR, { earThreshold: lim?.earMin, asymmetryMax: asymLim })}`;
      issue = reason;
    } else if (t.eyeContrast !== undefined && t.eyeContrast < minEyeContrast) {
      reason = '看不到眼睛，可能被墨鏡、反光或頭髮遮住';
      issue = '看不到眼睛（被遮住？）';
    }
    eyes = mk(
      'eyes',
      '睜眼',
      t.eyesOpen,
      eyeRuleLine(t.earL, t.earR, { earThreshold: em, asymmetryMax: asymLim ?? DEFAULT_GATE_EYE_ASYMMETRY_MAX }) + (t.eyeContrast !== undefined ? ` ｜ 眼睛對比 ${t.eyeContrast.toFixed(0)}` : ''),
      '',
      reason,
      [issue]
    );
  }

  /* 視線對準 */
  const gazeLimit = lim?.gazeMaxOffset !== undefined ? `上限 ${lim.gazeMaxOffset.toFixed(2)}` : '';
  let gaze = mk('gaze', '視線', false, '', gazeLimit, '', []);
  if (t && hasFace) {
    const unknown = !Number.isFinite(t.gazeOffset) || t.gazeOffset >= 9;
    const gm = lim?.gazeMaxOffset;
    const reason = unknown ? '看不到眼珠位置，無法判斷視線（請睜大眼睛、不要遮住眼睛）' : `眼睛還沒對準鏡頭（偏移 ${t.gazeOffset.toFixed(2)}${gm !== undefined ? `，需要 ≤ ${gm.toFixed(2)}` : ''}）`;
    // 水平 / 垂直分量（有才顯示）：看得出是左右飄還是上下飄
    const hv = !unknown && t.gazeH !== undefined && t.gazeV !== undefined && t.gazeH < 9 && t.gazeV < 9 ? `（左右 ${t.gazeH.toFixed(2)}・上下 ${t.gazeV.toFixed(2)}）` : '';
    gaze = mk(
      'gaze',
      '視線',
      t.gazing,
      unknown ? '視線偏移 —（無法判斷）' : `視線偏移 ${t.gazeOffset.toFixed(2)}${hv}`,
      gazeLimit,
      reason,
      [unknown ? '看不到眼珠，無法判斷視線' : `視線偏移 ${t.gazeOffset.toFixed(2)}${gm !== undefined ? ` 超過上限 ${gm.toFixed(2)}` : ' 太大'}`]
    );
  }

  /* 前置：臉夠大且單人 */
  const multi = !!t?.multiFace;
  const sizeLimit = lim?.minFaceSizePct !== undefined ? `下限 ${Math.round(lim.minFaceSizePct)}%` : '';
  let prereq: GatePrereqView;
  if (!t || !hasFace) {
    prereq = { key: 'size', label: '距離', state: 'na', mark: '✗', value: '—（沒有人臉）', limit: sizeLimit, reason: '', issues: [] };
  } else {
    const ok = sizeOk && !multi;
    const issue = multi ? `畫面有 ${faceCount} 張大小相近的臉` : lim?.minFaceSizePct !== undefined ? `臉高 ${Math.round(t.faceSizePct)}% 低於 ${Math.round(lim.minFaceSizePct)}%（太遠）` : '臉太小（太遠）';
    prereq = {
      key: 'size',
      label: '距離',
      state: ok ? 'ok' : 'bad',
      mark: ok ? '✓' : '✗',
      value: multi ? `${faceCount} 張臉` : `臉高 ${Math.round(t.faceSizePct)}%`,
      limit: multi ? '需單獨一人' : sizeLimit,
      reason: ok ? '' : issue,
      issues: ok ? [] : [issue]
    };
  }

  const checks = [frontal, eyes, gaze];
  const allOk = hasFace && checks.every((c) => c.state === 'ok');
  const summary = checks.map((c) => `${c.label}${c.mark}`).join(' ');

  /* 診斷句 */
  let level: GateDiagLevel = 'idle';
  let text = '';
  let lock: GateLockInfo | null = null;
  const holdMsNow = t ? Math.max(0, t.holdMs) : 0;

  if (stale && tRaw) {
    text = `辨識資料已 ${fmtSec(staleMs)} 秒沒有更新（辨識暫停、分頁被凍結或相機中斷），上方不再顯示舊的 ✓`;
  } else if (!t) {
    text = '尚未收到辨識資料';
  } else if (locked) {
    level = 'locked';
    const needMs = lim?.rearmAbsentMs ?? null;
    const absentMs = Math.max(0, input.lockedAbsentMs ?? 0);
    const remainingMs = needMs === null ? null : Math.max(0, needMs - absentMs);
    lock = { present: sizeOk, needMs, absentMs, remainingMs };
    const head = '已打過卡，鎖定中（這是打卡後的冷卻，不是辨識壞了）：';
    if (sizeOk) text = `${head}需離開鏡頭${needMs !== null ? ` ${fmtSec(needMs)} 秒` : '一下'}後才會重新偵測（目前仍在畫面中）`;
    else if (hasFace) text = `${head}臉已經離鏡頭夠遠，${remainingMs !== null ? `再 ${fmtSec(remainingMs)} 秒` : '稍等一下'}就會重新偵測`;
    else text = `${head}畫面中已沒有人臉，${remainingMs !== null ? `再 ${fmtSec(remainingMs)} 秒` : '稍等一下'}就會重新偵測`;
  } else if (!hasFace) {
    text = '沒有偵測到人臉';
  } else if (t.gateState === 'far' || !sizeOk) {
    if (t.multiFace) {
      level = 'warn';
      text = `畫面中有 ${faceCount} 張臉大小相近：請一次只讓一位站在鏡頭前`;
    } else {
      level = 'warn';
      text = lim?.minFaceSizePct !== undefined ? `臉太小或離鏡頭太遠（臉高 ${Math.round(t.faceSizePct)}%，需要 ≥ ${Math.round(lim.minFaceSizePct)}%）：請走近一點` : '臉太小或離鏡頭太遠：請走近一點';
    }
  } else {
    const bad = checks.find((c) => c.state === 'bad');
    if (bad) {
      level = bad.key === 'frontal' ? 'warn' : 'bad';
      text = bad.reason;
      if (t.gateState === 'holding') text += '（保持中，短暫不成立在容忍時間內，持續太久就會歸零）';
    } else {
      level = 'ok';
      text = t.gateState === 'matching' ? '三條件都成立，正在比對…' : t.gateState === 'holding' ? `三條件都成立，穩定維持中（${Math.round(holdMsNow)} / ${Math.round(target)} 毫秒）` : '三條件都成立';
    }
  }

  const flow = deriveGateFlow({ t, checks, prereq, hasFace, target, stale, text });
  return { present: sizeOk, faceCount, checks, prereq, allOk, level, text, locked, lock, summary, stale, flow, warnings: assessLimits(lim) };
}

/** 狀態流程：由 gateState 決定階段，第 2 階附上「缺哪些條件」，第 3 階附上保持進度。 */
function deriveGateFlow(a: {
  t: RecognitionTelemetry | null;
  checks: GateCheckView[];
  prereq: GatePrereqView;
  hasFace: boolean;
  target: number;
  stale: boolean;
  text: string;
}): GateFlow {
  const { t, target } = a;
  const holdMs = t ? Math.max(0, t.holdMs) : 0;
  const holdSamples = t?.holdSamples ?? 0;
  const needSamples = t?.needSamples ?? 0;
  const grace = !!t && t.gateState === 'holding' && (t.graceActive === true || a.checks.some((c) => c.state === 'bad'));
  const base = { holdMs: 0, holdTargetMs: target, holdProgress: 0, holdSamples: 0, needSamples, grace: false, missing: [] as string[] };
  const idleBar = `尚未開始計時 0 / ${Math.round(target)} 毫秒（需三條件同時成立）`;
  const mk = (step: GateFlowStep, tone: GateFlowTone, extra: Partial<GateFlow>): GateFlow => ({
    step,
    label: GATE_FLOW_STEPS[step].label,
    tone,
    ...base,
    barText: idleBar,
    barState: 'idle',
    detail: '',
    ...extra
  });

  if (!t || !a.hasFace || t.gateState === 'no-face') {
    return mk(0, 'idle', { detail: a.stale ? a.text : t ? '畫面中沒有人臉，等待有人走近' : '尚未收到辨識資料' });
  }
  switch (t.gateState) {
    case 'holding': {
      const full = holdMs >= target;
      const samplesTxt = needSamples > 0 ? ` · 取樣 ${holdSamples} / ${needSamples}` : '';
      const barText = grace
        ? `穩定維持中 ${Math.round(holdMs)} / ${Math.round(target)} 毫秒（偶爾不成立，容忍中）`
        : full && needSamples > holdSamples
          ? `已滿 ${Math.round(target)} 毫秒，再等 ${needSamples - holdSamples} 個取樣${samplesTxt}`
          : `穩定維持中 ${Math.round(holdMs)} / ${Math.round(target)} 毫秒${samplesTxt}`;
      return mk(2, 'ok', {
        holdMs,
        holdProgress: Math.min(1, holdMs / target),
        holdSamples,
        grace,
        barText,
        barState: 'run',
        detail: grace ? '剛才有一瞬間條件不成立（眨眼或漏幀）；在容忍時間內不會歸零，持續太久就會從頭來過' : ''
      });
    }
    case 'matching':
      return mk(3, 'info', { holdMs: target, holdProgress: 1, holdSamples, barText: '保持完成，正在比對…', barState: 'full', detail: '三條件成立且維持夠久，正在做 1:N 人臉比對' });
    case 'locked': {
      return mk(4, 'cool', {
        holdProgress: 1,
        barText: '已打卡，冷卻中（不會再次計時）',
        barState: 'full',
        // 離開倒數與「成立也不會再打卡」由診斷句與補充列說明，這裡不重複
        detail: ''
      });
    }
    default: {
      // far / not-frontal / eyes-closed / not-gazing：有臉，但還缺條件
      const missing = [...a.prereq.issues, ...a.checks.flatMap((c) => c.issues)];
      return mk(1, 'warn', {
        missing,
        detail: missing.length ? `還缺：${missing.join('；')}` : '偵測到人臉，條件判定中'
      });
    }
  }
}

export function deriveDetectStage(input: DetectStageInput): DetectStageInfo {
  const t = input.telemetry;
  const now = input.now ?? Date.now();
  const resultHold = input.resultHoldMs ?? DEFAULT_RESULT_HOLD_MS;
  const target = Math.max(1, input.gazeHoldMs ?? 300);
  const holdMs = t ? Math.max(0, t.holdMs) : 0;
  const faceCount = t?.faceCount ?? 0;

  // 只有呼叫端開 staleCheck 時才判斷 telemetry 是否過期（UI 會開；單元測試用固定 ts 不受影響）
  const diag = deriveGateDiagnosis({ telemetry: t, limits: input.limits, lockedAbsentMs: input.lockedAbsentMs, gazeHoldMs: input.gazeHoldMs, nowMs: input.staleCheck ? now : undefined });
  // 資料過期（辨識暫停 / 凍結）：不沿用凍結前最後一幀的閘門狀態
  const gate: GateState = diag.stale ? 'no-face' : (t?.gateState ?? 'no-face');

  const make = (stage: DetectStage, extra: Partial<DetectStageInfo> = {}): DetectStageInfo => {
    const meta = STAGE_META[stage];
    return {
      stage,
      title: meta.title,
      hint: meta.hint,
      tone: meta.tone,
      stepIndex: STEPPER_STAGES.indexOf(stage),
      holdMs: stage === 'holding' ? holdMs : 0,
      holdTargetMs: target,
      holdProgress: stage === 'holding' ? clamp01(holdMs / target) : stage === 'matching' || stage === 'ok' ? 1 : 0,
      holdRunning: stage === 'holding',
      multiFace: false,
      gate,
      diag,
      ...extra
    };
  };

  // 1. 辨識本身不能運作
  const rs = input.runState;
  if (rs === 'loading') return make('loading');
  if (rs === 'error') return make('error', { hint: input.runMessage || STAGE_META.error.hint });
  if (rs === 'stopped') return make('error', { title: '辨識已停止', hint: '辨識服務目前沒有在執行' });

  // 2. 剛出爐的比對結果（OK / 未登錄）；新一輪的「保持中」優先（換人接續）
  const r = input.result;
  if (r && now - r.ts >= 0 && now - r.ts < resultHold && gate !== 'holding') {
    if (r.kind === 'ok') {
      return make('ok', { hint: r.name ? `辨識成功：${r.name}（相似度 ${Math.round(r.score * 100)}%）` : `辨識成功（相似度 ${Math.round(r.score * 100)}%）`, result: r });
    }
    return make('unknown', { hint: `${STAGE_META.unknown.hint}（最接近 ${Math.round(r.score * 100)}%）`, result: r });
  }

  // 2.5 辨識資料中斷：不要拿舊資料當現況
  if (diag.stale) return make('ready', { title: '辨識資料中斷', hint: diag.text });

  // 3. 待機：非 active 且畫面沒有人
  const power = input.powerMode ?? 'active';
  if (power !== 'active' && (faceCount === 0 || gate === 'no-face')) return make('standby');

  // 4. 閘門狀態
  switch (gate) {
    case 'no-face':
      return make('ready');
    case 'far': {
      const multi = !!t?.multiFace;
      return make('scanning', { multiFace: multi, hint: multi ? '畫面中有多人：請一次只讓一位站在鏡頭前' : '看到有人了：請再靠近一點，站到鏡頭前' });
    }
    case 'not-frontal':
      return make('unaligned', { hint: t ? describeFrontalIssue(t, input.limits) : STAGE_META.unaligned.hint });
    case 'eyes-closed': {
      const c = diag.checks[1];
      // 有具體原因（含左/右眼與數值）就直接說；否則沿用通用提示
      const specific = input.limits && c.reason ? c.reason : '';
      return make('eyes', { hint: specific ? `請兩眼同時睜大：${specific}` : `請睜開眼睛（戴墨鏡或眼睛被遮住時看不到眼睛）${input.limits && c.limit ? `　${c.value.split(' · ')[0]}，${c.limit}` : ''}` });
    }
    case 'not-gazing': {
      const c = diag.checks[2];
      return make('eyes', { hint: `請看著鏡頭（眼睛正視前方的鏡頭）${input.limits && c.limit ? `　${c.value}，${c.limit}` : ''}` });
    }
    case 'holding':
      return make('holding', { hint: `三條件成立：請保持不動，穩定維持中 ${Math.round(holdMs)} / ${Math.round(target)} 毫秒，滿了就比對${diag.flow.grace ? '（剛才有一瞬間不成立，容忍中）' : ''}` });
    case 'matching':
      return make('matching');
    case 'locked': {
      // locked 期間三條件仍是即時的：階段只說「已打過卡、等離開」，眼睛狀態另外補一句（不被蓋掉）
      const eyeOk = diag.checks[1].state === 'ok' && diag.checks[2].state === 'ok';
      const eyeTxt = diag.faceCount > 0 ? `　眼睛：${eyeOk ? '對準✓' : '未對準✗'}` : '';
      return make('locked', { hint: `${diag.text}${eyeTxt}` });
    }
    default:
      return make('ready');
  }
}
