import { describe, expect, it } from 'vitest';
import type { GateState, RecognitionTelemetry } from '../../src/contracts';
import { DEFAULT_RESULT_HOLD_MS, GATE_FLOW_STEPS, LockedAbsenceTracker, STAGE_META, assessLimits, STEPPER_STAGES, describeFrontalIssue, deriveDetectStage, deriveGateDiagnosis, type DetectLimits, type DetectResultInfo } from '../../src/recognition/detect-stage';

function tel(over: Partial<RecognitionTelemetry> = {}): RecognitionTelemetry {
  return {
    ts: 1000,
    fps: 6,
    inferenceMs: 110,
    faceCount: 1,
    faceSizePct: 40,
    yawDeg: 0,
    pitchDeg: 0,
    rollDeg: 0,
    earL: 0.3,
    earR: 0.3,
    gazeOffset: 0.05,
    frontal: true,
    eyesOpen: true,
    gazing: true,
    gateState: 'holding',
    holdMs: 0,
    backend: 'webgl',
    ...over
  };
}

const gateTel = (gateState: GateState, over: Partial<RecognitionTelemetry> = {}) => tel({ gateState, ...over });

describe('deriveDetectStage：閘門狀態 → 階段', () => {
  it('沒有 telemetry → ready（待命）', () => {
    const r = deriveDetectStage({ telemetry: null });
    expect(r.stage).toBe('ready');
    expect(r.holdRunning).toBe(false);
  });

  it('no-face → ready；休眠/調暗且沒人 → standby', () => {
    const t = gateTel('no-face', { faceCount: 0 });
    expect(deriveDetectStage({ telemetry: t }).stage).toBe('ready');
    expect(deriveDetectStage({ telemetry: t, powerMode: 'active' }).stage).toBe('ready');
    expect(deriveDetectStage({ telemetry: t, powerMode: 'dim' }).stage).toBe('standby');
    expect(deriveDetectStage({ telemetry: t, powerMode: 'sleep' }).stage).toBe('standby');
    expect(deriveDetectStage({ telemetry: null, powerMode: 'sleep' }).stage).toBe('standby');
  });

  it('調暗中但已經有人臉 → 照閘門狀態走（正在喚醒）', () => {
    expect(deriveDetectStage({ telemetry: gateTel('far'), powerMode: 'dim' }).stage).toBe('scanning');
    expect(deriveDetectStage({ telemetry: gateTel('not-frontal'), powerMode: 'sleep' }).stage).toBe('unaligned');
  });

  it('far → scanning；多人同框有專屬提示', () => {
    const a = deriveDetectStage({ telemetry: gateTel('far') });
    expect(a.stage).toBe('scanning');
    expect(a.multiFace).toBe(false);
    expect(a.hint).toContain('靠近');
    const b = deriveDetectStage({ telemetry: gateTel('far', { multiFace: true, faceCount: 2 }) });
    expect(b.stage).toBe('scanning');
    expect(b.multiFace).toBe(true);
    expect(b.hint).toContain('多人');
  });

  it('not-frontal → unaligned（沒有 limits 用通用提示；有 limits 指出哪個角度）', () => {
    const t = gateTel('not-frontal', { frontal: false, yawDeg: 30 });
    const a = deriveDetectStage({ telemetry: t });
    expect(a.stage).toBe('unaligned');
    expect(a.hint).toBe('已掃描到人臉：請把臉正對鏡頭');
    const b = deriveDetectStage({ telemetry: t, limits: { maxYawDeg: 18, maxPitchDeg: 18, maxRollDeg: 25 } });
    expect(b.hint).toContain('左右轉頭');
    expect(b.hint).not.toContain('歪頭');
  });

  it('describeFrontalIssue：多個角度同時超標', () => {
    const s = describeFrontalIssue({ yawDeg: 25, pitchDeg: -22, rollDeg: 30 }, { maxYawDeg: 18, maxPitchDeg: 18, maxRollDeg: 25 });
    expect(s).toContain('左右轉頭');
    expect(s).toContain('低頭或抬頭');
    expect(s).toContain('歪頭');
    // 邊界值（含等號）不算超標
    expect(describeFrontalIssue({ yawDeg: 18, pitchDeg: 0, rollDeg: 0 }, { maxYawDeg: 18, maxPitchDeg: 18, maxRollDeg: 25 })).toBe('已掃描到人臉：請把臉正對鏡頭');
  });

  it('eyes-closed / not-gazing → eyes，各有不同提示', () => {
    const a = deriveDetectStage({ telemetry: gateTel('eyes-closed', { eyesOpen: false }) });
    const b = deriveDetectStage({ telemetry: gateTel('not-gazing', { gazing: false }) });
    expect(a.stage).toBe('eyes');
    expect(b.stage).toBe('eyes');
    expect(a.hint).toContain('睜開');
    expect(b.hint).toContain('看著鏡頭');
    expect(a.holdRunning).toBe(false);
    expect(b.holdRunning).toBe(false);
  });

  it('holding：附 holdMs / 目標 / 比例；holdRunning=true；其他階段不計時', () => {
    const h = deriveDetectStage({ telemetry: gateTel('holding', { holdMs: 150 }), gazeHoldMs: 300 });
    expect(h.stage).toBe('holding');
    expect(h.holdRunning).toBe(true);
    expect(h.holdMs).toBe(150);
    expect(h.holdTargetMs).toBe(300);
    expect(h.holdProgress).toBeCloseTo(0.5, 5);
    expect(h.hint).toContain('150 / 300');
    // 尚未開始計時的階段
    for (const g of ['no-face', 'far', 'not-frontal', 'eyes-closed', 'not-gazing'] as GateState[]) {
      const r = deriveDetectStage({ telemetry: gateTel(g, { holdMs: 0 }) });
      expect(r.holdRunning).toBe(false);
      expect(r.holdProgress).toBe(0);
    }
  });

  it('holdProgress 夾在 0..1；目標為 0 不會除以 0', () => {
    expect(deriveDetectStage({ telemetry: gateTel('holding', { holdMs: 900 }), gazeHoldMs: 300 }).holdProgress).toBe(1);
    expect(deriveDetectStage({ telemetry: gateTel('holding', { holdMs: 100 }), gazeHoldMs: 0 }).holdProgress).toBe(1);
    expect(deriveDetectStage({ telemetry: gateTel('holding', { holdMs: -5 }), gazeHoldMs: 300 }).holdProgress).toBe(0);
  });

  it('matching → matching（進度滿格）；locked（沒有新結果）→ locked', () => {
    const m = deriveDetectStage({ telemetry: gateTel('matching', { holdMs: 320 }) });
    expect(m.stage).toBe('matching');
    expect(m.holdProgress).toBe(1);
    expect(m.holdRunning).toBe(false);
    expect(deriveDetectStage({ telemetry: gateTel('locked') }).stage).toBe('locked');
  });
});

