/**
 * 建檔（enrollment）品質檢查與縮圖。
 *
 * 規則：恰好一張臉、臉夠大（比閘門嚴格，向量品質較好）、正臉（可比閘門略寬）、雙眼睜開。
 * 注意：建檔「不要求凝視」——管理者可能一邊看畫面確認一邊拍。
 * 檢查通過後由 service 在「同一幀」跑 description 取向量，並用本檔的 makeThumb 產生 96px 縮圖。
 */
import type { EnrollFailReason } from '../contracts';
import { checkEyes } from './eye-check';
import { DEFAULT_EYE_MIN_CONTRAST } from './eye-visibility';
import { isEyesOpen, sortByArea, type GateParams } from './gate';
import { squareCropRect, type FaceMetrics, type FrameSize } from './metrics';

export interface EnrollParams extends Pick<GateParams, 'minFaceSizePct' | 'maxYawDeg' | 'maxPitchDeg' | 'maxRollDeg' | 'earMin' | 'eyeMinContrast'> {
  /** 左右眼 EAR 差距上限（單眼閉合判斷）；缺省取 enrollOverrides / 0.08 */
  eyeAsymmetryMax?: number;
  /** 角度放寬倍率；缺省取 enrollOverrides.angleRelax / ENROLL_ANGLE_RELAX */
  angleRelax?: number;
}

/**
 * 自動建檔流程的「全域覆寫」：service 以固定參數呼叫 evaluateEnrollment，
 * 自動流程需要稍微放寬角度（要拍微轉頭/抬頭/低頭）與帶入設定的單眼門檻，
 * 因此由建檔畫面在開始時設定、離開時清空（setEnrollOverrides(null)）。
 */
export interface EnrollOverrides {
  angleRelax?: number;
  eyeAsymmetryMax?: number;
}
let enrollOverrides: EnrollOverrides | null = null;
export function setEnrollOverrides(o: EnrollOverrides | null): void {
  enrollOverrides = o;
}

/** 建檔放寬倍率（相對閘門角度上限） */
export const ENROLL_ANGLE_RELAX = 1.3;
/** 建檔要求的臉高下限（至少這麼多 %，且不低於閘門的 minFaceSizePct） */
export const ENROLL_MIN_FACE_PCT = 28;
/** 第二張臉面積達最大臉的這個比例以上，就視為「畫面中有多張臉」 */
export const ENROLL_MULTI_FACE_RATIO = 0.15;

export interface EnrollCheck {
  ok: boolean;
  reason?: EnrollFailReason;
  hint?: string;
  /** 通過時的 primary 臉 */
  face?: FaceMetrics;
  quality?: { yawDeg: number; pitchDeg: number; faceSizePct: number; ear: number; score: number };
}

/**
 * @param recent 目前這一幀「之前」最近的幾幀（同一人、已過濾掉太舊的）最大臉指標。
 *   閉眼時網格會抖（實測用力閉眼的照片，單幀 EAR 偶爾跳到 0.35），所以睜眼要求「最近幾幀都睜眼」，避免拍到閉眼的那一瞬間。
 */
