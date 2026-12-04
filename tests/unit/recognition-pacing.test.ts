import { describe, expect, it } from 'vitest';
import {
  BOOST_LINGER_MS,
  decideWait,
  isFaceActiveState,
  minYieldMs,
  normalizeLoadPct,
  predictFps,
  shouldBoost,
  targetFps
} from '../../src/recognition/pacing';
import { GateMachine, type GateParams } from '../../src/recognition/gate';
import { EarSmoother, type FaceMetrics } from '../../src/recognition/metrics';

const cfg = (o: Partial<{ detectFps: number; idleDetectFps: number; maxLoadPct: number; boostOnFace: boolean }> = {}) => ({
  detectFps: 6,
  idleDetectFps: 2,
  ...o
});

describe('normalizeLoadPct（最大佔用比例）', () => {
  it('未設定 / 非數字 → 100（不限制）', () => {
    expect(normalizeLoadPct(undefined)).toBe(100);
    expect(normalizeLoadPct(NaN)).toBe(100);
    expect(normalizeLoadPct('abc')).toBe(100);
    expect(normalizeLoadPct(null)).toBe(100);
  });
  it('夾在 10–100', () => {
    expect(normalizeLoadPct(5)).toBe(10);
    expect(normalizeLoadPct(0)).toBe(10);
    expect(normalizeLoadPct(250)).toBe(100);
    expect(normalizeLoadPct(80)).toBe(80);
    expect(normalizeLoadPct('60')).toBe(60);
  });
});

describe('targetFps', () => {
  it('active / idle 各取各的；boost 時 = 0（不限）', () => {
    expect(targetFps(cfg(), 'active', false)).toBe(6);
    expect(targetFps(cfg(), 'idle', false)).toBe(2);
    expect(targetFps(cfg(), 'active', true)).toBe(0);
    expect(targetFps(cfg(), 'idle', true)).toBe(0);
  });
  it('idle 0.5 fps 被尊重（舊版被 clamp 成 1）；非法值保底 0.5', () => {
    expect(targetFps(cfg({ idleDetectFps: 0.5 }), 'idle', false)).toBe(0.5);
    expect(targetFps(cfg({ detectFps: 0 }), 'active', false)).toBe(0.5);
    expect(targetFps(cfg({ detectFps: NaN }), 'active', false)).toBe(0.5);
  });
  it('支援到 30 fps', () => {
    expect(targetFps(cfg({ detectFps: 30 }), 'active', false)).toBe(30);
  });
});

describe('isFaceActiveState / shouldBoost（有臉才全速）', () => {
  it('no-face 與 locked 不算有臉；其餘算', () => {
    expect(isFaceActiveState('no-face')).toBe(false);
    expect(isFaceActiveState('locked')).toBe(false);
    for (const s of ['far', 'not-frontal', 'eyes-closed', 'not-gazing', 'holding', 'matching'] as const) expect(isFaceActiveState(s)).toBe(true);
  });
  it('boostOnFace=false → 永不全速', () => {
    expect(shouldBoost({ boostOnFace: false }, 'holding', 1000, 1000)).toBe(false);
  });
  it('預設（undefined）= 開；有臉狀態 → 全速', () => {
    expect(shouldBoost({}, 'far', 1000, 1000)).toBe(true);
    expect(shouldBoost({ boostOnFace: true }, 'holding', 1000, 1000)).toBe(true);
  });
  it('剛離開 BOOST_LINGER_MS 內維持全速，超過就回基準；從沒見過臉 → 不全速', () => {
    expect(shouldBoost({}, 'no-face', 5000 + BOOST_LINGER_MS, 5000)).toBe(true);
    expect(shouldBoost({}, 'no-face', 5000 + BOOST_LINGER_MS + 1, 5000)).toBe(false);
    expect(shouldBoost({}, 'no-face', 5000, 0)).toBe(false);
  });
  it('locked（打完卡站著不動）不全速，避免整天滿載（緩衝期過後）', () => {
    expect(shouldBoost({}, 'locked', 10_000, 1000)).toBe(false);
  });
});

describe('minYieldMs', () => {
  it('8–60ms，約推論的 10%', () => {
    expect(minYieldMs(20)).toBe(8);
    expect(minYieldMs(110)).toBeCloseTo(11, 9);
    expect(minYieldMs(2000)).toBe(60);
    expect(minYieldMs(NaN)).toBe(8);
  });
});