describe('deriveDetectStage：比對結果回饋', () => {
  const okRes: DetectResultInfo = { kind: 'ok', ts: 10_000, score: 0.83, name: '阿明' };
  const unkRes: DetectResultInfo = { kind: 'unknown', ts: 10_000, score: 0.52 };

  it('命中員工 → ok（附姓名與相似度）；持續 resultHoldMs', () => {
    const r = deriveDetectStage({ telemetry: gateTel('locked'), result: okRes, now: 10_500 });
    expect(r.stage).toBe('ok');
    expect(r.tone).toBe('ok');
    expect(r.hint).toContain('阿明');
    expect(r.hint).toContain('83%');
    expect(r.result).toBe(okRes);
    expect(r.holdProgress).toBe(1);
    // 1.5 秒後退回 locked
    expect(deriveDetectStage({ telemetry: gateTel('locked'), result: okRes, now: 10_000 + DEFAULT_RESULT_HOLD_MS }).stage).toBe('locked');
    expect(deriveDetectStage({ telemetry: gateTel('locked'), result: okRes, now: 10_000 + 1499 }).stage).toBe('ok');
  });

  it('結果比 telemetry 還新（telemetry 仍是 matching）也要顯示 ok', () => {
    expect(deriveDetectStage({ telemetry: gateTel('matching'), result: okRes, now: 10_100 }).stage).toBe('ok');
  });

  it('未登錄 → unknown（附最接近分數）', () => {
    const r = deriveDetectStage({ telemetry: gateTel('locked'), result: unkRes, now: 10_200 });
    expect(r.stage).toBe('unknown');
    expect(r.tone).toBe('unknown');
    expect(r.hint).toContain('52%');
  });

  it('自訂 resultHoldMs；時間倒流（未來的結果）不顯示', () => {
    expect(deriveDetectStage({ telemetry: gateTel('locked'), result: okRes, now: 10_900, resultHoldMs: 800 }).stage).toBe('locked');
    expect(deriveDetectStage({ telemetry: gateTel('locked'), result: okRes, now: 9_000 }).stage).toBe('locked');
  });

  it('新一輪「保持中」優先於舊結果（換人接續）', () => {
    expect(deriveDetectStage({ telemetry: gateTel('holding', { holdMs: 100 }), result: okRes, now: 10_400 }).stage).toBe('holding');
  });

  it('結果優先於待機', () => {
    expect(deriveDetectStage({ telemetry: gateTel('no-face', { faceCount: 0 }), powerMode: 'dim', result: okRes, now: 10_100 }).stage).toBe('ok');
  });
});

