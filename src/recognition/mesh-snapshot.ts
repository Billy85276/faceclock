/**
 * 臉部網格 → 「顯示座標」快照（檢測模式的 3D 臉部掃描用）。純函式，無 DOM / 無 human 相依。
 *
 * human 3.3.6 的 `face.meshRaw`：478 點（468 臉部 + 10 虹膜），[x, y, z]：
 *   x / y ＝ 來源畫面寬 / 高的比例（0..1，不鏡像）；
 *   z    ＝ 網格模型輸入像素單位 ÷ 192（以臉部裁切框為單位，不是畫面寬的比例），負值＝較靠近鏡頭（鼻尖 < 兩頰）。
 * 轉成顯示座標：x 套用 camera.mirror（1-x）；z 換算成「畫面寬的比例」（與 x 同單位，方便畫成等比例的 3D）。
 *
 * 效能：呼叫端提供可重用的 Float32Array（不得每幀配置新大陣列）；這個函式只做一次 478 點的迴圈，沒有配置。
 */

/** 478 = 468 臉部點 + 10 虹膜點 */
export const MESH_MAX_POINTS = 478;
export const IRIS_LEFT_IMG = 473; // 影像左側眼睛的虹膜中心（見 metrics.ts）
export const IRIS_RIGHT_IMG = 468;

export interface MeshConvertOpts {
  /** 套用 camera.mirror：顯示座標 x = 1 - x */
  mirror: boolean;
  /** z（meshRaw 單位）→ 畫面寬比例的換算係數，見 meshZScale() */
  zScale: number;
}

/**
 * meshRaw 的 z（臉部裁切框單位 ÷192）換成「畫面寬的比例」的係數。
 * 裁切框邊長 ≈ 臉框長邊 × 1.5（human 的偵測框放大倍率）；z 乘上裁切框邊長（像素）再除以畫面寬。
 */
export function meshZScale(boxW: number, boxH: number, frameW: number, frameH: number): number {
  const sidePx = Math.max(boxW * frameW, boxH * frameH) * 1.5;
  return frameW > 0 ? sidePx / frameW : 1;
}

/**
 * 把 meshRaw 寫進 `out`（長度需 ≥ n×3）。回傳實際寫入的點數（≤ MESH_MAX_POINTS）。
 * 不配置任何新物件。
 */
export function convertMesh(out: Float32Array, mesh: ArrayLike<ArrayLike<number>>, opts: MeshConvertOpts): number {
  const n = Math.min(mesh.length, MESH_MAX_POINTS, Math.floor(out.length / 3));
  const { mirror, zScale } = opts;
  for (let i = 0, j = 0; i < n; i++, j += 3) {
    const p = mesh[i];
    out[j] = mirror ? 1 - p[0] : p[0];
    out[j + 1] = p[1];
    out[j + 2] = (p[2] || 0) * zScale;
  }
  return n;
}

/** 由 meshRaw 的 x/y 重新量出（顯示座標）外接框；只看前 468 點。結果寫進 box。 */
export function boundsOf(points: ArrayLike<number>, n: number, box: { x: number; y: number; w: number; h: number }): void {
  const m = Math.min(n, 468);
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0, j = 0; i < m; i++, j += 3) {
    const x = points[j];
    const y = points[j + 1];
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  box.x = minX;
  box.y = minY;
  box.w = maxX - minX;
  box.h = maxY - minY;
}

/**
 * 把三角形索引（每 3 個一組）攤成不重複的邊（每 2 個一組）。只在載入模型後做一次。
 */
export function uniqueEdges(tri: ArrayLike<number>): Uint16Array {
  const seen = new Set<number>();
  const out: number[] = [];
  const add = (a: number, b: number) => {
    const lo = a < b ? a : b;
    const hi = a < b ? b : a;
    const key = lo * 1024 + hi;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(lo, hi);
  };
  for (let i = 0; i + 2 < tri.length; i += 3) {
    add(tri[i], tri[i + 1]);
    add(tri[i + 1], tri[i + 2]);
    add(tri[i + 2], tri[i]);
  }
  return Uint16Array.from(out);
}
