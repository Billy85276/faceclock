/**
 * 人臉指標計算（純函式，無 DOM / 無 human 相依，可在 vitest 以合成地標資料測試）。
 *
 * 座標約定：
 *  - 地標為「正規化座標」[x, y, z?]，x/y 為 0..1（相對來源畫面寬/高），與 human 的 `face.meshRaw` 相同。
 *  - 所有「距離」都先乘上畫面寬高換成像素再計算（避免 4:3 畫面把圓壓成橢圓）。
 *
 * human 468+10 點網格的索引（已對照 human 原始碼 facemeshcoords.ts、iris.ts 與實測疊圖驗證）：
 *  - 影像左側的眼睛：外眼角 33、內眼角 133、上眼瞼 160/158、下眼瞼 144/153、虹膜中心 473（=human 稱 rightEyeIris）
 *  - 影像右側的眼睛：外眼角 263、內眼角 362、上眼瞼 385/387、下眼瞼 380/373、虹膜中心 468（=human 稱 leftEyeIris）
 *  （注意：human 的命名是「受試者的左右」，但 iris 的編號與 33/263 的配對是反直覺的，已用 overlay 實測確認。）
 */

export type Landmark = ArrayLike<number>; // [x, y, z?]
export interface FrameSize {
  width: number;
  height: number;
}
export interface NormBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * 眼睛索引。標準 6 點 EAR：p1/p4 = 兩眼角，p2,p3 = 上眼瞼，p5,p6 = 下眼瞼，
 * EAR = (|p2-p6| + |p3-p5|) / (2·|p1-p4|)。
 * 這裡 upper=[p2,p3]、lower=[p5,p6]：upper[0] 與 lower[1] 在眼睛的同一側（上下對應），upper[1] 與 lower[0] 同一側。
 */
export interface EyeIndices {
  outer: number;
  inner: number;
  upper: [number, number];
  lower: [number, number];
  iris: number;
}

/** 影像左側的眼睛（human 內部稱 right eye）：160↔144（外側）、158↔153（內側） */
export const EYE_IMG_LEFT: EyeIndices = { outer: 33, inner: 133, upper: [160, 158], lower: [153, 144], iris: 473 };
/** 影像右側的眼睛（human 內部稱 left eye）：385↔380（內側）、387↔373（外側） */
export const EYE_IMG_RIGHT: EyeIndices = { outer: 263, inner: 362, upper: [385, 387], lower: [373, 380], iris: 468 };

/** 視線計算常數（皆為實測後的經驗值，單位＝眼睛半寬；見 docs/RECOGNITION.md） */
export const GAZE_CONST = {
  /**
   * 「正視鏡頭」時虹膜中心相對「兩眼角中點」的系統性偏移（往顳側＝外側）。
   * 因為 mesh 的內眼角落在淚阜（肉）上，眼角中點比眼珠幾何中心更靠鼻側。
   * 實測（2 位受試者 17 張）影像左眼約 -0.2、右眼約 +0.1，平均 0.15 → 取 0.15 對稱化。
   */
  temporalBias: 0.15,
  /** 虹膜中心相對兩眼角連線的垂直偏移（正視時虹膜略高於眼角連線，約 -0.1） */
  verticalBias: -0.1,
  /** 頭轉 yaw 角度造成的虹膜位移（眼睛仍看鏡頭）：每 sin(yaw) 約 0.73 半寬，保守取 0.5 */
  yawComp: 0.5,
  /** 頭俯仰 pitch 造成的垂直位移，保守取 0.5 */
  pitchComp: 0.5,
  /** 垂直偏移的權重（眼瞼遮蔽使垂直虹膜較不可靠，且使用者常看螢幕而非鏡頭） */
  verticalWeight: 0.6
} as const;

export const RAD2DEG = 180 / Math.PI;
export const DEG2RAD = Math.PI / 180;

/** human 的 `face.rotation.angle` 是「弧度」，轉成角度；缺資料回傳 null。 */
export function poseFromHuman(angle: { pitch: number; yaw: number; roll: number } | null | undefined): {
  yawDeg: number;
  pitchDeg: number;
  rollDeg: number;
} | null {
  if (!angle) return null;
  const { pitch, yaw, roll } = angle;
  if (![pitch, yaw, roll].every((v) => Number.isFinite(v))) return null;
  return { yawDeg: yaw * RAD2DEG, pitchDeg: pitch * RAD2DEG, rollDeg: roll * RAD2DEG };
}