describe('decideWait（休息多久再取下一幀）', () => {
  it('頻率設定：6fps、處理 50ms → 休息約 117ms（週期 166.7）', () => {
    const d = decideWait({ cfg: cfg(), mode: 'active', boosted: false, spentMs: 50, infEmaMs: 40 });
    expect(d.waitMs).toBeCloseTo(1000 / 6 - 50, 6);
    expect(d.limit).toBe('setting');
    expect(d.targetFps).toBe(6);
  });
  it('推論比週期慢 → 背靠背（只剩最低讓出）、受推論速度限制', () => {
    const d = decideWait({ cfg: cfg(), mode: 'active', boosted: false, spentMs: 260, infEmaMs: 240 });
    expect(d.waitMs).toBeCloseTo(24, 6); // 240×10%
    expect(d.limit).toBe('inference');
  });
  it('使用者案例：推論 110ms、6fps 設定 → 不是設定限制就是推論限制，幀率 ≤ 9', () => {
    const spent = 118;
    const d = decideWait({ cfg: cfg({ detectFps: 10 }), mode: 'active', boosted: false, spentMs: spent, infEmaMs: 110 });
    expect(d.limit).toBe('inference');
    expect(1000 / (spent + d.waitMs)).toBeLessThan(9);
  });
  it('boost：不限頻率，只剩最低讓出 → 有人臉時跑得比 detectFps 快', () => {
    const base = decideWait({ cfg: cfg(), mode: 'active', boosted: false, spentMs: 30, infEmaMs: 25 });
    const fast = decideWait({ cfg: cfg(), mode: 'active', boosted: true, spentMs: 30, infEmaMs: 25 });
    expect(fast.waitMs).toBeLessThan(base.waitMs);
    expect(fast.waitMs).toBe(8);
    expect(fast.limit).toBe('inference');
    expect(fast.boosted).toBe(true);
    expect(fast.targetFps).toBe(0);
  });
  it('最大佔用比例 80%：處理 40ms → 至少休息 10ms（忙碌占比 ≤ 80%）', () => {
    const d = decideWait({ cfg: cfg({ maxLoadPct: 80 }), mode: 'active', boosted: true, spentMs: 40, infEmaMs: 30 });
    expect(d.waitMs).toBeCloseTo(10, 6);
    expect(d.limit).toBe('load');
    expect(40 / (40 + d.waitMs)).toBeLessThanOrEqual(0.8 + 1e-9);
  });
  it('最大佔用比例 50%：休息 = 處理時間', () => {
    const d = decideWait({ cfg: cfg({ maxLoadPct: 50 }), mode: 'active', boosted: true, spentMs: 40, infEmaMs: 30 });
    expect(d.waitMs).toBeCloseTo(40, 6);
  });
  it('佔用比例對「頻率設定」也生效：取兩者較大（不是相加）', () => {
    // 6fps → 週期 166.7，處理 100ms → 頻率要求休 66.7；10% 占比要求休 900ms → 以占比為準
    const d = decideWait({ cfg: cfg({ maxLoadPct: 10 }), mode: 'active', boosted: false, spentMs: 100, infEmaMs: 90 });
    expect(d.waitMs).toBeCloseTo(900, 6);
    expect(d.limit).toBe('load');
    // 90% 占比只要求休 11ms，頻率要求 66.7 → 以頻率為準
    const d2 = decideWait({ cfg: cfg({ maxLoadPct: 90 }), mode: 'active', boosted: false, spentMs: 100, infEmaMs: 90 });
    expect(d2.waitMs).toBeCloseTo(1000 / 6 - 100, 6);
    expect(d2.limit).toBe('setting');
  });
  it('maxLoadPct 100 / 未設定 = 不限制', () => {
    const a = decideWait({ cfg: cfg({ maxLoadPct: 100 }), mode: 'active', boosted: true, spentMs: 40, infEmaMs: 30 });
    const b = decideWait({ cfg: cfg(), mode: 'active', boosted: true, spentMs: 40, infEmaMs: 30 });
    expect(a.waitMs).toBe(8);
    expect(b.waitMs).toBe(8);
    expect(a.maxLoadPct).toBe(100);
  });
  it('idle 模式用 idleDetectFps；0.5fps → 週期 2000ms', () => {
    const d = decideWait({ cfg: cfg({ idleDetectFps: 0.5 }), mode: 'idle', boosted: false, spentMs: 100, infEmaMs: 80 });
    expect(d.waitMs).toBeCloseTo(1900, 6);
  });
  it('30fps：週期 33ms，處理 10ms → 休 23ms；處理超過週期 → 只剩最低讓出', () => {
    expect(decideWait({ cfg: cfg({ detectFps: 30 }), mode: 'active', boosted: false, spentMs: 10, infEmaMs: 8 }).waitMs).toBeCloseTo(1000 / 30 - 10, 6);
    expect(decideWait({ cfg: cfg({ detectFps: 30 }), mode: 'active', boosted: false, spentMs: 50, infEmaMs: 40 }).waitMs).toBe(8);
  });
  it('waitMs 永遠 ≥ 8ms（讓 UI 執行緒喘口氣）且為有限數', () => {
    for (const spent of [0, 1, 50, 5000]) for (const pct of [10, 50, 100]) for (const b of [false, true]) {
      const d = decideWait({ cfg: cfg({ detectFps: 30, maxLoadPct: pct }), mode: 'active', boosted: b, spentMs: spent, infEmaMs: spent });
      expect(Number.isFinite(d.waitMs)).toBe(true);
      expect(d.waitMs).toBeGreaterThanOrEqual(8);
    }
  });
});

