import { describe, expect, it } from 'vitest';
import {
  auraBoxShadow,
  auraLayers,
  availableNameWidth,
  computeUnit,
  fitFactor,
  glowBoxShadow,
  glowLayers,
  nameSafeMargin,
  remainingSeconds,
  widthLimitByLeftObstacles
} from '../../src/ui/kiosk/layout';

describe('computeUnit (--u)', () => {
  it('四種橫版尺寸', () => {
    expect(computeUnit(915, 412)).toBeCloseTo(412 / 10, 5); // 高度端較小
    expect(computeUnit(844, 390)).toBeCloseTo(844 / 22, 5);
    expect(computeUnit(780, 360)).toBeCloseTo(780 / 22, 5);
    expect(computeUnit(667, 375)).toBeCloseTo(667 / 22, 5);
  });
  it('無效尺寸回傳 0', () => {
    expect(computeUnit(0, 400)).toBe(0);
    expect(computeUnit(400, -1)).toBe(0);
  });
});

describe('availableNameWidth', () => {
  it('以中心 x 到最近視窗邊界的 2 倍扣邊距', () => {
    // x=70.3% → 最近邊界是右邊 29.7%
    const W = 915;
    const margin = 20;
    expect(availableNameWidth(70.3, W, margin)).toBeCloseTo(2 * (0.297 * W - margin), 5);
  });
  it('中心在左半時以左邊界為準', () => {
    expect(availableNameWidth(20, 1000, 0)).toBeCloseTo(400, 5);
  });
  it('邊距過大時不為負', () => {
    expect(availableNameWidth(99, 1000, 500)).toBe(0);
  });
  it('安全邊距 = 3.5% 寬（至少 8px）', () => {
    expect(nameSafeMargin(1000)).toBeCloseTo(35, 5);
    expect(nameSafeMargin(100)).toBe(8);
  });
});

describe('fitFactor（名字等比縮小）', () => {
  it('放得下 → 不縮（1）', () => {
    expect(fitFactor(300, 400)).toBe(1);
    expect(fitFactor(400, 400)).toBe(1);
  });
  it('放不下 → 等比縮小，且結果 × 自然寬度 ≤ 可用寬度', () => {
    for (const [natural, avail] of [[600, 480], [1130, 480], [517, 479.6], [333.33, 111.1]] as const) {
      const f = fitFactor(natural, avail);
      expect(f).toBeLessThan(1);
      expect(natural * f).toBeLessThanOrEqual(avail + 1e-9);
    }
  });
  it('不低於下限', () => {
    expect(fitFactor(100000, 10)).toBeCloseTo(0.12, 5);
  });
  it('可用寬度為 0 / 自然寬度為 0 的邊界', () => {
    expect(fitFactor(0, 100)).toBe(1);
    expect(fitFactor(100, 0)).toBeCloseTo(0.12, 5);
  });

  it('spec 預設版面：3 字名不縮、長名縮到可用寬度內（在 4 種視窗）', () => {
    // 名字 x=70.3、scale=2.5、字級 = scale × u × 1.45，CJK 每字 ≈ 1em、Latin 平均 ≈ 0.6em（粗體）
    const k = 1.45;
    const sizes: Array<[number, number]> = [[915, 412], [844, 390], [780, 360], [667, 375]];
    for (const [w, hh] of sizes) {
      const F = 2.5 * computeUnit(w, hh) * k;
      const avail = availableNameWidth(70.3, w, nameSafeMargin(w));
      const three = 3 * F;
      expect(fitFactor(three, avail)).toBe(1);
      const alexander = 9 * 0.62 * F;
      const maxAlex = 20 * 0.62 * F;
      expect(alexander * fitFactor(alexander, avail)).toBeLessThanOrEqual(avail + 1e-6);
      expect(maxAlex * fitFactor(maxAlex, avail)).toBeLessThanOrEqual(avail + 1e-6);
    }
  });
});

