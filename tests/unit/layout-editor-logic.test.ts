import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, cloneDefaults } from '../../src/config/defaults';
import {
  HISTORY_LIMIT,
  SCALE_MAX,
  SCALE_MIN,
  chooseToolbarSide,
  clamp,
  clampCenter,
  clampScale,
  createHistory,
  distance,
  guideKey,
  handleScale,
  pinchScale,
  pxRectToPct,
  rectAround,
  roundTo,
  snapRect,
  snapThresholds,
  snapshotToPatch,
  snapshotsEqual,
  stepScale,
  takeSnapshot
} from '../../src/ui/edit/logic';

describe('夾制 clamp', () => {
  it('clamp / roundTo / NaN', () => {
    expect(clamp(5, 0, 3)).toBe(3);
    expect(clamp(-1, 0, 3)).toBe(0);
    expect(clamp(NaN, 0, 3)).toBe(0);
    expect(roundTo(1.23456, 2)).toBe(1.23);
  });
  it('clampScale 夾在 0.2–6', () => {
    expect(clampScale(0)).toBe(SCALE_MIN);
    expect(clampScale(99)).toBe(SCALE_MAX);
    expect(clampScale(2.15)).toBe(2.15);
  });
  it('stepScale 每步 0.05，邊界夾住', () => {
    expect(stepScale(2.15, 1)).toBe(2.2);
    expect(stepScale(2.15, -1)).toBe(2.1);
    expect(stepScale(SCALE_MIN, -1)).toBe(SCALE_MIN);
    expect(stepScale(SCALE_MAX, 1)).toBe(SCALE_MAX);
    // 浮點累加不漂移
    let s = 1;
    for (let i = 0; i < 20; i++) s = stepScale(s, 1);
    expect(s).toBe(2);
  });
  it('clampCenter：整個元件框留在舞台內', () => {
    expect(clampCenter(2, 10)).toBe(10);
    expect(clampCenter(99, 10)).toBe(90);
    expect(clampCenter(50, 10)).toBe(50);
    expect(clampCenter(30, 0)).toBe(30);
  });
  it('clampCenter：框比舞台還大 → 置中', () => {
    expect(clampCenter(10, 60)).toBe(50);
  });
});

describe('縮放手勢', () => {
  it('pinchScale：指距加倍 → 倍率加倍；夾制', () => {
    expect(pinchScale(1, 100, 200)).toBe(2);
    expect(pinchScale(1, 100, 50)).toBe(0.5);
    expect(pinchScale(1, 100, 1)).toBe(SCALE_MIN);
    expect(pinchScale(2, 100, 1000)).toBe(SCALE_MAX);
  });
  it('pinchScale：起始指距為 0 → 不變', () => {
    expect(pinchScale(1.5, 0, 100)).toBe(1.5);
  });
  it('handleScale：以中心為基準，指離中心兩倍遠 → 倍率加倍', () => {
    const c = { x: 100, y: 100 };
    expect(handleScale(1, c, { x: 150, y: 100 }, { x: 200, y: 100 })).toBe(2);
    expect(handleScale(2, c, { x: 150, y: 100 }, { x: 125, y: 100 })).toBe(1);
    // 斜向也成立
    expect(handleScale(1, c, { x: 130, y: 140 }, { x: 160, y: 180 })).toBeCloseTo(2, 2);
    expect(handleScale(1, c, { x: 130, y: 140 }, { x: 115, y: 120 })).toBeCloseTo(0.5, 2);
  });
  it('distance', () => {
    expect(distance({ x: 0, y: 0 }, { x: 3, y: 4 })).toBe(5);
  });
});