describe('deriveDetectStage：辨識狀態', () => {
  it('loading / error / stopped 最優先', () => {
    expect(deriveDetectStage({ telemetry: gateTel('holding'), runState: 'loading' }).stage).toBe('loading');
    const e = deriveDetectStage({ telemetry: null, runState: 'error', runMessage: '無法使用相機：請允許權限' });
    expect(e.stage).toBe('error');
    expect(e.hint).toBe('無法使用相機：請允許權限');
    expect(e.tone).toBe('bad');
    expect(deriveDetectStage({ telemetry: null, runState: 'stopped' }).stage).toBe('error');
    expect(deriveDetectStage({ telemetry: gateTel('far'), runState: 'running' }).stage).toBe('scanning');
  });
});

describe('階段中繼資料', () => {
  it('階梯固定 8 階、每階都有繁中標題與提示、不重複', () => {
    expect(STEPPER_STAGES).toHaveLength(8);
    expect(new Set(STEPPER_STAGES).size).toBe(8);
    for (const s of STEPPER_STAGES) {
      expect(STAGE_META[s].title.length).toBeGreaterThan(0);
      expect(STAGE_META[s].hint.length).toBeGreaterThan(0);
      expect(/[一-鿿]/.test(STAGE_META[s].title + STAGE_META[s].hint)).toBe(true);
    }
  });

  it('stepIndex 對應階梯；不在階梯內為 -1', () => {
    expect(deriveDetectStage({ telemetry: gateTel('far') }).stepIndex).toBe(STEPPER_STAGES.indexOf('scanning'));
    expect(deriveDetectStage({ telemetry: gateTel('locked') }).stepIndex).toBe(-1);
    expect(deriveDetectStage({ telemetry: gateTel('holding', { holdMs: 10 }) }).stepIndex).toBe(5);
  });

  it('所有 GateState 都有對應（不會丟例外）', () => {
    const all: GateState[] = ['no-face', 'far', 'not-frontal', 'eyes-closed', 'not-gazing', 'holding', 'matching', 'locked'];
    for (const g of all) expect(() => deriveDetectStage({ telemetry: gateTel(g) })).not.toThrow();
  });
});

/* ───────────── 三條件常駐診斷（locked / no-face 也不消失）───────────── */
const LIM: DetectLimits = { maxYawDeg: 18, maxPitchDeg: 24, maxRollDeg: 25, earMin: 0.18, gazeMaxOffset: 0.3, minFaceSizePct: 22, rearmAbsentMs: 1500, eyeMinContrast: 6 };