describe('predictFps', () => {
  it('推論 100ms、全速不限占比 → 約 9 fps（含最低讓出 10ms）', () => {
    expect(predictFps({ busyMs: 100, targetFps: 0, infMs: 100 })).toBeCloseTo(1000 / 110, 6);
  });
  it('80% 占比 → 約 8 fps（休息 25ms）', () => {
    expect(predictFps({ busyMs: 100, targetFps: 0, maxLoadPct: 80, infMs: 100 })).toBeCloseTo(1000 / 125, 6);
  });
  it('目標 5fps、處理 50ms → 5 fps', () => {
    expect(predictFps({ busyMs: 50, targetFps: 5 })).toBeCloseTo(5, 6);
  });
});

/* ───── 更高幀率不會破壞閘門邏輯（gazeHoldMs / graceMs 是時間不是幀數） ───── */

const gp = (o: Partial<GateParams> = {}): GateParams => ({
  minFaceSizePct: 22,
  maxYawDeg: 18,
  maxPitchDeg: 24,
  maxRollDeg: 25,
  earMin: 0.2,
  gazeMaxOffset: 0.3,
  gazeHoldMs: 300,
  graceMs: 200,
  rearmAbsentMs: 1500,
  ...o
});
const face = (o: Partial<FaceMetrics> = {}): FaceMetrics =>
  ({ sizePct: 50, areaPct: 25, yawDeg: 0, pitchDeg: 0, rollDeg: 0, earL: 0.3, earR: 0.3, gazeOffset: 0.05, box: { x: 0.2, y: 0.2, w: 0.5, h: 0.5 }, ...o }) as FaceMetrics;

/** 以固定幀率餵閘門，回傳觸發時的時間（ms，距第一幀）；null = 沒觸發 */
function firstTriggerAt(fps: number, frames: Array<FaceMetrics | null>): number | null {
  const g = new GateMachine(() => gp());
  const dt = 1000 / fps;
  for (let i = 0; i < frames.length; i++) {
    const out = g.update({ ts: i * dt, faces: frames[i] ? [frames[i] as FaceMetrics] : [] });
    if (out.trigger) return i * dt;
  }
  return null;
}

