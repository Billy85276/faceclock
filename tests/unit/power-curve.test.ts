import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS } from '../../src/config/defaults';
import {
  CURVES,
  DEFAULT_CURVE,
  DEFAULT_CUSTOM_BEZIER,
  SLEEP_SEC_GAP_EM,
  bezierCss,
  clampBezier,
  resolveCurve,
  resolveCurveId,
  sleepClockWidthRatio
} from '../../src/power/transitions';

/** cubic-bezier(a, b, c, d) 的格式：四個（可為負、可為小數）數字，以「, 」分隔 */
const CSS_RE = /^cubic-bezier\((-?\d+(?:\.\d+)?), (-?\d+(?:\.\d+)?), (-?\d+(?:\.\d+)?), (-?\d+(?:\.\d+)?)\)$/;
const nums = (css: string): number[] => (CSS_RE.exec(css) as RegExpExecArray).slice(1).map(Number);

const NO_CUSTOM = { curveX1: 0.4, curveY1: 0, curveX2: 0.2, curveY2: 1 };

describe('CURVES 元資料表', () => {
  it('六組曲線、id 不重複、預設 soft、皆有中文名稱與說明', () => {
    const ids = CURVES.map((c) => c.id);
    expect(ids).toEqual(['soft', 'ease', 'out', 'spring', 'linear', 'custom']);
    expect(new Set(ids).size).toBe(ids.length);
    expect(DEFAULT_CURVE).toBe('soft');
    expect(CURVES[0]!.id).toBe(DEFAULT_CURVE);
    for (const c of CURVES) {
      expect(/[一-鿿]/.test(c.name)).toBe(true);
      expect(c.desc.length).toBeGreaterThan(4);
    }
  });

  it('所有預設曲線的控制點都合法（x 在 0–1、y 在 −1–2）', () => {
    for (const c of CURVES) {
      for (const b of [c.in, c.out]) {
        expect(b[0]).toBeGreaterThanOrEqual(0);
        expect(b[0]).toBeLessThanOrEqual(1);
        expect(b[2]).toBeGreaterThanOrEqual(0);
        expect(b[2]).toBeLessThanOrEqual(1);
        expect(b[1]).toBeGreaterThanOrEqual(-1);
        expect(b[1]).toBeLessThanOrEqual(2);
        expect(b[3]).toBeGreaterThanOrEqual(-1);
        expect(b[3]).toBeLessThanOrEqual(2);
      }
    }
  });

  it('預設設定與曲線表一致（custom 的預設控制點 = DEFAULT_CUSTOM_BEZIER）', () => {
    const p = DEFAULT_SETTINGS.power;
    expect(p.transitionCurve).toBe(DEFAULT_CURVE);
    expect([p.curveX1, p.curveY1, p.curveX2, p.curveY2]).toEqual([...DEFAULT_CUSTOM_BEZIER]);
    expect(CURVES.find((c) => c.id === 'custom')!.in).toEqual([...DEFAULT_CUSTOM_BEZIER]);
  });
});

describe('resolveCurveId', () => {
  it('認得的 id 原樣回傳；未知 / 非字串 → soft', () => {
    for (const c of CURVES) expect(resolveCurveId(c.id)).toBe(c.id);
    expect(resolveCurveId('bounce')).toBe('soft');
    expect(resolveCurveId('')).toBe('soft');
    expect(resolveCurveId(undefined)).toBe('soft');
    expect(resolveCurveId(null)).toBe('soft');
    expect(resolveCurveId(3)).toBe('soft');
  });
});

