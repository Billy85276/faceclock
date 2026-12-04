import { describe, expect, it } from 'vitest';
import {
  TEMP_WAKE_MS,
  computeMode,
  dimOverlayOpacity,
  isInSleepWindow,
  minutesOfDay,
  nextModeChangeAt,
  nextPixelShift,
  parseHHmm,
  pixelShiftLimit
} from '../../src/power/logic';

const hm = (h: number, m = 0): number => h * 60 + m;

describe('parseHHmm', () => {
  it('正常與邊界', () => {
    expect(parseHHmm('22:00')).toBe(1320);
    expect(parseHHmm('07:05')).toBe(425);
    expect(parseHHmm('0:00')).toBe(0);
    expect(parseHHmm('23:59')).toBe(1439);
  });
  it('格式錯誤 → fallback', () => {
    expect(parseHHmm('24:00', 99)).toBe(99);
    expect(parseHHmm('12:60', 99)).toBe(99);
    expect(parseHHmm('abc', 5)).toBe(5);
    expect(parseHHmm('', 7)).toBe(7);
  });
});

describe('isInSleepWindow（含跨午夜）', () => {
  const S = hm(22);
  const E = hm(7);
  it('跨午夜 22:00 → 07:00', () => {
    expect(isInSleepWindow(hm(21, 59), S, E)).toBe(false);
    expect(isInSleepWindow(hm(22, 0), S, E)).toBe(true); // 起點含
    expect(isInSleepWindow(hm(23, 59), S, E)).toBe(true);
    expect(isInSleepWindow(hm(0, 0), S, E)).toBe(true); // 午夜
    expect(isInSleepWindow(hm(3, 30), S, E)).toBe(true);
    expect(isInSleepWindow(hm(6, 59), S, E)).toBe(true);
    expect(isInSleepWindow(hm(7, 0), S, E)).toBe(false); // 終點不含
    expect(isInSleepWindow(hm(12, 0), S, E)).toBe(false);
  });
  it('同日時段 01:00 → 05:00', () => {
    expect(isInSleepWindow(hm(0, 59), hm(1), hm(5))).toBe(false);
    expect(isInSleepWindow(hm(1), hm(1), hm(5))).toBe(true);
    expect(isInSleepWindow(hm(4, 59), hm(1), hm(5))).toBe(true);
    expect(isInSleepWindow(hm(5), hm(1), hm(5))).toBe(false);
    expect(isInSleepWindow(hm(23), hm(1), hm(5))).toBe(false);
  });
  it('start === end → 空時段（false）', () => {
    expect(isInSleepWindow(hm(12), hm(8), hm(8))).toBe(false);
    expect(isInSleepWindow(hm(8), hm(8), hm(8))).toBe(false);
  });
  it('午夜起算 00:00 → 06:00 與 18:00 → 00:00', () => {
    expect(isInSleepWindow(0, 0, hm(6))).toBe(true);
    expect(isInSleepWindow(hm(6), 0, hm(6))).toBe(false);
    expect(isInSleepWindow(hm(23, 59), hm(18), 0)).toBe(true);
    expect(isInSleepWindow(0, hm(18), 0)).toBe(false);
  });
});

describe('minutesOfDay', () => {
  it('本地時間第幾分鐘', () => {
    expect(minutesOfDay(new Date(2026, 11, 3, 22, 15, 30).getTime())).toBe(hm(22, 15));
    expect(minutesOfDay(new Date(2026, 11, 3, 0, 0, 0).getTime())).toBe(0);
  });
});

describe('dimOverlayOpacity', () => {
  it('不透明度 = 1 − 亮度%', () => {
    expect(dimOverlayOpacity(20)).toBeCloseTo(0.8, 5);
    expect(dimOverlayOpacity(10)).toBeCloseTo(0.9, 5);
    expect(dimOverlayOpacity(100)).toBe(0);
  });
  it('邊界：<0、>100、NaN', () => {
    expect(dimOverlayOpacity(0)).toBeLessThanOrEqual(0.97);
    expect(dimOverlayOpacity(150)).toBe(0);
    expect(dimOverlayOpacity(Number.NaN)).toBe(0);
  });
});

