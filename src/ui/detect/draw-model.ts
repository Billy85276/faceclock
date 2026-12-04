/**
 * 「3D 臉部模型」面板：把 468 點以「臉的實際朝向」畫成可旋轉的線框 / 點雲。
 *
 * 作法：
 *  - live ＝ 相機座標系下的臉（x 右、y 下、z 朝內）。轉頭時整張臉跟著轉，立體感由「固定的斜視角」呈現。
 *  - ref  ＝ 同一張臉轉到「頭部座標系」＝把頭轉正（正對鏡頭）後的參考輪廓（淡色，標示「目標：正臉」）。
 *  - 兩者使用同一個觀察視角；正臉時 live 與 ref 重合，轉頭 / 低頭 / 歪頭時 live 偏離 ref，一眼看出偏差。
 *  - 從鼻尖畫一條「臉朝向」射線（live 實線、ref 淡色虛線），射線的偏差就是頭轉的方向。
 *
 * 效能：所有暫存陣列重用；不配置新物件；edge 分 4 個深度桶、每桶一次 stroke。
 */
import { type RGB, rgba } from './draw-overlay';
import { BROW_A, BROW_B, EYE_A, EYE_B, EdgeBuckets, FACE_OVAL, IDX, LIPS, NOSE_BRIDGE, type HeadFrame, type ViewRot, makeViewRot, normalizeMesh } from './geometry';

const live = new Float32Array(468 * 3);
const ref = new Float32Array(468 * 3);
const lsx = new Float32Array(468);
const lsy = new Float32Array(468);
const lz = new Float32Array(468);
const rsx = new Float32Array(468);
const rsy = new Float32Array(468);
const buckets = new EdgeBuckets();

const VIEW: ViewRot = makeViewRot(-14, 9);
const ALPHAS = [0.14, 0.4, 0.78];

function project(src: Float32Array, sx: Float32Array, sy: Float32Array, sz: Float32Array | null, cx: number, cy: number, S: number) {
  const { sy: sY, cy: cY, sx: sX, cx: cX } = VIEW;
  for (let i = 0, j = 0; i < 468; i++, j += 3) {
    const x = src[j];
    const y = src[j + 1];
    const z = src[j + 2];
    const x1 = x * cY + z * sY;
    const z1 = -x * sY + z * cY;
    const y2 = y * cX - z1 * sX;
    const z2 = y * sX + z1 * cX;
    const k = 1 / (1 + 0.25 * z2); // 弱透視：遠的略小
    sx[i] = cx + x1 * S * k;
    sy[i] = cy + y2 * S * k;
    if (sz) sz[i] = z2;
  }
}

function polyline(g: CanvasRenderingContext2D, sx: Float32Array, sy: Float32Array, idx: number[], close: boolean) {
  g.beginPath();
  g.moveTo(sx[idx[0]], sy[idx[0]]);
  for (let i = 1; i < idx.length; i++) g.lineTo(sx[idx[i]], sy[idx[i]]);
  if (close) g.closePath();
  g.stroke();
}

export interface ModelDrawInput {
  /** 顯示座標快照的 points（468×3 以上） */
  points: ArrayLike<number>;
  aspect: number;
  hf: HeadFrame;
  edges: Uint16Array | null;
  tone: RGB;
}

