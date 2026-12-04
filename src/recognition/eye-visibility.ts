/**
 * 眼睛可見度檢查：量測兩眼區域的「亮度對比（標準差）」。
 *
 * 為什麼需要：FaceMesh 在眼睛被遮住（墨鏡、黑色遮罩、手）時仍會「腦補」出一組眼瞼/虹膜點，
 * EAR 與視線偏移都可能落在合格範圍內（實測：雙眼蓋黑條 → EAR 0.23–0.28、gaze 0.22–0.27，仍通過閘門）。
 * 但真實睜開的眼睛有「鞏膜(白) + 虹膜(深) + 睫毛」，區域內亮度標準差大（實測 > 20）；
 * 被遮住的區域幾乎是一片均勻的暗色（標準差 < 5）。
 *
 * 結果 = 兩眼中「較小」的標準差（任一眼被遮就會偏低）。單位：亮度 0..255 的標準差。
 */
import { EYE_IMG_LEFT, EYE_IMG_RIGHT, type EyeIndices, type FrameSize, type Landmark } from './metrics';

export interface PixelRect {
  x: number;
  y: number;
  w: number;
  h: number;
}
export interface PixelData {
  /** RGBA */
  data: ArrayLike<number>;
  width: number;
  height: number;
}

/** 預設門檻：低於此值視為「眼睛看不清楚/被遮住」。實測睜眼 > 20、遮黑條 < 5。 */
export const DEFAULT_EYE_MIN_CONTRAST = 6;

/** 單眼區域（像素座標，已夾在畫面內）：含兩眼角與上下眼瞼，左右各放大 12%、上下至少各放大 3px。 */
export function eyeRegion(mesh: ArrayLike<Landmark>, eye: EyeIndices, frame: FrameSize): PixelRect | null {
  const idx = [eye.outer, eye.inner, ...eye.upper, ...eye.lower];
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const i of idx) {
    const p = mesh[i];
    if (!p) return null;
    const x = p[0] * frame.width;
    const y = p[1] * frame.height;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  const padX = (maxX - minX) * 0.12;
  const padY = Math.max(3, (maxY - minY) * 0.5);
  const x0 = Math.max(0, Math.floor(minX - padX));
  const y0 = Math.max(0, Math.floor(minY - padY));
  const x1 = Math.min(frame.width, Math.ceil(maxX + padX));
  const y1 = Math.min(frame.height, Math.ceil(maxY + padY));
  if (x1 - x0 < 4 || y1 - y0 < 3) return null;
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/** RGBA 影像的亮度（0..255）標準差。 */
export function luminanceStd(img: PixelData): number {
  const { data, width, height } = img;
  const n = width * height;
  if (n === 0) return 0;
  let sum = 0;
  let sumSq = 0;
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    const y = 0.299 * data[o] + 0.587 * data[o + 1] + 0.114 * data[o + 2];
    sum += y;
    sumSq += y * y;
  }
  const mean = sum / n;
  return Math.sqrt(Math.max(0, sumSq / n - mean * mean));
}

/**
 * 量測兩眼對比，回傳較小者；取不到像素（例如跨來源污染、區域太小）回傳 undefined（閘門視為通過，不因此擋人）。
 */
export function measureEyeContrast(
  ctx: Pick<CanvasRenderingContext2D, 'getImageData'>,
  mesh: ArrayLike<Landmark>,
  frame: FrameSize
): number | undefined {
  try {
    let min = Infinity;
    for (const eye of [EYE_IMG_LEFT, EYE_IMG_RIGHT]) {
      const r = eyeRegion(mesh, eye, frame);
      if (!r) return undefined;
      const std = luminanceStd(ctx.getImageData(r.x, r.y, r.w, r.h));
      if (std < min) min = std;
    }
    return Number.isFinite(min) ? min : undefined;
  } catch {
    return undefined;
  }
}
