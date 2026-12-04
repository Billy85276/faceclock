/**
 * 「正臉 ＋ 睜眼 ＋ 凝視」防誤觸閘門（純邏輯狀態機，時間由呼叫端注入，可完整單元測試）。
 *
 * 每一幀輸入所有偵測到的臉的指標 → 輸出 GateState / holdMs / trigger。
 *
 * 判定（只看最大的那張臉；面積需 ≥ 第二大的 dominance 倍，否則視為多人同框 → 不觸發）：
 *   far         最大臉高度 < minFaceSizePct（路過 / 太遠），或多人同框（ambiguous=true）
 *   not-frontal |yaw|>maxYawDeg 或 |pitch|>maxPitchDeg 或 |roll|>maxRollDeg（側臉 / 低頭整理貨物）
 *   eyes-closed 左眼或右眼的 EAR 任一 < earMin（瞇眼/閉眼），或 |左−右| > eyeAsymmetryMax（單眼閉合/眨單眼）。
 *               左右眼各自判斷（checkEyes），不取平均；EAR 本身已在 service 做時間平滑（EarSmoother）
 *   not-gazing  gazeOffset > gazeMaxOffset
 *   holding     三條件同時成立，累計中（holdMs）
 *   matching    累計 ≥ gazeHoldMs 且 成立取樣數 ≥ minHoldSamples(3) 的那一幀（trigger=true，只出現一次）；呼叫端此時去跑 description + 比對
 *   locked      已觸發，需「無臉或臉太遠」連續 ≥ rearmAbsentMs 才重新武裝
 *
 * 保持期間容忍：連續成立途中，若某幀不成立但距離「最後一次成立的幀」≤ graceMs，視為眨眼/漏幀，不歸零、
 * 狀態維持 holding；超過 graceMs → 歸零並回到對應的失敗狀態。
 *   - 每一段累計「只容忍一次」瞬間中斷（一次眨眼）：已容忍過一次、之後又出現失敗 → 直接歸零。
 *     （避免眼睛半閉、網格抖動造成「成立/不成立」交替，累計時間被一路撐到 300ms 而誤觸發）
 *   - graceMs 需大於一個取樣間隔（1000/detectFps，6fps≈167ms）才有實際效果。
 * 若相鄰兩次取樣間隔 > staleGapMs（例如分頁被凍結），視為中斷，累計歸零。
 */
import type { GateState } from '../contracts';
import { checkEyes, DEFAULT_GATE_EYE_ASYMMETRY_MAX, type EyeCheckResult } from './eye-check';
import { DEFAULT_EYE_MIN_CONTRAST } from './eye-visibility';
import type { FaceMetrics } from './metrics';

export interface GateParams {
  minFaceSizePct: number;
  maxYawDeg: number;
  maxPitchDeg: number;
  maxRollDeg: number;
  earMin: number;
  /** 日常閘門的左右眼 EAR 差距上限（|L−R| 超過視為單眼閉合）；未提供用 DEFAULT_GATE_EYE_ASYMMETRY_MAX */
  eyeAsymmetryMax?: number;
  gazeMaxOffset: number;
  gazeHoldMs: number;
  graceMs: number;
  rearmAbsentMs: number;
  /**
   * 觸發前至少要有這麼多個「成立」的取樣（預設 3）。除了時間（gazeHoldMs）之外再要求取樣數，
   * 避免慢速裝置（相鄰幀間隔 ≥ gazeHoldMs）只憑連續兩個偶然成立的幀就觸發（眼睛半閉、網格抖動時單幀 EAR 會亂跳）。
   */
  minHoldSamples?: number;
  /** 兩眼區域亮度標準差下限；低於視為眼睛被遮住（墨鏡/黑條）。預設 6，undefined 的量測值視為通過 */
  eyeMinContrast?: number;
  /** 最大臉面積需 ≥ 第二大臉面積 × dominance（預設 1.3） */
  dominance?: number;
  /** 相鄰取樣間隔超過此值視為中斷（預設 1000ms） */
  staleGapMs?: number;
}

export interface GateInput {
  /** 單調遞增的毫秒時間戳（測試可注入） */
  ts: number;
  faces: FaceMetrics[];
}

export interface FaceChecks {
  frontal: boolean;
  eyesOpen: boolean;
  gazing: boolean;
}