describe('bezierCss / clampBezier', () => {
  it('bezierCss：四個數字、最多三位小數', () => {
    expect(bezierCss([0.4, 0, 0.2, 1])).toBe('cubic-bezier(0.4, 0, 0.2, 1)');
    expect(bezierCss([0.12345, -0.5, 0.6789, 1.4999])).toBe('cubic-bezier(0.123, -0.5, 0.679, 1.5)');
  });

  it('clampBezier：x 夾 0–1、y 夾 −1–2', () => {
    expect(clampBezier([5, 9, -3, -9])).toEqual([1, 2, 0, -1]);
    expect(clampBezier([-0.2, -1.5, 1.2, 2.5])).toEqual([0, -1, 1, 2]);
    expect(clampBezier([0.3, 0.5, 0.7, 1.5])).toEqual([0.3, 0.5, 0.7, 1.5]);
  });

  it('clampBezier：NaN / Infinity / 非數字字串 / undefined → 該位置回退預設（0.4, 0, 0.2, 1）', () => {
    expect(clampBezier([NaN, NaN, NaN, NaN])).toEqual([0.4, 0, 0.2, 1]);
    expect(clampBezier([undefined, 'abc', Infinity, -Infinity])).toEqual([0.4, 0, 0.2, 1]);
    expect(clampBezier([0.9, NaN, 0.5, undefined])).toEqual([0.9, 0, 0.5, 1]);
    expect(clampBezier([])).toEqual([0.4, 0, 0.2, 1]);
  });

  it('clampBezier 接受可解析的數字字串', () => {
    expect(clampBezier(['0.25', '0.1', '0.25', '1'])).toEqual([0.25, 0.1, 0.25, 1]);
  });
});

describe('resolveCurve', () => {
  it('每個預設曲線：回傳格式正確的 CSS 字串，且數值與曲線表一致', () => {
    for (const c of CURVES) {
      if (c.id === 'custom') continue;
      const r = resolveCurve({ transitionCurve: c.id, ...NO_CUSTOM });
      expect(r.id).toBe(c.id);
      expect(r.inCss).toMatch(CSS_RE);
      expect(r.outCss).toMatch(CSS_RE);
      expect(nums(r.inCss)).toEqual([...c.in]);
      expect(nums(r.outCss)).toEqual([...c.out]);
      expect(r.bezierIn).toEqual(c.in);
      expect(r.bezierOut).toEqual(c.out);
    }
  });

  it('已知字串：soft 進入 / 離開、ease、linear', () => {
    expect(resolveCurve({ transitionCurve: 'soft', ...NO_CUSTOM })).toMatchObject({
      inCss: 'cubic-bezier(0.45, 0, 0.2, 1)',
      outCss: 'cubic-bezier(0.16, 0.84, 0.3, 1)'
    });
    expect(resolveCurve({ transitionCurve: 'ease', ...NO_CUSTOM })).toMatchObject({
      inCss: 'cubic-bezier(0.65, 0, 0.35, 1)',
      outCss: 'cubic-bezier(0.65, 0, 0.35, 1)'
    });
    expect(resolveCurve({ transitionCurve: 'linear', ...NO_CUSTOM }).inCss).toBe('cubic-bezier(0, 0, 1, 1)');
  });

  it('spring：y 允許超出 0–1（回彈 / 衝過頭）', () => {
    const r = resolveCurve({ transitionCurve: 'spring', ...NO_CUSTOM });
    expect(nums(r.inCss)[3]).toBeLessThan(0);
    expect(nums(r.outCss)[1]).toBeGreaterThan(1);
  });

  it('custom：使用 4 個控制點，進入與離開共用', () => {
    const r = resolveCurve({ transitionCurve: 'custom', curveX1: 0.1, curveY1: 0.2, curveX2: 0.3, curveY2: 0.9 });
    expect(r.id).toBe('custom');
    expect(r.inCss).toBe('cubic-bezier(0.1, 0.2, 0.3, 0.9)');
    expect(r.outCss).toBe(r.inCss);
    expect(r.bezierIn).toEqual([0.1, 0.2, 0.3, 0.9]);
  });

  it('custom 夾範圍：x 夾 0–1、y 夾 −1–2', () => {
    const r = resolveCurve({ transitionCurve: 'custom', curveX1: 3, curveY1: -7, curveX2: -2, curveY2: 8 });
    expect(r.inCss).toBe('cubic-bezier(1, -1, 0, 2)');
    expect(r.outCss).toBe('cubic-bezier(1, -1, 0, 2)');
    // y 在邊界內（如 −0.8 / 1.9）則保留，不誤夾
    expect(resolveCurve({ transitionCurve: 'custom', curveX1: 0.5, curveY1: -0.8, curveX2: 0.5, curveY2: 1.9 }).inCss).toBe('cubic-bezier(0.5, -0.8, 0.5, 1.9)');
  });

  it('custom 的 NaN / 缺漏 → 該位置回退預設（0.4, 0, 0.2, 1）', () => {
    const r = resolveCurve({ transitionCurve: 'custom', curveX1: NaN, curveY1: NaN, curveX2: NaN, curveY2: NaN });
    expect(r.inCss).toBe('cubic-bezier(0.4, 0, 0.2, 1)');
    const partial = resolveCurve({ transitionCurve: 'custom', curveX1: 0.7, curveY1: NaN, curveX2: undefined, curveY2: 1.5 });
    expect(partial.inCss).toBe('cubic-bezier(0.7, 0, 0.2, 1.5)');
  });

  it('未知 id / undefined → 退回 soft（不看 custom 的 4 個數字）', () => {
    const r = resolveCurve({ transitionCurve: 'wobble' as never, curveX1: 0.9, curveY1: 0.9, curveX2: 0.9, curveY2: 0.9 });
    expect(r.id).toBe('soft');
    expect(r.inCss).toBe('cubic-bezier(0.45, 0, 0.2, 1)');
    expect(r.outCss).toBe('cubic-bezier(0.16, 0.84, 0.3, 1)');
    expect(resolveCurve({}).id).toBe('soft');
  });

  it('用預設設定解析 = soft', () => {
    const r = resolveCurve(DEFAULT_SETTINGS.power);
    expect(r.id).toBe('soft');
    expect(r.inCss).toMatch(CSS_RE);
  });
});