describe('高幀率下閘門的時間語意不變', () => {
  it.each([6, 10, 20, 30])('%d fps：三條件連續成立 ≥ 300ms 才觸發，且只在 300–(300+一幀) ms 之間', (fps) => {
    const n = Math.ceil(fps) + 5;
    const t = firstTriggerAt(fps, Array.from({ length: n }, () => face()));
    expect(t).not.toBeNull();
    expect(t as number).toBeGreaterThanOrEqual(300 - 1e-6);
    expect(t as number).toBeLessThan(300 + 1000 / fps + 1e-6);
  });
  it('30 fps：保持 250ms（約 8 幀）就中斷 → 不會觸發（不是幀數達標就觸發）', () => {
    const frames: Array<FaceMetrics | null> = [...Array.from({ length: 8 }, () => face()), ...Array.from({ length: 10 }, () => null)];
    expect(firstTriggerAt(30, frames)).toBeNull();
  });
  it('30 fps：一次眨眼（150ms 閉眼）在 graceMs 200ms 內被容忍，不歸零', () => {
    const open = () => face();
    const closed = () => face({ earL: 0.05, earR: 0.05 });
    // 5 幀睜眼(0–133ms) → 5 幀閉眼(167–299ms ≈ 150ms) → 睜眼持續
    const frames = [...Array.from({ length: 5 }, open), ...Array.from({ length: 5 }, closed), ...Array.from({ length: 12 }, open)];
    const t = firstTriggerAt(30, frames);
    expect(t).not.toBeNull();
  });
  it('30 fps：閉眼超過 graceMs（> 200ms）→ 歸零重來', () => {
    const open = () => face();
    const closed = () => face({ earL: 0.05, earR: 0.05 });
    const frames = [...Array.from({ length: 4 }, open), ...Array.from({ length: 10 }, closed), ...Array.from({ length: 4 }, open)];
    // 4 幀睜眼(0–100ms)、10 幀閉眼(133–433ms)、再 4 幀睜眼(467–567ms)：後段只有 ~100ms，不足 300ms
    expect(firstTriggerAt(30, frames)).toBeNull();
  });
  it('rearm 用時間：30 fps 下臉離開 1500ms 才重新武裝（不是 N 幀）', () => {
    const g = new GateMachine(() => gp());
    const dt = 1000 / 30;
    let i = 0;
    let trig = false;
    while (!trig && i < 100) trig = g.update({ ts: i++ * dt, faces: [face()] }).trigger;
    expect(trig).toBe(true);
    const absentStart = i * dt;
    // 離開 1400ms（42 幀）仍是 locked
    for (; i * dt < absentStart + 1400; i++) expect(g.update({ ts: i * dt, faces: [] }).state).toBe('locked');
    for (; i * dt < absentStart + 1700; i++) g.update({ ts: i * dt, faces: [] });
    expect(g.update({ ts: i * dt, faces: [] }).state).toBe('no-face');
  });
});

describe('EarSmoother 時間窗（高幀率時維持眨眼容忍）', () => {
  it('windowMs=0（舊行為）：永遠只平均最近 3 幀', () => {
    const sm = new EarSmoother(3, 2500, 0);
    for (let i = 0; i < 10; i++) sm.push(i * 33, 0.3, 0.3);
    sm.push(10 * 33, 0.05, 0.05);
    sm.push(11 * 33, 0.05, 0.05);
    const out = sm.push(12 * 33, 0.05, 0.05);
    expect(out.l).toBeCloseTo(0.05, 9); // 3 幀都是閉眼 → 平均 = 0.05（30fps 下只有 100ms 就被判閉眼）
  });
  it('windowMs=400：30fps 時涵蓋約 12 幀，100ms 的閉眼被睜眼幀稀釋、不會掉到門檻下', () => {
    const sm = new EarSmoother(3, 2500, 400);
    for (let i = 0; i < 14; i++) sm.push(i * 33, 0.32, 0.32);
    sm.push(14 * 33, 0.05, 0.05);
    sm.push(15 * 33, 0.05, 0.05);
    const out = sm.push(16 * 33, 0.05, 0.05); // 3 幀 ≈ 100ms 的眨眼
    expect(out.l).toBeGreaterThan(0.2);
  });
  it('windowMs=400：6fps（間隔 167ms）仍至少平均 3 幀 = 與舊版相同', () => {
    const a = new EarSmoother(3, 2500, 0);
    const b = new EarSmoother(3, 2500, 400);
    const seq = [0.3, 0.32, 0.08, 0.31, 0.3, 0.05, 0.33];
    for (let i = 0; i < seq.length; i++) {
      const ra = a.push(i * 167, seq[i], seq[i]);
      const rb = b.push(i * 167, seq[i], seq[i]);
      expect(rb.l).toBeCloseTo(ra.l, 9);
    }
  });
  it('最多 maxSize 幀（超高幀率不會讓陣列無限長）', () => {
    const sm = new EarSmoother(3, 2500, 1000, 5);
    for (let i = 0; i < 30; i++) sm.push(i * 10, i < 25 ? 0.3 : 0.1, 0.3);
    const out = sm.push(300, 0.1, 0.3);
    // 最近 5 筆：25..29 之中 0.3×0 + 0.1×5？取樣 i=25..29 為 0.1（5 筆）加上本次 → 只保留最後 5 筆 (4 舊 + 1 新)
    expect(out.l).toBeCloseTo(0.1, 9);
  });
});
