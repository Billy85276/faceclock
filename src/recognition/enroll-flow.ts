/**
 * 自動建檔流程狀態機（純邏輯，無 DOM / 計時器；時間由呼叫端以 nowMs 傳入，方便單元測試）。
 *
 * 6 階段：正臉 → 微轉頭 A → 微轉頭 B（另一側）→ 微抬頭/低頭 A → 微抬頭/低頭 B（另一向）→ 正臉確認。
 * 左右 / 上下的「正負號」取決於相機鏡像與模型座標，因此第一個轉頭/俯仰階段「任一方向」都收，
 * 第二個階段要求「相反方向」，畫面文字依實際收到的方向動態顯示。
 *
 * 每階段：姿態達標 + 雙眼睜開（checkEyes）+ 臉大小適中，連續維持 holdMs 就要求擷取（wantCapture）。
 * 途中臉跑掉 / 太暗 / 閉眼 → 'paused'（計時凍結），恢復後自動續接；階段逾時 → 'timeout'（可重試/略過）。
 * 擷取後以 cosine 相似度做一致性檢查，與已收向量最低相似度 < minSimilarity → 'mismatch'（需重來）。
 */
import { checkEyes, type EyeCheckResult } from './eye-check';

export type StageId = 'front' | 'turn1' | 'turn2' | 'pitch1' | 'pitch2' | 'confirm';
export interface StageDef {
  id: StageId;
  title: string;
  /** 箭頭方向（動畫用）：left / right / up / down / none；turn2 / pitch2 會依實際方向動態覆寫 */
  arrow: 'left' | 'right' | 'up' | 'down' | 'none';
}

export const STAGES: StageDef[] = [
  { id: 'front', title: '正臉', arrow: 'none' },
  { id: 'turn1', title: '向左轉', arrow: 'left' },
  { id: 'turn2', title: '向右轉', arrow: 'right' },
  { id: 'pitch1', title: '抬頭', arrow: 'up' },
  { id: 'pitch2', title: '低頭', arrow: 'down' },
  { id: 'confirm', title: '正臉確認', arrow: 'none' }
];

export interface FlowConfig {
  /** 階段數（append 容量不足 6 時取前 N 個；至少 1） */
  stageCount?: number;
  earMin: number;
  eyeAsymmetryMax: number;
  minFaceSizePct: number;
  /** 臉太大（太近）上限，預設 85 */
  maxFaceSizePct?: number;
  /** 姿態達標需連續維持的毫秒（預設 400） */
  holdMs?: number;
  /** 每階段逾時（預設 20000，暫停期間不計） */
  stageTimeoutMs?: number;
  /** 一致性門檻（預設 0.5） */
  minSimilarity?: number;
  /** 正臉判定上限（度） */
  frontYawMax?: number;
  frontPitchMax?: number;
  /** 轉頭 / 俯仰「達標」最小角度與上限（度） */
  turnMinDeg?: number;
  turnMaxDeg?: number;
  pitchMinDeg?: number;
  pitchMaxDeg?: number;
  /**
   * 方向符號對應（以使用者「看螢幕」的左/上為準）：human 的 yaw / pitch 正負號與鏡像預覽的對應。
   * 預設 yawLeftSign=-1、pitchUpSign=1；若使用者轉對方向卻持續被判錯方向（≥ wrongDirCalibrateMs），
   * 流程會自動把該軸符號反轉（自我校正），可由 calibration() 取得。
   */
  yawLeftSign?: 1 | -1;
  pitchUpSign?: 1 | -1;
  wrongDirCalibrateMs?: number;
  /** 轉頭階段允許的最大俯仰、俯仰階段允許的最大偏轉（度），避免左右轉被判成抬低頭 */
  crossAxisMaxDeg?: number;
  /** 遙測超過這麼久沒更新視為「找不到臉」 */
  staleMs?: number;
  /** 允許短暫漏幀（ms），避免偵測抖動一次就重置保持計時 */
  graceMs?: number;
}

export interface FlowSample {
  nowMs: number;
  /** 遙測時間戳（用來判斷資料是否過期）；缺省視為最新 */
  ts?: number;
  faceCount: number;
  faceSizePct: number;
  yawDeg: number;
  pitchDeg: number;
  earL: number;
  earR: number;
  eyeContrast?: number;
}

export type FlowPhase = 'idle' | 'running' | 'paused' | 'capturing' | 'timeout' | 'mismatch' | 'done';
export type PauseReason = 'no-face' | 'multi-face' | 'too-small' | 'too-large' | 'dark' | 'eyes';