describe('deriveGateDiagnosis：三條件與白話診斷', () => {
  it('沒有 telemetry → 三條件都是 ✗（無資料）、說明尚未收到資料', () => {
    const d = deriveGateDiagnosis({ telemetry: null, limits: LIM });
    expect(d.checks.map((c) => c.mark)).toEqual(['✗', '✗', '✗']);
    expect(d.checks.every((c) => c.state === 'na')).toBe(true);
    expect(d.text).toContain('尚未收到');
  });

  it('沒有人臉 → 「沒有偵測到人臉」，三條件 ✗（na）', () => {
    const d = deriveGateDiagnosis({ telemetry: gateTel('no-face', { faceCount: 0, frontal: false, eyesOpen: false, gazing: false }), limits: LIM });
    expect(d.text).toBe('沒有偵測到人臉');
    expect(d.level).toBe('idle');
    expect(d.checks.every((c) => c.state === 'na' && c.mark === '✗')).toBe(true);
  });

  it('全部成立 → 三個 ✓、level=ok、數值齊全', () => {
    const d = deriveGateDiagnosis({ telemetry: gateTel('holding', { holdMs: 120, yawDeg: 3.2, pitchDeg: -2.1, rollDeg: 1 }), limits: LIM });
    expect(d.allOk).toBe(true);
    expect(d.level).toBe('ok');
    expect(d.checks.map((c) => c.mark)).toEqual(['✓', '✓', '✓']);
    expect(d.checks[0].value).toBe('yaw 3.2° · pitch −2.1° · roll 1.0°');
    expect(d.checks[1].value).toBe('左眼 EAR 0.30 ≥ 0.18 ✓ ｜ 右眼 EAR 0.30 ≥ 0.18 ✓ ｜ 兩眼差 0.00 ≤ 0.12 ✓');
    expect(d.checks[1].limit).toBe(''); // 睜眼的門檻已寫進守則列，limit 欄位留空
    expect(d.checks[2].value).toBe('視線偏移 0.05');
    expect(d.checks[2].limit).toBe('上限 0.30');
    expect(d.text).toContain('穩定維持中（120 / 300 毫秒）');
  });

  it('視線偏移超標 → 「眼睛還沒對準鏡頭（偏移 0.42，需要 ≤ 0.30）」', () => {
    const d = deriveGateDiagnosis({ telemetry: gateTel('not-gazing', { gazing: false, gazeOffset: 0.42 }), limits: LIM });
    expect(d.checks[2].state).toBe('bad');
    expect(d.text).toBe('眼睛還沒對準鏡頭（偏移 0.42，需要 ≤ 0.30）');
    expect(d.level).toBe('bad');
  });

  it('低頭太多 → 指出 pitch −27° 與上限 24°', () => {
    const d = deriveGateDiagnosis({ telemetry: gateTel('not-frontal', { frontal: false, pitchDeg: -27 }), limits: LIM });
    expect(d.text).toContain('pitch −27°');
    expect(d.text).toContain('上限 24°');
    expect(d.level).toBe('warn');
    expect(d.checks[0].reason).toContain('低頭或抬頭');
  });

  it('閉眼 / 單眼不足 / 眼睛被遮住 各有不同說明', () => {
    const a = deriveGateDiagnosis({ telemetry: gateTel('eyes-closed', { eyesOpen: false, earL: 0.1, earR: 0.12 }), limits: LIM });
    expect(a.text).toContain('雙眼閉起');
    expect(a.text).toContain('左眼 EAR 0.10 < 0.18 ✗');
    expect(a.text).toContain('右眼 EAR 0.12 < 0.18 ✗');
    const b = deriveGateDiagnosis({ telemetry: gateTel('eyes-closed', { eyesOpen: false, earL: 0.12, earR: 0.4 }), limits: LIM });
    expect(b.text).toContain('左眼閉起');
    expect(b.text).toContain('左眼 EAR 0.12 < 0.18 ✗');
    expect(b.text).toContain('右眼 EAR 0.40 ≥ 0.18 ✓');
    const c = deriveGateDiagnosis({ telemetry: gateTel('eyes-closed', { eyesOpen: false, eyeContrast: 2 }), limits: LIM });
    expect(c.text).toContain('看不到眼睛');
    expect(c.text).toContain('眼睛對比 2');
  });

  it('太遠 / 多人同框', () => {
    const far = deriveGateDiagnosis({ telemetry: gateTel('far', { faceSizePct: 12 }), limits: LIM });
    expect(far.text).toContain('臉高 12%');
    expect(far.text).toContain('≥ 22%');
    const multi = deriveGateDiagnosis({ telemetry: gateTel('far', { faceCount: 2, multiFace: true }), limits: LIM });
    expect(multi.text).toContain('2 張臉');
  });

  it('視線偏移 9.99（看不到眼珠）→ 無法判斷視線', () => {
    const d = deriveGateDiagnosis({ telemetry: gateTel('not-gazing', { gazing: false, gazeOffset: 9.99 }), limits: LIM });
    expect(d.text).toContain('無法判斷視線');
    expect(d.checks[2].value).toContain('無法判斷');
  });
});