/** 可重現的亂數 */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('nextPixelShift', () => {
  it('limit = 3 × px', () => {
    expect(pixelShiftLimit(3)).toBe(9);
  });

  it('每次位移 px、方向隨 rng', () => {
    const s = nextPixelShift({ dx: 0, dy: 0 }, 3, 9, () => 0); // dirs[0] = (-1,-1)
    expect(s).toEqual({ dx: -3, dy: -3 });
    const t = nextPixelShift({ dx: 0, dy: 0 }, 3, 9, () => 0.999); // dirs[7] = (1,1)
    expect(t).toEqual({ dx: 3, dy: 3 });
  });

  it('碰到邊界時該軸反向', () => {
    // 已在 +9（上限），要再 +3 → 反向成 +6
    const s = nextPixelShift({ dx: 9, dy: 0 }, 3, 9, () => 0.999); // (1,1)
    expect(s.dx).toBe(6);
    expect(s.dy).toBe(3);
    // 在 -9，要 -3 → 反向 -6
    const t = nextPixelShift({ dx: -9, dy: -9 }, 3, 9, () => 0); // (-1,-1)
    expect(t).toEqual({ dx: -6, dy: -6 });
  });

  it('隨機走 5000 步：累計位移永不超出 ±3×px，且每步都有位移', () => {
    for (const px of [2, 3, 4]) {
      const rng = mulberry32(px * 1234567);
      const limit = pixelShiftLimit(px);
      let cur = { dx: 0, dy: 0 };
      for (let i = 0; i < 5000; i++) {
        const next = nextPixelShift(cur, px, limit, rng);
        expect(Math.abs(next.dx)).toBeLessThanOrEqual(limit);
        expect(Math.abs(next.dy)).toBeLessThanOrEqual(limit);
        expect(next.dx !== cur.dx || next.dy !== cur.dy).toBe(true);
        // 每軸一步最多 px
        expect(Math.abs(next.dx - cur.dx)).toBeLessThanOrEqual(px);
        expect(Math.abs(next.dy - cur.dy)).toBeLessThanOrEqual(px);
        cur = next;
      }
    }
  });

  it('px = 0 → 不動；rng 回傳異常值也不爆', () => {
    expect(nextPixelShift({ dx: 1, dy: 2 }, 0, 0, () => 0.5)).toEqual({ dx: 1, dy: 2 });
    const s = nextPixelShift({ dx: 0, dy: 0 }, 2, 6, () => Number.NaN);
    expect(Math.abs(s.dx)).toBeLessThanOrEqual(6);
  });
});

describe('computeMode', () => {
  const base = { nowMs: 1_000_000, lastActivityMs: 1_000_000, tempWakeUntilMs: 0, inSleepWindow: false, dimEnabled: true, idleDimMin: 3 };

  it('有活動 → active；閒置滿 N 分鐘 → dim', () => {
    expect(computeMode(base)).toBe('active');
    expect(computeMode({ ...base, nowMs: base.nowMs + 3 * 60_000 - 1 })).toBe('active');
    expect(computeMode({ ...base, nowMs: base.nowMs + 3 * 60_000 })).toBe('dim');
  });
  it('dimEnabled=false → 永遠不 dim', () => {
    expect(computeMode({ ...base, dimEnabled: false, nowMs: base.nowMs + 3_600_000 })).toBe('active');
  });
  it('休眠時段 → sleep；暫時喚醒期間 → active', () => {
    expect(computeMode({ ...base, inSleepWindow: true })).toBe('sleep');
    expect(computeMode({ ...base, inSleepWindow: true, tempWakeUntilMs: base.nowMs + TEMP_WAKE_MS })).toBe('active');
    expect(computeMode({ ...base, inSleepWindow: true, tempWakeUntilMs: base.nowMs })).toBe('sleep');
  });
  it('休眠時段優先於 dim', () => {
    expect(computeMode({ ...base, inSleepWindow: true, nowMs: base.nowMs + 3_600_000 })).toBe('sleep');
  });
  it('nextModeChangeAt', () => {
    expect(nextModeChangeAt('active', base)).toBe(base.lastActivityMs + 180_000);
    expect(nextModeChangeAt('dim', base)).toBeUndefined();
    expect(nextModeChangeAt('active', { ...base, inSleepWindow: true, tempWakeUntilMs: base.nowMs + 5000 })).toBe(base.nowMs + 5000);
    expect(nextModeChangeAt('sleep', { ...base, inSleepWindow: true })).toBeUndefined();
  });
});
