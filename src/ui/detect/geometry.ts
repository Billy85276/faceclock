/**
 * 檢測模式的 3D 幾何小工具（純函式，無 DOM）。
 *
 * 座標約定（與 FaceMeshSnapshot 一致，皆為「顯示座標」，已含鏡像）：
 *   x、y 為畫面寬 / 高的比例（0..1，y 向下），z 為「畫面寬的比例」、越小越靠近鏡頭。
 * 為了得到等比例（各軸同單位）的 3D 座標，統一換成「畫面寬單位」：(x, y / aspect, z)，其中 aspect = 畫面寬 ÷ 畫面高。
 * 右手系：x 向右、y 向下、z 朝畫面內（遠離鏡頭）。
 */

/** 臉部關鍵索引（MediaPipe 468 點） */
export const IDX = { top: 10, chin: 152, cheekA: 234, cheekB: 454, noseTip: 1, eyeAOuter: 33, eyeAInner: 133, eyeBOuter: 263, eyeBInner: 362 } as const;

export const FACE_OVAL = [10, 338, 297, 332, 284, 251, 389, 356, 454, 323, 361, 288, 397, 365, 379, 378, 400, 377, 152, 148, 176, 149, 150, 136, 172, 58, 132, 93, 234, 127, 162, 21, 54, 103, 67, 109];
export const EYE_A = [33, 7, 163, 144, 145, 153, 154, 155, 133, 173, 157, 158, 159, 160, 161, 246];
export const EYE_B = [263, 249, 390, 373, 374, 380, 381, 382, 362, 398, 384, 385, 386, 387, 388, 466];
export const LIPS = [61, 146, 91, 181, 84, 17, 314, 405, 321, 375, 291, 409, 270, 269, 267, 0, 37, 39, 40, 185];
export const BROW_A = [46, 53, 52, 65, 55];
export const BROW_B = [276, 283, 282, 295, 285];
export const NOSE_BRIDGE = [168, 6, 197, 195, 5, 4];

/** 頭部座標系：中心、尺度（臉高，畫面寬單位）、三個軸向（ex=臉的右、ey=臉的下、ez=臉朝向的反方向（朝畫面內）） */
export interface HeadFrame {
  cx: number;
  cy: number;
  cz: number;
  scale: number;
  exx: number;
  exy: number;
  exz: number;
  eyx: number;
  eyy: number;
  eyz: number;
  ezx: number;
  ezy: number;
  ezz: number;
}

export function makeHeadFrame(): HeadFrame {
  return { cx: 0, cy: 0, cz: 0, scale: 1, exx: 1, exy: 0, exz: 0, eyx: 0, eyy: 1, eyz: 0, ezx: 0, ezy: 0, ezz: 1 };
}

/**
 * 由網格點直接量出頭部座標系（不依賴 human 的角度，與畫面上看到的幾何自洽）。
 * 回傳 false 表示退化（點太少 / 臉太小）。結果寫進 out（不配置新物件）。
 */
export function computeHeadFrame(points: ArrayLike<number>, aspect: number, out: HeadFrame): boolean {
  if (points.length < 468 * 3 || !(aspect > 0)) return false;
  const inv = 1 / aspect;
  const a = IDX.cheekA * 3;
  const b = IDX.cheekB * 3;
  // 顯示座標下 x 較小者視為「左」
  const [l, r] = points[a] <= points[b] ? [a, b] : [b, a];
  let ex = points[r] - points[l];
  let ey = (points[r + 1] - points[l + 1]) * inv;
  let ez = points[r + 2] - points[l + 2];
  const nx = Math.hypot(ex, ey, ez);
  if (nx < 1e-6) return false;
  ex /= nx;
  ey /= nx;
  ez /= nx;
  const t = IDX.top * 3;
  const c = IDX.chin * 3;
  let vx = points[c] - points[t];
  let vy = (points[c + 1] - points[t + 1]) * inv;
  let vz = points[c + 2] - points[t + 2];
  const height = Math.hypot(vx, vy, vz);
  if (height < 1e-6) return false;
  // 去掉 v 在 ex 上的分量，得到互相垂直的 ey
  const dot = vx * ex + vy * ey + vz * ez;
  vx -= dot * ex;
  vy -= dot * ey;
  vz -= dot * ez;
  const nv = Math.hypot(vx, vy, vz);
  if (nv < 1e-6) return false;
  vx /= nv;
  vy /= nv;
  vz /= nv;
  out.exx = ex;
  out.exy = ey;
  out.exz = ez;
  out.eyx = vx;
  out.eyy = vy;
  out.eyz = vz;
  // ez = ex × ey
  out.ezx = ey * vz - ez * vy;
  out.ezy = ez * vx - ex * vz;
  out.ezz = ex * vy - ey * vx;
  out.cx = (points[a] + points[b] + points[t] + points[c]) / 4;
  out.cy = ((points[a + 1] + points[b + 1] + points[t + 1] + points[c + 1]) / 4) * inv;
  out.cz = (points[a + 2] + points[b + 2] + points[t + 2] + points[c + 2]) / 4;
  out.scale = height;
  return true;
}

