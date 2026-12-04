// 後台「簡易／進階」模式：預設值規則、記住與切換（不寫入 settings）
import { describe, expect, it, vi } from 'vitest';
import { ADMIN_MODE_KEY, resolveAdminMode } from '../../src/ui/admin/tabs/panels/controls';

describe('resolveAdminMode（簡易／進階預設規則）', () => {
  it('正式環境、沒記住 → 簡易', () => {
    expect(resolveAdminMode(null, '', '/')).toBe('simple');
    expect(resolveAdminMode(undefined, '?foo=1', '/index.html')).toBe('simple');
  });
  it('localStorage 記住什麼就用什麼（優先於測試環境預設）', () => {
    expect(resolveAdminMode('advanced', '', '/')).toBe('advanced');
    expect(resolveAdminMode('simple', '?mockCam=1', '/')).toBe('simple');
    expect(resolveAdminMode('simple', '', '/dev/admin-harness-panels.html')).toBe('simple');
  });
  it('測試環境（mockCam=1 / nogate=1 / 測試頁 /dev/）沒記住時預設進階', () => {
    expect(resolveAdminMode(null, '?mockCam=1', '/')).toBe('advanced');
    expect(resolveAdminMode(null, '?a=1&nogate=1', '/')).toBe('advanced');
    expect(resolveAdminMode(null, '', '/dev/admin-harness-panels.html')).toBe('advanced');
  });
  it('mockCam=0 或亂值 → 不算測試環境；非法的記住值視為沒記住', () => {
    expect(resolveAdminMode(null, '?mockCam=0', '/')).toBe('simple');
    expect(resolveAdminMode('weird', '', '/')).toBe('simple');
  });
});

describe('getAdminMode / setAdminMode', () => {
  it('切換會通知訂閱者並寫入 localStorage；鍵不在 settings 內', async () => {
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) });
    vi.stubGlobal('location', { search: '', pathname: '/' });
    const m = await import('../../src/ui/admin/tabs/panels/controls');
    expect(m.getAdminMode()).toBe('simple');
    const seen: string[] = [];
    const off = m.onAdminMode((x) => seen.push(x));
    m.setAdminMode('advanced');
    expect(m.getAdminMode()).toBe('advanced');
    expect(store.get(ADMIN_MODE_KEY)).toBe('advanced');
    off();
    m.setAdminMode('simple');
    expect(seen).toEqual(['advanced']); // 取消訂閱後不再通知
    expect(m.getAdminMode()).toBe('simple');
    const { DEFAULT_SETTINGS } = await import('../../src/config/defaults');
    expect(JSON.stringify(DEFAULT_SETTINGS)).not.toContain('adminMode');
    vi.unstubAllGlobals();
  });
});
