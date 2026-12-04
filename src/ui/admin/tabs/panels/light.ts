/**
 * 光線檢測（純函式，可單元測試）。
 * 輸入：把預覽縮小到 32×24 的 RGBA 像素；輸出：平均亮度、中心 vs 邊緣、狀態與建議。
 * 亮度用 Rec.601 近似：Y = 0.299R + 0.587G + 0.114B（0–255）。
 */

export type LightState = 'dark' | 'ok' | 'bright' | 'backlit';

export interface FaceBoxNorm {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface LightResult {
  /** 全畫面平均亮度 0–255 */
  mean: number;
  /** 中心區（中央 50%×50%）平均亮度 */
  center: number;
  /** 邊緣區（中心以外）平均亮度 */
  edge: number;
  /** 臉框區平均亮度（沒有臉框則為 null） */
  face: number | null;
  /** 邊緣 − 參考（臉或中心），正值越大越像逆光 */
  contrast: number;
  state: LightState;
}

export const LIGHT_LABEL: Record<LightState, string> = {
  dark: '偏暗',
  ok: '正常',
  bright: '過亮',
  backlit: '疑似逆光'
};

export const LIGHT_ADVICE: Record<LightState, string> = {
  dark: '臉部偏暗，請增加門口照明（讓光從正面照在臉上），或把手機轉向避開暗處。',
  ok: '光線正常，不需調整。',
  bright: '畫面過亮，臉部細節可能過曝。請避開直射光，或降低補光亮度。',
  backlit: '疑似逆光：背景比臉亮很多。請避免鏡頭正對窗戶或燈光，或在臉的前方增加補光。'
};

/** 閾值（亮度 0–255），集中在這裡方便現場微調 */
export const LIGHT_THRESHOLDS = {
  dark: 55,
  bright: 205,
  backlitFaceMax: 85,
  backlitContrast: 40,
  backlitEdgeMin: 105
};

export function analyzeLight(data: ArrayLike<number>, w: number, h: number, face?: FaceBoxNorm | null): LightResult {
  const cx0 = Math.floor(w * 0.25);
  const cx1 = Math.ceil(w * 0.75);
  const cy0 = Math.floor(h * 0.25);
  const cy1 = Math.ceil(h * 0.75);
  let fx0 = -1;
  let fx1 = -1;
  let fy0 = -1;
  let fy1 = -1;
  if (face && face.w > 0 && face.h > 0) {
    // 臉框四角多半是背景：只取臉框「內側 60%」當作臉部亮度，避免背景把臉的亮度拉高
    const ix = face.x + face.w * 0.2;
    const iy = face.y + face.h * 0.2;
    const iw = face.w * 0.6;
    const ih = face.h * 0.6;
    fx0 = Math.max(0, Math.min(w - 1, Math.floor(ix * w)));
    fy0 = Math.max(0, Math.min(h - 1, Math.floor(iy * h)));
    fx1 = Math.max(fx0 + 1, Math.min(w, Math.ceil((ix + iw) * w)));
    fy1 = Math.max(fy0 + 1, Math.min(h, Math.ceil((iy + ih) * h)));
  }
  let sum = 0;
  let cs = 0;
  let cn = 0;
  let es = 0;
  let en = 0;
  let fs = 0;
  let fn = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const l = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
      sum += l;
      if (x >= cx0 && x < cx1 && y >= cy0 && y < cy1) {
        cs += l;
        cn++;
      } else {
        es += l;
        en++;
      }
      if (fx0 >= 0 && x >= fx0 && x < fx1 && y >= fy0 && y < fy1) {
        fs += l;
        fn++;
      }
    }
  }
  const total = w * h;
  const mean = total ? sum / total : 0;
  const center = cn ? cs / cn : mean;
  const edge = en ? es / en : mean;
  const faceL = fn ? fs / fn : null;
  const ref = faceL ?? center;
  const contrast = edge - ref;
  const T = LIGHT_THRESHOLDS;
  let state: LightState;
  if (ref < T.backlitFaceMax && contrast >= T.backlitContrast && edge >= T.backlitEdgeMin) state = 'backlit';
  else if (mean < T.dark || ref < T.dark - 5) state = 'dark';
  else if (mean > T.bright || ref > T.bright + 5) state = 'bright';
  else state = 'ok';
  return { mean, center, edge, face: faceL, contrast, state };
}
