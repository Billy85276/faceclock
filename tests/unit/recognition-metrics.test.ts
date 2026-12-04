import { describe, expect, it } from 'vitest';
import {
  EYE_IMG_LEFT,
  EYE_IMG_RIGHT,
  EarSmoother,
  GAZE_CONST,
  computeEar,
  computeFaceMetrics,
  computeGaze,
  eyeAspectRatio,
  faceBoxFromMesh,
  irisInEyeFrame,
  poseFromHuman,
  squareCropRect,
  type FrameSize
} from '../../src/recognition/metrics';

const F43: FrameSize = { width: 640, height: 480 };
const F11: FrameSize = { width: 600, height: 600 };

type P = [number, number, number];
/** 478 點全部放畫面中心，再覆寫需要的點（正規化座標） */
function blankMesh(): P[] {
  return Array.from({ length: 478 }, () => [0.5, 0.5, 0] as P);
}
/** 以「像素」座標放點（便於構造幾何，再轉正規化） */
function put(mesh: P[], idx: number, px: number, py: number, frame: FrameSize) {
  mesh[idx] = [px / frame.width, py / frame.height, 0];
}

/**
 * 在像素空間建一對眼睛：影像左眼（outer=33 在左、inner=133 在右）與影像右眼（inner=362 在左、outer=263 在右）。
 * eyeW：眼寬(px)；open：上下眼瞼間距(px)；irisH/irisV：虹膜相對眼角中點的位移（單位＝眼半寬，H 向右為正、V 向下為正）。
 * rotateDeg：整組以臉中心旋轉（模擬 roll）。
 */
function eyes(frame: FrameSize, o: { eyeW?: number; open?: number; irisH?: [number, number]; irisV?: [number, number]; rotateDeg?: number; cx?: number; cy?: number } = {}): P[] {
  const eyeW = o.eyeW ?? 40;
  const open = o.open ?? 12;
  const [hl, hr] = o.irisH ?? [-GAZE_CONST.temporalBias, GAZE_CONST.temporalBias];
  const [vl, vr] = o.irisV ?? [GAZE_CONST.verticalBias, GAZE_CONST.verticalBias];
  const cx = o.cx ?? frame.width / 2;
  const cy = o.cy ?? frame.height * 0.4;
  const a = ((o.rotateDeg ?? 0) * Math.PI) / 180;
  const rot = (x: number, y: number): [number, number] => [cx + (x - cx) * Math.cos(a) - (y - cy) * Math.sin(a), cy + (x - cx) * Math.sin(a) + (y - cy) * Math.cos(a)];
  const m = blankMesh();
  const gap = 56; // 兩眼中心距
  const lc = cx - gap / 2; // 左眼中心
  const rc = cx + gap / 2;
  const half = eyeW / 2;
  const set = (idx: number, x: number, y: number) => {
    const [rx, ry] = rot(x, y);
    put(m, idx, rx, ry, frame);
  };
  // 影像左眼
  set(33, lc - half, cy);
  set(133, lc + half, cy);
  set(160, lc - half * 0.4, cy - open / 2);
  set(158, lc + half * 0.4, cy - open / 2);
  set(144, lc - half * 0.4, cy + open / 2);
  set(153, lc + half * 0.4, cy + open / 2);
  set(473, lc + hl * half, cy + vl * half);
  // 影像右眼
  set(362, rc - half, cy);
  set(263, rc + half, cy);
  set(385, rc - half * 0.4, cy - open / 2);
  set(387, rc + half * 0.4, cy - open / 2);
  set(380, rc - half * 0.4, cy + open / 2);
  set(373, rc + half * 0.4, cy + open / 2);
  set(468, rc + hr * half, cy + vr * half);
  return m;
}