function dist(a: Landmark, b: Landmark, W: number, H: number): number {
  return Math.hypot((a[0] - b[0]) * W, (a[1] - b[1]) * H);
}

/** 單眼 EAR（Eye Aspect Ratio）：(|p2-p6| + |p3-p5|) / (2·|p1-p4|)。睜眼約 0.28–0.45，閉眼 < 0.17。 */
export function eyeAspectRatio(mesh: ArrayLike<Landmark>, eye: EyeIndices, frame: FrameSize): number {
  const { width: W, height: H } = frame;
  const p1 = mesh[eye.outer];
  const p4 = mesh[eye.inner];
  const p2 = mesh[eye.upper[0]];
  const p3 = mesh[eye.upper[1]];
  const p5 = mesh[eye.lower[0]];
  const p6 = mesh[eye.lower[1]];
  if (!p1 || !p2 || !p3 || !p4 || !p5 || !p6) return 0;
  const horiz = dist(p1, p4, W, H);
  if (horiz < 1e-6) return 0;
  return (dist(p2, p6, W, H) + dist(p3, p5, W, H)) / (2 * horiz);
}

/**
 * EAR 時間平滑：取「最近 size 幀（且不超過 maxAgeMs）」的各眼平均。
 *
 * 為什麼要平滑：在實際解析度（臉高約 100–240px）下，閉眼時 FaceMesh 的眼瞼間距解析不出來，單幀 EAR 會落在
 * 閉眼/睜眼門檻附近抖動（實測：用力閉眼的照片，兩眼 EAR 一眼 ~0.1、一眼偶爾跳到 0.3，單幀有約 11% 通過睜眼判定；
 * 3 幀平均後降到 1%）。同時一次眨眼（1 幀 0.08、其餘 0.32）平均後仍 ≥ 0.24，等於免費的眨眼容忍。
 * 臉消失時要 reset()，避免把上一個人的 EAR 混進來。
 */
export class EarSmoother {
  private hist: Array<{ ts: number; l: number; r: number }> = [];

  /**
   * @param size 至少平均幾幀（預設 3）
   * @param maxAgeMs 超過這麼舊的取樣不採用
   * @param windowMs 高幀率時：改為「涵蓋最近 windowMs 毫秒」的所有取樣（至少 size 幀、至多 maxSize 幀）。
   *                 0 = 只看 size 幀（舊行為）。6fps 時 3 幀約涵蓋 330–500ms，30fps 時 3 幀只有 100ms，
   *                 設 windowMs≈400 可讓平滑與眨眼容忍的「時間尺度」不隨幀率改變。
   * @param maxSize 取樣數上限（避免超高幀率時陣列過長）
   */
  constructor(
    private readonly size = 3,
    private readonly maxAgeMs = 2500,
    private readonly windowMs = 0,
    private readonly maxSize = 12
  ) {}

  push(ts: number, l: number, r: number): { l: number; r: number } {
    let h = this.hist.filter((x) => ts - x.ts <= this.maxAgeMs);
    if (this.windowMs > 0) {
      // 留下「涵蓋 windowMs」的取樣，但至少保留 size-1 筆（加上這一筆 = size）、至多 maxSize-1 筆
      let keep = 0;
      for (let i = h.length - 1; i >= 0 && ts - h[i].ts <= this.windowMs; i--) keep++;
      keep = Math.min(this.maxSize - 1, Math.max(this.size - 1, keep));
      h = h.slice(-keep);
    } else {
      h = h.slice(-(this.size - 1));
    }
    this.hist = h;
    this.hist.push({ ts, l, r });
    let sl = 0;
    let sr = 0;
    for (const x of this.hist) {
      sl += x.l;
      sr += x.r;
    }
    return { l: sl / this.hist.length, r: sr / this.hist.length };
  }

  reset(): void {
    this.hist = [];
  }
}

/** 兩眼 EAR（回傳影像左眼、影像右眼）。 */
export function computeEar(mesh: ArrayLike<Landmark>, frame: FrameSize): { left: number; right: number } {
  return { left: eyeAspectRatio(mesh, EYE_IMG_LEFT, frame), right: eyeAspectRatio(mesh, EYE_IMG_RIGHT, frame) };
}