describe('locked（已打卡、等臉離開）：三條件仍常駐、說明是冷卻不是壞了', () => {
  it('臉仍在畫面中 → 階段 locked；診斷句說明「需離開鏡頭 1.5 秒（目前仍在畫面中）」', () => {
    const r = deriveDetectStage({ telemetry: gateTel('locked'), limits: LIM });
    expect(r.stage).toBe('locked');
    expect(r.title).toBe('已打卡・等待離開');
    expect(r.diag.locked).toBe(true);
    expect(r.diag.level).toBe('locked');
    expect(r.diag.lock?.present).toBe(true);
    expect(r.diag.text).toContain('已打過卡，鎖定中');
    expect(r.diag.text).toContain('不是辨識壞了');
    expect(r.diag.text).toContain('離開鏡頭 1.5 秒');
    expect(r.diag.text).toContain('目前仍在畫面中');
    expect(r.hint).toContain('目前仍在畫面中');
  });

  it('locked 且眼睛對準 → hint 帶「眼睛：對準✓」；三條件都 ✓', () => {
    const r = deriveDetectStage({ telemetry: gateTel('locked'), limits: LIM });
    expect(r.hint).toContain('眼睛：對準✓');
    expect(r.diag.checks.map((c) => c.mark)).toEqual(['✓', '✓', '✓']);
  });

  it('locked 但視線沒對準 → 不會被「已打卡」蓋掉：hint 帶「眼睛：未對準✗」，視線列為 ✗ 且有偏移數值', () => {
    const r = deriveDetectStage({ telemetry: gateTel('locked', { gazing: false, gazeOffset: 0.42 }), limits: LIM });
    expect(r.stage).toBe('locked');
    expect(r.hint).toContain('眼睛：未對準✗');
    expect(r.diag.checks[2].state).toBe('bad');
    expect(r.diag.checks[2].value).toBe('視線偏移 0.42');
    expect(r.diag.checks[2].reason).toContain('需要 ≤ 0.30');
    expect(r.diag.summary).toBe('正臉✓ 睜眼✓ 視線✗');
  });

  it('locked 但閉眼 / 低頭 → 各列 ✗ 並保留各自原因', () => {
    const r = deriveDetectStage({ telemetry: gateTel('locked', { eyesOpen: false, earL: 0.05, earR: 0.05, frontal: false, pitchDeg: -27 }), limits: LIM });
    expect(r.hint).toContain('眼睛：未對準✗');
    expect(r.diag.checks[0].state).toBe('bad');
    expect(r.diag.checks[0].reason).toContain('pitch −27°');
    expect(r.diag.checks[1].state).toBe('bad');
  });

  it('locked 且臉已離開（無臉）→ 說明畫面已沒有人臉、再 N 秒重新偵測；不顯示眼睛', () => {
    const t = gateTel('locked', { faceCount: 0, faceSizePct: 0, frontal: false, eyesOpen: false, gazing: false });
    const r = deriveDetectStage({ telemetry: t, limits: LIM, lockedAbsentMs: 500 });
    expect(r.diag.lock?.present).toBe(false);
    expect(r.diag.lock?.remainingMs).toBe(1000);
    expect(r.diag.text).toContain('畫面中已沒有人臉');
    expect(r.diag.text).toContain('再 1 秒');
    expect(r.hint).not.toContain('眼睛：');
    expect(r.diag.checks.every((c) => c.state === 'na')).toBe(true);
  });

  it('locked 且臉太小（走遠了）→ 視為已離開，倒數剩餘時間', () => {
    const t = gateTel('locked', { faceSizePct: 10 });
    const r = deriveDetectStage({ telemetry: t, limits: LIM, lockedAbsentMs: 1200 });
    expect(r.diag.lock?.present).toBe(false);
    expect(r.diag.text).toContain('離鏡頭夠遠');
    expect(r.diag.text).toContain('再 0.3 秒');
  });

  it('沒有 limits（舊呼叫）也不會壞：locked 仍有診斷、沒有秒數', () => {
    const r = deriveDetectStage({ telemetry: gateTel('locked') });
    expect(r.stage).toBe('locked');
    expect(r.diag.text).toContain('需離開鏡頭一下');
    expect(r.diag.lock?.needMs).toBeNull();
  });

  it('剛出爐的 OK 結果期間（stage=ok）診斷仍是 locked 狀態', () => {
    const r = deriveDetectStage({ telemetry: gateTel('locked'), limits: LIM, result: { kind: 'ok', ts: 10_000, score: 0.8, name: '阿明' }, now: 10_100 });
    expect(r.stage).toBe('ok');
    expect(r.diag.locked).toBe(true);
  });

  it('每個階段都有 diag（不論有沒有臉）', () => {
    for (const g of ['no-face', 'far', 'not-frontal', 'eyes-closed', 'not-gazing', 'holding', 'matching', 'locked'] as GateState[]) {
      const r = deriveDetectStage({ telemetry: gateTel(g), limits: LIM });
      expect(r.diag.checks).toHaveLength(3);
      expect(r.diag.text.length).toBeGreaterThan(0);
    }
    expect(deriveDetectStage({ telemetry: null }).diag.checks).toHaveLength(3);
  });
});

describe('LockedAbsenceTracker：locked 期間累計「臉已離開」的時間', () => {
  const lockedPresent = gateTel('locked', { faceSizePct: 40 });
  const lockedAbsent = gateTel('locked', { faceCount: 0, faceSizePct: 0 });
  const lockedSmall = gateTel('locked', { faceSizePct: 10 });

  it('臉在畫面內 → 0；臉消失開始累計；臉回來歸零', () => {
    const tr = new LockedAbsenceTracker();
    expect(tr.update(lockedPresent, 22, 1000)).toBe(0);
    expect(tr.update(lockedAbsent, 22, 2000)).toBe(0); // 從這一刻開始累計
    expect(tr.absentMs(2600)).toBe(600);
    expect(tr.update(lockedSmall, 22, 3000)).toBe(1000); // 太小也算離開，延續累計
    expect(tr.update(lockedPresent, 22, 3200)).toBe(0); // 臉回來
    expect(tr.absentMs(9999)).toBe(0);
  });

  it('離開 locked（重新武裝 / 其他狀態）→ 歸零', () => {
    const tr = new LockedAbsenceTracker();
    tr.update(lockedAbsent, 22, 1000);
    expect(tr.absentMs(1500)).toBe(500);
    expect(tr.update(gateTel('no-face', { faceCount: 0 }), 22, 2000)).toBe(0);
    expect(tr.absentMs(2500)).toBe(0);
    expect(tr.update(null, 22, 3000)).toBe(0);
  });
});


