import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS } from '../../src/config/defaults';
import {
  DEFAULT_SLEEP_CLOCK_SCALE,
  DEFAULT_TRANSITION,
  DEFAULT_TRANSITION_MS,
  SLEEP_CLOCK_MAX_H_FRAC,
  SLEEP_CLOCK_MAX_W_FRAC,
  TRANSITIONS,
  clampClockScale,
  clampTransitionMs,
  dimFadeMs,
  fitClockFontPx,
  isTransitionId,
  resolveTransition
} from '../../src/power/transitions';
import { computeUnit } from '../../src/ui/kiosk/layout';

describe('TRANSITIONS 元資料表', () => {
  it('4 種動畫 + none（共 5 項），id 不重複，預設為 zoom，皆有中文名稱與說明', () => {
    const ids = TRANSITIONS.map((t) => t.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual(['zoom', 'pulse', 'iris', 'blur', 'none']);
    expect(ids).not.toContain('rise');
    expect(ids).not.toContain('flip');
    expect(ids).not.toContain('curtain');
    expect(TRANSITIONS.find((t) => t.id === 'pulse')!.name).toBe('脈衝');
    expect(TRANSITIONS.find((t) => t.id === 'pulse')!.desc).toContain('沒有光暈');
    expect(DEFAULT_TRANSITION).toBe('zoom');
    expect(TRANSITIONS[0]!.id).toBe(DEFAULT_TRANSITION);
    for (const t of TRANSITIONS) {
      expect(t.name.length).toBeGreaterThan(0);
      expect(t.desc.length).toBeGreaterThan(4);
      expect(/[一-鿿]/.test(t.name)).toBe(true);
    }
  });

  it('預設設定與表一致', () => {
    expect(DEFAULT_SETTINGS.power.transition).toBe(DEFAULT_TRANSITION);
    expect(DEFAULT_SETTINGS.power.transitionMs).toBe(DEFAULT_TRANSITION_MS);
    expect(DEFAULT_SETTINGS.power.sleepClockScale).toBe(DEFAULT_SLEEP_CLOCK_SCALE);
    expect(isTransitionId(DEFAULT_SETTINGS.power.transition)).toBe(true);
  });

  it('resolveTransition：不認得的值 → zoom', () => {
    expect(resolveTransition('iris')).toBe('iris');
    expect(resolveTransition('nope')).toBe('zoom');
    expect(resolveTransition(undefined)).toBe('zoom');
    expect(resolveTransition(3)).toBe('zoom');
    // 已移除的方案也回退成 zoom
    for (const gone of ['rise', 'flip', 'curtain']) {
      expect(isTransitionId(gone)).toBe(false);
      expect(resolveTransition(gone)).toBe('zoom');
    }
  });
});

describe('clamp 與淡出時長', () => {
  it('轉場時長夾在 300–1500，無效 → 700', () => {
    expect(clampTransitionMs(100)).toBe(300);
    expect(clampTransitionMs(9999)).toBe(1500);
    expect(clampTransitionMs(700)).toBe(700);
    expect(clampTransitionMs('abc')).toBe(700);
    expect(clampTransitionMs(undefined)).toBe(700);
  });

  it('待機時鐘倍率夾在 0.5–6，無效 → 2.2', () => {
    expect(clampClockScale(0.1)).toBe(0.5);
    expect(clampClockScale(99)).toBe(6);
    expect(clampClockScale(NaN)).toBe(2.2);
    expect(clampClockScale(undefined)).toBe(2.2);
  });

  it('dimFadeMs：none 瞬間；其餘 darken≈2T、wake≈0.4T（上限 400）', () => {
    expect(dimFadeMs('none', 700, 'darken')).toBe(0);
    expect(dimFadeMs('none', 700, 'wake')).toBe(0);
    expect(dimFadeMs('zoom', 700, 'darken')).toBe(1400);
    expect(dimFadeMs('zoom', 700, 'wake')).toBe(280);
    expect(dimFadeMs('zoom', 1500, 'wake')).toBe(400);
  });
});

describe('fitClockFontPx：任何倍率與視窗都不溢出', () => {
  // 各種視窗：4 種橫向 + 直式 + 小螢幕 + 桌面
  const VIEWPORTS: Array<[number, number]> = [
    [915, 412],
    [844, 390],
    [780, 360],
    [667, 375],
    [384, 726],
    [320, 240],
    [1280, 800]
  ];
  // 字串「寬度 ÷ 字級」的粗估比值：「21:41」≈ 2.7，「09:41 PM」≈ 4.6，極端長 8
  const RATIOS = [2.7, 3.2, 4.6, 8];

  it('字寬 ≤ 視窗寬 × 0.9、字高 ≤ 視窗高 × 0.62，倍率 0.5–6 全掃描', () => {
    for (const [W, H] of VIEWPORTS) {
      for (const ratio of RATIOS) {
        for (let scale = 0.5; scale <= 6.0001; scale += 0.25) {
          const px = fitClockFontPx(computeUnit(W, H), scale, ratio, W, H);
          // 允許進位誤差
          expect(px * ratio).toBeLessThanOrEqual(W * SLEEP_CLOCK_MAX_W_FRAC + 0.2);
          expect(px).toBeLessThanOrEqual(H * SLEEP_CLOCK_MAX_H_FRAC + 0.1);
          expect(px).toBeGreaterThanOrEqual(8);
        }
      }
    }
  });

  it('倍率越大字越大（未被限制時單調不減），scale=1 ≈ 舊版 1.15u', () => {
    const W = 915;
    const H = 412;
    const u = computeUnit(W, H);
    const a = fitClockFontPx(u, 1, 2.7, W, H);
    expect(Math.abs(a - u * 1.15)).toBeLessThan(0.2);
    let prev = 0;
    for (let s = 0.5; s <= 3; s += 0.25) {
      const px = fitClockFontPx(u, s, 2.7, W, H);
      expect(px).toBeGreaterThanOrEqual(prev);
      prev = px;
    }
  });

  it('預設 2.2 在 915×412 約為 u×1.15×2.2；未量到文字寬度時只受高度限制', () => {
    const u = computeUnit(915, 412);
    const px = fitClockFontPx(u, 2.2, 0, 915, 412);
    expect(px).toBeCloseTo(u * 1.15 * 2.2, 0);
  });
});
