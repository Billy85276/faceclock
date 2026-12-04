import { describe, expect, it } from 'vitest';
import { GateMachine, isDominant, isEyesOpen, isFrontal, isGazing, sortByArea, type GateParams } from '../../src/recognition/gate';
import type { FaceMetrics } from '../../src/recognition/metrics';

const P: GateParams = {
  minFaceSizePct: 22,
  maxYawDeg: 18,
  maxPitchDeg: 18,
  maxRollDeg: 25,
  earMin: 0.2,
  gazeMaxOffset: 0.3,
  gazeHoldMs: 300,
  graceMs: 120,
  rearmAbsentMs: 1500
};

/** 預設是一張「完全合格」的臉 */
function face(o: Partial<FaceMetrics> = {}): FaceMetrics {
  const sizePct = o.sizePct ?? 40;
  return {
    box: { x: 0.3, y: 0.2, w: 0.3, h: sizePct / 100 },
    sizePct,
    areaPct: o.areaPct ?? sizePct * 0.3 * 100 * 0.01 * 100 * 0.01 * 100, // 任意但單調；測多臉時直接指定
    yawDeg: 0,
    pitchDeg: 0,
    rollDeg: 0,
    earL: 0.32,
    earR: 0.32,
    gazeOffset: 0.05,
    confidence: 0.99,
    ...o
  };
}

function machine(over: Partial<GateParams> = {}) {
  let params = { ...P, ...over };
  const g = new GateMachine(() => params);
  return { g, set: (o: Partial<GateParams>) => (params = { ...params, ...o }) };
}

/** 以固定間隔餵一串幀，回傳每幀輸出 */
function feed(g: GateMachine, start: number, step: number, n: number, faces: FaceMetrics[] | ((i: number) => FaceMetrics[])) {
  const out = [];
  for (let i = 0; i < n; i++) out.push(g.update({ ts: start + i * step, faces: typeof faces === 'function' ? faces(i) : faces }));
  return out;
}

describe('謂詞：isFrontal / isEyesOpen / isGazing（邊界值）', () => {
  it('角度剛好等於上限 → 仍算正臉；超過一點點就不是', () => {
    expect(isFrontal(face({ yawDeg: 18 }), P)).toBe(true);
    expect(isFrontal(face({ yawDeg: -18 }), P)).toBe(true);
    expect(isFrontal(face({ yawDeg: 18.01 }), P)).toBe(false);
    expect(isFrontal(face({ pitchDeg: 18 }), P)).toBe(true);
    expect(isFrontal(face({ pitchDeg: -18.01 }), P)).toBe(false);
    expect(isFrontal(face({ rollDeg: 25 }), P)).toBe(true);
    expect(isFrontal(face({ rollDeg: 25.01 }), P)).toBe(false);
  });
  it('睜眼：平均 ≥ earMin 且較小者 ≥ earMin×0.8', () => {
    expect(isEyesOpen(face({ earL: 0.2, earR: 0.2 }), 0.2)).toBe(true); // 剛好
    expect(isEyesOpen(face({ earL: 0.19, earR: 0.19 }), 0.2)).toBe(false);
    expect(isEyesOpen(face({ earL: 0.35, earR: 0.15 }), 0.2)).toBe(false); // 平均 0.25 但一眼太小（< 0.16）
    expect(isEyesOpen(face({ earL: 0.3, earR: 0.16 }), 0.2)).toBe(true); // 平均 0.23、較小者剛好 0.16
    expect(isEyesOpen(face({ earL: 0.3, earR: 0.159 }), 0.2)).toBe(false);
  });
  it('凝視：offset ≤ max；NaN / Infinity（虹膜不可用）一律不算', () => {
    expect(isGazing(face({ gazeOffset: 0.3 }), 0.3)).toBe(true);
    expect(isGazing(face({ gazeOffset: 0.3001 }), 0.3)).toBe(false);
    expect(isGazing(face({ gazeOffset: Infinity }), 0.3)).toBe(false);
    expect(isGazing(face({ gazeOffset: NaN }), 0.3)).toBe(false);
  });
  it('sortByArea 不改動原陣列；isDominant 邊界 1.3 倍', () => {
    const a = face({ areaPct: 50 });
    const b = face({ areaPct: 100 });
    const arr = [a, b];
    expect(sortByArea(arr)[0]).toBe(b);
    expect(arr[0]).toBe(a);
    expect(isDominant(sortByArea([face({ areaPct: 130 }), face({ areaPct: 100 })]))).toBe(true);
    expect(isDominant(sortByArea([face({ areaPct: 129.9 }), face({ areaPct: 100 })]))).toBe(false);
    expect(isDominant([face({ areaPct: 1 })])).toBe(true);
    expect(isDominant([])).toBe(true);
  });
});

