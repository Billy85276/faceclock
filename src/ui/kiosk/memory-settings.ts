import type { DeepPartial, Settings, SettingsStore } from '../../contracts';
import { cloneDefaults } from '../../config/defaults';

/**
 * 最小的 in-memory SettingsStore（僅供 kiosk 沙盒頁與單元測試使用，正式環境用 src/config/settings-store.ts）。
 * 與正式實作同樣：set 為深度合併、subscribe 在每次變更後同步通知。
 */
export function createMemorySettings(initial?: DeepPartial<Settings>): SettingsStore {
  let cur: Settings = cloneDefaults();
  if (initial) cur = merge(cur, initial as Record<string, unknown>) as unknown as Settings;
  const subs = new Set<(s: Settings) => void>();

  const emit = (): void => {
    for (const cb of [...subs]) cb(cur);
  };

  return {
    get: () => cur,
    set(patch) {
      cur = merge(cur, patch as Record<string, unknown>) as unknown as Settings;
      emit();
      return cur;
    },
    replace(next) {
      cur = JSON.parse(JSON.stringify(next)) as Settings;
      emit();
    },
    reset() {
      cur = cloneDefaults();
      emit();
    },
    subscribe(cb) {
      subs.add(cb);
      return () => subs.delete(cb);
    },
    exportJSON: () => JSON.stringify(cur, null, 2),
    importJSON(json) {
      try {
        cur = merge(cloneDefaults(), JSON.parse(json) as Record<string, unknown>) as unknown as Settings;
        emit();
        return { ok: true };
      } catch (e) {
        return { ok: false, error: String(e) };
      }
    }
  };
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function merge(base: unknown, patch: unknown): unknown {
  if (!isObj(base) || !isObj(patch)) return patch === undefined ? base : patch;
  const out: Record<string, unknown> = { ...base };
  for (const k of Object.keys(patch)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    const pv = patch[k];
    if (pv === undefined) continue;
    out[k] = isObj(pv) && isObj(base[k]) ? merge(base[k], pv) : pv;
  }
  return out;
}
