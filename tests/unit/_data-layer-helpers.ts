/**
 * 資料層測試共用工具。檔名以底線開頭，不會被 vitest 當作測試檔。
 */
import 'fake-indexeddb/auto';
import type { Employee, Logger, PunchRecord, Repository, Settings } from '../../src/contracts';
import { createMemoryStorage, createSettingsStore, type SettingsStoreExt } from '../../src/config/settings-store';
import { openRepository, type RepositoryExt } from '../../src/core/db';
import type { DeepPartial } from '../../src/contracts';

export { createMemoryStorage };

export interface LogEntry {
  level: string;
  tag: string;
  msg: string;
  data?: unknown;
}

export function createTestLogger(): Logger & { entries: LogEntry[] } {
  const entries: LogEntry[] = [];
  const push = (level: string) => (tag: string, msg: string, data?: unknown) => {
    entries.push({ level, tag, msg, data });
  };
  return { entries, debug: push('debug'), info: push('info'), warn: push('warn'), error: push('error'), telemetry: () => undefined };
}

let dbCounter = 0;
export function uniqueDbName(): string {
  dbCounter += 1;
  return `faceclock-test-${dbCounter}-${Math.random().toString(36).slice(2, 8)}`;
}

export async function openTestDb(deviceId = 'dev-test', now?: () => number): Promise<RepositoryExt> {
  return openRepository({ deviceId, name: uniqueDbName(), now });
}

export function makeSettings(patch?: DeepPartial<Settings>): SettingsStoreExt {
  const store = createSettingsStore({ storage: createMemoryStorage(), win: null, doc: null, onIssue: () => undefined });
  if (patch) store.set(patch);
  return store;
}

export function makeEmployee(over: Partial<Employee> = {}): Employee {
  const id = over.id ?? `emp-${Math.random().toString(36).slice(2, 8)}`;
  return {
    id,
    name: '王阿明',
    alias: '阿明',
    active: true,
    embeddings: [[0.1, 0.2, 0.3]],
    embeddingModel: 'test',
    createdAt: 1_000,
    updatedAt: 1_000,
    ...over
  };
}

let punchCounter = 0;
export function makePunch(over: Partial<PunchRecord> = {}): PunchRecord {
  punchCounter += 1;
  return {
    id: over.id ?? `p-${String(punchCounter).padStart(4, '0')}`,
    employeeId: 'emp-1',
    employeeName: '王阿明',
    type: 'in',
    ts: 1_000_000 + punchCounter * 1000,
    source: 'face',
    score: 0.9,
    deviceId: 'dev-test',
    ...over
  };
}

/** 可手動前進的時鐘 */
export function makeClock(start: number) {
  let t = start;
  return {
    now: () => t,
    set: (v: number) => {
      t = v;
    },
    advance: (ms: number) => {
      t += ms;
    }
  };
}

export function seqUuid(prefix = 'id'): () => string {
  let n = 0;
  return () => `${prefix}-${String(++n).padStart(4, '0')}`;
}

/** 等 microtask / IDB 回呼處理完（fake-indexeddb 用 setImmediate 排程） */
export function flushIo(times = 5): Promise<void> {
  return new Promise((resolve) => {
    let i = 0;
    const tick = () => {
      if (++i >= times) resolve();
      else setImmediate(tick);
    };
    setImmediate(tick);
  });
}

export type { Repository };

/* ───────── 記憶體版 Repository（只給 fake timers 測試用：不依賴 setImmediate，行為完全由 microtask 驅動） ───────── */
export interface MemoryRepo extends Repository {
  punches: Map<string, PunchRecord>;
  meta: Map<string, unknown>;
  fire(kind: 'employees' | 'punches'): void;
}

export function createMemoryRepo(now: () => number = () => Date.now()): MemoryRepo {
  const punches = new Map<string, PunchRecord>();
  const employees = new Map<string, Employee>();
  const meta = new Map<string, unknown>();
  const listeners = new Set<(k: 'employees' | 'punches') => void>();
  const fire = (k: 'employees' | 'punches') => {
    for (const cb of [...listeners]) cb(k);
  };
  const sorted = () => [...punches.values()].sort((a, b) => a.ts - b.ts || (a.id < b.id ? -1 : 1));
  const repo: MemoryRepo = {
    punches,
    meta,
    fire,
    async listEmployees(o) {
      return [...employees.values()].filter((e) => o?.includeInactive || e.active);
    },
    async getEmployee(id) {
      return employees.get(id);
    },
    async putEmployee(e) {
      employees.set(e.id, e);
      fire('employees');
    },
    async deleteEmployee(id) {
      employees.delete(id);
      fire('employees');
    },
    async addPunch(r) {
      if (punches.has(r.id)) throw new Error('dup');
      punches.set(r.id, { ...r });
      fire('punches');
    },
    async updatePunch(id, patch) {
      const cur = punches.get(id);
      if (!cur) throw new Error(`找不到打卡紀錄：${id}`);
      const next: Record<string, unknown> = { ...cur, ...patch, id };
      for (const k of Object.keys(next)) if (next[k] === undefined) delete next[k];
      punches.set(id, next as unknown as PunchRecord);
      fire('punches');
    },
    async getLastPunch(employeeId) {
      return sorted()
        .filter((p) => p.employeeId === employeeId)
        .at(-1);
    },
    async listPunches(q) {
      let list = sorted();
      if (q?.employeeId) list = list.filter((p) => p.employeeId === q.employeeId);
      if ((q?.order ?? 'desc') === 'desc') list.reverse();
      return q?.limit ? list.slice(0, q.limit) : list;
    },
    async countPunches() {
      return punches.size;
    },
    async clearPunches() {
      punches.clear();
      fire('punches');
    },
    async clearAll() {
      punches.clear();
      employees.clear();
      meta.clear();
      fire('punches');
    },
    async getMeta<T = unknown>(key: string) {
      return meta.get(key) as T | undefined;
    },
    async setMeta(key, value) {
      meta.set(key, value);
    },
    async exportAll() {
      return { version: 1 as const, exportedAt: now(), deviceId: 'mem', employees: [...employees.values()], punches: sorted() };
    },
    async importAll() {
      return { employees: 0, punches: 0 };
    },
    onChange(cb) {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    }
  };
  return repo;
}
