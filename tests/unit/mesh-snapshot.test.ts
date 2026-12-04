import { describe, expect, it } from 'vitest';
import { MESH_MAX_POINTS, boundsOf, convertMesh, meshZScale, uniqueEdges } from '../../src/recognition/mesh-snapshot';

function fakeMesh(n = 478): number[][] {
  return Array.from({ length: n }, (_, i) => [0.2 + (i % 20) * 0.01, 0.3 + Math.floor(i / 20) * 0.005, (i % 7) * 0.01 - 0.03]);
}

describe('convertMesh：meshRaw → 顯示座標', () => {
  it('不鏡像：x、y 原樣、z 乘 zScale', () => {
    const m = fakeMesh();
    const out = new Float32Array(MESH_MAX_POINTS * 3);
    const n = convertMesh(out, m, { mirror: false, zScale: 2 });
    expect(n).toBe(478);
    expect(out[0]).toBeCloseTo(m[0][0], 5);
    expect(out[1]).toBeCloseTo(m[0][1], 5);
    expect(out[2]).toBeCloseTo(m[0][2] * 2, 5);
    expect(out[3 * 100]).toBeCloseTo(m[100][0], 5);
  });

  it('鏡像：x → 1-x，y / z 不變（與 getLastFaceBox 的鏡像規則一致）', () => {
    const m = fakeMesh();
    const out = new Float32Array(MESH_MAX_POINTS * 3);
    convertMesh(out, m, { mirror: true, zScale: 1 });
    for (const i of [0, 33, 263, 468, 477]) {
      expect(out[i * 3]).toBeCloseTo(1 - m[i][0], 5);
      expect(out[i * 3 + 1]).toBeCloseTo(m[i][1], 5);
      expect(out[i * 3 + 2]).toBeCloseTo(m[i][2], 5);
    }
  });

  it('鏡像外接框與 faceBox 規則一致：x\' = 1 - x - w', () => {
    const m = fakeMesh(468);
    const out = new Float32Array(MESH_MAX_POINTS * 3);
    const n = convertMesh(out, m, { mirror: false, zScale: 1 });
    const plain = { x: 0, y: 0, w: 0, h: 0 };
    boundsOf(out, n, plain);
    const outM = new Float32Array(MESH_MAX_POINTS * 3);
    convertMesh(outM, m, { mirror: true, zScale: 1 });
    const mir = { x: 0, y: 0, w: 0, h: 0 };
    boundsOf(outM, n, mir);
    expect(mir.x).toBeCloseTo(1 - plain.x - plain.w, 5);
    expect(mir.w).toBeCloseTo(plain.w, 5);
    expect(mir.y).toBeCloseTo(plain.y, 5);
  });

  it('點數不足 / 緩衝太小：只寫能寫的；缺 z 視為 0；重複呼叫不配置新陣列（同一緩衝被覆寫）', () => {
    const out = new Float32Array(30); // 10 點
    expect(convertMesh(out, fakeMesh(468), { mirror: false, zScale: 1 })).toBe(10);
    const m2 = [[0.1, 0.2], [0.3, 0.4]];
    const buf = new Float32Array(MESH_MAX_POINTS * 3);
    expect(convertMesh(buf, m2, { mirror: false, zScale: 3 })).toBe(2);
    expect(buf[2]).toBe(0);
    const before = buf;
    convertMesh(buf, fakeMesh(), { mirror: true, zScale: 1 });
    expect(buf).toBe(before);
  });

  it('只取前 478 點', () => {
    const out = new Float32Array(600 * 3);
    expect(convertMesh(out, fakeMesh(600), { mirror: false, zScale: 1 })).toBe(478);
  });
});

describe('meshZScale', () => {
  it('以臉框長邊 × 1.5 ÷ 畫面寬換算', () => {
    // 640x480 畫面、臉框 0.3w × 0.5h → 長邊 = max(192px, 240px) = 240 → ×1.5 = 360 → /640
    expect(meshZScale(0.3, 0.5, 640, 480)).toBeCloseTo(360 / 640, 5);
  });
  it('畫面寬為 0 不會 NaN', () => {
    expect(meshZScale(0.3, 0.5, 0, 0)).toBe(1);
  });
});

describe('uniqueEdges', () => {
  it('兩個共邊三角形 → 5 條不重複邊', () => {
    const e = uniqueEdges([0, 1, 2, 2, 1, 3]);
    expect(e.length / 2).toBe(5);
    const set = new Set<string>();
    for (let i = 0; i < e.length; i += 2) set.add(`${e[i]}-${e[i + 1]}`);
    expect(set.size).toBe(5);
    expect(set.has('1-2')).toBe(true);
  });
  it('邊的方向無關（小號在前）', () => {
    const e = uniqueEdges([5, 3, 4]);
    for (let i = 0; i < e.length; i += 2) expect(e[i]).toBeLessThan(e[i + 1]);
  });
});
