import { describe, expect, it } from 'vitest';
import { analyzeLight, LIGHT_ADVICE, LIGHT_LABEL } from '../../src/ui/admin/tabs/panels/light';

const W = 32;
const H = 24;

/** 產生 32×24 的 RGBA；fn 回傳每個像素的灰階亮度 */
function frame(fn: (x: number, y: number) => number): Uint8ClampedArray {
  const d = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const v = fn(x, y);
      const i = (y * W + x) * 4;
      d[i] = d[i + 1] = d[i + 2] = v;
      d[i + 3] = 255;
    }
  }
  return d;
}
const inCenter = (x: number, y: number) => x >= 8 && x < 24 && y >= 6 && y < 18;

describe('analyzeLight（光線檢測）', () => {
  it('均勻中等亮度 → 正常', () => {
    const r = analyzeLight(frame(() => 128), W, H);
    expect(r.state).toBe('ok');
    expect(r.mean).toBeCloseTo(128, 0);
    expect(r.face).toBeNull();
  });

  it('整體很暗 → 偏暗', () => {
    expect(analyzeLight(frame(() => 20), W, H).state).toBe('dark');
  });

  it('整體很亮 → 過亮', () => {
    expect(analyzeLight(frame(() => 245), W, H).state).toBe('bright');
  });

  it('中心暗、四周亮（窗戶在背後）→ 疑似逆光', () => {
    const r = analyzeLight(frame((x, y) => (inCenter(x, y) ? 45 : 235)), W, H);
    expect(r.state).toBe('backlit');
    expect(r.edge).toBeGreaterThan(r.center + 100);
    expect(r.contrast).toBeGreaterThan(40);
  });

  it('有臉框時以臉部區域為準：臉暗背景亮 → 逆光', () => {
    const face = { x: 0.35, y: 0.25, w: 0.3, h: 0.5 };
    const r = analyzeLight(
      frame((x, y) => (x >= 11 && x < 21 && y >= 6 && y < 18 ? 40 : 240)),
      W,
      H,
      face
    );
    expect(r.face).not.toBeNull();
    expect(r.face!).toBeLessThan(80);
    expect(r.state).toBe('backlit');
  });

  it('臉框內側取樣：框角落的亮背景不會把臉的亮度拉高', () => {
    const face = { x: 0.3, y: 0.2, w: 0.4, h: 0.6 };
    // 臉框內只有中央 60% 是暗臉，其餘是亮背景
    const r = analyzeLight(
      // 臉框約為 x 9.6–22.4、y 4.8–19.2（像素）；暗臉只佔中間 x 11–20、y 6–17
      frame((x, y) => (x >= 11 && x < 21 && y >= 6 && y < 18 ? 40 : 235)),
      W,
      H,
      face
    );
    expect(r.face!).toBeLessThan(60);
  });

  it('正常光線的臉（臉與背景亮度接近）→ 正常，不誤判逆光', () => {
    const face = { x: 0.35, y: 0.25, w: 0.3, h: 0.5 };
    const r = analyzeLight(frame((x, y) => (inCenter(x, y) ? 150 : 125)), W, H, face);
    expect(r.state).toBe('ok');
  });

  it('臉框超出畫面邊界也不會丟例外', () => {
    const r = analyzeLight(frame(() => 120), W, H, { x: 0.9, y: 0.9, w: 0.5, h: 0.5 });
    expect(r.state).toBe('ok');
    const r2 = analyzeLight(frame(() => 120), W, H, { x: -0.2, y: -0.2, w: 0.3, h: 0.3 });
    expect(Number.isFinite(r2.mean)).toBe(true);
  });

  it('每個狀態都有標籤與白話建議', () => {
    for (const s of ['dark', 'ok', 'bright', 'backlit'] as const) {
      expect(LIGHT_LABEL[s].length).toBeGreaterThan(0);
      expect(LIGHT_ADVICE[s].length).toBeGreaterThan(5);
    }
    expect(LIGHT_LABEL.dark).toBe('偏暗');
    expect(LIGHT_LABEL.backlit).toBe('疑似逆光');
  });
});