describe('失敗狀態判定（優先序：no-face → far → ambiguous(far) → not-frontal → eyes-closed → not-gazing）', () => {
  it('沒有臉 → no-face', () => {
    const { g } = machine();
    const o = g.update({ ts: 0, faces: [] });
    expect(o).toMatchObject({ state: 'no-face', holdMs: 0, trigger: false, faceCount: 0, ambiguous: false });
  });
  it('臉太小（路過）→ far；剛好等於 minFaceSizePct 不算 far', () => {
    const { g } = machine();
    expect(g.update({ ts: 0, faces: [face({ sizePct: 21.9 })] }).state).toBe('far');
    const { g: g2 } = machine();
    expect(g2.update({ ts: 0, faces: [face({ sizePct: 22 })] }).state).toBe('holding');
  });
  it('側臉 / 低頭 / 歪頭 → not-frontal', () => {
    for (const o of [{ yawDeg: 30 }, { pitchDeg: 25 }, { rollDeg: 40 }]) {
      const { g } = machine();
      expect(g.update({ ts: 0, faces: [face(o)] })).toMatchObject({ state: 'not-frontal', frontal: false });
    }
  });
  it('閉眼 → eyes-closed', () => {
    const { g } = machine();
    expect(g.update({ ts: 0, faces: [face({ earL: 0.08, earR: 0.09 })] })).toMatchObject({ state: 'eyes-closed', eyesOpen: false });
  });
  it('正臉睜眼但眼睛看旁邊 → not-gazing', () => {
    const { g } = machine();
    expect(g.update({ ts: 0, faces: [face({ gazeOffset: 0.5 })] })).toMatchObject({ state: 'not-gazing', gazing: false, frontal: true, eyesOpen: true });
  });
  it('同時多項失敗時依優先序回報（側臉 + 閉眼 → not-frontal）', () => {
    const { g } = machine();
    expect(g.update({ ts: 0, faces: [face({ yawDeg: 40, earL: 0.05, earR: 0.05, gazeOffset: 1 })] }).state).toBe('not-frontal');
  });
});