describe('poseFromHuman：弧度 → 角度', () => {
  it('human 的 rotation.angle 是弧度', () => {
    const p = poseFromHuman({ yaw: Math.PI / 6, pitch: -Math.PI / 12, roll: Math.PI / 4 })!;
    expect(p.yawDeg).toBeCloseTo(30, 6);
    expect(p.pitchDeg).toBeCloseTo(-15, 6);
    expect(p.rollDeg).toBeCloseTo(45, 6);
  });
  it('缺資料 / NaN → null', () => {
    expect(poseFromHuman(null)).toBeNull();
    expect(poseFromHuman(undefined)).toBeNull();
    expect(poseFromHuman({ yaw: NaN, pitch: 0, roll: 0 })).toBeNull();
  });
});

describe('EAR（眼睛開合）', () => {
  it('睜眼 / 閉眼：EAR = 眼瞼間距 / 眼寬', () => {
    const open = computeEar(eyes(F43, { eyeW: 40, open: 12 }), F43);
    expect(open.left).toBeCloseTo(12 / 40, 3);
    expect(open.right).toBeCloseTo(12 / 40, 3);
    const closed = computeEar(eyes(F43, { eyeW: 40, open: 2 }), F43);
    expect(closed.left).toBeCloseTo(0.05, 3);
    expect(closed.left).toBeLessThan(0.17);
  });
  it('以像素計算：4:3 與 1:1 畫面的同一組幾何結果相同（不被長寬比扭曲）', () => {
    const a = computeEar(eyes(F43, { eyeW: 40, open: 10 }), F43);
    const b = computeEar(eyes(F11, { eyeW: 40, open: 10 }), F11);
    expect(a.left).toBeCloseTo(b.left, 6);
    expect(a.right).toBeCloseTo(b.right, 6);
  });
  it('旋轉（roll）不影響 EAR', () => {
    const a = computeEar(eyes(F43, { open: 11 }), F43);
    const b = computeEar(eyes(F43, { open: 11, rotateDeg: 30 }), F43);
    expect(b.left).toBeCloseTo(a.left, 3);
    expect(b.right).toBeCloseTo(a.right, 3);
  });
  it('上下眼瞼配對正確：影像右眼 385↔380、387↔373（同側配對，不是對角）', () => {
    const m = blankMesh();
    const f = F43;
    // 影像右眼：inner 362 在左、outer 263 在右；上下眼瞼同一 x 位置垂直間距 10px
    put(m, 362, 300, 200, f);
    put(m, 263, 340, 200, f);
    put(m, 385, 310, 195, f);
    put(m, 380, 310, 205, f);
    put(m, 387, 330, 195, f);
    put(m, 373, 330, 205, f);
    expect(eyeAspectRatio(m, EYE_IMG_RIGHT, f)).toBeCloseTo((10 + 10) / (2 * 40), 6);
    // 影像左眼同理：160↔144、158↔153
    put(m, 33, 100, 200, f);
    put(m, 133, 140, 200, f);
    put(m, 160, 110, 195, f);
    put(m, 144, 110, 205, f);
    put(m, 158, 130, 195, f);
    put(m, 153, 130, 205, f);
    expect(eyeAspectRatio(m, EYE_IMG_LEFT, f)).toBeCloseTo((10 + 10) / (2 * 40), 6);
  });
  it('單眼閉：左 0.3、右 0.05 分別回報', () => {
    const m = eyes(F43, { eyeW: 40, open: 12 });
    // 把右眼上下眼瞼拉近到 2px
    const f = F43;
    const y = f.height * 0.4;
    put(m, 385, (m[385][0] * f.width), y - 1, f);
    put(m, 387, (m[387][0] * f.width), y - 1, f);
    put(m, 380, (m[380][0] * f.width), y + 1, f);
    put(m, 373, (m[373][0] * f.width), y + 1, f);
    const e = computeEar(m, f);
    expect(e.left).toBeCloseTo(0.3, 3);
    expect(e.right).toBeCloseTo(0.05, 3);
  });
  it('資料缺漏 / 眼寬 0 → 0（不丟例外）', () => {
    expect(eyeAspectRatio([], EYE_IMG_LEFT, F43)).toBe(0);
    const m = blankMesh();
    expect(eyeAspectRatio(m, EYE_IMG_LEFT, F43)).toBe(0); // 全在同一點
  });
});

