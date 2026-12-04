/**
 * 辨識模組開發用假件（只在 dev/recognition-harness 使用，不進 production build）。
 * 最小 in-memory 的 SettingsStore / Repository，只實作辨識模組會用到的方法，其餘為 stub。
 */
import type { DeepPartial, DbDump, Employee, Logger, Repository, Settings, SettingsStore, Unsub } from '../src/contracts';
import { cloneDefaults } from '../src/config/defaults';

function merge<T>(base: T, patch: unknown): T {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) return (patch === undefined ? base : (patch as T));
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [k, v] of Object.entries(patch as Record<string, unknown>)) {
    if (v === undefined) continue;
    const cur = out[k];
    out[k] = cur && typeof cur === 'object' && !Array.isArray(cur) && v && typeof v === 'object' && !Array.isArray(v) ? merge(cur, v) : v;
  }
  return out as T;
}

export function createMemorySettings(initial?: DeepPartial<Settings>): SettingsStore {
  let cur: Settings = initial ? merge(cloneDefaults(), initial) : cloneDefaults();
  const subs = new Set<(s: Settings) => void>();
  const notify = () => subs.forEach((cb) => cb(cur));
  return {
    get: () => cur,
    set(patch) {
      cur = merge(cur, patch);
      notify();
      return cur;
    },
    replace(next) {
      cur = next;
      notify();
    },
    reset() {
      cur = cloneDefaults();
      notify();
    },
    subscribe(cb): Unsub {
      subs.add(cb);
      return () => subs.delete(cb);
    },
    exportJSON: () => JSON.stringify(cur),
    importJSON(json) {
      try {
        cur = merge(cloneDefaults(), JSON.parse(json));
        notify();
        return { ok: true };
      } catch (e) {
        return { ok: false, error: String(e) };
      }
    }
  };
}

export function createMemoryRepository(): Repository & { dump(): Employee[] } {
  const employees = new Map<string, Employee>();
  const subs = new Set<(k: 'employees' | 'punches') => void>();
  const changed = () => subs.forEach((cb) => cb('employees'));
  const nope = (name: string) => () => Promise.reject(new Error(`harness repository: ${name} 未實作`));
  return {
    async listEmployees(opts) {
      const all = [...employees.values()];
      return opts?.includeInactive ? all : all.filter((e) => e.active);
    },
    async getEmployee(id) {
      return employees.get(id);
    },
    async putEmployee(e) {
      employees.set(e.id, JSON.parse(JSON.stringify(e)));
      changed();
    },
    async deleteEmployee(id) {
      employees.delete(id);
      changed();
    },
    addPunch: nope('addPunch'),
    updatePunch: nope('updatePunch'),
    async getLastPunch() {
      return undefined;
    },
    async listPunches() {
      return [];
    },
    async countPunches() {
      return 0;
    },
    async clearPunches() {},
    async clearAll() {
      employees.clear();
      changed();
    },
    async getMeta() {
      return undefined;
    },
    async setMeta() {},
    async exportAll(): Promise<DbDump> {
      return { version: 1, exportedAt: Date.now(), deviceId: 'harness', employees: [...employees.values()], punches: [] };
    },
    importAll: nope('importAll') as Repository['importAll'],
    onChange(cb): Unsub {
      subs.add(cb);
      return () => subs.delete(cb);
    },
    dump: () => [...employees.values()]
  };
}

/** 把 log 收集起來（測試 / 面板用），同時印到 console。telemetry 另外存、不印 console。 */
export interface CollectedLog {
  level: string;
  tag: string;
  msg: string;
  data?: unknown;
  ts: number;
}
export function createCollectingLogger(max = 2000): Logger & { lines: CollectedLog[]; telemetries: Array<{ tag: string; data: Record<string, unknown>; ts: number }> } {
  const lines: CollectedLog[] = [];
  const telemetries: Array<{ tag: string; data: Record<string, unknown>; ts: number }> = [];
  const push = (level: string, tag: string, msg: string, data?: unknown) => {
    lines.push({ level, tag, msg, data, ts: Date.now() });
    if (lines.length > max) lines.splice(0, lines.length - max);
    const fn = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log;
    fn(`[${tag}] ${msg}`, data ?? '');
  };
  return {
    lines,
    telemetries,
    debug: (t, m, d) => push('debug', t, m, d),
    info: (t, m, d) => push('info', t, m, d),
    warn: (t, m, d) => push('warn', t, m, d),
    error: (t, m, d) => push('error', t, m, d),
    telemetry(tag, data) {
      telemetries.push({ tag, data, ts: Date.now() });
      if (telemetries.length > max) telemetries.splice(0, telemetries.length - max);
    }
  };
}
