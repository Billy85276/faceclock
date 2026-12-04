import { describe, expect, it } from 'vitest';
import { checkEyes, describeEyeFailure, DEFAULT_GATE_EYE_ASYMMETRY_MAX } from '../../src/recognition/eye-check';
import { GateMachine, evaluateEyes, isEyesOpen, type GateParams } from '../../src/recognition/gate';
import type { FaceMetrics } from '../../src/recognition/metrics';
import { deriveGateDiagnosis, type DetectLimits } from '../../src/recognition/detect-stage';
import type { RecognitionTelemetry } from '../../src/contracts';

const P: GateParams = {
  minFaceSizePct: 22,
  maxYawDeg: 18,
  maxPitchDeg: 24,
  maxRollDeg: 25,
  earMin: 0.2,
  eyeAsymmetryMax: 0.08,
  gazeMaxOffset: 0.3,
  gazeHoldMs: 300,
  graceMs: 200,
  rearmAbsentMs: 1500
};

function face(o: Partial<FaceMetrics> = {}): FaceMetrics {
  return {
    box: { x: 0.3, y: 0.2, w: 0.3, h: 0.4 },
    sizePct: 40,
    areaPct: 40,
    yawDeg: 0,
    pitchDeg: 0,
    rollDeg: 0,
    earL: 0.3,
    earR: 0.3,
    gazeOffset: 0.05,
    confidence: 0.99,
    ...o
  };
}

describe('日常閘門：左右眼各自判斷（evaluateEyes / checkEyes）', () => {
  it('雙眼睜開且對稱 → 通過', () => {
    const r = evaluateEyes({ earL: 0.3, earR: 0.28 }, 0.2, 0.08);
    expect(r.ok).toBe(true);
    expect(r.check.left).toBe('ok');
    expect(r.check.right).toBe('ok');
  });
  it('只有左眼 < earMin → 不通過、左眼標 bad、右眼 ok', () => {
    const r = evaluateEyes({ earL: 0.15, earR: 0.3 }, 0.2, 0.5);
    expect(r.ok).toBe(false);
    expect(r.check.left).toBe('bad');
    expect(r.check.right).toBe('ok');
  });
  it('只有右眼 < earMin → 不通過、右眼標 bad（平均仍高於門檻也不放行）', () => {
    const r = evaluateEyes({ earL: 0.4, earR: 0.19 }, 0.2, 0.5);
    expect(r.ok).toBe(false);
    expect(r.check.right).toBe('bad');
    expect(r.check.left).toBe('ok');
    expect((0.4 + 0.19) / 2).toBeGreaterThan(0.2); // 舊規則（平均）會放行這種單眼瞇
  });
  it('兩眼都 ≥ earMin 但差距過大 → 判定單眼閉合（asymmetry），較小的那眼為 bad', () => {
    const r = evaluateEyes({ earL: 0.22, earR: 0.36 }, 0.2, 0.08);
    expect(r.ok).toBe(false);
    expect(r.check.reason).toBe('asymmetry');
    expect(r.check.left).toBe('bad');
    expect(r.check.right).toBe('ok');
  });
  it('差距剛好等於上限 → 通過；略大 → 不通過', () => {
    expect(evaluateEyes({ earL: 0.3, earR: 0.22 }, 0.2, 0.08).ok).toBe(true);
    expect(evaluateEyes({ earL: 0.31, earR: 0.22 }, 0.2, 0.08).ok).toBe(false);
  });
  it('EAR 剛好等於 earMin → 通過（浮點容差）', () => {
    expect(evaluateEyes({ earL: 0.2, earR: 0.2 }, 0.2, 0.08).ok).toBe(true);
  });
  it('NaN / Infinity 視為看不清楚 → 不通過', () => {
    expect(evaluateEyes({ earL: NaN, earR: 0.3 }, 0.2, 0.08).ok).toBe(false);
    expect(evaluateEyes({ earL: 0.3, earR: NaN }, 0.2, 0.08).check.reason).toBe('unknown');
    expect(checkEyes(Infinity, 0.3).ok).toBe(false);
  });
  it('眼睛被遮住（eyeContrast 低於下限）仍不通過', () => {
    const r = evaluateEyes({ earL: 0.3, earR: 0.3, eyeContrast: 1 }, 0.2, 0.08, 3);
    expect(r.ok).toBe(false);
    expect(r.contrastOk).toBe(false);
    expect(evaluateEyes({ earL: 0.3, earR: 0.3, eyeContrast: 5 }, 0.2, 0.08, 3).ok).toBe(true);
  });
  it('未給差距上限時使用日常預設 0.12', () => {
    expect(DEFAULT_GATE_EYE_ASYMMETRY_MAX).toBe(0.12);
    expect(evaluateEyes({ earL: 0.3, earR: 0.19 }, 0.18).ok).toBe(true); // 差 0.11 ≤ 0.12
    expect(evaluateEyes({ earL: 0.32, earR: 0.19 }, 0.18).ok).toBe(false); // 差 0.13 > 0.12
  });
  it('isEyesOpen：給 asymmetryMax 走新規則；不給維持舊規則（建檔舊呼叫點）', () => {
    expect(isEyesOpen(face({ earL: 0.4, earR: 0.19 }), 0.2, 3, 0.5)).toBe(false); // 新規則：右眼 < earMin
    expect(isEyesOpen(face({ earL: 0.4, earR: 0.17 }), 0.2)).toBe(true); // 舊規則：平均 0.285、較小者 ≥ 0.16
  });
  it('診斷文字寫出哪一眼與數值', () => {
    const t = (l: number, r: number, o = {}) => describeEyeFailure(l, r, checkEyes(l, r, { earThreshold: 0.2, asymmetryMax: 0.08, ...o }), { earThreshold: 0.2, asymmetryMax: 0.08 });
    // 守則式文案：「哪一眼＋閉起／瞇起」＋每條守則的數值與門檻
    expect(t(0.15, 0.3)).toContain('左眼瞇起');
    expect(t(0.15, 0.3)).toContain('左眼 EAR 0.15 < 0.20 ✗');
    expect(t(0.15, 0.3)).toContain('右眼 EAR 0.30 ≥ 0.20 ✓');
    expect(t(0.3, 0.19)).toContain('右眼瞇起');
    expect(t(0.3, 0.19)).toContain('右眼 EAR 0.19 < 0.20 ✗');
    expect(t(0.1, 0.1)).toContain('雙眼閉起');
    expect(t(0.1, 0.1)).toContain('左眼 EAR 0.10 < 0.20 ✗');
    expect(t(0.22, 0.36)).toContain('左眼閉起（單眼閉合：兩眼開合差過大）');
    expect(t(0.22, 0.36)).toContain('兩眼差 0.14 > 0.08 ✗');
    expect(t(0.3, 0.3)).toBe('');
  });
});

