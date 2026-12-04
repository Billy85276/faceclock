import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS } from '../../src/config/defaults';
import { SETTINGS_STORAGE_KEY, createMemoryStorage, createSettingsStore } from '../../src/config/settings-store';

const FLAG = `${SETTINGS_STORAGE_KEY}.mig-load-60`;
const reopen = (storage: Storage, extra: Record<string, unknown> = {}) => {
  const issues: string[] = [];
  const store = createSettingsStore({ storage, win: null, doc: null, onIssue: (m) => issues.push(m), debounceMs: 5, ...extra });
  return { store, issues };
};

describe('一次性遷移：recognition.maxLoadPct 100（舊預設）→ 60（新預設）', () => {
  it('新預設就是 60', () => {
    expect(DEFAULT_SETTINGS.recognition.maxLoadPct).toBe(60);
  });
  it('舊設定 maxLoadPct=100 且沒有旗標 → 變 60、寫入旗標、留遷移記錄、結果寫回', () => {
    const storage = createMemoryStorage();
    storage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify({ recognition: { maxLoadPct: 100, detectFps: 8 } }));
    const { store, issues } = reopen(storage);
    expect(store.get().recognition.maxLoadPct).toBe(60);
    expect(store.get().recognition.detectFps).toBe(8);
    expect(storage.getItem(FLAG)).toBe('1');
    expect(issues.some((m) => m.includes('maxLoadPct'))).toBe(true);
    store.flush();
    expect(JSON.parse(storage.getItem(SETTINGS_STORAGE_KEY)!).recognition.maxLoadPct).toBe(60);
  });
  it('只做一次：使用者之後自己調回 100 並存檔，重新載入不會再被改', () => {
    const storage = createMemoryStorage();
    storage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify({ recognition: { maxLoadPct: 100 } }));
    const a = reopen(storage);
    expect(a.store.get().recognition.maxLoadPct).toBe(60);
    a.store.set({ recognition: { maxLoadPct: 100 } });
    a.store.flush();
    const b = reopen(storage);
    expect(b.store.get().recognition.maxLoadPct).toBe(100);
    expect(b.issues.filter((m) => m.includes('maxLoadPct'))).toHaveLength(0);
    expect(reopen(storage).store.get().recognition.maxLoadPct).toBe(100);
  });
  it('全新安裝：寫入旗標；使用者之後設 100，重載仍是 100', () => {
    const storage = createMemoryStorage();
    const a = reopen(storage);
    expect(a.store.get().recognition.maxLoadPct).toBe(60);
    expect(storage.getItem(FLAG)).toBe('1');
    a.store.set({ recognition: { maxLoadPct: 100 } });
    a.store.flush();
    expect(reopen(storage).store.get().recognition.maxLoadPct).toBe(100);
  });
  it('使用者自訂過的值（例如 80）不動，但仍寫入旗標', () => {
    const storage = createMemoryStorage();
    storage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify({ recognition: { maxLoadPct: 80 } }));
    const { store } = reopen(storage);
    expect(store.get().recognition.maxLoadPct).toBe(80);
    expect(storage.getItem(FLAG)).toBe('1');
  });
  it('旗標已存在時，儲存的 100 不動', () => {
    const storage = createMemoryStorage();
    storage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify({ recognition: { maxLoadPct: 100 } }));
    storage.setItem(FLAG, '1');
    expect(reopen(storage).store.get().recognition.maxLoadPct).toBe(100);
  });
  it('旗標鍵跟著自訂 key', () => {
    const storage = createMemoryStorage();
    storage.setItem('my.key', JSON.stringify({ recognition: { maxLoadPct: 100 } }));
    expect(reopen(storage, { key: 'my.key' }).store.get().recognition.maxLoadPct).toBe(60);
    expect(storage.getItem('my.key.mig-load-60')).toBe('1');
    expect(storage.getItem(FLAG)).toBeNull();
  });
  it('設定損毀退回預設：同樣寫入旗標', () => {
    const storage = createMemoryStorage();
    storage.setItem(SETTINGS_STORAGE_KEY, '{壞掉');
    const { store } = reopen(storage);
    expect(store.get().recognition.maxLoadPct).toBe(60);
    expect(storage.getItem(FLAG)).toBe('1');
  });
  it('gateEyeAsymmetryMax 有範圍檢查（夾到 0.02–0.3）', () => {
    const storage = createMemoryStorage();
    storage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify({ recognition: { gateEyeAsymmetryMax: 9 } }));
    expect(reopen(storage).store.get().recognition.gateEyeAsymmetryMax).toBe(0.3);
  });
});