describe('保持累計與觸發', () => {
  it('連續成立 300ms 才觸發：299 → holding，300 → matching(trigger)', () => {
    const { g } = machine();
    expect(g.update({ ts: 1000, faces: [face()] })).toMatchObject({ state: 'holding', holdMs: 0, trigger: false });
    expect(g.update({ ts: 1100, faces: [face()] })).toMatchObject({ state: 'holding', holdMs: 100 });
    expect(g.update({ ts: 1299, faces: [face()] })).toMatchObject({ state: 'holding', holdMs: 299, trigger: false });
    const t = g.update({ ts: 1300, faces: [face()] });
    expect(t).toMatchObject({ state: 'matching', holdMs: 300, trigger: true });
  });
  it('trigger 只出現一次；之後進入 locked，站著不動不會連續觸發', () => {
    const { g } = machine();
    const outs = feed(g, 0, 100, 40, [face()]);
    expect(outs.filter((o) => o.trigger)).toHaveLength(1);
    expect(outs.findIndex((o) => o.trigger)).toBe(3); // t=300
    expect(outs.slice(4).every((o) => o.state === 'locked' && !o.trigger)).toBe(true);
    expect(g.locked).toBe(true);
  });
  it('慢速取樣（相鄰幀 500ms，< staleGap）：需要 3 個連續成立的取樣（時間 ≥ gazeHoldMs 之外再要求取樣數）', () => {
    const { g } = machine();
    expect(g.update({ ts: 0, faces: [face()] }).state).toBe('holding');
    expect(g.update({ ts: 500, faces: [face()] })).toMatchObject({ state: 'holding', trigger: false, holdMs: 500 }); // 時間夠了但只有 2 個取樣
    expect(g.update({ ts: 1000, faces: [face()] })).toMatchObject({ state: 'matching', trigger: true, holdMs: 1000 });
  });
  it('minHoldSamples 可調：設 2 → 兩個連續成立的慢速取樣就觸發；設 1 → 只看時間', () => {
    const a = machine({ minHoldSamples: 2 });
    a.g.update({ ts: 0, faces: [face()] });
    expect(a.g.update({ ts: 500, faces: [face()] }).trigger).toBe(true);
    const b = machine({ minHoldSamples: 1, gazeHoldMs: 0 });
    expect(b.g.update({ ts: 0, faces: [face()] }).trigger).toBe(true);
  });
  it('偶然成立的單幀（EAR 亂跳）不能憑「兩個連續成立」就觸發：失敗 → 成立 → 成立（500ms 間隔）→ 仍在 holding', () => {
    const { g } = machine();
    const bad = face({ earL: 0.05, earR: 0.05 });
    g.update({ ts: 0, faces: [bad] });
    g.update({ ts: 500, faces: [face()] });
    expect(g.update({ ts: 1000, faces: [face()] })).toMatchObject({ state: 'holding', trigger: false });
  });
  it('取樣中斷（相鄰幀 > staleGapMs）→ 累計歸零重新開始，不會憑空觸發', () => {
    const { g } = machine();
    g.update({ ts: 0, faces: [face()] });
    const o = g.update({ ts: 2500, faces: [face()] });
    expect(o).toMatchObject({ state: 'holding', holdMs: 0, trigger: false });
    // 自訂 staleGapMs 變大則視為連續（仍需 3 個取樣）
    const m = machine({ staleGapMs: 5000 });
    m.g.update({ ts: 0, faces: [face()] });
    expect(m.g.update({ ts: 2500, faces: [face()] }).trigger).toBe(false);
    expect(m.g.update({ ts: 5000, faces: [face()] }).trigger).toBe(true);
  });
  it('參數可即時變更（讀取最新的 getParams）：gazeHoldMs 改 600 → 300ms 不再觸發', () => {
    const m = machine();
    m.set({ gazeHoldMs: 600 });
    const outs = feed(m.g, 0, 100, 6, [face()]);
    expect(outs.some((o) => o.trigger)).toBe(false);
    expect(feed(m.g, 600, 100, 2, [face()]).some((o) => o.trigger)).toBe(true);
  });
});

