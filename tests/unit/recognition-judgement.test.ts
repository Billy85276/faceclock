/**
 * 「三條件判定是否正確」的回歸測試（使用者回報「眼睛亂飄、歪頭，三個還是綠勾」的調查）。
 *
 * 調查結論（見 docs/RECOGNITION.md §3.6）：程式沒有 fail-open——視線 / 角度 / EAR 任何一項缺資料或 NaN 都判為「不成立」；
 * 看起來一直綠，是「門檻偏寬（roll ±25°、視線 0.30）」＋「locked 的綠色晶片語意誤導」＋「UI 沒有標示數值與門檻」。
 * 這份測試把「該擋的一定擋」釘死，之後任何人改判定都不會悄悄把閘門弄鬆。
 */
import { describe, expect, it } from 'vitest';
import { GateMachine, isEyesOpen, isFrontal, isGazing, type GateParams } from '../../src/recognition/gate';
import { GAZE_CONST, computeFaceMetrics, type FaceMetrics, type FrameSize, type Landmark } from '../../src/recognition/metrics';

const F: FrameSize = { width: 640, height: 480 };
// 預設門檻（defaults.ts）：yaw 18 / pitch 24 / roll 25 / EAR 0.20 / 視線 0.30
const P: GateParams = { minFaceSizePct: 22, maxYawDeg: 18, maxPitchDeg: 24, maxRollDeg: 25, earMin: 0.2, gazeMaxOffset: 0.3, gazeHoldMs: 300, graceMs: 200, rearmAbsentMs: 1500 };
const DEG = Math.PI / 180;

type Pt = [number, number, number];
function eyesMesh(o: { irisH?: [number, number]; irisV?: [number, number]; open?: number } = {}): Pt[] {
  const m: Pt[] = Array.from({ length: 478 }, () => [0.5, 0.5, 0] as Pt);
  // 把臉框撐開（faceBoxFromMesh 用前 468 點的外接框）
  m[0] = [0.3, 0.1, 0];
  m[1] = [0.7, 0.9, 0];
  const cy = F.height * 0.4;
  const half = 20;
  const open = o.open ?? 12;
  const [hl, hr] = o.irisH ?? [-GAZE_CONST.temporalBias, GAZE_CONST.temporalBias];
  const [vl, vr] = o.irisV ?? [GAZE_CONST.verticalBias, GAZE_CONST.verticalBias];
  const put = (i: number, x: number, y: number) => (m[i] = [x / F.width, y / F.height, 0]);
  const lc = F.width / 2 - 28;
  const rc = F.width / 2 + 28;
  put(33, lc - half, cy); put(133, lc + half, cy);
  put(160, lc - half * 0.4, cy - open / 2); put(158, lc + half * 0.4, cy - open / 2);
  put(144, lc - half * 0.4, cy + open / 2); put(153, lc + half * 0.4, cy + open / 2);
  put(473, lc + hl * half, cy + vl * half);
  put(362, rc - half, cy); put(263, rc + half, cy);
  put(385, rc - half * 0.4, cy - open / 2); put(387, rc + half * 0.4, cy - open / 2);
  put(380, rc - half * 0.4, cy + open / 2); put(373, rc + half * 0.4, cy + open / 2);
  put(468, rc + hr * half, cy + vr * half);
  return m;
}
const obs = (mesh: ArrayLike<Landmark>, yawDeg = 0, pitchDeg = 0, rollDeg = 0) => ({ meshRaw: mesh, angle: { yaw: yawDeg * DEG, pitch: pitchDeg * DEG, roll: rollDeg * DEG }, score: 0.99 });

function face(o: Partial<FaceMetrics> = {}): FaceMetrics {
  return { box: { x: 0.3, y: 0.2, w: 0.3, h: 0.4 }, sizePct: 40, areaPct: 12, yawDeg: 0, pitchDeg: 0, rollDeg: 0, earL: 0.32, earR: 0.32, gazeOffset: 0.05, confidence: 0.99, ...o };
}