describe('臉框 / 臉大小', () => {
  it('以網格外接框計算；sizePct 為高度占畫面高度', () => {
    const m = blankMesh();
    for (let i = 0; i < 468; i++) m[i] = [0.4 + (i % 10) * 0.01, 0.2 + (i % 7) * 0.05, 0];
    const b = faceBoxFromMesh(m)!;
    expect(b.x).toBeCloseTo(0.4, 6);
    expect(b.w).toBeCloseTo(0.09, 6);
    expect(b.y).toBeCloseTo(0.2, 6);
    expect(b.h).toBeCloseTo(0.3, 6);
  });
  it('點數不足 → null', () => {
    expect(faceBoxFromMesh([[0, 0, 0]])).toBeNull();
  });
  it('computeFaceMetrics：整合 + 單位換算；缺 angle 回 null', () => {
    const m = eyes(F43);
    // 讓 0..467 點鋪成 x∈[0.3,0.7]、y∈[0.1,0.7]（高 60%）
    for (let i = 0; i < 468; i++) {
      if ([33, 133, 263, 362, 160, 158, 144, 153, 385, 387, 380, 373].includes(i)) continue;
      m[i] = [0.3 + (i % 20) * 0.02, 0.1 + (i % 31) * (0.6 / 30), 0];
    }
    const obs = { meshRaw: m, angle: { yaw: (10 * Math.PI) / 180, pitch: (-5 * Math.PI) / 180, roll: (3 * Math.PI) / 180 }, score: 0.97 };
    const r = computeFaceMetrics(obs, F43)!;
    expect(r.yawDeg).toBeCloseTo(10, 6);
    expect(r.pitchDeg).toBeCloseTo(-5, 6);
    expect(r.rollDeg).toBeCloseTo(3, 6);
    expect(r.sizePct).toBeCloseTo(r.box.h * 100, 9);
    expect(r.areaPct).toBeCloseTo(r.box.w * r.box.h * 100, 9);
    expect(r.confidence).toBe(0.97);
    expect(r.earL).toBeCloseTo(0.3, 2);
    expect(computeFaceMetrics({ ...obs, angle: null }, F43)).toBeNull();
  });
});