describe('gate 整合：單眼閉合 / 瞇眼不得進入 holding，也不得觸發', () => {
  const run = (f: FaceMetrics, over: Partial<GateParams> = {}, n = 12, step = 100) => {
    const g = new GateMachine(() => ({ ...P, ...over }));
    const outs = [];
    for (let i = 0; i < n; i++) outs.push(g.update({ ts: i * step, faces: [f] }));
    return outs;
  };
  it('雙眼睜開 → 會進入 holding 並在滿時間後觸發', () => {
    const outs = run(face());
    expect(outs[0].state).toBe('holding');
    expect(outs.some((o) => o.trigger)).toBe(true);
  });
  it('單眼閉合（左 0.1／右 0.3）→ 一路 eyes-closed、從不進入 holding、從不觸發', () => {
    const outs = run(face({ earL: 0.1, earR: 0.3 }));
    expect(outs.every((o) => o.state === 'eyes-closed' && !o.trigger)).toBe(true);
    expect(outs[0].eyeCheck?.left).toBe('bad');
    expect(outs[0].eyeCheck?.right).toBe('ok');
  });
  it('單眼瞇眼（右 0.19／左 0.30，平均 0.245）→ 擋下', () => {
    const outs = run(face({ earL: 0.3, earR: 0.19 }), { eyeAsymmetryMax: 0.3 });
    expect(outs.every((o) => o.state === 'eyes-closed')).toBe(true);
    expect(outs[0].eyeCheck?.right).toBe('bad');
  });
  it('兩眼差距過大（0.22 vs 0.36）→ 不通過；放寬上限到 0.2 後通過（設定可調）', () => {
    const f = face({ earL: 0.22, earR: 0.36 });
    expect(run(f).every((o) => o.state === 'eyes-closed' && o.eyeCheck?.reason === 'asymmetry')).toBe(true);
    expect(run(f, { eyeAsymmetryMax: 0.2 }).some((o) => o.trigger)).toBe(true);
  });
  it('NaN EAR → 不通過', () => {
    expect(run(face({ earL: NaN }), {}, 3).every((o) => o.state === 'eyes-closed')).toBe(true);
  });
  it('一次眨單眼（容忍一次）仍可完成累計；但持續單眼閉合不會', () => {
    const g = new GateMachine(() => P);
    const faces = [face(), face(), face({ earL: 0.05 }), face(), face(), face(), face()];
    const outs = faces.map((f, i) => g.update({ ts: i * 100, faces: [f] }));
    expect(outs[2].state).toBe('holding');
    expect(outs[2].inGrace).toBe(true);
    expect(outs.some((o) => o.trigger)).toBe(true);
  });
});

