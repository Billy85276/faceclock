import { describe, expect, it } from 'vitest';
import { eyeRegion, luminanceStd, measureEyeContrast, DEFAULT_EYE_MIN_CONTRAST, type PixelData } from '../../src/recognition/eye-visibility';
import { EYE_IMG_LEFT } from '../../src/recognition/metrics';

const F = { width: 640, height: 480 };
type P = [number, number, number];

function mesh(): P[] {
  const m: P[] = Array.from({ length: 478 }, () => [0.5, 0.5, 0] as P);
  const px = (i: number, x: number, y: number) => (m[i] = [x / F.width, y / F.height, 0]);
  // 影像左眼：眼角 33(100,200) 133(140,200)；上 160(110,194) 158(130,194)；下 153(130,206) 144(110,206)
  px(33, 100, 200);
  px(133, 140, 200);
  px(160, 110, 194);
  px(158, 130, 194);
  px(153, 130, 206);
  px(144, 110, 206);
  // 影像右眼
  px(362, 200, 200);
  px(263, 240, 200);
  px(385, 210, 194);
  px(387, 230, 194);
  px(373, 230, 206);
  px(380, 210, 206);
  return m;
}

function solid(w: number, h: number, v: number): PixelData {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) data.set([v, v, v, 255], i * 4);
  return { data, width: w, height: h };
}
/** 左半黑右半白（像鞏膜/虹膜的強對比） */
function split(w: number, h: number): PixelData {
  const d = solid(w, h, 0);
  const data = d.data as Uint8ClampedArray;
  for (let y = 0; y < h; y++) for (let x = Math.floor(w / 2); x < w; x++) data.set([255, 255, 255, 255], (y * w + x) * 4);
  return d;
}

describe('luminanceStd', () => {
  it('均勻色塊（被遮住）≈ 0，不論亮暗', () => {
    expect(luminanceStd(solid(10, 5, 0))).toBeCloseTo(0, 6);
    expect(luminanceStd(solid(10, 5, 200))).toBeCloseTo(0, 6);
  });
  it('黑白各半 ≈ 127.5', () => {
    expect(luminanceStd(split(10, 4))).toBeCloseTo(127.5, 1);
  });
  it('空影像 → 0', () => {
    expect(luminanceStd({ data: [], width: 0, height: 0 })).toBe(0);
  });
});

describe('eyeRegion', () => {
  it('涵蓋眼角與眼瞼並稍微放大、夾在畫面內', () => {
    const r = eyeRegion(mesh(), EYE_IMG_LEFT, F)!;
    expect(r.x).toBeLessThanOrEqual(100);
    expect(r.x + r.w).toBeGreaterThanOrEqual(140);
    expect(r.y).toBeLessThanOrEqual(194);
    expect(r.y + r.h).toBeGreaterThanOrEqual(206);
    expect(r.x).toBeGreaterThanOrEqual(0);
    expect(r.y + r.h).toBeLessThanOrEqual(F.height);
  });
  it('貼邊時不超出畫面；太小（< 4x3）回 null', () => {
    const m = mesh();
    m[33] = [0, 200 / 480, 0];
    expect(eyeRegion(m, EYE_IMG_LEFT, F)!.x).toBe(0);
    const tiny = mesh();
    for (const i of [33, 133, 160, 158, 153, 144]) tiny[i] = [0.5, 0.5, 0];
    expect(eyeRegion(tiny, EYE_IMG_LEFT, F)).toBeNull();
  });
  it('缺少點 → null', () => {
    expect(eyeRegion([], EYE_IMG_LEFT, F)).toBeNull();
  });
});

describe('measureEyeContrast（取較小的那隻眼睛）', () => {
  const ctxOf = (fn: (x: number, y: number, w: number, h: number) => PixelData) => ({ getImageData: fn }) as unknown as CanvasRenderingContext2D;
  it('兩眼都有對比 → 回傳較小者', () => {
    let call = 0;
    const ctx = ctxOf((x, y, w, h) => (call++ === 0 ? split(w, h) : (() => { const d = solid(w, h, 90); (d.data as Uint8ClampedArray)[0] = 0; return d; })()));
    const v = measureEyeContrast(ctx, mesh(), F)!;
    expect(v).toBeLessThan(30); // 第二隻幾乎均勻 → 低
  });
  it('一隻眼睛被遮（均勻黑）→ 很低，低於預設門檻', () => {
    let call = 0;
    const ctx = ctxOf((x, y, w, h) => (call++ === 0 ? split(w, h) : solid(w, h, 3)));
    expect(measureEyeContrast(ctx, mesh(), F)!).toBeLessThan(DEFAULT_EYE_MIN_CONTRAST);
  });
  it('正常睜眼 → 高於預設門檻', () => {
    const ctx = ctxOf((x, y, w, h) => split(w, h));
    expect(measureEyeContrast(ctx, mesh(), F)!).toBeGreaterThan(DEFAULT_EYE_MIN_CONTRAST * 3);
  });
  it('取不到像素（例外）→ undefined（不因此擋人）', () => {
    const ctx = ctxOf(() => {
      throw new Error('tainted');
    });
    expect(measureEyeContrast(ctx, mesh(), F)).toBeUndefined();
  });
  it('眼睛區域算不出來 → undefined', () => {
    expect(measureEyeContrast(ctxOf(() => solid(4, 4, 0)), [], F)).toBeUndefined();
  });
});