describe('吸附 snapRect', () => {
  const thr = { thrX: 1.2, thrY: 1.2 };
  it('中心靠近視窗中線 → 吸到 50', () => {
    const box = rectAround(49.3, 30, 10, 5);
    const r = snapRect(box, [], thr);
    expect(r.snappedX).toBe(true);
    expect(r.dx).toBeCloseTo(0.7, 5);
    expect(r.snappedY).toBe(false);
    expect(r.guides.find((g) => g.axis === 'x')?.pos).toBe(50);
    expect(r.guides.find((g) => g.axis === 'x')?.kind).toBe('center');
  });
  it('超過門檻不吸附', () => {
    const r = snapRect(rectAround(45, 30, 10, 5), [], thr);
    expect(r.snappedX).toBe(false);
    expect(r.dx).toBe(0);
    expect(r.guides).toHaveLength(0);
  });
  it('左緣靠近 5% 邊界 → 吸到邊界；右緣靠近 95%', () => {
    const left = snapRect(rectAround(15.8, 50, 10, 5), [], { thrX: 1.2, thrY: 0.01 });
    expect(left.snappedX).toBe(true);
    expect(left.dx).toBeCloseTo(-0.8, 5); // 左緣 5.8 → 5
    expect(left.guides[0]!.kind).toBe('margin');
    const right = snapRect(rectAround(84.5, 50, 10, 5), [], { thrX: 1.2, thrY: 0.01 });
    expect(right.dx).toBeCloseTo(0.5, 5); // 右緣 94.5 → 95
  });
  it('上下邊界 5% / 95%', () => {
    const top = snapRect(rectAround(30, 10.6, 5, 5), [], { thrX: 0.01, thrY: 1.2 });
    expect(top.snappedY).toBe(true);
    expect(top.dy).toBeCloseTo(-0.6, 5);
    const bottom = snapRect(rectAround(30, 89.3, 5, 5), [], { thrX: 0.01, thrY: 1.2 });
    expect(bottom.dy).toBeCloseTo(0.7, 5);
  });
  it('與其他元件中心 / 邊緣對齊', () => {
    const other = { l: 60, r: 80, t: 10, b: 20 }; // 中心 x=70
    const r = snapRect(rectAround(70.9, 40, 5, 5), [other], thr);
    expect(r.snappedX).toBe(true);
    expect(r.dx).toBeCloseTo(-0.9, 5);
    expect(r.guides.some((g) => g.axis === 'x' && g.kind === 'item' && Math.abs(g.pos - 70) < 1e-9)).toBe(true);
    // 邊緣對邊緣：自己左緣 60.8 ≈ 其他左緣 60
    const e = snapRect(rectAround(65.8, 40, 5, 5), [other], thr);
    expect(e.dx).toBeCloseTo(-0.8, 5);
  });
  it('多個候選取最近者', () => {
    // 中線 50 距 0.4；其他元件中心 49.0 距 0.6 → 選 50
    const other = { l: 44, r: 54, t: 0, b: 1 };
    const r = snapRect(rectAround(49.6, 40, 8, 4), [{ l: 39, r: 59, t: 0, b: 1 }, other], thr);
    expect(r.dx).toBeCloseTo(0.4, 5);
  });
  it('enabled=false → 不吸附', () => {
    const r = snapRect(rectAround(49.9, 50, 5, 5), [], { ...thr, enabled: false });
    expect(r).toEqual({ dx: 0, dy: 0, guides: [], snappedX: false, snappedY: false });
  });
  it('x、y 兩軸可同時吸附', () => {
    const r = snapRect(rectAround(50.5, 49.6, 5, 5), [], thr);
    expect(r.snappedX && r.snappedY).toBe(true);
    expect(r.guides.map((g) => g.axis).sort()).toEqual(['x', 'y']);
  });
  it('snapThresholds：約 1.2% 長邊、夾 6–12px，兩軸像素一致', () => {
    const a = snapThresholds(915, 412);
    expect((a.thrX / 100) * 915).toBeCloseTo((a.thrY / 100) * 412, 5);
    expect((a.thrX / 100) * 915).toBeGreaterThanOrEqual(6);
    expect((a.thrX / 100) * 915).toBeLessThanOrEqual(12);
    const b = snapThresholds(384, 726);
    expect((b.thrY / 100) * 726).toBeLessThanOrEqual(12);
  });
  it('guideKey 穩定且與順序無關', () => {
    expect(guideKey([{ axis: 'x', pos: 50, kind: 'center' }, { axis: 'y', pos: 5, kind: 'margin' }])).toBe(guideKey([{ axis: 'y', pos: 5, kind: 'margin' }, { axis: 'x', pos: 50, kind: 'center' }]));
    expect(guideKey([])).toBe('');
  });
});

describe('單位換算', () => {
  it('pxRectToPct：以舞台為基準', () => {
    const r = pxRectToPct({ l: 110, t: 20, w: 200, h: 40 }, { l: 10, t: 0, w: 400, h: 200 });
    expect(r.l).toBe(25);
    expect(r.r).toBe(75);
    expect(r.t).toBe(10);
    expect(r.b).toBe(30);
  });
});