/** 以網格 468 點的外接框當作臉框（正規化）。比 detector 的 box（放大 1.4 倍＋正方形化）更貼近真實臉大小。 */
export function faceBoxFromMesh(mesh: ArrayLike<Landmark>): NormBox | null {
  const n = Math.min(mesh.length, 468);
  if (n < 100) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < n; i++) {
    const p = mesh[i];
    if (p[0] < minX) minX = p[0];
    if (p[0] > maxX) maxX = p[0];
    if (p[1] < minY) minY = p[1];
    if (p[1] > maxY) maxY = p[1];
  }
  if (!Number.isFinite(minX)) return null;
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}

export interface EyeGaze {
  /** 水平偏移（以影像右方為正，單位＝眼睛半寬，尚未去偏差/補償） */
  h: number;
  /** 垂直偏移（以影像下方為正，已對眼軸去滾轉） */
  v: number;
  /** 眼寬（像素） */
  widthPx: number;
}

/**
 * 單眼虹膜相對於眼角中點的位置，已投影到「眼軸座標」（消除 roll），並以眼睛半寬正規化。
 * left/right 指影像上的左/右眼角；u 軸指向影像右方。
 */
export function irisInEyeFrame(mesh: ArrayLike<Landmark>, eye: EyeIndices, frame: FrameSize): EyeGaze | null {
  const { width: W, height: H } = frame;
  const outer = mesh[eye.outer];
  const inner = mesh[eye.inner];
  const iris = mesh[eye.iris];
  if (!outer || !inner || !iris) return null;
  // 影像上 x 較小者為「左角」
  const [l, r] = outer[0] <= inner[0] ? [outer, inner] : [inner, outer];
  const ux = (r[0] - l[0]) * W;
  const uy = (r[1] - l[1]) * H;
  const w = Math.hypot(ux, uy);
  if (w < 1e-6) return null;
  const ex = ux / w;
  const ey = uy / w; // u 單位向量
  const vx = -ey; // v = u 逆時針轉 90°（影像座標 y 向下 → 指向下方）
  const vy = ex;
  const mx = ((l[0] + r[0]) / 2) * W;
  const my = ((l[1] + r[1]) / 2) * H;
  const dx = iris[0] * W - mx;
  const dy = iris[1] * H - my;
  const half = w / 2;
  return { h: (dx * ex + dy * ey) / half, v: (dx * vx + dy * vy) / half, widthPx: w };
}

export interface GazeResult {
  /** 0 = 正視鏡頭，越大越偏。= hypot(水平, 垂直權重×垂直)，單位約為眼睛半寬 */
  offset: number;
  /** 兩眼平均的水平偏差（已扣系統偏差＋姿態補償後的絕對值） */
  h: number;
  /** 兩眼平均的垂直偏差（同上） */
  v: number;
  /** 原始（未補償）的兩眼平均水平/垂直值，供除錯 */
  raw: { hLeft: number; hRight: number; vLeft: number; vRight: number };
  valid: boolean;
}

const INVALID_GAZE: GazeResult = { offset: Infinity, h: Infinity, v: Infinity, raw: { hLeft: 0, hRight: 0, vLeft: 0, vRight: 0 }, valid: false };

/**
 * 視線偏移（0 = 正視鏡頭）。公式（詳見 docs/RECOGNITION.md）：
 *
 *   對每隻眼：
 *     h_i = 虹膜在眼軸 u 方向相對眼角中點的位移 / 眼半寬   （影像右為正）
 *     v_i = 虹膜在眼軸 v 方向的位移 / 眼半寬              （影像下為正）
 *     h'_i = min(|h_i - b_i|, |h_i - b_i - yawComp·sin(yaw)|)        b_i = ±temporalBias（影像左眼 -、右眼 +）
 *     v'_i = min(|v_i - vBias|, |v_i - vBias - pitchComp·sin(-pitch)|)
 *   offset = hypot( mean(h'_i), verticalWeight · mean(v'_i) )
 *
 *  - 取「原始」與「姿態補償後」較小者：頭轉了但眼睛仍看鏡頭＝OK；若補償方向估錯，也只是不補償，不會變嚴格或更寬鬆於未補償的結果。
 *  - 用兩眼絕對偏差的「平均」而非向量平均：虹膜模型在極端側視時有一眼會飄到錯的位置（實測 a-7：一眼 +0.33、一眼 -0.42），
 *    平均絕對值能抓出這種不一致；而兩眼同向位移（真的在看旁邊）也一樣會變大。
 */