export interface FlowView {
  phase: FlowPhase;
  stageIndex: number;
  total: number;
  stage: StageDef;
  arrow: StageDef['arrow'];
  /** 目前階段的簡短引導文字 */
  prompt: string;
  /** 暫停 / 錯誤提示（沒有就空字串） */
  hint: string;
  pauseReason?: PauseReason;
  /** 目前階段保持進度 0..1 */
  hold: number;
  /** 總進度 0..1（已完成階段 + 目前階段保持進度） */
  progress: number;
  percent: number;
  eyes: EyeCheckResult | null;
  /** 姿態是否已達標（用來顯示綠色 OK） */
  poseOk: boolean;
  /** 階段剩餘秒數 */
  remainSec: number;
  done: boolean;
  /** mismatch 時：與已收向量的最低相似度（供畫面顯示） */
  similarity?: number;
}

export interface FlowShot {
  stage: StageId;
  embedding: number[];
  thumb?: string;
}

export function cosineSim(a: ArrayLike<number>, b: ArrayLike<number>): number {
  const n = Math.min(a.length, b.length);
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < n; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na <= 0 || nb <= 0) return 0;
  return dot / Math.sqrt(na * nb);
}

export interface EnrollFlow {
  /** 餵一筆遙測；回傳目前檢視狀態與是否該立刻擷取（此時請呼叫 commit / captureFailed） */
  update(s: FlowSample): { view: FlowView; wantCapture: boolean };
  /** 擷取成功：做一致性檢查。回傳 'ok' | 'mismatch' */
  commit(embedding: number[], thumb?: string, nowMs?: number): 'ok' | 'mismatch';
  /** 擷取失敗（service 回報品質不佳）：回到 running，短暫冷卻後再試 */
  captureFailed(nowMs: number, hint?: string): void;
  /** 逾時後：重試此階段 */
  retryStage(nowMs: number): void;
  /** 逾時後：略過此階段 */
  skipStage(nowMs: number): void;
  /** 不一致後：整個重來（清掉已收向量） */
  restart(nowMs: number): void;
  /** 不一致後：使用者確認是同一個人 → 採用暫存的這張並進入下一階段 */
  confirmSame(nowMs: number): void;
  /** 目前的方向符號校正（自我校正後的結果） */
  calibration(): { yawLeftSign: 1 | -1; pitchUpSign: 1 | -1 };
  start(nowMs: number): void;
  view(nowMs?: number): FlowView;
  shots(): FlowShot[];
  readonly phase: FlowPhase;
}