describe('復原 / 重做', () => {
  it('push / undo / redo', () => {
    const h = createHistory(0);
    expect(h.canUndo()).toBe(false);
    h.push(1);
    h.push(2);
    h.push(3);
    expect(h.current()).toBe(3);
    expect(h.undo()).toBe(2);
    expect(h.undo()).toBe(1);
    expect(h.redo()).toBe(2);
    expect(h.canRedo()).toBe(true);
    expect(h.canUndo()).toBe(true);
    expect(h.undo()).toBe(1);
    expect(h.undo()).toBe(0);
    expect(h.undo()).toBeUndefined();
    expect(h.canUndo()).toBe(false);
  });
  it('相同內容不推入', () => {
    const h = createHistory({ a: 1 });
    expect(h.push({ a: 1 })).toBe(false);
    expect(h.size()).toBe(1);
    expect(h.push({ a: 2 })).toBe(true);
    expect(h.size()).toBe(2);
  });
  it('undo 後再 push → 清除 redo 分支', () => {
    const h = createHistory(0);
    h.push(1);
    h.push(2);
    h.undo();
    h.push(9);
    expect(h.canRedo()).toBe(false);
    expect(h.current()).toBe(9);
    expect(h.undo()).toBe(1);
  });
  it('深度至少 30 步，超過丟最舊的', () => {
    expect(HISTORY_LIMIT).toBeGreaterThanOrEqual(30);
    const h = createHistory(0);
    for (let i = 1; i <= 40; i++) h.push(i);
    let n = 0;
    while (h.undo() !== undefined) n++;
    expect(n).toBeGreaterThanOrEqual(30);
    const small = createHistory(0, 5);
    for (let i = 1; i <= 10; i++) small.push(i);
    expect(small.size()).toBe(5);
    expect(small.current()).toBe(10);
  });
  it('reset', () => {
    const h = createHistory(0);
    h.push(1);
    h.reset(7);
    expect(h.current()).toBe(7);
    expect(h.canUndo()).toBe(false);
  });
});

describe('版面快照', () => {
  it('takeSnapshot 只含 x/y/scale/visible，涵蓋兩個畫面所有元件', () => {
    const snap = takeSnapshot(DEFAULT_SETTINGS);
    expect(Object.keys(snap.idle)).toEqual(['time', 'date', 'fpIcon', 'faceIcon']);
    expect(Object.keys(snap.confirm)).toEqual(['confirmTitle', 'confirmName', 'confirmBadge', 'confirmTime', 'confirmDate']);
    expect(snap.idle.time).toEqual({ x: 50, y: 42.3, scale: 2.15, visible: true });
    expect(snap.confirm.confirmTitle!.visible).toBe(false);
  });
  it('snapshotToPatch 可還原設定（往返不變）', () => {
    const s = cloneDefaults();
    const snap = takeSnapshot(s);
    const moved = takeSnapshot({ ...s, idle: { ...s.idle, time: { ...s.idle.time, x: 10 } } });
    expect(snapshotsEqual(snap, moved)).toBe(false);
    const patch = snapshotToPatch(snap) as { idle: { time: { x: number } } };
    expect(patch.idle.time.x).toBe(50);
    // 快照是深拷貝
    patch.idle.time.x = 1;
    expect(snap.idle.time!.x).toBe(50);
  });
});

describe('工具列位置', () => {
  const W = 915;
  const H = 412;
  const barH = 100;
  it('沒有選取 → 維持目前', () => {
    expect(chooseToolbarSide(null, barH, H, W, 'bottom')).toBe('bottom');
    expect(chooseToolbarSide(null, barH, H, W, 'top')).toBe('top');
  });
  it('元件在下半部、目前在下 → 換到上方', () => {
    expect(chooseToolbarSide({ l: 400, t: 330, w: 100, h: 60 }, barH, H, W, 'bottom')).toBe('top');
  });
  it('元件在上半部、目前在上 → 換到下方', () => {
    expect(chooseToolbarSide({ l: 400, t: 20, w: 100, h: 60 }, barH, H, W, 'top')).toBe('bottom');
  });
  it('目前位置沒遮到 → 不跳動', () => {
    expect(chooseToolbarSide({ l: 400, t: 120, w: 100, h: 60 }, barH, H, W, 'bottom')).toBe('bottom');
    expect(chooseToolbarSide({ l: 400, t: 120, w: 100, h: 60 }, barH, H, W, 'top')).toBe('top');
  });
  it('兩側都遮 → 選遮得少的', () => {
    // 元件 t=60..340（高 280）：上方 bar(0–100) 遮 40；下方 bar(312–412) 遮 28
    expect(chooseToolbarSide({ l: 0, t: 60, w: 400, h: 280 }, barH, H, W, 'top')).toBe('bottom');
  });
});