/**
 * 把 468 點換成「以臉為中心、臉高 = 1」的正規化座標：
 *  live：相機座標系下的樣子（x 右 / y 下 / z 朝內）；
 *  ref ：同一張臉轉成「頭部座標系」的樣子＝把頭轉正（對齊鏡頭）後的參考臉。
 * 兩個輸出長度需 ≥ 468×3。
 */
export function normalizeMesh(points: ArrayLike<number>, aspect: number, hf: HeadFrame, live: Float32Array, ref: Float32Array): void {
  const inv = 1 / aspect;
  const s = 1 / hf.scale;
  for (let i = 0, j = 0; i < 468; i++, j += 3) {
    const x = (points[j] - hf.cx) * s;
    const y = (points[j + 1] * inv - hf.cy) * s;
    const z = (points[j + 2] - hf.cz) * s;
    live[j] = x;
    live[j + 1] = y;
    live[j + 2] = z;
    ref[j] = x * hf.exx + y * hf.exy + z * hf.exz;
    ref[j + 1] = x * hf.eyx + y * hf.eyy + z * hf.eyz;
    ref[j + 2] = x * hf.ezx + y * hf.ezy + z * hf.ezz;
  }
}

/** 觀察視角（為了看出立體感：固定從稍微偏右、偏上的角度看） */
export interface ViewRot {
  /** 預先算好的 sin / cos */
  sy: number;
  cy: number;
  sx: number;
  cx: number;
}
export function makeViewRot(yawDeg: number, pitchDeg: number): ViewRot {
  const y = (yawDeg * Math.PI) / 180;
  const p = (pitchDeg * Math.PI) / 180;
  return { sy: Math.sin(y), cy: Math.cos(y), sx: Math.sin(p), cx: Math.cos(p) };
}

/**
 * 以 (yawDeg, pitchDeg, rollDeg) 的「人類慣用」大小，從頭部座標系軸向反推（顯示用的數值）。
 * 回傳的是頭部朝向相對鏡頭的角度（幾何量測值，不是 human 的保守估計）。
 */
export function headAnglesDeg(hf: HeadFrame): { yaw: number; pitch: number; roll: number } {
  const D = 180 / Math.PI;
  // 臉朝向 f = -ez（朝鏡頭）；yaw：f 在 x-z 平面的偏角；pitch：f 的 y 分量
  const fx = -hf.ezx;
  const fy = -hf.ezy;
  const fz = -hf.ezz;
  const yaw = Math.atan2(fx, -fz) * D;
  const pitch = Math.atan2(-fy, Math.hypot(fx, fz)) * D;
  const roll = Math.atan2(hf.exy, hf.exx) * D;
  return { yaw, pitch, roll };
}

/**
 * 依深度把邊分成 3 個桶（0=遠 / 1=中 / 2=近），結果是「依桶排序的邊編號」＋各桶起點。
 * 一次計數排序（2 個迴圈），之後每個桶只走自己的邊，不必每個桶重掃全部邊。緩衝重用，不配置新陣列。
 */
export class EdgeBuckets {
  /** 依桶排序後的邊編號 */
  order = new Uint16Array(0);
  /** start[b]..start[b+1] 是第 b 桶在 order 內的範圍（b = 0..2） */
  readonly start = new Int32Array(4);
  private bucket = new Uint8Array(0);

  /**
   * @param edges 邊（每 2 個索引一條）
   * @param z 深度陣列：第 i 點的深度 = z[i * stride + off]
   * @param zmin 全部點的最小深度；span = 最大 − 最小（> 0）
   */
  build(edges: Uint16Array, z: ArrayLike<number>, stride: number, off: number, zmin: number, span: number): void {
    const ne = edges.length >> 1;
    if (this.order.length < ne) {
      this.order = new Uint16Array(ne);
      this.bucket = new Uint8Array(ne);
    }
    const st = this.start;
    let c0 = 0;
    let c1 = 0;
    const inv = 1 / span;
    for (let e = 0; e < ne; e++) {
      const t = 1 - ((z[edges[2 * e] * stride + off] + z[edges[2 * e + 1] * stride + off]) * 0.5 - zmin) * inv; // 0 遠 … 1 近
      const b = t < 0.42 ? 0 : t < 0.7 ? 1 : 2;
      this.bucket[e] = b;
      if (b === 0) c0++;
      else if (b === 1) c1++;
    }
    st[0] = 0;
    st[1] = c0;
    st[2] = c0 + c1;
    st[3] = ne;
    let p0 = 0;
    let p1 = c0;
    let p2 = c0 + c1;
    for (let e = 0; e < ne; e++) {
      const b = this.bucket[e];
      if (b === 0) this.order[p0++] = e;
      else if (b === 1) this.order[p1++] = e;
      else this.order[p2++] = e;
    }
  }
}