describe('從地標到判定：該擋的一定擋（端到端，不靠手填 gazeOffset）', () => {
  it('頭正（yaw=0）、眼睛看旁邊（虹膜位移 0.8 半寬）→ gazeOffset 遠超 0.30 → gazing=false', () => {
    const m = computeFaceMetrics(obs(eyesMesh({ irisH: [-0.15 + 0.8, 0.15 + 0.8] })), F)!;
    expect(m.yawDeg).toBeCloseTo(0, 6);
    expect(m.gazeOffset).toBeGreaterThan(0.7);
    expect(isGazing(m, P.gazeMaxOffset)).toBe(false);
  });
  it('眼睛看另一邊（往左）也一樣會擋', () => {
    const m = computeFaceMetrics(obs(eyesMesh({ irisH: [-0.15 - 0.8, 0.15 - 0.8] })), F)!;
    expect(isGazing(m, P.gazeMaxOffset)).toBe(false);
  });
  it('正視鏡頭 → gazing=true（不會因為變嚴格而擋到本人）', () => {
    const m = computeFaceMetrics(obs(eyesMesh()), F)!;
    expect(m.gazeOffset).toBeLessThan(0.05);
    expect(isGazing(m, P.gazeMaxOffset)).toBe(true);
  });
  it('正視、yaw=0 但眼睛往下看很多（虹膜下移 0.9）→ 垂直偏差也要能擋（0.6 加權後仍 > 0.30）', () => {
    const m = computeFaceMetrics(obs(eyesMesh({ irisV: [0.9, 0.9] })), F)!;
    expect(m.gazeV).toBeGreaterThan(0.9);
    expect(isGazing(m, P.gazeMaxOffset)).toBe(false);
  });
  it('roll=30°（歪頭）→ frontal=false；roll=-30° 也是（符號不影響）', () => {
    for (const roll of [30, -30]) {
      const m = computeFaceMetrics(obs(eyesMesh(), 0, 0, roll), F)!;
      expect(m.rollDeg).toBeCloseTo(roll, 6);
      expect(isFrontal(m, P)).toBe(false);
    }
  });
  it('yaw=±25 / pitch=±30 都會擋；剛好在門檻內不擋', () => {
    expect(isFrontal(computeFaceMetrics(obs(eyesMesh(), 25, 0, 0), F)!, P)).toBe(false);
    expect(isFrontal(computeFaceMetrics(obs(eyesMesh(), -25, 0, 0), F)!, P)).toBe(false);
    expect(isFrontal(computeFaceMetrics(obs(eyesMesh(), 0, 30, 0), F)!, P)).toBe(false);
    expect(isFrontal(computeFaceMetrics(obs(eyesMesh(), 0, -30, 0), F)!, P)).toBe(false);
    expect(isFrontal(computeFaceMetrics(obs(eyesMesh(), 17, 23, 24), F)!, P)).toBe(true);
  });
  it('human 角度單位是弧度：把弧度誤當角度（0.5 rad ≈ 28.6°）不會被當成 0.5°', () => {
    const m = computeFaceMetrics({ meshRaw: eyesMesh(), angle: { yaw: 0.5, pitch: 0, roll: 0 }, score: 1 }, F)!;
    expect(m.yawDeg).toBeCloseTo(28.6479, 3);
    expect(isFrontal(m, P)).toBe(false);
  });
});

describe('沒有 fail-open：缺資料 / NaN 一律「不成立」', () => {
  it('角度 NaN → 不是正臉', () => {
    expect(isFrontal(face({ yawDeg: NaN }), P)).toBe(false);
    expect(isFrontal(face({ pitchDeg: NaN }), P)).toBe(false);
    expect(isFrontal(face({ rollDeg: NaN }), P)).toBe(false);
  });
  it('視線偏移 NaN / Infinity / undefined 風格的缺值 → 不算在看鏡頭', () => {
    expect(isGazing(face({ gazeOffset: NaN }), P.gazeMaxOffset)).toBe(false);
    expect(isGazing(face({ gazeOffset: Infinity }), P.gazeMaxOffset)).toBe(false);
    expect(isGazing(face({ gazeOffset: 9.99 }), P.gazeMaxOffset)).toBe(false);
  });
  it('EAR NaN → 不算睜眼', () => {
    expect(isEyesOpen(face({ earL: NaN, earR: 0.3 }), P.earMin)).toBe(false);
    expect(isEyesOpen(face({ earL: 0.3, earR: NaN }), P.earMin)).toBe(false);
  });
  it('沒有姿態資料 / 沒有網格 → 這張臉被丟掉（computeFaceMetrics=null），不會被當成通過', () => {
    expect(computeFaceMetrics({ meshRaw: eyesMesh(), angle: null, score: 1 }, F)).toBeNull();
    expect(computeFaceMetrics({ meshRaw: [], angle: { yaw: 0, pitch: 0, roll: 0 }, score: 1 }, F)).toBeNull();
  });
  it('只有 468 點（沒有虹膜）→ gazeOffset=Infinity → 不算在看鏡頭', () => {
    const m = computeFaceMetrics(obs(eyesMesh().slice(0, 468)), F)!;
    expect(m.gazeOffset).toBe(Infinity);
    expect(m.gazeH).toBe(Infinity);
    expect(isGazing(m, P.gazeMaxOffset)).toBe(false);
  });
  it('（刻意的容錯，鎖住行為）眼睛對比「無法量測」(undefined) 視為通過——UI 會標示「眼睛對比 未量測」', () => {
    expect(isEyesOpen(face({ eyeContrast: undefined }), P.earMin)).toBe(true);
    expect(isEyesOpen(face({ eyeContrast: 1 }), P.earMin, 3)).toBe(false);
  });
});