/* ───────────── 狀態流程 / 缺項明細 / 資料過期 / 門檻太寬警示 ───────────── */
describe('狀態流程（五階）：未偵測到人臉 → 偵測到人臉 → 穩定維持中 → 比對中 → 已打卡・等待離開', () => {
  const flow = (t: RecognitionTelemetry | null, extra: Partial<Parameters<typeof deriveGateDiagnosis>[0]> = {}) => deriveGateDiagnosis({ telemetry: t, limits: LIM, gazeHoldMs: 300, ...extra }).flow;

  it('五階的名稱與順序固定', () => {
    expect(GATE_FLOW_STEPS.map((x) => x.label)).toEqual(['未偵測到人臉', '偵測到人臉', '穩定維持中', '比對中', '已打卡・等待離開']);
  });
  it('沒有資料 / no-face → 第 1 階（index 0）', () => {
    expect(flow(null).step).toBe(0);
    expect(flow(gateTel('no-face', { faceCount: 0 })).step).toBe(0);
    expect(flow(gateTel('no-face', { faceCount: 0 })).tone).toBe('idle');
  });
  it('far / not-frontal / eyes-closed / not-gazing → 第 2 階；缺項含數值與門檻', () => {
    const f = flow(gateTel('not-gazing', { gazing: false, gazeOffset: 0.62, gazeH: 0.55, gazeV: 0.2 }));
    expect(f.step).toBe(1);
    expect(f.tone).toBe('warn');
    expect(f.missing).toEqual(['視線偏移 0.62 超過上限 0.30']);
    expect(f.detail).toContain('視線偏移 0.62 超過上限 0.30');
    expect(f.barState).toBe('idle');
    expect(f.barText).toContain('尚未開始計時 0 / 300 毫秒');
  });
  it('同時缺好幾項 → 全部列出（距離、正臉、睜眼、視線）', () => {
    const f = flow(gateTel('far', { faceSizePct: 10, frontal: false, rollDeg: 30, eyesOpen: false, earL: 0.05, earR: 0.05, gazing: false, gazeOffset: 0.9 }));
    expect(f.step).toBe(1);
    expect(f.missing.length).toBe(4);
    expect(f.missing.join('|')).toContain('臉高 10% 低於 22%');
    expect(f.missing.join('|')).toContain('歪頭 roll 30° 超過 ±25°');
    expect(f.missing.join('|')).toContain('雙眼閉起：左眼 EAR 0.05 < 0.18 ✗ ｜ 右眼 EAR 0.05 < 0.18 ✗');
    expect(f.missing.join('|')).toContain('視線偏移 0.90 超過上限 0.30');
  });
  it('三條件都 ✓ 但臉太小（far）→ 仍在第 2 階，缺項只有「距離」（不會出現三個綠勾卻不計時的謎）', () => {
    const d = deriveGateDiagnosis({ telemetry: gateTel('far', { faceSizePct: 15 }), limits: LIM });
    expect(d.checks.every((c) => c.state === 'ok')).toBe(true);
    expect(d.prereq.state).toBe('bad');
    expect(d.flow.step).toBe(1);
    expect(d.flow.missing).toEqual(['臉高 15% 低於 22%（太遠）']);
  });
  it('holding → 第 3 階，進度「穩定維持中 120 / 300 毫秒」，進度條 40%，色調 ok（綠）', () => {
    const f = flow(gateTel('holding', { holdMs: 120, holdSamples: 2, needSamples: 3 }));
    expect(f.step).toBe(2);
    expect(f.tone).toBe('ok');
    expect(f.holdProgress).toBeCloseTo(0.4, 6);
    expect(f.barText).toBe('穩定維持中 120 / 300 毫秒 · 取樣 2 / 3');
    expect(f.barState).toBe('run');
    expect(f.grace).toBe(false);
  });
  it('holding 滿 300ms 但取樣數還不夠 → 說明在等取樣，不是卡住', () => {
    const f = flow(gateTel('holding', { holdMs: 350, holdSamples: 2, needSamples: 3 }));
    expect(f.holdProgress).toBe(1);
    expect(f.barText).toContain('已滿 300 毫秒，再等 1 個取樣');
  });
  it('holding 但這一幀有條件不成立（眨眼/漏幀）→ 標示容忍中，不說「全部成立」', () => {
    const t = gateTel('holding', { holdMs: 200, eyesOpen: false, earL: 0.05, earR: 0.05, graceActive: true, holdSamples: 2, needSamples: 3 });
    const f = flow(t);
    expect(f.step).toBe(2);
    expect(f.grace).toBe(true);
    expect(f.barText).toContain('容忍中');
    expect(deriveDetectStage({ telemetry: t, limits: LIM, gazeHoldMs: 300 }).hint).toContain('容忍中');
  });
  it('matching → 第 4 階（藍）；locked → 第 5 階，色調是中性 cool（不是綠）', () => {
    const m = flow(gateTel('matching'));
    expect(m.step).toBe(3);
    expect(m.tone).toBe('info');
    const l = flow(gateTel('locked'));
    expect(l.step).toBe(4);
    expect(l.tone).toBe('cool');
    expect(l.tone).not.toBe('ok');
    expect(l.barText).toContain('冷卻中');
    expect(l.detail).toBe(''); // 離開倒數與「不會再打卡」由診斷句 / 補充列說明
    expect(deriveGateDiagnosis({ telemetry: gateTel('locked'), limits: LIM }).text).toContain('離開鏡頭 1.5 秒')
  });
  it('locked 且三條件都成立 → 流程仍是第 5 階（綠勾只代表人還站在鏡頭前）', () => {
    const d = deriveGateDiagnosis({ telemetry: gateTel('locked'), limits: LIM, gazeHoldMs: 300 });
    expect(d.allOk).toBe(true);
    expect(d.flow.step).toBe(4);
    expect(d.flow.tone).toBe('cool');
  });
  it('標題改名：locked → 「已打卡・等待離開」、holding → 「穩定維持中」', () => {
    expect(STAGE_META.locked.title).toBe('已打卡・等待離開');
    expect(STAGE_META.holding.title).toBe('穩定維持中');
    expect(STAGE_META.locked.tone).toBe('idle'); // 中性灰藍，不是 ok 綠
  });
});

