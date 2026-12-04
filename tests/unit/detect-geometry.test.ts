import { describe, expect, it } from 'vitest';
import { EdgeBuckets, computeHeadFrame, headAnglesDeg, makeHeadFrame, normalizeMesh } from '../../src/ui/detect/geometry';
import { computeView, makeView } from '../../src/ui/detect/draw-overlay';

/** 以「畫面寬單位」的頭部座標（x 右 / y 下 / z 朝內）造一組顯示座標網格：只有關鍵點有意義，其餘放在中心。 */
function headPoints(rotYawDeg: number, aspect = 4 / 3): Float32Array {
  const pts = new Float32Array(478 * 3);
  const set = (i: number, x: number, y: number, z: number) => {
    // 頭部座標（以臉寬 0.3 為單位）→ 依 yaw 旋轉（繞 y 軸）→ 顯示座標（y / aspect 的反運算）
    const a = (rotYawDeg * Math.PI) / 180;
    const rx = x * Math.cos(a) + z * Math.sin(a);
    const rz = -x * Math.sin(a) + z * Math.cos(a);
    pts[i * 3] = 0.5 + rx;
    pts[i * 3 + 1] = 0.5 + y * aspect; // y（寬單位）→ 高度比例：乘 aspect
    pts[i * 3 + 2] = rz;
  };
  for (let i = 0; i < 468; i++) set(i, 0, 0, 0);
  set(234, -0.15, 0, 0.1); // 左臉頰（顯示座標左側）
  set(454, 0.15, 0, 0.1); // 右臉頰
  set(10, 0, -0.2, 0.05); // 額頭
  set(152, 0, 0.2, 0.05); // 下巴
  set(1, 0, 0.02, -0.08); // 鼻尖
  return pts;
}

describe('computeHeadFrame', () => {
  it('正臉：三軸 ≈ 單位矩陣（ex 右、ey 下、ez 朝內）', () => {
    const hf = makeHeadFrame();
    expect(computeHeadFrame(headPoints(0), 4 / 3, hf)).toBe(true);
    expect(hf.exx).toBeCloseTo(1, 3);
    expect(hf.eyy).toBeCloseTo(1, 3);
    expect(hf.ezz).toBeCloseTo(1, 3);
    expect(Math.abs(hf.exy) + Math.abs(hf.exz) + Math.abs(hf.eyx) + Math.abs(hf.eyz)).toBeLessThan(1e-3);
    expect(hf.scale).toBeCloseTo(0.4, 3);
    const a = headAnglesDeg(hf);
    expect(Math.abs(a.yaw)).toBeLessThan(1);
    expect(Math.abs(a.pitch)).toBeLessThan(1);
    expect(Math.abs(a.roll)).toBeLessThan(1);
  });

  it('轉頭 30°：量到的 yaw 約 30°（幾何量測，大小與方向自洽）、ex 與 ez 都被旋轉', () => {
    const hf = makeHeadFrame();
    expect(computeHeadFrame(headPoints(30), 4 / 3, hf)).toBe(true);
    expect(Math.abs(headAnglesDeg(hf).yaw)).toBeGreaterThan(25);
    expect(Math.abs(headAnglesDeg(hf).yaw)).toBeLessThan(35);
    // 正負轉向對稱
    const hf2 = makeHeadFrame();
    computeHeadFrame(headPoints(-30), 4 / 3, hf2);
    expect(headAnglesDeg(hf2).yaw).toBeCloseTo(-headAnglesDeg(hf).yaw, 1);
    // 軸向互相垂直、長度為 1
    const dot = hf.exx * hf.eyx + hf.exy * hf.eyy + hf.exz * hf.eyz;
    expect(Math.abs(dot)).toBeLessThan(1e-3);
    expect(Math.hypot(hf.ezx, hf.ezy, hf.ezz)).toBeCloseTo(1, 3);
  });

  it('鏡像（左右臉頰顯示座標互換）不影響結果（以顯示座標 x 較小者為左）', () => {
    const p = headPoints(0);
    const q = new Float32Array(p);
    // 交換 234 與 454
    for (let k = 0; k < 3; k++) {
      const t = q[234 * 3 + k];
      q[234 * 3 + k] = q[454 * 3 + k];
      q[454 * 3 + k] = t;
    }
    const a = makeHeadFrame();
    const b = makeHeadFrame();
    computeHeadFrame(p, 4 / 3, a);
    computeHeadFrame(q, 4 / 3, b);
    expect(b.exx).toBeCloseTo(a.exx, 5);
    expect(b.ezz).toBeCloseTo(a.ezz, 5);
  });

  it('退化輸入回傳 false', () => {
    const hf = makeHeadFrame();
    expect(computeHeadFrame(new Float32Array(30), 1.33, hf)).toBe(false);
    expect(computeHeadFrame(new Float32Array(478 * 3), 1.33, hf)).toBe(false);
    expect(computeHeadFrame(headPoints(0), 0, hf)).toBe(false);
  });
});

