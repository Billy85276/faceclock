/**
 * 共用的「科技感臉部追蹤疊層」（首頁鏡頭反饋、建檔流程都用這個）。
 *
 * 畫面元素（皆畫在呼叫者提供的 canvas 上，座標系與預覽影像一致）：
 *  ① 臉部四周 L 型追蹤角框（┌ ┐ └ ┘）：tracking＝青白、warn＝琥珀橘、locked＝翠綠；
 *  ② 稀疏低多邊形網格（Low-Poly Wireframe）：只用 22 個核心錨點＋約 35 條邊，絕不畫 468 點蜘蛛網；
 *  ③ 雙眼鎖定圓環＋準心：某眼 'bad' 時該眼轉橘紅；
 *  ④ 所有座標做 lerp 平滑（係數 0.35），避免高頻抖動；
 *  ⑤ 本模組不開任何計時器：draw() 由呼叫者驅動（呼叫者自己用 rAF／telemetry 節流）。
 *
 * 錨點索引來源：MediaPipe FaceMesh 468 點的標準索引（與 src/recognition/mesh-snapshot.ts、
 * src/ui/detect/draw-overlay.ts 的 IDX 同一套；FaceMeshSnapshot.points 是 [x,y,z,...] 平坦陣列，
 * 第 i 點的 x = points[i*3]、y = points[i*3+1]，皆為 0..1 的畫面比例）。
 *   10 額頭中央｜105/334 左右眉峰｜33/133 影像左眼外/內角｜263/362 影像右眼外/內角
 *   168 鼻樑上｜6 鼻樑下｜1 鼻尖｜98/327 左右鼻翼｜50/280 左右顴骨｜234/454 左右顏面外緣
 *   61/291 左右嘴角｜0 上唇中央｜152 下巴｜172/397 左右下顎角
 *
 * 座標約定：getLastMesh()／onMesh() 給的快照「已含 camera.mirror 鏡像」，直接傳 mirror:false 即可；
 * mirror:true 代表「傳進來的是未鏡像的原始座標，請在這裡把 x 翻成 1-x」。
 * leftEye / rightEye 指「螢幕上」左邊 / 右邊那隻眼（以 x 較小者為左），不是解剖學上的左右。
 */
import type { FaceMeshSnapshot } from '../../contracts';

export type OverlayTone = 'tracking' | 'warn' | 'locked';
export type EyeState = 'ok' | 'bad' | 'unknown';

export interface FaceOverlayOpts {
  tone: OverlayTone;
  leftEye: EyeState;
  rightEye: EyeState;
  mirror: boolean;
  /** 沒有臉時是否畫一個淡淡、呼吸閃爍的「請把臉放這裡」中央引導框（預設 false） */
  guide?: boolean;
}

export interface FaceOverlay {
  draw(mesh: FaceMeshSnapshot | null, opts: FaceOverlayOpts): void;
  clear(): void;
  resize(w: number, h: number): void;
  dispose(): void;
}

/** 22 個核心錨點（FaceMesh 索引） */
export const ANCHORS: readonly number[] = [10, 105, 334, 33, 133, 263, 362, 168, 6, 1, 98, 327, 50, 280, 234, 454, 61, 291, 0, 152, 172, 397];

/** 低多邊形的邊（用 FaceMesh 索引表示，載入時換成 ANCHORS 的位置） */
const EDGES_BY_MESH_IDX: ReadonlyArray<readonly [number, number]> = [
  [10, 105], [10, 334], [105, 33], [334, 263], [105, 168], [334, 168],
  [33, 133], [263, 362], [133, 168], [362, 168], [168, 6], [6, 1],
  [1, 98], [1, 327], [33, 234], [263, 454], [234, 50], [454, 280],
  [50, 98], [280, 327], [50, 61], [280, 291], [98, 61], [327, 291],
  [61, 0], [291, 0], [1, 0], [61, 152], [291, 152], [234, 172],
  [454, 397], [172, 152], [397, 152], [172, 61], [397, 291], [6, 133], [6, 362]
];
const EDGES: ReadonlyArray<readonly [number, number]> = EDGES_BY_MESH_IDX.map(([a, b]) => [ANCHORS.indexOf(a), ANCHORS.indexOf(b)] as const);

/** 眼角（用來在沒有虹膜資料時估眼睛中心）：影像左眼 33/133、影像右眼 263/362 */
const EYE_CORNERS: ReadonlyArray<readonly [number, number]> = [[33, 133], [263, 362]];