/** 畫在 w×h（CSS 像素）的 canvas；呼叫端已處理 dpr 與 clearRect 以外的背景。 */
export function drawFaceModel(g: CanvasRenderingContext2D, w: number, h: number, inp: ModelDrawInput) {
  g.clearRect(0, 0, w, h);
  normalizeMesh(inp.points, inp.aspect, inp.hf, live, ref);
  const cx = w / 2;
  const cy = h * 0.5;
  const S = Math.min(w, h) * 0.8;
  project(live, lsx, lsy, lz, cx, cy, S);
  project(ref, rsx, rsy, null, cx, cy, S);
  g.lineCap = 'round';
  g.lineJoin = 'round';

  // 參考（目標：正臉）— 輪廓、眼、眉、唇、鼻樑，淡色
  g.strokeStyle = 'rgba(190,205,225,.38)';
  g.lineWidth = 1.2;
  g.setLineDash([3, 3]);
  polyline(g, rsx, rsy, FACE_OVAL, true);
  polyline(g, rsx, rsy, EYE_A, true);
  polyline(g, rsx, rsy, EYE_B, true);
  polyline(g, rsx, rsy, LIPS, true);
  polyline(g, rsx, rsy, BROW_A, false);
  polyline(g, rsx, rsy, BROW_B, false);
  polyline(g, rsx, rsy, NOSE_BRIDGE, false);
  g.setLineDash([]);

  // live 線框：深度分桶（3 桶，計數排序）
  let zmin = Infinity;
  let zmax = -Infinity;
  for (let i = 0; i < 468; i++) {
    if (lz[i] < zmin) zmin = lz[i];
    if (lz[i] > zmax) zmax = lz[i];
  }
  const span = Math.max(1e-6, zmax - zmin);
  const edges = inp.edges;
  if (edges) {
    buckets.build(edges, lz, 1, 0, zmin, span);
    const { order, start } = buckets;
    for (let bk = 0; bk < 3; bk++) {
      g.beginPath();
      for (let k = start[bk], end = start[bk + 1]; k < end; k++) {
        const e = order[k];
        const a = edges[2 * e];
        const b = edges[2 * e + 1];
        g.moveTo(lsx[a], lsy[a]);
        g.lineTo(lsx[b], lsy[b]);
      }
      g.strokeStyle = rgba(inp.tone, ALPHAS[bk]);
      g.lineWidth = bk === 2 ? 1 : 0.7;
      g.stroke();
    }
  }
  // live 點雲（只點較近的一半，避免糊成一團；小方塊一次填色）
  g.fillStyle = rgba(inp.tone, 0.85);
  g.beginPath();
  for (let i = 0; i < 468; i += 3) {
    if ((lz[i] - zmin) / span > 0.55) continue;
    g.rect(lsx[i] - 1, lsy[i] - 1, 2, 2);
  }
  g.fill();

  // 臉朝向射線：從鼻尖沿「臉朝向」（相機座標 = -ez）伸出；ref 的射線是正對鏡頭（0,0,-1）
  const nt = IDX.noseTip * 3;
  const L = 0.62;
  const hf = inp.hf;
  // live 射線：鼻尖 → 鼻尖 + 臉朝向（相機座標 = -ez）
  projOne(live[nt], live[nt + 1], live[nt + 2], cx, cy, S, P0);
  projOne(live[nt] - hf.ezx * L, live[nt + 1] - hf.ezy * L, live[nt + 2] - hf.ezz * L, cx, cy, S, P1);
  // ref 射線：頭轉正後正對鏡頭（0,0,-1）
  projOne(ref[nt], ref[nt + 1], ref[nt + 2], cx, cy, S, Q0);
  projOne(ref[nt], ref[nt + 1], ref[nt + 2] - L, cx, cy, S, Q1);
  g.strokeStyle = 'rgba(190,205,225,.5)';
  g.lineWidth = 1.4;
  g.setLineDash([3, 3]);
  g.beginPath();
  g.moveTo(Q0[0], Q0[1]);
  g.lineTo(Q1[0], Q1[1]);
  g.stroke();
  g.setLineDash([]);
  g.strokeStyle = rgba(inp.tone, 1);
  g.lineWidth = 2.2;
  g.beginPath();
  g.moveTo(P0[0], P0[1]);
  g.lineTo(P1[0], P1[1]);
  g.stroke();
  const ang = Math.atan2(P1[1] - P0[1], P1[0] - P0[0]);
  g.beginPath();
  g.moveTo(P1[0], P1[1]);
  g.lineTo(P1[0] - 6 * Math.cos(ang - 0.5), P1[1] - 6 * Math.sin(ang - 0.5));
  g.moveTo(P1[0], P1[1]);
  g.lineTo(P1[0] - 6 * Math.cos(ang + 0.5), P1[1] - 6 * Math.sin(ang + 0.5));
  g.stroke();
}

const P0: [number, number] = [0, 0];
const P1: [number, number] = [0, 0];
const Q0: [number, number] = [0, 0];
const Q1: [number, number] = [0, 0];
function projOne(x: number, y: number, z: number, cx: number, cy: number, S: number, out: [number, number]) {
  const { sy: sY, cy: cY, sx: sX, cx: cX } = VIEW;
  const x1 = x * cY + z * sY;
  const z1 = -x * sY + z * cY;
  const y2 = y * cX - z1 * sX;
  const z2 = y * sX + z1 * cX;
  const k = 1 / (1 + 0.25 * z2);
  out[0] = cx + x1 * S * k;
  out[1] = cy + y2 * S * k;
}

/** 沒有人臉時的空狀態：只畫淡色的「目標：正臉」示意輪廓（橢圓 + 十字） */
export function drawModelEmpty(g: CanvasRenderingContext2D, w: number, h: number) {
  g.clearRect(0, 0, w, h);
  const cx = w / 2;
  const cy = h / 2;
  g.strokeStyle = 'rgba(190,205,225,.3)';
  g.lineWidth = 1.2;
  g.setLineDash([3, 3]);
  g.beginPath();
  g.ellipse(cx, cy, Math.min(w, h) * 0.27, Math.min(w, h) * 0.36, 0, 0, 6.2832);
  g.stroke();
  g.beginPath();
  g.moveTo(cx - w * 0.12, cy - h * 0.06);
  g.lineTo(cx + w * 0.12, cy - h * 0.06);
  g.moveTo(cx, cy - h * 0.12);
  g.lineTo(cx, cy + h * 0.16);
  g.stroke();
  g.setLineDash([]);
}