describe('normalizeMesh', () => {
  it('正臉：live 與 ref 重合，且以臉為中心、臉高 = 1', () => {
    const hf = makeHeadFrame();
    const p = headPoints(0);
    computeHeadFrame(p, 4 / 3, hf);
    const live = new Float32Array(468 * 3);
    const ref = new Float32Array(468 * 3);
    normalizeMesh(p, 4 / 3, hf, live, ref);
    for (const i of [1, 10, 152, 234, 454]) {
      expect(ref[i * 3]).toBeCloseTo(live[i * 3], 3);
      expect(ref[i * 3 + 1]).toBeCloseTo(live[i * 3 + 1], 3);
      expect(ref[i * 3 + 2]).toBeCloseTo(live[i * 3 + 2], 3);
    }
    expect(live[152 * 3 + 1] - live[10 * 3 + 1]).toBeCloseTo(1, 2);
  });

  it('轉頭：ref 把頭轉正（左右臉頰回到同一深度），live 仍保留轉頭', () => {
    const hf = makeHeadFrame();
    const p = headPoints(30);
    computeHeadFrame(p, 4 / 3, hf);
    const live = new Float32Array(468 * 3);
    const ref = new Float32Array(468 * 3);
    normalizeMesh(p, 4 / 3, hf, live, ref);
    expect(Math.abs(live[234 * 3 + 2] - live[454 * 3 + 2])).toBeGreaterThan(0.3);
    expect(Math.abs(ref[234 * 3 + 2] - ref[454 * 3 + 2])).toBeLessThan(0.02);
  });
});

describe('computeView（畫面 → 螢幕映射）', () => {
  it('寬螢幕＋4:3 畫面：cover 滿版、不裁太多', () => {
    const v = computeView(800, 450, 4 / 3, makeView());
    expect(v.fit).toBe('cover');
    expect(v.w).toBeGreaterThanOrEqual(800);
    expect(v.h).toBeGreaterThanOrEqual(450);
  });
  it('直式窄螢幕＋橫向畫面：裁太多 → 自動改 contain（畫面完整）', () => {
    const v = computeView(384, 334, 4 / 3 / 1.0, makeView());
    // 384×334（1.15）對 4:3 → cover 可見 86%，維持 cover
    expect(v.fit).toBe('cover');
    const n = computeView(366, 412, 4 / 3, makeView());
    expect(n.fit).toBe('contain');
    expect(n.w).toBeLessThanOrEqual(366 + 1e-6);
    expect(n.ox).toBeGreaterThanOrEqual(0);
  });
  it('指定 prefer 優先', () => {
    expect(computeView(366, 412, 4 / 3, makeView(), 'cover').fit).toBe('cover');
    expect(computeView(800, 450, 4 / 3, makeView(), 'contain').fit).toBe('contain');
  });
  it('置中：contain 的 ox/oy 使畫面居中', () => {
    const v = computeView(400, 400, 2, makeView(), 'contain');
    expect(v.w).toBeCloseTo(400, 3);
    expect(v.h).toBeCloseTo(200, 3);
    expect(v.oy).toBeCloseTo(100, 3);
    expect(v.ox).toBeCloseTo(0, 3);
  });
});

describe('EdgeBuckets（依深度分 3 桶的計數排序）', () => {
  it('每條邊恰好落入一個桶；近的邊在後面的桶；桶範圍連續且涵蓋全部', () => {
    // 6 個點，深度 0..1；邊 (0,1) 最遠 … 邊 (4,5) 最近（小 z = 近）
    const z = new Float32Array([1, 0.95, 0.6, 0.55, 0.05, 0]);
    const edges = Uint16Array.from([0, 1, 2, 3, 4, 5, 1, 2]);
    const b = new EdgeBuckets();
    b.build(edges, z, 1, 0, 0, 1);
    expect(b.start[0]).toBe(0);
    expect(b.start[3]).toBe(4);
    expect(b.start[0] <= b.start[1] && b.start[1] <= b.start[2] && b.start[2] <= b.start[3]).toBe(true);
    const seen = new Set<number>();
    for (let k = 0; k < 4; k++) seen.add(b.order[k]);
    expect(seen.size).toBe(4);
    // 最遠的邊 0 在桶 0；最近的邊 2 在桶 2
    expect(b.order.slice(b.start[0], b.start[1])).toContain(0);
    expect(b.order.slice(b.start[2], b.start[3])).toContain(2);
  });

  it('支援 stride / offset（xyz 交錯的 z）；緩衝重用（重複 build 不換陣列）', () => {
    const pts = new Float32Array([0, 0, 1, 0, 0, 0]); // 兩個點 xyz：z = 1、0
    const b = new EdgeBuckets();
    b.build(Uint16Array.from([0, 1]), pts, 3, 2, 0, 1);
    const order = b.order;
    b.build(Uint16Array.from([0, 1]), pts, 3, 2, 0, 1);
    expect(b.order).toBe(order);
    expect(b.start[3]).toBe(1);
  });
});