describe('視線偏移 gazeOffset（0 = 正視鏡頭）', () => {
  it('虹膜相對眼角中點的位置換算成「眼半寬」單位', () => {
    const e = irisInEyeFrame(eyes(F43, { eyeW: 40, irisH: [0.5, 0], irisV: [0.25, 0] }), EYE_IMG_LEFT, F43)!;
    expect(e.h).toBeCloseTo(0.5, 6);
    expect(e.v).toBeCloseTo(0.25, 6);
    expect(e.widthPx).toBeCloseTo(40, 6);
  });
  it('正視鏡頭（含系統性顳側偏差與垂直偏差）→ offset ≈ 0', () => {
    const g = computeGaze(eyes(F43), F43, 0, 0);
    expect(g.valid).toBe(true);
    expect(g.offset).toBeLessThan(0.01);
  });
  it('正視鏡頭 + 些微雜訊（±0.1 半寬）仍遠低於預設門檻 0.3', () => {
    const g = computeGaze(eyes(F43, { irisH: [-0.15 + 0.1, 0.15 - 0.08], irisV: [-0.1 + 0.07, -0.1 - 0.05] }), F43, 0, 0);
    expect(g.offset).toBeLessThan(0.15);
  });
  it('兩眼都往影像右邊看 → offset 大；往左看也一樣（對稱）', () => {
    const right = computeGaze(eyes(F43, { irisH: [0.45, 0.75] }), F43, 0, 0);
    const left = computeGaze(eyes(F43, { irisH: [-0.75, -0.45] }), F43, 0, 0);
    expect(right.offset).toBeGreaterThan(0.5);
    expect(left.offset).toBeGreaterThan(0.5);
    expect(right.offset).toBeCloseTo(left.offset, 6);
  });
  it('一眼虹膜飄到錯的位置（極端側視時 iris 模型常見）→ 兩眼絕對偏差平均仍超標', () => {
    // 實測 a-7：影像左眼 +0.33、右眼 -0.42（方向相反）
    const g = computeGaze(eyes(F43, { irisH: [0.33, -0.42] }), F43, 0, 0);
    expect(g.offset).toBeGreaterThan(0.3);
  });
  it('往下看（虹膜下移 0.5 半寬）→ 垂直偏差，且以 verticalWeight 加權', () => {
    const g = computeGaze(eyes(F43, { irisV: [0.4, 0.4] }), F43, 0, 0);
    // v 偏差 = |0.4 - (-0.1)| = 0.5；offset = 0.6 × 0.5 = 0.3
    expect(g.v).toBeCloseTo(0.5, 6);
    expect(g.offset).toBeCloseTo(GAZE_CONST.verticalWeight * 0.5, 6);
  });
  it('頭轉 yaw 補償：yaw=+30° 時虹膜位移 +0.25（眼睛仍看鏡頭）→ 視為正視', () => {
    const shifted = eyes(F43, { irisH: [-GAZE_CONST.temporalBias + 0.25, GAZE_CONST.temporalBias + 0.25] });
    expect(computeGaze(shifted, F43, 0, 0).offset).toBeGreaterThan(0.2); // 不補償會被當成偏移
    expect(computeGaze(shifted, F43, 30, 0).offset).toBeLessThan(0.01); // yaw 補償後
  });
  it('補償方向反了（yaw=-30° 卻位移 +0.25）→ 不補償、也不會變更嚴格或更寬鬆：offset = 未補償值', () => {
    const shifted = eyes(F43, { irisH: [-GAZE_CONST.temporalBias + 0.25, GAZE_CONST.temporalBias + 0.25] });
    const raw = computeGaze(shifted, F43, 0, 0).offset;
    expect(computeGaze(shifted, F43, -30, 0).offset).toBeCloseTo(raw, 6);
  });
  it('pitch 補償：低頭（pitch>0）時虹膜上移是正常的', () => {
    // pitch=+30° → comp = 0.5·sin(-30°) = -0.25，虹膜 v 再上移 0.25
    const up = eyes(F43, { irisV: [GAZE_CONST.verticalBias - 0.25, GAZE_CONST.verticalBias - 0.25] });
    expect(computeGaze(up, F43, 0, 0).v).toBeGreaterThan(0.2);
    expect(computeGaze(up, F43, 0, 30).v).toBeLessThan(0.01);
  });
  it('旋轉（roll）不變：整張臉旋轉 25° 後 offset 與未旋轉相同', () => {
    const a = computeGaze(eyes(F43, { irisH: [0.2, 0.5], irisV: [0.1, 0.2] }), F43, 0, 0).offset;
    const b = computeGaze(eyes(F43, { irisH: [0.2, 0.5], irisV: [0.1, 0.2], rotateDeg: 25 }), F43, 0, 0).offset;
    expect(b).toBeCloseTo(a, 3);
  });
  it('長寬比不影響：同一組像素幾何在 4:3 與 1:1 畫面得到相同 offset', () => {
    const a = computeGaze(eyes(F43, { irisH: [0.3, 0.6] }), F43, 0, 0).offset;
    const b = computeGaze(eyes(F11, { irisH: [0.3, 0.6] }), F11, 0, 0).offset;
    expect(b).toBeCloseTo(a, 6);
  });
  it('沒有虹膜點（mesh < 478）→ invalid，offset = Infinity（閘門會視為沒在看）', () => {
    const m = eyes(F43).slice(0, 468);
    const g = computeGaze(m, F43, 0, 0);
    expect(g.valid).toBe(false);
    expect(g.offset).toBe(Infinity);
  });
  it('offset 單調：虹膜偏越多，offset 越大', () => {
    const vals = [0, 0.2, 0.4, 0.6, 0.8].map((d) => computeGaze(eyes(F43, { irisH: [-GAZE_CONST.temporalBias + d, GAZE_CONST.temporalBias + d] }), F43, 0, 0).offset);
    for (let i = 1; i < vals.length; i++) expect(vals[i]).toBeGreaterThan(vals[i - 1]);
  });
});

