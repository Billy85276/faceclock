import { describe, expect, it } from 'vitest';
import { createMemoryStorage, createSettingsStore, sanitizeSettings, SETTINGS_STORAGE_KEY } from '../../src/config/settings-store';
import { DEFAULT_SETTINGS } from '../../src/config/defaults';

const mk = (stored?: unknown) => {
  const storage = createMemoryStorage();
  if (stored !== undefined) storage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(stored));
  return createSettingsStore({ storage, debounceMs: 0, win: null, doc: null, onIssue: () => undefined });
};

describe('偵測頻率範圍擴大到 30 fps', () => {
  it('detectFps 1–30、idleDetectFps 0.5–30；超出會夾住', () => {
    const s = mk();
    s.set({ recognition: { detectFps: 30, idleDetectFps: 30 } });
    expect(s.get().recognition.detectFps).toBe(30);
    expect(s.get().recognition.idleDetectFps).toBe(30);
    s.set({ recognition: { detectFps: 31, idleDetectFps: 99 } });
    expect(s.get().recognition.detectFps).toBe(30);
    expect(s.get().recognition.idleDetectFps).toBe(30);
    s.set({ recognition: { detectFps: 0.2, idleDetectFps: 0.1 } });
    expect(s.get().recognition.detectFps).toBe(1);
    expect(s.get().recognition.idleDetectFps).toBe(0.5);
    s.set({ recognition: { detectFps: 12.5, idleDetectFps: 2.5 } });
    expect(s.get().recognition.detectFps).toBe(12.5);
    expect(s.get().recognition.idleDetectFps).toBe(2.5);
  });
});

describe('maxLoadPct / boostOnFace 新設定', () => {
  it('預設：maxLoadPct 60、boostOnFace true', () => {
    expect(DEFAULT_SETTINGS.recognition.maxLoadPct).toBe(60);
    expect(DEFAULT_SETTINGS.recognition.boostOnFace).toBe(true);
    const s = mk();
    expect(s.get().recognition.maxLoadPct).toBe(60);
    expect(s.get().recognition.boostOnFace).toBe(true);
  });
  it('舊版設定（沒有這兩個欄位）載入後補上預設，且不動其他欄位', () => {
    const old = JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
    delete old.recognition.maxLoadPct;
    delete old.recognition.boostOnFace;
    old.recognition.detectFps = 8;
    old.recognition.idleDetectFps = 2;
    const s = mk(old);
    expect(s.get().recognition.maxLoadPct).toBe(60);
    expect(s.get().recognition.boostOnFace).toBe(true);
    expect(s.get().recognition.detectFps).toBe(8);
    expect(s.get().recognition.idleDetectFps).toBe(2);
  });
  it('maxLoadPct：10–100 的整數，超出夾住、小數四捨五入', () => {
    const s = mk();
    s.set({ recognition: { maxLoadPct: 80 } });
    expect(s.get().recognition.maxLoadPct).toBe(80);
    s.set({ recognition: { maxLoadPct: 3 } });
    expect(s.get().recognition.maxLoadPct).toBe(10);
    s.set({ recognition: { maxLoadPct: 500 } });
    expect(s.get().recognition.maxLoadPct).toBe(100);
    s.set({ recognition: { maxLoadPct: 66.6 } });
    expect(s.get().recognition.maxLoadPct).toBe(67);
  });
  it('boostOnFace：只接受布爾，非法值改回預設', () => {
    const r = sanitizeSettings({ recognition: { boostOnFace: 'yes' } });
    expect(r.value.recognition.boostOnFace).toBe(true);
    expect(r.errors.some((e) => e.includes('recognition.boostOnFace'))).toBe(true);
    const s = mk();
    s.set({ recognition: { boostOnFace: false } });
    expect(s.get().recognition.boostOnFace).toBe(false);
  });
});

describe('backend 設定（含 webgpu）', () => {
  it('接受 auto / webgl / wasm / cpu / webgpu；其他非法值改回預設 auto', () => {
    for (const b of ['auto', 'webgl', 'wasm', 'cpu', 'webgpu'] as const) {
      const s = mk();
      s.set({ recognition: { backend: b } });
      expect(s.get().recognition.backend).toBe(b);
    }
    const r = sanitizeSettings({ recognition: { backend: 'metal' } });
    expect(r.value.recognition.backend).toBe('auto');
  });
});

/**
 * 回歸：使用者回報「切換運算後端時，調暗/休眠時偵測頻率 idleDetectFps 2 被改成 2.5」。
 * 設定層（set → merge → sanitize）切換 backend 只能動 backend 這一個欄位，其他一律不變。
 */
describe('切換 backend 不得改動其他設定（idleDetectFps 2 不會變 2.5）', () => {
  const backends = ['auto', 'webgl', 'wasm', 'cpu', 'webgpu', 'webgl', 'auto'] as const;

  it('連續切換各種 backend：整份設定除了 recognition.backend 外完全相同', () => {
    const s = mk();
    const before = JSON.parse(JSON.stringify(s.get()));
    expect(before.recognition.idleDetectFps).toBe(2);
    for (const b of backends) {
      const prev = JSON.parse(JSON.stringify(s.get()));
      s.set({ recognition: { backend: b } }); // 與 kit.select 寫入的 patch 完全相同的形狀
      const next = JSON.parse(JSON.stringify(s.get()));
      expect(next.recognition.backend).toBe(b);
      next.recognition.backend = prev.recognition.backend;
      expect(next).toEqual(prev);
      expect(s.get().recognition.idleDetectFps).toBe(2);
      expect(s.get().recognition.detectFps).toBe(6);
    }
  });
  it('使用者自訂過 idleDetectFps（1、2、3、10 …）切換 backend 後值不變', () => {
    for (const v of [0.5, 1, 2, 3, 7.5, 10, 30]) {
      const s = mk();
      s.set({ recognition: { idleDetectFps: v } });
      for (const b of backends) s.set({ recognition: { backend: b } });
      expect(s.get().recognition.idleDetectFps).toBe(v);
    }
  });
  it('寫入 → 重新載入（localStorage 來回）後 idleDetectFps 仍為 2', () => {
    const storage = createMemoryStorage();
    const s1 = createSettingsStore({ storage, debounceMs: 0, win: null, doc: null, onIssue: () => undefined });
    s1.set({ recognition: { backend: 'webgl' } });
    s1.flush();
    const s2 = createSettingsStore({ storage, debounceMs: 0, win: null, doc: null, onIssue: () => undefined });
    expect(s2.get().recognition.backend).toBe('webgl');
    expect(s2.get().recognition.idleDetectFps).toBe(2);
  });
  it('即使整份重新消毒（sanitize）也不會把 2 變成 2.5', () => {
    const r = sanitizeSettings(JSON.parse(JSON.stringify(DEFAULT_SETTINGS)));
    expect(r.value.recognition.idleDetectFps).toBe(2);
    expect(r.notes.filter((n) => n.includes('idleDetectFps'))).toEqual([]);
  });
});
