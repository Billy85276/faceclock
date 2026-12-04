// 自動建檔：左右眼判斷 + 階段狀態機（純邏輯）
import { describe, expect, it } from 'vitest';
import { checkEyes } from '../../src/recognition/eye-check';
import { cosineSim, createEnrollFlow, type FlowSample } from '../../src/recognition/enroll-flow';

const CFG = { earMin: 0.2, eyeAsymmetryMax: 0.08, minFaceSizePct: 22 };
const base = (over: Partial<FlowSample> = {}): FlowSample => ({ nowMs: 0, faceCount: 1, faceSizePct: 50, yawDeg: 0, pitchDeg: 0, earL: 0.3, earR: 0.3, ...over });

describe('checkEyes 左右眼獨立判斷', () => {
  it('雙眼睜開通過', () => {
    const r = checkEyes(0.3, 0.29, { earThreshold: 0.2, asymmetryMax: 0.08 });
    expect(r.ok).toBe(true);
    expect(r.left).toBe('ok');
    expect(r.right).toBe('ok');
  });
  it('單眼低於門檻：標出該眼', () => {
    const r = checkEyes(0.3, 0.15, { earThreshold: 0.2 });
    expect(r.ok).toBe(false);
    expect(r.right).toBe('bad');
    expect(r.left).toBe('ok');
  });
  it('瞇眼（略低於門檻）與閉眼（遠低於）區分', () => {
    expect(checkEyes(0.19, 0.3, { earThreshold: 0.2 }).reason).toBe('squint');
    expect(checkEyes(0.05, 0.3, { earThreshold: 0.2 }).reason).toBe('closed');
  });
  it('兩眼差距過大：較小那眼不合格（單眼閉合）', () => {
    const r = checkEyes(0.4, 0.28, { earThreshold: 0.2, asymmetryMax: 0.08 });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('asymmetry');
    expect(r.right).toBe('bad');
    expect(r.left).toBe('ok');
  });
  it('差距剛好在上限內通過；NaN 不通過', () => {
    expect(checkEyes(0.36, 0.3, { earThreshold: 0.2, asymmetryMax: 0.08 }).ok).toBe(true);
    expect(checkEyes(NaN, 0.3).ok).toBe(false);
  });
});

function drive(flow: ReturnType<typeof createEnrollFlow>, t: { v: number }, s: Partial<FlowSample>, ms: number) {
  let last = flow.update(base({ ...s, nowMs: t.v }));
  const end = t.v + ms;
  while (t.v < end) {
    t.v += 50;
    last = flow.update(base({ ...s, nowMs: t.v }));
    if (last.wantCapture) break;
  }
  return last;
}
const vec = (seed: number, n = 16) => Array.from({ length: n }, (_, i) => Math.sin(seed + i) + 2);

