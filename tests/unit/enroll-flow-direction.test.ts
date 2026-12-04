// 自動建檔：固定方向順序、方向自我校正、「確認同一人」按鈕
import { describe, expect, it } from 'vitest';
import { createEnrollFlow, STAGES, type FlowSample } from '../../src/recognition/enroll-flow';

const CFG = { earMin: 0.2, eyeAsymmetryMax: 0.08, minFaceSizePct: 22 };
const base = (over: Partial<FlowSample> = {}): FlowSample => ({ nowMs: 0, faceCount: 1, faceSizePct: 50, yawDeg: 0, pitchDeg: 0, earL: 0.3, earR: 0.3, ...over });

function run(flow: ReturnType<typeof createEnrollFlow>, t: { v: number }, s: Partial<FlowSample>, ms: number) {
  let last = flow.update(base({ ...s, nowMs: t.v }));
  const end = t.v + ms;
  while (t.v < end) {
    t.v += 50;
    last = flow.update(base({ ...s, nowMs: t.v }));
    if (last.wantCapture) break;
  }
  return last;
}
const vec = (a: number, b: number): number[] => [a, b, 0, 0];

describe('固定方向順序', () => {
  it('階段名稱與箭頭固定：向左轉→向右轉→抬頭→低頭', () => {
    expect(STAGES.map((s) => s.title)).toEqual(['正臉', '向左轉', '向右轉', '抬頭', '低頭', '正臉確認']);
    expect(STAGES.map((s) => s.arrow)).toEqual(['none', 'left', 'right', 'up', 'down', 'none']);
  });

  it('向左轉階段：只接受預設的左方向（yawLeftSign=-1），反方向不收錄並提示', () => {
    const f = createEnrollFlow(CFG);
    const t = { v: 0 };
    f.start(0);
    // 正臉先過
    let r = run(f, t, {}, 3000);
    expect(r.wantCapture).toBe(true);
    f.commit(vec(1, 0), undefined, t.v);
    t.v += 1000;
    // 向左轉階段：給「右」方向（yaw +20）→ 不達標，有提示
    r = run(f, t, { yawDeg: 20 }, 1200);
    expect(r.wantCapture).toBe(false);
    expect(r.view.poseOk).toBe(false);
    expect(r.view.hint).toContain('請往左轉');
    // 改給左方向（yaw -20）→ 達標
    r = run(f, t, { yawDeg: -20 }, 1500);
    expect(r.wantCapture).toBe(true);
  });

  it('持續「方向反」超過校正時間 → 自動反轉符號（視為對應相反），之後該方向就達標', () => {
    const f = createEnrollFlow({ ...CFG, wrongDirCalibrateMs: 1000 });
    const t = { v: 0 };
    f.start(0);
    run(f, t, {}, 3000);
    f.commit(vec(1, 0), undefined, t.v);
    t.v += 1000;
    expect(f.calibration().yawLeftSign).toBe(-1);
    const r = run(f, t, { yawDeg: 20 }, 4000);
    expect(f.calibration().yawLeftSign).toBe(1);
    expect(r.wantCapture).toBe(true);
  });

  it('轉頭階段：同時抬頭太多（|pitch| > 15）不達標，避免左右轉混進抬低頭', () => {
    const f = createEnrollFlow(CFG);
    const t = { v: 0 };
    f.start(0);
    run(f, t, {}, 3000);
    f.commit(vec(1, 0), undefined, t.v);
    t.v += 1000;
    const r = run(f, t, { yawDeg: -20, pitchDeg: 25 }, 1500);
    expect(r.wantCapture).toBe(false);
  });
});

describe('不一致時的「確認同一人」', () => {
  it('mismatch 暫存這張；confirmSame 採用並進入下一階段，retryStage 則丟棄重錄', () => {
    const f = createEnrollFlow({ ...CFG, minSimilarity: 0.5 });
    const t = { v: 0 };
    f.start(0);
    run(f, t, {}, 3000);
    expect(f.commit(vec(1, 0), undefined, t.v)).toBe('ok');
    t.v += 1000;
    const r = run(f, t, { yawDeg: -20 }, 1500);
    expect(r.wantCapture).toBe(true);
    // 與第一張幾乎垂直 → 相似度 ≈ 0 → mismatch
    expect(f.commit(vec(0, 1), undefined, t.v)).toBe('mismatch');
    expect(f.phase).toBe('mismatch');
    expect(f.view(t.v).similarity).toBeLessThan(0.5);
    expect(f.shots().length).toBe(1);
    f.confirmSame(t.v);
    expect(f.phase).toBe('running');
    expect(f.shots().length).toBe(2);
    expect(f.view(t.v).stageIndex).toBe(2);
  });

  it('retryStage：丟棄暫存、留在同一階段', () => {
    const f = createEnrollFlow({ ...CFG, minSimilarity: 0.5 });
    const t = { v: 0 };
    f.start(0);
    run(f, t, {}, 3000);
    f.commit(vec(1, 0), undefined, t.v);
    t.v += 1000;
    run(f, t, { yawDeg: -20 }, 1500);
    f.commit(vec(0, 1), undefined, t.v);
    f.retryStage(t.v);
    expect(f.phase).toBe('running');
    expect(f.shots().length).toBe(1);
    expect(f.view(t.v).stageIndex).toBe(1);
  });
});