describe('路過 / 側臉 / 低頭：靜默忽略', () => {
  it('路過：臉出現 150ms 就離開 → 不觸發，回到 no-face', () => {
    const { g } = machine();
    const outs = [
      g.update({ ts: 0, faces: [face()] }),
      g.update({ ts: 100, faces: [face()] }),
      g.update({ ts: 150, faces: [face()] }),
      g.update({ ts: 300, faces: [] }), // 距最後成立 150ms > grace(120)
      g.update({ ts: 400, faces: [] })
    ];
    expect(outs.some((o) => o.trigger)).toBe(false);
    expect(outs[3].state).toBe('no-face');
  });
  it('從遠處走過：臉一直 far → 永不觸發', () => {
    const { g } = machine();
    expect(feed(g, 0, 100, 50, [face({ sizePct: 15 })]).some((o) => o.trigger || o.state !== 'far')).toBe(false);
  });
  it('低頭整理貨物（pitch 30°）整整 5 秒 → 不觸發', () => {
    const { g } = machine();
    const outs = feed(g, 0, 100, 50, [face({ pitchDeg: 30 })]);
    expect(outs.every((o) => o.state === 'not-frontal' && !o.trigger)).toBe(true);
  });
  it('正臉睜眼但沒看鏡頭 5 秒 → 不觸發', () => {
    const { g } = machine();
    expect(feed(g, 0, 100, 50, [face({ gazeOffset: 0.6 })]).every((o) => o.state === 'not-gazing' && !o.trigger)).toBe(true);
  });
  it('累計到 250ms 後轉頭 → 歸零；回正後需重新累計完整 300ms', () => {
    const { g } = machine();
    g.update({ ts: 0, faces: [face()] });
    g.update({ ts: 100, faces: [face()] });
    g.update({ ts: 250, faces: [face()] });
    expect(g.update({ ts: 450, faces: [face({ yawDeg: 40 })] })).toMatchObject({ state: 'not-frontal', holdMs: 0 }); // 距最後成立 200ms > grace
    expect(g.update({ ts: 500, faces: [face()] })).toMatchObject({ state: 'holding', holdMs: 0 });
    expect(g.update({ ts: 700, faces: [face()] })).toMatchObject({ state: 'holding', holdMs: 200, trigger: false });
    expect(g.update({ ts: 800, faces: [face()] })).toMatchObject({ trigger: true, holdMs: 300 });
  });
});

describe('graceMs：眨眼 / 漏幀容忍', () => {
  it('成立中某一幀失敗，距最後成立 ≤ graceMs → 維持 holding、累計不歸零，最終仍在 300ms 觸發', () => {
    const { g } = machine();
    g.update({ ts: 0, faces: [face()] });
    g.update({ ts: 100, faces: [face()] });
    const blink = g.update({ ts: 200, faces: [face({ earL: 0.05, earR: 0.05 })] }); // 距最後成立(100) = 100 ≤ 120
    expect(blink).toMatchObject({ state: 'holding', holdMs: 200, trigger: false, eyesOpen: false });
    const t = g.update({ ts: 300, faces: [face()] });
    expect(t).toMatchObject({ state: 'matching', trigger: true, holdMs: 300 });
  });
  it('剛好等於 graceMs 仍容忍；多 1ms 就歸零', () => {
    const a = machine();
    a.g.update({ ts: 0, faces: [face()] });
    expect(a.g.update({ ts: 120, faces: [] }).state).toBe('holding');
    const b = machine();
    b.g.update({ ts: 0, faces: [face()] });
    expect(b.g.update({ ts: 121, faces: [] })).toMatchObject({ state: 'no-face', holdMs: 0 });
  });
  it('連續兩幀失敗且超過 grace → 歸零（容忍的是「一次」瞬間，不是無限）', () => {
    const { g } = machine();
    g.update({ ts: 0, faces: [face()] });
    expect(g.update({ ts: 80, faces: [] }).state).toBe('holding');
    expect(g.update({ ts: 160, faces: [] })).toMatchObject({ state: 'no-face', holdMs: 0 });
    // 歸零後需要完整的 300ms
    expect(g.update({ ts: 170, faces: [face()] }).holdMs).toBe(0);
    expect(g.update({ ts: 400, faces: [face()] }).trigger).toBe(false); // holdMs 230
    expect(g.update({ ts: 470, faces: [face()] }).trigger).toBe(true); // 300
  });
  it('graceMs=0：任何一幀失敗就歸零', () => {
    const { g } = machine({ graceMs: 0 });
    g.update({ ts: 0, faces: [face()] });
    expect(g.update({ ts: 10, faces: [face({ gazeOffset: 1 })] })).toMatchObject({ state: 'not-gazing', holdMs: 0 });
  });
  it('容忍期內臉消失又回來（漏偵測一幀）也不歸零', () => {
    const { g } = machine();
    g.update({ ts: 0, faces: [face()] });
    g.update({ ts: 100, faces: [face()] });
    expect(g.update({ ts: 180, faces: [] }).state).toBe('holding'); // 距最後成立 80 ≤ 120
    expect(g.update({ ts: 250, faces: [face()] })).toMatchObject({ state: 'holding', holdMs: 250 });
    expect(g.update({ ts: 310, faces: [face()] }).trigger).toBe(true);
  });
});