const LERP = 0.35;
const TONE_RGB: Record<OverlayTone, readonly [number, number, number]> = {
  tracking: [40, 150, 255], // 偵測中的藍色要更亮、更飽和（原 [150,235,255] 太淡）
  warn: [255, 176, 64],
  locked: [60, 230, 140]
};
const BAD_RGB: readonly [number, number, number] = [255, 92, 72];
const OK_RGB: readonly [number, number, number] = [120, 240, 200];

function rgba(c: readonly [number, number, number], a: number): string {
  return `rgba(${c[0]},${c[1]},${c[2]},${a})`;
}

export function createFaceOverlay(canvas: HTMLCanvasElement): FaceOverlay {
  const g = canvas.getContext('2d');
  let W = canvas.clientWidth || canvas.width || 300;
  let H = canvas.clientHeight || canvas.height || 300;
  let dpr = 1;
  let disposed = false;
  /** 平滑後的狀態；hasState=false 時下一幀直接貼上（不從 0 補間） */
  let hasState = false;
  const pts = new Float32Array(ANCHORS.length * 2);
  const box = { x: 0, y: 0, w: 0, h: 0 };
  const eyes = [
    { x: 0, y: 0, r: 0 },
    { x: 0, y: 0, r: 0 }
  ];

  function applySize() {
    dpr = Math.min(2, (typeof devicePixelRatio === 'number' && devicePixelRatio) || 1);
    canvas.width = Math.max(1, Math.round(W * dpr));
    canvas.height = Math.max(1, Math.round(H * dpr));
    hasState = false;
  }
  applySize();

  function lerp(a: number, b: number): number {
    return a + (b - a) * LERP;
  }

  function bracket(x: number, y: number, w: number, h: number, col: string) {
    if (!g) return;
    const L = Math.max(10, Math.min(w, h) * 0.22);
    g.strokeStyle = col;
    g.lineWidth = 2.5;
    g.lineCap = 'square';
    g.beginPath();
    g.moveTo(x, y + L); g.lineTo(x, y); g.lineTo(x + L, y);
    g.moveTo(x + w - L, y); g.lineTo(x + w, y); g.lineTo(x + w, y + L);
    g.moveTo(x + w, y + h - L); g.lineTo(x + w, y + h); g.lineTo(x + w - L, y + h);
    g.moveTo(x + L, y + h); g.lineTo(x, y + h); g.lineTo(x, y + h - L);
    g.stroke();
  }

  function ring(x: number, y: number, r: number, c: readonly [number, number, number], soft: boolean) {
    if (!g) return;
    g.strokeStyle = rgba(c, soft ? 0.7 : 0.95);
    g.lineWidth = 1.6;
    g.beginPath();
    g.arc(x, y, r, 0, Math.PI * 2);
    g.stroke();
    // 準心：四段短線
    const a = r * 0.45;
    const b = r * 1.45;
    g.beginPath();
    g.moveTo(x - b, y); g.lineTo(x - a, y);
    g.moveTo(x + a, y); g.lineTo(x + b, y);
    g.moveTo(x, y - b); g.lineTo(x, y - a);
    g.moveTo(x, y + a); g.lineTo(x, y + b);
    g.stroke();
    g.fillStyle = rgba(c, 0.9);
    g.beginPath();
    g.arc(x, y, Math.max(1.4, r * 0.14), 0, Math.PI * 2);
    g.fill();
  }

  function clearAll() {
    if (!g) return;
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, canvas.width, canvas.height);
  }

  function drawGuide(tone: OverlayTone) {
    if (!g) return;
    const t = typeof performance !== 'undefined' ? performance.now() : 0;
    const pulse = 0.35 + 0.25 * (0.5 + 0.5 * Math.sin(t / 380));
    const bw = Math.min(W, H) * 0.62;
    const bh = bw * 1.25;
    const x = (W - bw) / 2;
    const y = (H - bh) / 2;
    g.save();
    g.setLineDash([6, 6]);
    bracket(x, y, bw, bh, rgba(TONE_RGB[tone], pulse));
    g.restore();
    // 中央十字
    g.strokeStyle = rgba(TONE_RGB[tone], pulse * 0.7);
    g.lineWidth = 1;
    g.beginPath();
    g.moveTo(W / 2 - 8, H / 2); g.lineTo(W / 2 + 8, H / 2);
    g.moveTo(W / 2, H / 2 - 8); g.lineTo(W / 2, H / 2 + 8);
    g.stroke();
  }

  return {
    draw(mesh, opts) {
      if (disposed || !g) return;
      clearAll();
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      const p = mesh?.points;
      if (!mesh || !p || p.length < 468 * 3) {
        hasState = false;
        if (opts.guide) drawGuide(opts.tone);
        return;
      }
      const flip = opts.mirror;
      const tone = TONE_RGB[opts.tone];

      // ── 取目標座標並 lerp 平滑 ──
      const snap = !hasState;
      for (let i = 0; i < ANCHORS.length; i++) {
        const j = ANCHORS[i] * 3;
        const tx = (flip ? 1 - p[j] : p[j]) * W;
        const ty = p[j + 1] * H;
        pts[i * 2] = snap ? tx : lerp(pts[i * 2], tx);
        pts[i * 2 + 1] = snap ? ty : lerp(pts[i * 2 + 1], ty);
      }
      const bx = (flip ? 1 - mesh.box.x - mesh.box.w : mesh.box.x) * W;
      const by = mesh.box.y * H;
      const bw = mesh.box.w * W;
      const bh = mesh.box.h * H;
      if (snap) {
        box.x = bx; box.y = by; box.w = bw; box.h = bh;
      } else {
        box.x = lerp(box.x, bx); box.y = lerp(box.y, by); box.w = lerp(box.w, bw); box.h = lerp(box.h, bh);
      }
      // 眼睛目標：優先用虹膜，否則用眼角中點；再依螢幕 x 排序（小者為左）
      const eyeT: Array<{ x: number; y: number; r: number }> = [];
      const cornerEyes = EYE_CORNERS.map(([a, b]) => {
        const ja = a * 3, jb = b * 3;
        const ax = flip ? 1 - p[ja] : p[ja], bx2 = flip ? 1 - p[jb] : p[jb];
        return { x: ((ax + bx2) / 2) * W, y: ((p[ja + 1] + p[jb + 1]) / 2) * H, r: Math.hypot((ax - bx2) * W, (p[ja + 1] - p[jb + 1]) * H) * 0.5 };
      });
      const irises = [mesh.irisL, mesh.irisR];
      for (let k = 0; k < 2; k++) {
        const c = cornerEyes[k];
        const ir = irises.find((q) => q && Math.hypot(((flip ? 1 - q.x : q.x) * W) - c.x, q.y * H - c.y) < Math.max(8, c.r * 1.6));
        eyeT.push({ x: ir ? (flip ? 1 - ir.x : ir.x) * W : c.x, y: ir ? ir.y * H : c.y, r: Math.max(7, c.r * 0.62) });
      }
      eyeT.sort((a, b) => a.x - b.x);
      for (let k = 0; k < 2; k++) {
        const e = eyes[k];
        const t = eyeT[k];
        if (snap) { e.x = t.x; e.y = t.y; e.r = t.r; } else { e.x = lerp(e.x, t.x); e.y = lerp(e.y, t.y); e.r = lerp(e.r, t.r); }
      }
      hasState = true;

      // ── ② 低多邊形網格：半透明細線 ──
      g.lineWidth = 1;
      g.lineCap = 'round';
      g.strokeStyle = rgba(tone, 0.38);
      g.beginPath();
      for (const [a, b] of EDGES) {
        g.moveTo(pts[a * 2], pts[a * 2 + 1]);
        g.lineTo(pts[b * 2], pts[b * 2 + 1]);
      }
      g.stroke();
      // 節點微光：先畫較大低透明光暈，再畫實心小點
      g.fillStyle = rgba(tone, 0.16);
      for (let i = 0; i < ANCHORS.length; i++) {
        g.beginPath();
        g.arc(pts[i * 2], pts[i * 2 + 1], 4.5, 0, Math.PI * 2);
        g.fill();
      }
      g.fillStyle = rgba(tone, 0.95);
      for (let i = 0; i < ANCHORS.length; i++) {
        g.beginPath();
        g.arc(pts[i * 2], pts[i * 2 + 1], 1.7, 0, Math.PI * 2);
        g.fill();
      }

      // ── ① 角框：臉框外擴 10% ──
      const padX = box.w * 0.1;
      const padY = box.h * 0.1;
      bracket(box.x - padX, box.y - padY, box.w + padX * 2, box.h + padY * 2, rgba(tone, 0.95));

      // ── ③ 雙眼鎖定環 ──
      const states: EyeState[] = [opts.leftEye, opts.rightEye];
      for (let k = 0; k < 2; k++) {
        const s = states[k];
        const col = s === 'bad' ? BAD_RGB : s === 'ok' ? OK_RGB : tone;
        ring(eyes[k].x, eyes[k].y, eyes[k].r, col, s === 'unknown');
      }
    },
    clear() {
      hasState = false;
      if (!disposed) clearAll();
    },
    resize(w, h) {
      if (disposed) return;
      const nw = Math.max(1, Math.round(w));
      const nh = Math.max(1, Math.round(h));
      if (nw === W && nh === H) return;
      W = nw;
      H = nh;
      applySize();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      hasState = false;
      canvas.width = canvas.height = 0;
    }
  };
}