export interface GateOutput extends FaceChecks {
  /** 這一幀的左右眼判定（無臉為 undefined）：哪一眼不合格、原因 */
  eyeCheck?: EyeCheckResult;
  state: GateState;
  /** 三條件連續成立已累積毫秒數 */
  holdMs: number;
  /** 本幀剛達成觸發（只會在一幀為 true） */
  trigger: boolean;
  /** 最大的那張臉（無臉為 undefined） */
  primary?: FaceMetrics;
  faceCount: number;
  /** 多人同框導致不觸發（此時 state='far'） */
  ambiguous: boolean;
  /**
   * 目前是否正處於「被容忍的一次中斷」（眨眼/漏幀）：state 仍是 'holding'，但這一幀其實有條件不成立。
   * UI 要據此顯示「容忍中」，否則會出現「燈號有 ✗ 卻顯示保持中」的矛盾。
   */
  inGrace: boolean;
  /** 這一段累計中「成立」的取樣數（含觸發那一幀；觸發後歸零前的值） */
  holdSamples: number;
  /** 觸發所需的最少成立取樣數（minHoldSamples） */
  needSamples: number;
}

export const DEFAULT_DOMINANCE = 1.3;
export const DEFAULT_STALE_GAP_MS = 1000;
export const DEFAULT_MIN_HOLD_SAMPLES = 3;

export function isFrontal(m: FaceMetrics, p: Pick<GateParams, 'maxYawDeg' | 'maxPitchDeg' | 'maxRollDeg'>): boolean {
  return Math.abs(m.yawDeg) <= p.maxYawDeg && Math.abs(m.pitchDeg) <= p.maxPitchDeg && Math.abs(m.rollDeg) <= p.maxRollDeg;
}

/**
 * 左右眼獨立判斷（checkEyes）＋眼睛區域對比：
 *   1. 左眼或右眼任一 EAR < earMin → 瞇眼 / 閉眼；
 *   2. |左 − 右| > asymmetryMax → 單眼閉合（眨單眼）；
 *   3. 若有量測眼睛區域對比（eyeContrast），還需 ≥ minContrast（眼睛被遮住時 FaceMesh 會腦補出「睜開」的眼瞼，EAR 騙不了對比）。
 * 回傳完整結果（含哪一眼不合格），供閘門 / 診斷 / 除錯面板使用。
 */
export function evaluateEyes(
  m: Pick<FaceMetrics, 'earL' | 'earR' | 'eyeContrast'>,
  earMin: number,
  asymmetryMax: number = DEFAULT_GATE_EYE_ASYMMETRY_MAX,
  minContrast = DEFAULT_EYE_MIN_CONTRAST
): { ok: boolean; check: EyeCheckResult; contrastOk: boolean } {
  // 1e-9：避免 0.2 之類的浮點誤差把「剛好等於」的值擋掉
  const check = checkEyes(m.earL, m.earR, { earThreshold: earMin - 1e-9, asymmetryMax: asymmetryMax + 1e-9 });
  const contrastOk = m.eyeContrast === undefined || m.eyeContrast >= minContrast;
  return { ok: check.ok && contrastOk, check, contrastOk };
}

/**
 * 睜眼（布林版）。未給 asymmetryMax 時沿用舊規則（平均 ≥ earMin 且較小者 ≥ earMin×0.8，建檔的舊呼叫點用）；
 * 給了就走新規則 evaluateEyes（左右各自 ≥ earMin 且 |L−R| ≤ asymmetryMax）。
 */
export function isEyesOpen(m: FaceMetrics, earMin: number, minContrast = DEFAULT_EYE_MIN_CONTRAST, asymmetryMax?: number): boolean {
  if (asymmetryMax !== undefined) return evaluateEyes(m, earMin, asymmetryMax, minContrast).ok;
  const avg = (m.earL + m.earR) / 2;
  if (!(avg >= earMin - 1e-9 && Math.min(m.earL, m.earR) >= earMin * 0.8 - 1e-9)) return false;
  return m.eyeContrast === undefined || m.eyeContrast >= minContrast;
}

export function isGazing(m: FaceMetrics, gazeMaxOffset: number): boolean {
  return Number.isFinite(m.gazeOffset) && m.gazeOffset <= gazeMaxOffset;
}

/** 由大到小排序（不改動原陣列）。 */
export function sortByArea(faces: FaceMetrics[]): FaceMetrics[] {
  return faces.slice().sort((a, b) => b.areaPct - a.areaPct);
}

/** 最大臉是否「夠突出」（沒有第二張面積相近的臉）。 */
export function isDominant(sorted: FaceMetrics[], dominance = DEFAULT_DOMINANCE): boolean {
  if (sorted.length < 2) return true;
  return sorted[0].areaPct >= sorted[1].areaPct * dominance;
}

export class GateMachine {
  private phase: 'armed' | 'locked' = 'armed';
  private holdStart: number | null = null;
  private lastPassTs = 0;
  private lastSampleTs: number | null = null;
  private absentSince: number | null = null;
  /** 目前累計中是否正處於「一次被容忍的中斷」 */
  private inGrace = false;
  /** 這一段累計是否已經用掉那一次容忍 */
  private graceUsed = false;
  /** 這一段累計中「成立」的取樣數 */
  private holdSamples = 0;