describe('每個條件的 ✓／✗ 與實際判定一致，且不成立時帶數值與門檻', () => {
  it('正臉不成立：roll 30° → 該軸有 ✗ 標記，其餘軸沒有；缺項含數值與上限', () => {
    const d = deriveGateDiagnosis({ telemetry: gateTel('not-frontal', { frontal: false, yawDeg: 3, pitchDeg: -2, rollDeg: 30 }), limits: LIM });
    const c = d.checks[0];
    expect(c.mark).toBe('✗');
    expect(c.state).toBe('bad');
    expect(c.value).toBe('yaw 3.0° · pitch −2.0° · roll 30.0°✗');
    expect(c.limit).toBe('上限 ±18° / ±24° / ±25°');
    expect(c.issues).toEqual(['歪頭 roll 30° 超過 ±25°']);
  });
  it('視線不成立：顯示「視線偏移 0.62」與「上限 0.30」，有水平/垂直分量時一併顯示', () => {
    const d = deriveGateDiagnosis({ telemetry: gateTel('not-gazing', { gazing: false, gazeOffset: 0.62, gazeH: 0.8, gazeV: 0.1 }), limits: LIM });
    const c = d.checks[2];
    expect(c.mark).toBe('✗');
    expect(c.value).toBe('視線偏移 0.62（左右 0.80・上下 0.10）');
    expect(c.limit).toBe('上限 0.30');
  });
  it('旗標與數值不一致時以「旗標」為準（旗標＝閘門真實判定）：不會因為重算而與閘門打架', () => {
    // 閘門說 frontal=false，但數值看起來在門檻內（例如設定剛被改動）→ 仍顯示 ✗，原因退回通用說明
    const d = deriveGateDiagnosis({ telemetry: gateTel('not-frontal', { frontal: false, yawDeg: 1, pitchDeg: 1, rollDeg: 1 }), limits: LIM });
    expect(d.checks[0].mark).toBe('✗');
    expect(d.checks[0].issues).toEqual(['臉沒有正對鏡頭']);
  });
  it('眼睛對比未量測 → 守則列不附對比數字', () => {
    const d = deriveGateDiagnosis({ telemetry: gateTel('holding', { eyeContrast: undefined }), limits: LIM });
    // 睜眼成立時數值欄為守則列；眼睛對比未量測時不附對比數字
    expect(d.checks[1].value).toBe('左眼 EAR 0.30 ≥ 0.18 ✓ ｜ 右眼 EAR 0.30 ≥ 0.18 ✓ ｜ 兩眼差 0.00 ≤ 0.12 ✓');
    expect(d.checks[1].value).not.toContain('眼睛對比');
  });
});

