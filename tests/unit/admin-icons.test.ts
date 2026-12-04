import { describe, expect, it } from 'vitest';
import { KNOWN_TAB_ICON_IDS, tabIconSvg, tabShortLabel } from '../../src/ui/admin/icons';

const IDS = ['employees', 'records', 'settings', 'layout', 'tuning', 'detect', 'diagnostics', 'tools', 'perf'];

describe('後台分頁圖示', () => {
  it('涵蓋所有現有分頁與 perf', () => {
    for (const id of IDS) expect(KNOWN_TAB_ICON_IDS).toContain(id);
  });
  it('每個圖示都是統一規格的 inline SVG（24×24、currentColor、2px stroke）', () => {
    for (const id of [...IDS, 'unknown-tab']) {
      const s = tabIconSvg(id);
      expect(s.startsWith('<svg')).toBe(true);
      expect(s).toContain('viewBox="0 0 24 24"');
      expect(s).toContain('stroke="currentColor"');
      expect(s).toContain('stroke-width="2"');
      expect(s).toContain('fill="none"');
      expect(s.endsWith('</svg>')).toBe(true);
    }
  });
  it('不使用表情符號、不含外部資源', () => {
    for (const id of IDS) {
      const s = tabIconSvg(id);
      expect(/\p{Extended_Pictographic}/u.test(s)).toBe(false);
      expect(s).not.toMatch(/https?:\/\/(?!www\.w3\.org)/);
    }
  });
  it('未知 id 使用後備圖示（與已知圖示不同）', () => {
    expect(tabIconSvg('nope')).toBe(tabIconSvg('another-unknown'));
    expect(tabIconSvg('nope')).not.toBe(tabIconSvg('employees'));
  });
  it('各分頁圖示彼此不同', () => {
    expect(new Set(IDS.map(tabIconSvg)).size).toBe(IDS.length);
  });
});

describe('後台分頁簡稱', () => {
  it('對照表', () => {
    const want: Record<string, string> = { employees: '員工', records: '紀錄', settings: '外觀', layout: '版面', tuning: '調參', detect: '檢測', diagnostics: '診斷', tools: '工具', perf: '效能' };
    for (const [id, s] of Object.entries(want)) expect(tabShortLabel(id, '無關標題')).toBe(s);
  });
  it('簡稱 2～4 個字', () => {
    for (const id of IDS) {
      const n = Array.from(tabShortLabel(id)).length;
      expect(n).toBeGreaterThanOrEqual(2);
      expect(n).toBeLessThanOrEqual(4);
    }
  });
  it('未知 id：取 title 前 4 字；沒有 title 取 id 前 4 字', () => {
    expect(tabShortLabel('x', '新功能分頁')).toBe('新功能分');
    expect(tabShortLabel('x', '短')).toBe('短');
    expect(tabShortLabel('abcdefg')).toBe('abcd');
  });
});