  constructor(private readonly getParams: () => GateParams) {}

  get locked(): boolean {
    return this.phase === 'locked';
  }

  /** 回到初始狀態（例如比對流程失敗、想讓使用者立刻重試）。 */
  reset(): void {
    this.phase = 'armed';
    this.absentSince = null;
    this.lastSampleTs = null;
    this.breakHold();
  }

  private breakHold(): void {
    this.holdStart = null;
    this.inGrace = false;
    this.graceUsed = false;
    this.holdSamples = 0;
  }

  update(input: GateInput): GateOutput {
    const p = this.getParams();
    const { ts } = input;
    const sorted = sortByArea(input.faces);
    const primary: FaceMetrics | undefined = sorted[0];
    const dominant = isDominant(sorted, p.dominance ?? DEFAULT_DOMINANCE);
    const tooSmall = !primary || primary.sizePct < p.minFaceSizePct;

    // 取樣間隔過大 → 視為中斷
    if (this.lastSampleTs !== null && ts - this.lastSampleTs > (p.staleGapMs ?? DEFAULT_STALE_GAP_MS)) {
      this.breakHold();
    }
    this.lastSampleTs = ts;

    const eyeEval = primary ? evaluateEyes(primary, p.earMin, p.eyeAsymmetryMax ?? DEFAULT_GATE_EYE_ASYMMETRY_MAX, p.eyeMinContrast) : undefined;
    const checks: FaceChecks = primary
      ? { frontal: isFrontal(primary, p), eyesOpen: !!eyeEval?.ok, gazing: isGazing(primary, p.gazeMaxOffset) }
      : { frontal: false, eyesOpen: false, gazing: false };
    const base = { ...checks, eyeCheck: eyeEval?.check, primary, faceCount: input.faces.length };
    const needSamples = p.minHoldSamples ?? DEFAULT_MIN_HOLD_SAMPLES;

    // ───── 已觸發：等臉離開（無臉或太遠）才重新武裝 ─────
    if (this.phase === 'locked') {
      if (tooSmall) {
        if (this.absentSince === null) this.absentSince = ts;
        if (ts - this.absentSince >= p.rearmAbsentMs) {
          this.phase = 'armed';
          this.breakHold();
          this.absentSince = null;
          // 落入下面的武裝流程處理本幀
        }
      } else {
        this.absentSince = null;
      }
      if (this.phase === 'locked') {
        return { ...base, state: 'locked', holdMs: 0, trigger: false, ambiguous: false, inGrace: false, holdSamples: 0, needSamples };
      }
    }

    // ───── 武裝中 ─────
    let failState: GateState | null = null;
    let ambiguous = false;
    if (!primary) failState = 'no-face';
    else if (primary.sizePct < p.minFaceSizePct) failState = 'far';
    else if (!dominant) {
      failState = 'far';
      ambiguous = true;
    } else if (!checks.frontal) failState = 'not-frontal';
    else if (!checks.eyesOpen) failState = 'eyes-closed';
    else if (!checks.gazing) failState = 'not-gazing';

    if (failState === null) {
      if (this.holdStart === null) this.holdStart = ts;
      if (this.inGrace) {
        // 被容忍的那次中斷已經結束（又成立了）→ 這一段累計的容忍額度用完
        this.inGrace = false;
        this.graceUsed = true;
      }
      this.lastPassTs = ts;
      this.holdSamples++;
      const holdMs = ts - this.holdStart;
      if (holdMs >= p.gazeHoldMs && this.holdSamples >= needSamples) {
        const samples = this.holdSamples;
        this.phase = 'locked';
        this.absentSince = null;
        this.breakHold();
        return { ...base, state: 'matching', holdMs, trigger: true, ambiguous: false, inGrace: false, holdSamples: samples, needSamples };
      }
      return { ...base, state: 'holding', holdMs, trigger: false, ambiguous: false, inGrace: false, holdSamples: this.holdSamples, needSamples };
    }

    // 不成立：正在累計、且（尚未用掉容忍 或 仍在同一次中斷內）、且距最後成立 ≤ graceMs → 容忍
    if (this.holdStart !== null && (!this.graceUsed || this.inGrace) && ts - this.lastPassTs <= p.graceMs) {
      this.inGrace = true;
      return { ...base, state: 'holding', holdMs: ts - this.holdStart, trigger: false, ambiguous, inGrace: true, holdSamples: this.holdSamples, needSamples };
    }
    this.breakHold();
    return { ...base, state: failState, holdMs: 0, trigger: false, ambiguous, inGrace: false, holdSamples: 0, needSamples };
  }
}