export function createEnrollFlow(cfg: FlowConfig, reference: Array<ArrayLike<number>> = []): EnrollFlow {
  const total = Math.max(1, Math.min(STAGES.length, cfg.stageCount ?? STAGES.length));
  const holdMs = cfg.holdMs ?? 400;
  const timeoutMs = cfg.stageTimeoutMs ?? 20000;
  const minSim = cfg.minSimilarity ?? 0.5;
  const frontYaw = cfg.frontYawMax ?? 10;
  const frontPitch = cfg.frontPitchMax ?? 12;
  const turnMin = cfg.turnMinDeg ?? 9;
  const turnMax = cfg.turnMaxDeg ?? 40;
  const pitchMin = cfg.pitchMinDeg ?? 7;
  const pitchMax = cfg.pitchMaxDeg ?? 30;
  const staleMs = cfg.staleMs ?? 1500;
  const graceMs = cfg.graceMs ?? 200;
  const maxSize = cfg.maxFaceSizePct ?? 85;

  let phase: FlowPhase = 'idle';
  let idx = 0;
  const got: FlowShot[] = [];
  let holdStart: number | null = null;
  let lastOkAt = 0;
  let remainMs = timeoutMs;
  let lastTick = 0;
  let cooldownUntil = 0;
  let yawLeftSign: 1 | -1 = cfg.yawLeftSign ?? -1;
  let pitchUpSign: 1 | -1 = cfg.pitchUpSign ?? 1;
  const crossMax = cfg.crossAxisMaxDeg ?? 15;
  const wrongMs = cfg.wrongDirCalibrateMs ?? 2500;
  let wrongSince: number | null = null;
  let wrongDir = false;
  let pending: { embedding: number[]; thumb?: string; sim: number } | null = null;
  let hint = '';
  let pauseReason: PauseReason | undefined;
  let eyes: EyeCheckResult | null = null;
  let poseOk = false;
  let hold = 0;

  const stageDef = (): StageDef => STAGES[Math.min(idx, total - 1)];

  function arrowFor(): StageDef['arrow'] {
    return stageDef().arrow; // 固定順序：每階段只指一個方向
  }

  function promptFor(): string {
    switch (stageDef().id) {
      case 'front':
        return '請正對鏡頭，保持不動';
      case 'turn1':
        return '請慢慢向左轉頭一點點';
      case 'turn2':
        return '請慢慢向右轉頭一點點';
      case 'pitch1':
        return '請慢慢抬頭一點點';
      case 'pitch2':
        return '請慢慢低頭一點點';
      case 'confirm':
        return '回到正臉，最後確認一次';
    }
  }

  /** 姿態是否達標（固定方向：左→右→抬頭→低頭）；方向反了時 wrong=true */
  function poseCheck(s: FlowSample): { ok: boolean; wrong: boolean; axis: 'yaw' | 'pitch' | null } {
    const id = stageDef().id;
    const ay = Math.abs(s.yawDeg);
    const ap = Math.abs(s.pitchDeg);
    if (id === 'front' || id === 'confirm') return { ok: ay <= frontYaw && ap <= frontPitch, wrong: false, axis: null };
    if (id === 'turn1' || id === 'turn2') {
      const want = id === 'turn1' ? yawLeftSign : ((-yawLeftSign) as 1 | -1);
      const dirOk = Math.sign(s.yawDeg) === want;
      return { ok: dirOk && ay >= turnMin && ay <= turnMax && ap <= crossMax, wrong: !dirOk && ay >= turnMin && ap <= crossMax, axis: 'yaw' };
    }
    const want = id === 'pitch1' ? pitchUpSign : ((-pitchUpSign) as 1 | -1);
    const dirOk = Math.sign(s.pitchDeg) === want;
    return { ok: dirOk && ap >= pitchMin && ap <= pitchMax && ay <= crossMax, wrong: !dirOk && ap >= pitchMin && ay <= crossMax, axis: 'pitch' };
  }

  function makeView(nowMs: number): FlowView {
    const stage = stageDef();
    const done = phase === 'done';
    const base = done ? 1 : idx / total + (hold / total) * 1;
    const prog = Math.max(0, Math.min(1, base));
    return {
      phase,
      stageIndex: Math.min(idx, total - 1),
      total,
      stage,
      arrow: arrowFor(),
      prompt: done ? '全部完成' : promptFor(),
      hint,
      pauseReason,
      hold,
      progress: prog,
      percent: Math.round(prog * 100),
      eyes,
      poseOk,
      remainSec: Math.max(0, Math.ceil(remainMs / 1000)),
      done,
      similarity: phase === 'mismatch' && pending ? pending.sim : undefined
    };
  }

  function resetHold(): void {
    holdStart = null;
    hold = 0;
  }

  function enterStage(nowMs: number): void {
    resetHold();
    remainMs = timeoutMs;
    lastTick = nowMs;
    hint = '';
    pauseReason = undefined;
    cooldownUntil = nowMs + 900; // 剛過關：給使用者一點時間換姿勢，避免連拍
  }

  const api: EnrollFlow = {
    get phase() {
      return phase;
    },
    start(nowMs) {
      phase = 'running';
      idx = 0;
      got.length = 0;
      pending = null;
      wrongSince = null;
      wrongDir = false;
      enterStage(nowMs);
      cooldownUntil = nowMs;
    },
    shots: () => got.slice(),
    view: (nowMs = 0) => makeView(nowMs),
    update(s) {
      if (phase === 'idle' || phase === 'done' || phase === 'timeout' || phase === 'mismatch' || phase === 'capturing') {
        return { view: makeView(s.nowMs), wantCapture: false };
      }
      const dt = Math.max(0, Math.min(500, s.nowMs - lastTick));
      lastTick = s.nowMs;
      // 1) 暫停原因判斷（臉不在 / 太暗 / 閉眼…）
      let pr: PauseReason | undefined;
      let ph = '';
      const stale = s.ts !== undefined && s.nowMs - s.ts > staleMs;
      eyes = null;
      if (stale || s.faceCount === 0) {
        pr = 'no-face';
        ph = '找不到臉：請回到畫面中，光線不要太暗';
      } else if (s.faceCount > 1) {
        pr = 'multi-face';
        ph = '畫面中請只留一個人';
      } else if (s.faceSizePct < cfg.minFaceSizePct) {
        pr = 'too-small';
        ph = '請靠近一點';
      } else if (s.faceSizePct > maxSize) {
        pr = 'too-large';
        ph = '太近了，請稍微退後';
      } else {
        // 轉頭時單眼會因透視變小：轉頭 / 俯仰階段放寬不對稱上限 ×2
        const id = stageDef().id;
        const relaxAsym = id === 'front' || id === 'confirm' ? 1 : 2;
        eyes = checkEyes(s.earL, s.earR, { earThreshold: cfg.earMin, asymmetryMax: cfg.eyeAsymmetryMax * relaxAsym });
        if (!eyes.ok) {
          pr = 'eyes';
          ph = eyes.hint ?? '請睜開眼睛';
        } else if (s.eyeContrast !== undefined && s.eyeContrast < 1.5) {
          pr = 'dark';
          ph = '光線太暗或眼睛被遮住，請補光 / 拿下墨鏡';
        }
      }
      if (pr) {
        phase = 'paused';
        pauseReason = pr;
        hint = ph;
        poseOk = false;
        resetHold();
        return { view: makeView(s.nowMs), wantCapture: false };
      }
      phase = 'running';
      pauseReason = undefined;
      hint = '';
      // 2) 逾時只計「臉在且條件正常」的時間
      remainMs -= dt;
      if (remainMs <= 0) {
        phase = 'timeout';
        resetHold();
        hint = '這個動作一直沒有偵測到，要再試一次還是略過？';
        return { view: makeView(s.nowMs), wantCapture: false };
      }
      // 3) 姿態達標 → 保持計時
      const pc = poseCheck(s);
      poseOk = pc.ok;
      // 方向反了：提示「請往左轉，你目前轉到右邊」；持續一段時間仍反 → 判定是符號對應相反，自動校正該軸
      if (pc.wrong) {
        wrongDir = true;
        if (wrongSince === null) wrongSince = s.nowMs;
        const sid = stageDef().id;
        const want = sid === 'turn1' ? '請往左轉' : sid === 'turn2' ? '請往右轉' : sid === 'pitch1' ? '請抬頭' : '請低頭';
        const now = sid === 'turn1' ? '你目前轉到右邊' : sid === 'turn2' ? '你目前轉到左邊' : sid === 'pitch1' ? '你目前是低頭' : '你目前是抬頭';
        hint = `${want}（${now}）`;
        if (s.nowMs - wrongSince >= wrongMs) {
          if (pc.axis === 'yaw') yawLeftSign = (-yawLeftSign) as 1 | -1;
          else pitchUpSign = (-pitchUpSign) as 1 | -1;
          wrongSince = null;
          wrongDir = false;
          hint = '';
        }
      } else if (wrongDir) {
        wrongDir = false;
        wrongSince = null;
        hint = '';
      }
      if (pc.ok && s.nowMs >= cooldownUntil) {
        lastOkAt = s.nowMs;
        if (holdStart === null) holdStart = s.nowMs;
        hold = Math.min(1, (s.nowMs - holdStart) / holdMs);
        if (hold >= 1) {
          phase = 'capturing';
          return { view: makeView(s.nowMs), wantCapture: true };
        }
      } else if (holdStart !== null && s.nowMs - lastOkAt > graceMs) {
        resetHold();
      }
      return { view: makeView(s.nowMs), wantCapture: false };
    },
    commit(embedding, thumb, nowMs = 0) {
      const st = stageDef();
      // 一致性：與本次已收向量（與追加時的既有向量）最低相似度要 >= minSimilarity
      const refs: Array<ArrayLike<number>> = [...reference, ...got.map((g) => g.embedding)];
      for (const r of refs) {
        const sim = cosineSim(r, embedding);
        if (sim < minSim) {
          pending = { embedding, thumb, sim };
          phase = 'mismatch';
          hint = `這張與前面的相似度只有 ${sim.toFixed(2)}（門檻 ${minSim.toFixed(2)}）。如果是同一個人，請按「確認同一人，繼續」`;
          resetHold();
          return 'mismatch';
        }
      }
      got.push({ stage: st.id, embedding, thumb });
      resetHold();
      if (idx + 1 >= total) {
        phase = 'done';
        idx = total;
        hint = '';
        return 'ok';
      }
      idx += 1;
      phase = 'running';
      enterStage(nowMs);
      return 'ok';
    },
    captureFailed(nowMs, h) {
      phase = 'running';
      resetHold();
      hint = h ?? '';
      cooldownUntil = nowMs + 700;
    },
    retryStage(nowMs) {
      pending = null;
      phase = 'running';
      enterStage(nowMs);
      cooldownUntil = nowMs;
    },
    skipStage(nowMs) {
      if (idx + 1 >= total) {
        phase = got.length > 0 ? 'done' : 'running';
        if (phase === 'done') idx = total;
        else enterStage(nowMs);
        return;
      }
      idx += 1;
      phase = 'running';
      enterStage(nowMs);
    },
    restart(nowMs) {
      api.start(nowMs);
    },
    confirmSame(nowMs) {
      if (phase !== 'mismatch' || !pending) return;
      const p = pending;
      pending = null;
      // 使用者確認是同一人：採用這張，走與一致時相同的前進流程
      got.push({ stage: stageDef().id, embedding: p.embedding, thumb: p.thumb });
      resetHold();
      hint = '';
      if (idx + 1 >= total) {
        phase = 'done';
        idx = total;
        return;
      }
      idx += 1;
      phase = 'running';
      enterStage(nowMs);
    },
    calibration: () => ({ yawLeftSign, pitchUpSign })
  };
  return api;
}