export function computeGaze(mesh: ArrayLike<Landmark>, frame: FrameSize, yawDeg: number, pitchDeg: number): GazeResult {
  if (mesh.length < 478) return INVALID_GAZE;
  const eL = irisInEyeFrame(mesh, EYE_IMG_LEFT, frame);
  const eR = irisInEyeFrame(mesh, EYE_IMG_RIGHT, frame);
  if (!eL || !eR) return INVALID_GAZE;
  const C = GAZE_CONST;
  const compH = C.yawComp * Math.sin(yawDeg * DEG2RAD);
  const compV = C.pitchComp * Math.sin(-pitchDeg * DEG2RAD);
  const dev = (value: number, bias: number, comp: number) => {
    const a = value - bias;
    return Math.min(Math.abs(a), Math.abs(a - comp));
  };
  const hL = dev(eL.h, -C.temporalBias, compH);
  const hR = dev(eR.h, C.temporalBias, compH);
  const vL = dev(eL.v, C.verticalBias, compV);
  const vR = dev(eR.v, C.verticalBias, compV);
  const h = (hL + hR) / 2;
  const v = (vL + vR) / 2;
  return {
    offset: Math.hypot(h, C.verticalWeight * v),
    h,
    v,
    raw: { hLeft: eL.h, hRight: eR.h, vLeft: eL.v, vRight: eR.v },
    valid: true
  };
}

/** 一張臉的全部指標（給閘門 / 建檔 / telemetry 用）。 */
export interface FaceMetrics {
  /** 臉框（網格外接框，正規化 0..1） */
  box: NormBox;
  /** 臉框高度占畫面高度 % */
  sizePct: number;
  /** 臉框面積占畫面面積 %（用於多臉比較；已含畫面長寬比） */
  areaPct: number;
  yawDeg: number;
  pitchDeg: number;
  rollDeg: number;
  earL: number;
  earR: number;
  gazeOffset: number;
  /** 視線偏移的水平分量（兩眼平均、已扣系統偏差＋姿態補償；單位＝眼睛半寬）。無法判斷（虹膜缺資料）為 Infinity，供 UI 顯示是橫向還是縱向偏 */
  gazeH?: number;
  /** 視線偏移的垂直分量（同上；offset 內以 verticalWeight 加權） */
  gazeV?: number;
  /** 偵測信心 0..1（faceScore） */
  confidence: number;
  /**
   * 兩眼區域亮度標準差中較小者（0..255）。眼睛被遮住時接近 0；只有「最大的那張臉」才會量測，其餘為 undefined。
   * 見 eye-visibility.ts。
   */
  eyeContrast?: number;
}

export interface FaceObservation {
  /** human face.meshRaw（正規化；478 點含虹膜才有視線） */
  meshRaw: ArrayLike<Landmark>;
  /** human face.rotation.angle（弧度）；沒有就 null */
  angle: { pitch: number; yaw: number; roll: number } | null;
  /** 0..1 */
  score: number;
}

/** 由 human 的一張臉算出全部指標；資料不足（無網格/無姿態）回傳 null。 */
export function computeFaceMetrics(obs: FaceObservation, frame: FrameSize): FaceMetrics | null {
  const box = faceBoxFromMesh(obs.meshRaw);
  const pose = poseFromHuman(obs.angle);
  if (!box || !pose) return null;
  const ear = computeEar(obs.meshRaw, frame);
  const gaze = computeGaze(obs.meshRaw, frame, pose.yawDeg, pose.pitchDeg);
  return {
    box,
    sizePct: box.h * 100,
    areaPct: box.w * box.h * 100,
    yawDeg: pose.yawDeg,
    pitchDeg: pose.pitchDeg,
    rollDeg: pose.rollDeg,
    earL: ear.left,
    earR: ear.right,
    gazeOffset: gaze.offset,
    gazeH: gaze.h,
    gazeV: gaze.v,
    confidence: obs.score
  };
}

/** 把臉框正方形化並放大（建檔縮圖用），結果夾在畫面內。 */
export function squareCropRect(box: NormBox, frame: FrameSize, scale = 1.35): { sx: number; sy: number; size: number } {
  const cx = (box.x + box.w / 2) * frame.width;
  const cy = (box.y + box.h / 2) * frame.height;
  let size = Math.max(box.w * frame.width, box.h * frame.height) * scale;
  size = Math.min(size, frame.width, frame.height);
  const sx = Math.min(Math.max(cx - size / 2, 0), frame.width - size);
  const sy = Math.min(Math.max(cy - size / 2, 0), frame.height - size);
  return { sx, sy, size };
}