describe('診斷（deriveGateDiagnosis）反映新規則', () => {
  const lim: DetectLimits = { maxYawDeg: 18, maxPitchDeg: 24, maxRollDeg: 25, earMin: 0.2, eyeAsymmetryMax: 0.08, gazeMaxOffset: 0.3, minFaceSizePct: 22 };
  const tele = (o: Partial<RecognitionTelemetry>): RecognitionTelemetry => ({
    ts: 1, fps: 6, inferenceMs: 100, faceCount: 1, faceSizePct: 40, yawDeg: 0, pitchDeg: 0, rollDeg: 0,
    earL: 0.3, earR: 0.3, gazeOffset: 0.05, frontal: true, eyesOpen: true, gazing: true, gateState: 'holding',
    holdMs: 0, backend: 'webgl', ...o
  });
  it('單眼閉合：寫出「左眼 閉合」與數值', () => {
    const d = deriveGateDiagnosis({ telemetry: tele({ earL: 0.1, earR: 0.3, eyesOpen: false, gateState: 'eyes-closed' }), limits: lim });
    const eyes = d.checks[1];
    expect(eyes.state).toBe('bad');
    expect(eyes.reason).toContain('左眼閉起');
    expect(eyes.reason).toContain('左眼 EAR 0.10 < 0.20 ✗');
    expect(eyes.reason).toContain('右眼 EAR 0.30 ≥ 0.20 ✓');
  });
  it('兩眼開合差過大：寫出「兩眼開合差過大（單眼閉合）」', () => {
    const d = deriveGateDiagnosis({ telemetry: tele({ earL: 0.22, earR: 0.36, eyesOpen: false, gateState: 'eyes-closed' }), limits: lim });
    // 較小的那眼標為閉起，守則列帶兩眼差與上限；門檻欄位仍列出兩眼差上限
    expect(d.checks[1].reason).toContain('左眼閉起（單眼閉合：兩眼開合差過大）');
    expect(d.checks[1].reason).toContain('兩眼差 0.14 > 0.08 ✗');
    expect(d.checks[1].issues[0]).toContain('左眼閉起');
    expect(d.checks[1].issues[0]).toContain('兩眼差 0.14 > 0.08 ✗');
    expect(d.checks[1].limit).toBe(''); // 門檻已寫進守則列，limit 欄位留空
  });
  it('正常：通過、無原因', () => {
    const d = deriveGateDiagnosis({ telemetry: tele({}), limits: lim });
    expect(d.checks[1].state).toBe('ok');
    // 成立時數值欄是守則列（兩眼都 ≥ 門檻、差距 ≤ 上限）
    expect(d.checks[1].value).toContain('左眼 EAR 0.30 ≥ 0.20 ✓');
    expect(d.checks[1].value).toContain('右眼 EAR 0.30 ≥ 0.20 ✓');
    expect(d.checks[1].value).toContain('兩眼差 0.00 ≤ 0.08 ✓');
  });
});