describe('createEnrollFlow 階段狀態機', () => {
  it('cosineSim 基本性質', () => {
    expect(cosineSim([1, 0], [1, 0])).toBeCloseTo(1);
    expect(cosineSim([1, 0], [0, 1])).toBeCloseTo(0);
    expect(cosineSim([0, 0], [1, 1])).toBe(0);
  });

  it('6 階段依序達標就自動完成；轉頭 / 俯仰第二階段要求相反方向', () => {
    const f = createEnrollFlow(CFG);
    const t = { v: 1000 };
    f.start(t.v);
    const poses: Array<Partial<FlowSample>> = [{}, { yawDeg: -15 }, { yawDeg: 15 }, { pitchDeg: 12 }, { pitchDeg: -12 }, {}];
    for (let i = 0; i < 6; i++) {
      t.v += 1000; // 越過過關後冷卻
      const r = drive(f, t, poses[i], 3000);
      expect(r.wantCapture, `階段 ${i + 1} 應要求擷取`).toBe(true);
      expect(f.commit(vec(1, 16), undefined, t.v)).toBe('ok');
    }
    expect(f.phase).toBe('done');
    expect(f.view().percent).toBe(100);
    expect(f.shots().length).toBe(6);
  });

  it('第二個轉頭階段同方向不算達標', () => {
    const f = createEnrollFlow(CFG);
    const t = { v: 0 };
    f.start(0);
    t.v = 1000;
    drive(f, t, {}, 3000);
    f.commit(vec(1), undefined, t.v);
    t.v += 1000;
    drive(f, t, { yawDeg: -15 }, 3000);
    f.commit(vec(1), undefined, t.v);
    t.v += 1000;
    const same = drive(f, t, { yawDeg: -15 }, 1500);
    expect(same.wantCapture).toBe(false);
    const opp = drive(f, t, { yawDeg: 15 }, 3000);
    expect(opp.wantCapture).toBe(true);
  });

  it('臉跑掉 / 閉眼 → 暫停並凍結逾時，恢復後續接', () => {
    const f = createEnrollFlow({ ...CFG, stageTimeoutMs: 3000 });
    const t = { v: 0 };
    f.start(0);
    const r1 = drive(f, t, { faceCount: 0 }, 10000); // 暫停很久也不應逾時
    expect(r1.view.phase).toBe('paused');
    expect(r1.view.pauseReason).toBe('no-face');
    const r2 = drive(f, t, { earL: 0.3, earR: 0.05 }, 2000);
    expect(r2.view.phase).toBe('paused');
    expect(r2.view.pauseReason).toBe('eyes');
    expect(r2.view.eyes?.right).toBe('bad');
    const r3 = drive(f, t, {}, 3000);
    expect(r3.wantCapture).toBe(true);
  });

  it('單眼閉合（差距過大）也會暫停', () => {
    const f = createEnrollFlow(CFG);
    f.start(0);
    const r = f.update(base({ nowMs: 100, earL: 0.45, earR: 0.3 }));
    expect(r.view.phase).toBe('paused');
    expect(r.view.eyes?.reason).toBe('asymmetry');
  });

  it('階段逾時：可略過或重試', () => {
    const f = createEnrollFlow({ ...CFG, stageTimeoutMs: 2000 });
    const t = { v: 0 };
    f.start(0);
    const r = drive(f, t, { yawDeg: 30 }, 5000); // 正臉階段一直轉頭 → 逾時
    expect(r.view.phase).toBe('timeout');
    f.skipStage(t.v);
    expect(f.phase).toBe('running');
    expect(f.view().stageIndex).toBe(1);
    f.retryStage(t.v);
    expect(f.view().stageIndex).toBe(1);
  });

  it('一致性：與已收向量相似度 < 0.5 → mismatch，restart 清空重來', () => {
    const f = createEnrollFlow(CFG);
    const t = { v: 1000 };
    f.start(0);
    drive(f, t, {}, 3000);
    expect(f.commit([1, 0, 0, 0], undefined, t.v)).toBe('ok');
    t.v += 1000;
    drive(f, t, { yawDeg: 15 }, 3000);
    expect(f.commit([0, 1, 0, 0], undefined, t.v)).toBe('mismatch');
    expect(f.phase).toBe('mismatch');
    f.restart(t.v);
    expect(f.phase).toBe('running');
    expect(f.shots().length).toBe(0);
    expect(f.view().stageIndex).toBe(0);
  });

  it('append 容量不足 6：只跑前 N 階段；帶入既有向量做一致性', () => {
    const f = createEnrollFlow({ ...CFG, stageCount: 2 }, [[1, 0, 0, 0]]);
    const t = { v: 1000 };
    f.start(0);
    drive(f, t, {}, 3000);
    expect(f.commit([0, 1, 0, 0], undefined, t.v)).toBe('mismatch'); // 與既有向量不是同一人
    f.restart(t.v);
    t.v += 1000;
    drive(f, t, {}, 3000);
    expect(f.commit([1, 0.1, 0, 0], undefined, t.v)).toBe('ok');
    t.v += 1000;
    drive(f, t, { yawDeg: 15 }, 3000);
    f.commit([1, 0.2, 0, 0], undefined, t.v);
    expect(f.phase).toBe('done');
    expect(f.view().total).toBe(2);
  });
});