describe('多張臉：只看最大的，且需 ≥ 第二大的 1.3 倍', () => {
  it('兩人面積相近 → far + ambiguous，永不觸發', () => {
    const { g } = machine();
    const faces = [face({ areaPct: 100 }), face({ areaPct: 90 })];
    const outs = feed(g, 0, 100, 20, faces);
    expect(outs.every((o) => o.state === 'far' && o.ambiguous && !o.trigger && o.faceCount === 2)).toBe(true);
  });
  it('最大臉剛好 1.3 倍 → 視為突出，可觸發；差 0.1 就不行', () => {
    const ok = machine();
    expect(feed(ok.g, 0, 100, 5, [face({ areaPct: 130 }), face({ areaPct: 100 })]).some((o) => o.trigger)).toBe(true);
    const no = machine();
    expect(feed(no.g, 0, 100, 5, [face({ areaPct: 129.9 }), face({ areaPct: 100 })]).some((o) => o.trigger)).toBe(false);
  });
  it('排序與輸入順序無關；遠處小臉（背景路人）不影響近處的人', () => {
    const { g } = machine();
    const big = face({ areaPct: 100, sizePct: 45 });
    const small = face({ areaPct: 10, sizePct: 12, yawDeg: 60 });
    const outs = feed(g, 0, 100, 5, [small, big]);
    expect(outs.some((o) => o.trigger)).toBe(true);
    expect(outs[0].primary).toBe(big);
  });
  it('只看最大那張臉的條件：最大臉側臉、小臉正對 → 不觸發', () => {
    const { g } = machine();
    const outs = feed(g, 0, 100, 10, [face({ areaPct: 200, yawDeg: 40 }), face({ areaPct: 50 })]);
    expect(outs.every((o) => o.state === 'not-frontal' && !o.trigger)).toBe(true);
  });
  it('第二張臉在容忍期（grace）內出現又消失不會歸零', () => {
    const { g } = machine();
    g.update({ ts: 0, faces: [face({ areaPct: 100 })] });
    expect(g.update({ ts: 100, faces: [face({ areaPct: 100 }), face({ areaPct: 95 })] })).toMatchObject({ state: 'holding', ambiguous: true });
    expect(g.update({ ts: 200, faces: [face({ areaPct: 100 })] })).toMatchObject({ state: 'holding', holdMs: 200 });
  });
});