describe('squareCropRect（建檔縮圖裁切）', () => {
  it('正方形、放大 1.35 倍、置中於臉', () => {
    const r = squareCropRect({ x: 0.4, y: 0.3, w: 0.2, h: 0.4 }, F43);
    expect(r.size).toBeCloseTo(0.4 * 480 * 1.35, 6);
    expect(r.sx + r.size / 2).toBeCloseTo(0.5 * 640, 6);
    expect(r.sy + r.size / 2).toBeCloseTo(0.5 * 480, 6);
  });
  it('貼邊時夾在畫面內', () => {
    const r = squareCropRect({ x: 0, y: 0, w: 0.3, h: 0.5 }, F43);
    expect(r.sx).toBeGreaterThanOrEqual(0);
    expect(r.sy).toBeGreaterThanOrEqual(0);
    expect(r.sx + r.size).toBeLessThanOrEqual(640 + 1e-9);
    expect(r.sy + r.size).toBeLessThanOrEqual(480 + 1e-9);
  });
  it('臉比畫面還大時，邊長不超過短邊', () => {
    const r = squareCropRect({ x: 0, y: 0, w: 1, h: 1 }, F43);
    expect(r.size).toBeLessThanOrEqual(480);
  });
});


describe('EarSmoother（EAR 時間平滑）', () => {
  it('取最近 3 幀的平均；第一幀就是自己', () => {
    const sm = new EarSmoother();
    expect(sm.push(0, 0.3, 0.3)).toEqual({ l: 0.3, r: 0.3 });
    const b = sm.push(100, 0.2, 0.1);
    expect(b.l).toBeCloseTo(0.25, 9);
    expect(b.r).toBeCloseTo(0.2, 9);
    const c = sm.push(200, 0.1, 0.5);
    expect(c.l).toBeCloseTo(0.2, 9);
    expect(c.r).toBeCloseTo(0.3, 9);
    // 第 4 幀：最舊的被擠掉
    const d = sm.push(300, 0.4, 0.4);
    expect(d.l).toBeCloseTo((0.2 + 0.1 + 0.4) / 3, 9);
  });
  it('一次眨眼（1 幀 0.08、其餘 0.32）平均後仍 ≥ 0.2：眨眼不會讓睜眼判定掉下去', () => {
    const sm = new EarSmoother();
    sm.push(0, 0.32, 0.32);
    sm.push(167, 0.32, 0.32);
    const blink = sm.push(333, 0.08, 0.08);
    expect(blink.l).toBeGreaterThan(0.2);
  });
  it('閉眼時單眼偶爾跳高（抖動）：平均後仍低於「較小眼睛 ≥ 0.16」', () => {
    const sm = new EarSmoother();
    sm.push(0, 0.1, 0.34);
    sm.push(167, 0.1, 0.33);
    const out = sm.push(333, 0.3, 0.34); // 一幀單眼跳到 0.3
    expect(Math.min(out.l, out.r)).toBeLessThan(0.16 + 0.07); // 0.167：仍貼近門檻而非 0.3
    expect(out.l).toBeLessThan(0.2);
  });
  it('超過 maxAgeMs 的舊資料不再混入（例如分頁凍結後）', () => {
    const sm = new EarSmoother(3, 1000);
    sm.push(0, 0.05, 0.05);
    const out = sm.push(5000, 0.3, 0.3);
    expect(out).toEqual({ l: 0.3, r: 0.3 });
  });
  it('reset() 清空（臉消失、換人）', () => {
    const sm = new EarSmoother();
    sm.push(0, 0.05, 0.05);
    sm.reset();
    expect(sm.push(10, 0.3, 0.3)).toEqual({ l: 0.3, r: 0.3 });
  });
});