export function evaluateEnrollment(faces: FaceMetrics[], p: EnrollParams, recent: FaceMetrics[] = []): EnrollCheck {
  if (faces.length === 0) return { ok: false, reason: 'no-face', hint: '畫面中沒有偵測到人臉，請面對鏡頭' };
  const sorted = sortByArea(faces);
  const f = sorted[0];
  if (sorted.length > 1 && sorted[1].areaPct >= f.areaPct * ENROLL_MULTI_FACE_RATIO) {
    return { ok: false, reason: 'multi-face', hint: '畫面中有多張臉，請只留一個人' };
  }
  const minSize = Math.max(p.minFaceSizePct, ENROLL_MIN_FACE_PCT);
  if (f.sizePct < minSize) return { ok: false, reason: 'too-small', hint: '請靠近一點' };
  const relax = p.angleRelax ?? enrollOverrides?.angleRelax ?? ENROLL_ANGLE_RELAX;
  if (Math.abs(f.yawDeg) > p.maxYawDeg * relax || Math.abs(f.pitchDeg) > p.maxPitchDeg * relax) {
    return { ok: false, reason: 'not-frontal', hint: '請正對鏡頭，不要轉頭或低頭' };
  }
  if (Math.abs(f.rollDeg) > p.maxRollDeg * 1.2) return { ok: false, reason: 'not-frontal', hint: '請把頭擺正，不要歪頭' };
  const minContrast = p.eyeMinContrast ?? DEFAULT_EYE_MIN_CONTRAST;
  // 先看 EAR（閉眼），再看對比（眼睛被墨鏡/遮擋物擋住時 EAR 會被腦補成「睜開」）
  if (![...recent, f].every((x) => isEyesOpen({ ...x, eyeContrast: undefined }, p.earMin))) {
    return { ok: false, reason: 'eyes-closed', hint: '請睜開眼睛' };
  }
  // 左右眼獨立判斷：任一眼瞇眼 / 兩眼差距過大（單眼閉合）都不通過。轉頭時透視會讓單眼變小，放寬倍率隨角度放寬一併套用
  const asymBase = p.eyeAsymmetryMax ?? enrollOverrides?.eyeAsymmetryMax ?? 0.08;
  const asymRelax = relax > ENROLL_ANGLE_RELAX ? 2 : 1;
  const eyeChk = checkEyes(f.earL, f.earR, { earThreshold: p.earMin * 0.8, asymmetryMax: asymBase * asymRelax });
  if (!eyeChk.ok) return { ok: false, reason: 'eyes-closed', hint: eyeChk.hint ?? '請睜開眼睛' };
  if (f.eyeContrast !== undefined && f.eyeContrast < minContrast) {
    return { ok: false, reason: 'low-quality', hint: '看不到眼睛：請拿下墨鏡或遮擋物，並確認光線足夠' };
  }
  if (f.confidence < 0.6) return { ok: false, reason: 'low-quality', hint: '畫面品質不佳，請改善光線' };

  const ear = (f.earL + f.earR) / 2;
  // 品質分數（0..1，只供後台顯示/挑選用）：越正、越大、眼睛越開越高
  const angleScore = 1 - Math.min(1, (Math.abs(f.yawDeg) / (p.maxYawDeg * relax)) * 0.5 + (Math.abs(f.pitchDeg) / (p.maxPitchDeg * relax)) * 0.3 + (Math.abs(f.rollDeg) / (p.maxRollDeg * 1.2)) * 0.2);
  const sizeScore = Math.min(1, f.sizePct / 50);
  const earScore = Math.min(1, ear / 0.3);
  const score = Math.round((angleScore * 0.5 + sizeScore * 0.3 + earScore * 0.2) * 100) / 100;
  return {
    ok: true,
    face: f,
    quality: { yawDeg: round1(f.yawDeg), pitchDeg: round1(f.pitchDeg), faceSizePct: round1(f.sizePct), ear: Math.round(ear * 1000) / 1000, score }
  };
}

function round1(v: number): number {
  return Math.round(v * 10) / 10;
}

/** 從來源畫面裁出臉（正方形、放大 1.35 倍），縮成 px×px 的 JPEG dataURL。 */
export function makeThumb(source: CanvasImageSource, frame: FrameSize, face: FaceMetrics, px = 96): string | undefined {
  try {
    const { sx, sy, size } = squareCropRect(face.box, frame);
    const c = document.createElement('canvas');
    c.width = px;
    c.height = px;
    const g = c.getContext('2d');
    if (!g) return undefined;
    g.imageSmoothingQuality = 'high';
    g.drawImage(source, sx, sy, size, size, 0, 0, px, px);
    return c.toDataURL('image/jpeg', 0.72);
  } catch {
    return undefined;
  }
}

/** 向量取 5 位小數（省空間，對 cosine 影響 < 1e-5） */
export function roundEmbedding(v: ArrayLike<number>): number[] {
  const out = new Array<number>(v.length);
  for (let i = 0; i < v.length; i++) out[i] = Math.round(v[i] * 1e5) / 1e5;
  return out;
}