describe('locked → rearm（臉離開才重新武裝）', () => {
  function triggered() {
    const m = machine();
    const outs = feed(m.g, 0, 100, 4, [face()]); // t=300 觸發
    expect(outs[3].trigger).toBe(true);
    return m;
  }
  it('鎖定中臉一直在 → 永遠 locked', () => {
    const { g } = triggered();
    expect(feed(g, 400, 100, 100, [face()]).every((o) => o.state === 'locked' && !o.trigger)).toBe(true);
  });
  it('無臉持續 < rearmAbsentMs → 仍 locked；達 1500ms → 武裝（回到 no-face）', () => {
    const { g } = triggered();
    expect(g.update({ ts: 1000, faces: [] }).state).toBe('locked'); // absentSince = 1000
    expect(g.update({ ts: 2499, faces: [] }).state).toBe('locked');
    expect(g.update({ ts: 2500, faces: [] })).toMatchObject({ state: 'no-face', trigger: false });
    expect(g.locked).toBe(false);
  });
  it('rearm 後同一個人回來可以再觸發', () => {
    const { g } = triggered();
    g.update({ ts: 1000, faces: [] });
    g.update({ ts: 2500, faces: [] });
    const outs = feed(g, 3000, 100, 5, [face()]);
    expect(outs.filter((o) => o.trigger)).toHaveLength(1);
  });
  it('臉太遠（far）也算離開', () => {
    const { g } = triggered();
    expect(g.update({ ts: 1000, faces: [face({ sizePct: 10 })] }).state).toBe('locked');
    expect(g.update({ ts: 2500, faces: [face({ sizePct: 10 })] }).state).toBe('far');
  });
  it('只是轉頭 / 低頭 / 閉眼（臉還在近處）不算離開，永不 rearm', () => {
    const { g } = triggered();
    for (const o of [{ yawDeg: 40 }, { pitchDeg: 40 }, { earL: 0.01, earR: 0.01 }]) {
      expect(feed(g, 1000, 500, 20, [face(o)]).every((x) => x.state === 'locked')).toBe(true);
    }
    expect(g.update({ ts: 99999, faces: [face()] }).state).toBe('locked');
  });
  it('離開途中臉又回到近處 → 缺席計時歸零，需重新離開滿 1500ms', () => {
    const { g } = triggered();
    g.update({ ts: 1000, faces: [] });
    g.update({ ts: 2000, faces: [] }); // 缺席 1000ms
    g.update({ ts: 2100, faces: [face()] }); // 臉回來 → 計時歸零
    g.update({ ts: 2200, faces: [] }); // 重新開始 absentSince=2200
    expect(g.update({ ts: 3600, faces: [] }).state).toBe('locked'); // 1400
    expect(g.update({ ts: 3700, faces: [] }).state).toBe('no-face'); // 1500
  });
  it('rearm 當下若臉已回來（例如剛好站回近處）：本幀就是武裝狀態、累計重新開始', () => {
    const { g } = triggered();
    g.update({ ts: 1000, faces: [] });
    const o = g.update({ ts: 2500, faces: [face({ sizePct: 50 })] }); // 臉在，absent 計時被重置 → 仍 locked
    expect(o.state).toBe('locked');
  });
  it('reset() 立即解除鎖定與累計', () => {
    const { g } = triggered();
    g.reset();
    expect(g.locked).toBe(false);
    expect(g.update({ ts: 5000, faces: [face()] })).toMatchObject({ state: 'holding', holdMs: 0 });
  });
});

describe('輸出欄位', () => {
  it('回傳最大臉與臉數、三條件旗標', () => {
    const { g } = machine();
    const big = face({ areaPct: 100 });
    const o = g.update({ ts: 0, faces: [face({ areaPct: 10 }), big] });
    expect(o.primary).toBe(big);
    expect(o.faceCount).toBe(2);
    expect(o).toMatchObject({ frontal: true, eyesOpen: true, gazing: true });
  });
  it('無臉時旗標全 false', () => {
    const { g } = machine();
    expect(g.update({ ts: 0, faces: [] })).toMatchObject({ frontal: false, eyesOpen: false, gazing: false, primary: undefined });
  });
});