describe('資料過期（辨識暫停/凍結）：不顯示舊的綠勾', () => {
  const t = gateTel('holding', { ts: 1_000_000, holdMs: 200, inferenceMs: 100 });
  it('沒開 nowMs → 永不過期（舊呼叫與單元測試不受影響）', () => {
    expect(deriveGateDiagnosis({ telemetry: t, limits: LIM }).stale).toBe(false);
  });
  it('新鮮 → 不過期', () => {
    const d = deriveGateDiagnosis({ telemetry: t, limits: LIM, nowMs: 1_001_500 });
    expect(d.stale).toBe(false);
    expect(d.checks.every((c) => c.state === 'ok')).toBe(true);
  });
  it('超過 3 秒沒更新 → stale：三條件全灰（na）、流程回第 1 階、診斷句說明資料中斷', () => {
    const d = deriveGateDiagnosis({ telemetry: t, limits: LIM, nowMs: 1_004_500 });
    expect(d.stale).toBe(true);
    expect(d.checks.every((c) => c.state === 'na' && c.mark === '✗')).toBe(true);
    expect(d.flow.step).toBe(0);
    expect(d.text).toContain('沒有更新');
    expect(d.text).toContain('不再顯示舊的');
  });
  it('推論很慢（4 秒一幀）時過期門檻跟著放大，不誤判', () => {
    const slow = gateTel('holding', { ts: 1_000_000, inferenceMs: 4000 });
    expect(deriveGateDiagnosis({ telemetry: slow, limits: LIM, nowMs: 1_008_000 }).stale).toBe(false);
    expect(deriveGateDiagnosis({ telemetry: slow, limits: LIM, nowMs: 1_020_000 }).stale).toBe(true);
  });
  it('deriveDetectStage：staleCheck 開啟 → 階段回 ready 並說明資料中斷（不停在凍結前的 locked/holding）', () => {
    const r = deriveDetectStage({ telemetry: gateTel('locked', { ts: 1_000_000 }), limits: LIM, now: 1_010_000, staleCheck: true });
    expect(r.stage).toBe('ready');
    expect(r.title).toBe('辨識資料中斷');
    expect(r.diag.stale).toBe(true);
    // 沒開 staleCheck（舊行為）→ 仍是 locked
    expect(deriveDetectStage({ telemetry: gateTel('locked', { ts: 1_000_000 }), limits: LIM, now: 1_010_000 }).stage).toBe('locked');
  });
});

describe('assessLimits：門檻設太寬的警示（區分「門檻太寬」與「程式 bug」）', () => {
  const base: DetectLimits = { maxYawDeg: 18, maxPitchDeg: 24, maxRollDeg: 25, earMin: 0.2, gazeMaxOffset: 0.3 };
  it('預設門檻 → 沒有警示', () => {
    expect(assessLimits(base)).toEqual([]);
    expect(assessLimits(undefined)).toEqual([]);
  });
  it('視線上限 1.5 → 「幾乎等於不檢查」（bad）', () => {
    const w = assessLimits({ ...base, gazeMaxOffset: 1.5 });
    expect(w).toHaveLength(1);
    expect(w[0].key).toBe('gaze');
    expect(w[0].level).toBe('bad');
    expect(w[0].text).toContain('你的視線門檻 1.50 幾乎等於不檢查');
  });
  it('視線上限 0.5 → 偏寬（warn：真實「眼睛看旁邊」照片偏移約 0.42，0.5 會放行）；0.7 以上 bad；0.4 以下不警示', () => {
    expect(assessLimits({ ...base, gazeMaxOffset: 0.5 })[0].level).toBe('warn');
    expect(assessLimits({ ...base, gazeMaxOffset: 0.7 })[0].level).toBe('bad');
    expect(assessLimits({ ...base, gazeMaxOffset: 0.4 })).toEqual([]);
  });
  it('角度與睜眼門檻過寬各自警示', () => {
    const w = assessLimits({ ...base, maxYawDeg: 45, maxPitchDeg: 30, maxRollDeg: 60, earMin: 0.05 });
    expect(w.map((x) => `${x.key}:${x.level}`).sort()).toEqual(['ear:bad', 'pitch:warn', 'roll:bad', 'yaw:bad']);
  });
  it('診斷物件帶 warnings（需要 limits）', () => {
    expect(deriveGateDiagnosis({ telemetry: tel(), limits: { ...base, maxRollDeg: 55 } }).warnings.map((x) => x.key)).toEqual(['roll']);
    expect(deriveGateDiagnosis({ telemetry: tel() }).warnings).toEqual([]);
  });
});