describe('倒數進度條發光：多段漸層羽化', () => {
  it('預設參數（glow 12 / softness 65 / opacity 45）→ 4 層，由小到大、由濃到淡', () => {
    const L = glowLayers(12, 65, 45);
    expect(L).toHaveLength(4);
    for (let i = 1; i < L.length; i++) {
      expect(L[i]!.blurPx).toBeGreaterThan(L[i - 1]!.blurPx);
      expect(L[i]!.alpha).toBeLessThan(L[i - 1]!.alpha);
    }
    expect(L[0]!.alpha).toBeLessThanOrEqual(0.45);
  });
  it('低強度（opacity 10）仍是多層漸層（最外層 alpha 很低、不會一整塊實心）', () => {
    const L = glowLayers(12, 65, 10);
    expect(L).toHaveLength(4);
    expect(L[3]!.alpha).toBeLessThan(0.03);
    expect(L[3]!.alpha).toBeGreaterThan(0);
  });
  it('softness 越高擴散越大', () => {
    expect(glowLayers(12, 100, 50)[3]!.blurPx).toBeGreaterThan(glowLayers(12, 0, 50)[3]!.blurPx);
  });
  it('glow=0 或 opacity=0 → none', () => {
    expect(glowBoxShadow(0, 65, 45)).toBe('none');
    expect(glowBoxShadow(12, 65, 0)).toBe('none');
  });
  it('box-shadow 字串含 4 段且使用 --vc 變數', () => {
    const s = glowBoxShadow(12, 65, 45);
    expect(s.split('), ').length).toBe(4);
    expect(s).toContain('rgb(var(--vc) /');
  });
});

describe('edge-aura 光暈', () => {
  it('4 層 inset 陰影，blur 遞增、alpha 遞減', () => {
    const L = auraLayers(55);
    expect(L).toHaveLength(4);
    for (let i = 1; i < L.length; i++) {
      expect(L[i]!.blurU).toBeGreaterThan(L[i - 1]!.blurU);
      expect(L[i]!.alpha).toBeLessThan(L[i - 1]!.alpha);
    }
  });
  it('intensity 0 → none；intensity 越大越亮', () => {
    expect(auraBoxShadow(0)).toBe('none');
    expect(auraLayers(100)[0]!.alpha).toBeGreaterThan(auraLayers(30)[0]!.alpha);
    expect(auraBoxShadow(55)).toContain('inset');
  });
});

describe('冷卻倒數秒', () => {
  it('向上取整、最小 0', () => {
    expect(remainingSeconds(28000)).toBe(28);
    expect(remainingSeconds(27001)).toBe(28);
    expect(remainingSeconds(1)).toBe(1);
    expect(remainingSeconds(0)).toBe(0);
    expect(remainingSeconds(-5)).toBe(0);
  });
});

describe('widthLimitByLeftObstacles（名字左側障礙物）', () => {
  const box = (l: number, r: number, t: number, b: number) => ({ l, r, t, b });
  it('無障礙物 / 垂直無重疊 → Infinity', () => {
    expect(widthLimitByLeftObstacles(600, 100, 300, [], 10)).toBe(Infinity);
    expect(widthLimitByLeftObstacles(600, 100, 300, [box(0, 400, 300, 400)], 10)).toBe(Infinity);
    expect(widthLimitByLeftObstacles(600, 100, 300, [box(0, 400, 0, 100)], 10)).toBe(Infinity);
  });
  it('垂直重疊且在名字中心左側 → 名字左緣不得越過障礙物右緣＋gap（對稱展開 → 寬度 = 2×(cx − r − gap)）', () => {
    expect(widthLimitByLeftObstacles(600, 100, 300, [box(0, 400, 250, 350)], 10)).toBe(2 * (600 - 400 - 10));
  });
  it('多個障礙物取最右者', () => {
    expect(widthLimitByLeftObstacles(600, 100, 300, [box(0, 300, 150, 200), box(0, 420, 250, 350)], 20)).toBe(2 * (600 - 420 - 20));
  });
  it('橫跨名字中心的元件忽略（版面本身重疊）；空間不足時回傳 0 而不是負數', () => {
    expect(widthLimitByLeftObstacles(600, 100, 300, [box(500, 700, 150, 200)], 10)).toBe(Infinity);
    expect(widthLimitByLeftObstacles(600, 100, 300, [box(0, 595, 150, 200)], 10)).toBe(0);
  });
  it('spec 預設版面：左欄元件不會限制 3 字名（在 915×412）', () => {
    // 名字 cx=643、F=149（高 ≈167）；徽章右緣 ≈332、時間右緣 ≈358、日期右緣 ≈325
    const limit = widthLimitByLeftObstacles(643, 125, 292, [box(62, 332, 53, 143), box(38, 358, 245, 340), box(105, 325, 338, 365)], 18);
    expect(limit).toBeGreaterThan(3 * 149);
  });
});