describe('一次眨眼容忍（每段累計只容忍一次瞬間中斷）', () => {
  it('成立/不成立交替（眼睛半閉、網格抖動）不會被 grace 一路撐到觸發', () => {
    const { g } = machine({ graceMs: 200 });
    const bad = face({ earL: 0.05, earR: 0.05 });
    const outs = [
      g.update({ ts: 0, faces: [face()] }), // 成立，開始累計
      g.update({ ts: 167, faces: [bad] }), // 第一次中斷：容忍
      g.update({ ts: 333, faces: [face()] }), // 成立（累計 333ms，但成立的取樣只有 2 個 → 還不觸發）
      g.update({ ts: 500, faces: [face()] }) // 第 3 個成立的取樣 → 觸發
    ];
    // 「成立-失敗-成立-成立」只有一次中斷（一次眨眼），允許觸發；被容忍的那一幀不算取樣
    expect(outs[1].state).toBe('holding');
    expect(outs[2]).toMatchObject({ state: 'holding', trigger: false });
    expect(outs[3].trigger).toBe(true);
    // 但「成立-失敗-成立-失敗-成立」第二次中斷就歸零
    const m = machine({ graceMs: 200, gazeHoldMs: 600 });
    const seq = [true, false, true, false, true, false, true].map((ok, i) => m.g.update({ ts: i * 167, faces: [ok ? face() : bad] }));
    expect(seq.some((o) => o.trigger)).toBe(false);
    expect(seq[3]).toMatchObject({ state: 'eyes-closed', holdMs: 0 }); // 第二次中斷 → 直接歸零
  });
  it('同一次中斷內連續多幀失敗（只要距最後成立 ≤ grace）都算同一次容忍', () => {
    const { g } = machine({ graceMs: 200 });
    g.update({ ts: 0, faces: [face()] });
    expect(g.update({ ts: 70, faces: [] }).state).toBe('holding');
    expect(g.update({ ts: 140, faces: [] }).state).toBe('holding');
    expect(g.update({ ts: 190, faces: [face()] })).toMatchObject({ state: 'holding', holdMs: 190 });
    // 容忍已用掉：再失敗一幀就歸零
    expect(g.update({ ts: 230, faces: [] })).toMatchObject({ state: 'no-face', holdMs: 0 });
  });
  it('歸零 / 觸發 / rearm 後，容忍額度重新計算', () => {
    const { g } = machine();
    g.update({ ts: 0, faces: [face()] });
    g.update({ ts: 50, faces: [] }); // 用掉
    g.update({ ts: 100, faces: [face()] });
    expect(g.update({ ts: 130, faces: [] }).state).toBe('no-face'); // 第二次 → 歸零
    // 新的一段：又可以容忍一次
    g.update({ ts: 200, faces: [face()] });
    expect(g.update({ ts: 250, faces: [] }).state).toBe('holding');
  });
});

describe('眼睛被遮住（eyeContrast）', () => {
  it('EAR 看起來正常，但眼睛區域對比低於下限 → eyes-closed（FaceMesh 腦補的眼瞼騙不過對比）', () => {
    const { g } = machine();
    const covered = face({ earL: 0.26, earR: 0.25, eyeContrast: 2 });
    expect(g.update({ ts: 0, faces: [covered] })).toMatchObject({ state: 'eyes-closed', eyesOpen: false, frontal: true });
    expect(isEyesOpen(covered, 0.2)).toBe(false);
  });
  it('對比剛好等於下限算通過；未量測（undefined）視為通過；下限可由參數調整', () => {
    expect(isEyesOpen(face({ eyeContrast: 6 }), 0.2, 6)).toBe(true);
    expect(isEyesOpen(face({ eyeContrast: 5.9 }), 0.2, 6)).toBe(false);
    expect(isEyesOpen(face({ eyeContrast: undefined }), 0.2, 6)).toBe(true);
    const { g } = machine({ eyeMinContrast: 3 });
    expect(g.update({ ts: 0, faces: [face({ eyeContrast: 4 })] }).state).toBe('holding');
  });
  it('眼睛被遮住整整 5 秒 → 不觸發', () => {
    const { g } = machine();
    const outs = feed(g, 0, 100, 50, [face({ earL: 0.27, earR: 0.27, eyeContrast: 1.5 })]);
    expect(outs.every((o) => o.state === 'eyes-closed' && !o.trigger)).toBe(true);
  });
});