describe('sleepClockWidthRatio', () => {
  const MAIN = 2.7; // 「21:41」寬 ÷ 字級
  const COLON_SEC = 1.3; // 「:00」寬 ÷ 字級

  it('不顯示秒數 = 原值（secScale 不影響）', () => {
    expect(sleepClockWidthRatio(MAIN, COLON_SEC, 0.5, false)).toBe(MAIN);
    expect(sleepClockWidthRatio(MAIN, COLON_SEC, 1, false)).toBe(MAIN);
    expect(sleepClockWidthRatio(MAIN, COLON_SEC, NaN, false)).toBe(MAIN);
  });

  it('顯示秒數時變寬：= main + k × (colonSec + 間距)', () => {
    const w = sleepClockWidthRatio(MAIN, COLON_SEC, 0.5, true);
    expect(w).toBeGreaterThan(MAIN);
    expect(w).toBeCloseTo(MAIN + 0.5 * (COLON_SEC + SLEEP_SEC_GAP_EM), 10);
    // secScale 越大越寬
    expect(sleepClockWidthRatio(MAIN, COLON_SEC, 0.8, true)).toBeGreaterThan(w);
  });

  it('secScale 夾在 0.2–1', () => {
    const lo = sleepClockWidthRatio(MAIN, COLON_SEC, 0.2, true);
    expect(sleepClockWidthRatio(MAIN, COLON_SEC, 0, true)).toBeCloseTo(lo, 10);
    expect(sleepClockWidthRatio(MAIN, COLON_SEC, -5, true)).toBeCloseTo(lo, 10);
    expect(sleepClockWidthRatio(MAIN, COLON_SEC, 0.05, true)).toBeCloseTo(lo, 10);
    const hi = sleepClockWidthRatio(MAIN, COLON_SEC, 1, true);
    expect(sleepClockWidthRatio(MAIN, COLON_SEC, 5, true)).toBeCloseTo(hi, 10);
    expect(hi).toBeCloseTo(MAIN + (COLON_SEC + SLEEP_SEC_GAP_EM), 10);
    expect(lo).toBeCloseTo(MAIN + 0.2 * (COLON_SEC + SLEEP_SEC_GAP_EM), 10);
  });

  it('secScale 為 NaN / Infinity → 回退 0.5（Infinity 不是有限數字）', () => {
    const mid = sleepClockWidthRatio(MAIN, COLON_SEC, 0.5, true);
    expect(sleepClockWidthRatio(MAIN, COLON_SEC, NaN, true)).toBeCloseTo(mid, 10);
    expect(sleepClockWidthRatio(MAIN, COLON_SEC, Infinity, true)).toBeCloseTo(mid, 10);
  });

  it('SLEEP_SEC_GAP_EM 是正的小數', () => {
    expect(SLEEP_SEC_GAP_EM).toBeGreaterThan(0);
    expect(SLEEP_SEC_GAP_EM).toBeLessThan(1);
  });
});
