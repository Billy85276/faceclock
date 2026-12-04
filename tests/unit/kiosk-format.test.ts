import { describe, expect, it } from 'vitest';
import { formatDate, formatTime } from '../../src/ui/kiosk/format';

// 一律用「本地時間」建構，避免 TZ 影響斷言
const at = (y: number, mo: number, d: number, h = 0, mi = 0, s = 0): number => new Date(y, mo - 1, d, h, mi, s).getTime();

describe('formatTime', () => {
  it('24 小時制：HH:mm + 兩位數秒', () => {
    const t = formatTime(at(2026, 12, 3, 9, 41, 7), { hour12: false });
    expect(t.main).toBe('09:41');
    expect(t.seconds).toBe('07');
    expect(t.hm).toBe('09:41');
    expect(t.period).toBe('');
  });

  it('24 小時制：午夜與 23:59:59', () => {
    expect(formatTime(at(2026, 12, 3, 0, 0, 0), { hour12: false }).main).toBe('00:00');
    const t = formatTime(at(2026, 12, 3, 23, 59, 59), { hour12: false });
    expect(t.main).toBe('23:59');
    expect(t.seconds).toBe('59');
  });

  it('12 小時制：main 含 AM/PM，小時不補 0', () => {
    expect(formatTime(at(2026, 12, 3, 21, 5, 3), { hour12: true }).main).toBe('9:05 PM');
    expect(formatTime(at(2026, 12, 3, 9, 41, 7), { hour12: true }).main).toBe('9:41 AM');
    expect(formatTime(at(2026, 12, 3, 9, 41, 7), { hour12: true }).seconds).toBe('07');
  });

  it('12 小時制：中午 12:xx PM、午夜 12:xx AM', () => {
    expect(formatTime(at(2026, 12, 3, 12, 0, 0), { hour12: true }).main).toBe('12:00 PM');
    expect(formatTime(at(2026, 12, 3, 0, 30, 0), { hour12: true }).main).toBe('12:30 AM');
    expect(formatTime(at(2026, 12, 3, 12, 0, 0), { hour12: true }).period).toBe('PM');
  });
});

describe('formatTime：hourPad（小時補零）', () => {
  it('24 小時制：hourPad=true（預設）→ 06:05；false → 6:05；省略視為補零', () => {
    const ts = at(2026, 12, 3, 6, 5, 9);
    expect(formatTime(ts, { hour12: false, hourPad: true }).main).toBe('06:05');
    expect(formatTime(ts, { hour12: false, hourPad: false }).main).toBe('6:05');
    expect(formatTime(ts, { hour12: false }).main).toBe('06:05');
    expect(formatTime(ts, { hour12: false, hourPad: false }).hm).toBe('6:05');
  });

  it('24 小時制：hourPad=false 對兩位數小時與午夜的行為', () => {
    expect(formatTime(at(2026, 12, 3, 13, 5), { hour12: false, hourPad: false }).main).toBe('13:05');
    expect(formatTime(at(2026, 12, 3, 0, 0), { hour12: false, hourPad: false }).main).toBe('0:00');
    expect(formatTime(at(2026, 12, 3, 0, 0), { hour12: false, hourPad: true }).main).toBe('00:00');
    // 分鐘與秒數永遠補零
    expect(formatTime(at(2026, 12, 3, 6, 5, 3), { hour12: false, hourPad: false }).seconds).toBe('03');
  });

  it('12 小時制也遵守：true → 09:05 PM / 09:41 AM；false → 9:05 PM；省略維持舊行為（不補零）', () => {
    const pm = at(2026, 12, 3, 21, 5, 3);
    expect(formatTime(pm, { hour12: true, hourPad: true }).main).toBe('09:05 PM');
    expect(formatTime(pm, { hour12: true, hourPad: false }).main).toBe('9:05 PM');
    expect(formatTime(pm, { hour12: true }).main).toBe('9:05 PM');
    expect(formatTime(at(2026, 12, 3, 9, 41), { hour12: true, hourPad: true }).hm).toBe('09:41');
    // 10、11、12 點本來就是兩位數
    expect(formatTime(at(2026, 12, 3, 22, 30), { hour12: true, hourPad: true }).main).toBe('10:30 PM');
    expect(formatTime(at(2026, 12, 3, 12, 0), { hour12: true, hourPad: false }).main).toBe('12:00 PM');
  });
});

describe('formatDate', () => {
  const base = { separator: '/', weekdayStyle: 'zhou_zh', showYear: true } as const;
  // 2026-12-03 是星期四
  const ts = at(2026, 12, 3, 10, 0, 0);

  it('spec 預設：2026/12/03 週四', () => {
    expect(formatDate(ts, base)).toBe('2026/12/03 週四');
  });

  it('星期樣式', () => {
    expect(formatDate(ts, { ...base, weekdayStyle: 'xingqi_zh' })).toBe('2026/12/03 星期四');
    expect(formatDate(ts, { ...base, weekdayStyle: 'none' })).toBe('2026/12/03');
  });

  it('分隔符與是否顯示年份', () => {
    expect(formatDate(ts, { ...base, separator: '-' })).toBe('2026-12-03 週四');
    expect(formatDate(ts, { ...base, separator: '.', showYear: false })).toBe('12.03 週四');
    expect(formatDate(ts, { ...base, showYear: false, weekdayStyle: 'none' })).toBe('12/03');
  });

  it('週日與週六（索引邊界）', () => {
    expect(formatDate(at(2026, 12, 6), base)).toContain('週日');
    expect(formatDate(at(2026, 12, 5), base)).toContain('週六');
    expect(formatDate(at(2026, 12, 6), { ...base, weekdayStyle: 'xingqi_zh' })).toContain('星期日');
  });

  it('月日補零', () => {
    expect(formatDate(at(2026, 1, 2), { ...base, weekdayStyle: 'none' })).toBe('2026/01/02');
  });
});