describe('閘門輸出的三條件旗標＝當下這一幀的真實判定（不沿用上一幀、locked 也是）', () => {
  const run = (g: GateMachine, ts: number, f: FaceMetrics) => g.update({ ts, faces: [f] });

  it('視線 0.8：三條件旗標 gazing=false，狀態 not-gazing', () => {
    const g = new GateMachine(() => P);
    const o = run(g, 0, face({ gazeOffset: 0.8 }));
    expect(o.gazing).toBe(false);
    expect(o.frontal).toBe(true);
    expect(o.state).toBe('not-gazing');
  });
  it('roll=30：frontal=false，狀態 not-frontal；睜眼、視線仍是各自的真實值', () => {
    const g = new GateMachine(() => P);
    const o = run(g, 0, face({ rollDeg: 30 }));
    expect(o.frontal).toBe(false);
    expect(o.eyesOpen).toBe(true);
    expect(o.gazing).toBe(true);
    expect(o.state).toBe('not-frontal');
  });
  it('locked（已打卡）期間旗標仍逐幀更新：眼睛飄走 → gazing=false 但 state 仍是 locked', () => {
    const g = new GateMachine(() => P);
    let ts = 0;
    let out = run(g, ts, face());
    while (!out.trigger && ts < 3000) out = run(g, (ts += 100), face());
    expect(out.trigger).toBe(true);
    const a = run(g, (ts += 100), face());
    expect(a.state).toBe('locked');
    expect(a.gazing).toBe(true);
    const b = run(g, (ts += 100), face({ gazeOffset: 0.9, rollDeg: 40 }));
    expect(b.state).toBe('locked');
    expect(b.gazing).toBe(false);
    expect(b.frontal).toBe(false);
  });
  it('容忍中的 holding：旗標有 ✗ 但 state 仍是 holding，且 inGrace=true（UI 才能說明「容忍中」）', () => {
    const g = new GateMachine(() => P);
    run(g, 0, face());
    const ok = run(g, 100, face());
    expect(ok.state).toBe('holding');
    expect(ok.inGrace).toBe(false);
    const blink = run(g, 200, face({ earL: 0.05, earR: 0.05 }));
    expect(blink.state).toBe('holding');
    expect(blink.eyesOpen).toBe(false);
    expect(blink.inGrace).toBe(true);
    const back = run(g, 300, face());
    expect(back.inGrace).toBe(false);
  });
  it('holdSamples / needSamples：時間夠了但取樣數不足時仍是 holding（不是卡住，是在等第 3 個取樣）', () => {
    const g = new GateMachine(() => ({ ...P, gazeHoldMs: 300 }));
    const a = run(g, 0, face());
    expect(a.holdSamples).toBe(1);
    expect(a.needSamples).toBe(3);
    const b = run(g, 400, face()); // 已滿 300ms，但只有 2 個取樣
    expect(b.state).toBe('holding');
    expect(b.holdMs).toBeGreaterThanOrEqual(300);
    expect(b.holdSamples).toBe(2);
    const c = run(g, 500, face());
    expect(c.state).toBe('matching');
    expect(c.trigger).toBe(true);
  });
});
