/**
 * IndexedDB 倉儲（employees / punches / meta），以 `idb` 實作 contracts.Repository。
 *
 * 資料表：
 *  - employees  keyPath id
 *  - punches    keyPath id；索引 ts、employeeId、employeeTs=[employeeId, ts]
 *  - meta       keyPath key（{ key, value }）
 *
 * 版本遷移：`migrateSchema()` 以 oldVersion 逐版升級，且每一步都是「冪等」的
 * （先檢查 store / index 是否存在），日後加索引或新表只要在最後加一個 `if (oldVersion < N)` 區塊即可，
 * 不會破壞既有資料。
 */
import { openDB, type DBSchema, type IDBPDatabase, type IDBPTransaction, type StoreNames } from 'idb';
import type { DbDump, Employee, PunchQuery, PunchRecord, Repository, Unsub } from '../contracts';

export const DB_NAME = 'faceclock';
export const DB_VERSION = 1;

interface MetaRow {
  key: string;
  value: unknown;
}

interface StudioDB extends DBSchema {
  employees: { key: string; value: Employee };
  punches: {
    key: string;
    value: PunchRecord;
    indexes: { ts: number; employeeId: string; employeeTs: [string, number] };
  };
  meta: { key: string; value: MetaRow };
}

type Db = IDBPDatabase<StudioDB>;
type ChangeKind = 'employees' | 'punches';

/** IndexedDB 不可用（被封鎖 / 無痕 / 儲存被停用 / 開啟失敗）時拋出，訊息為 zh-TW 可直接顯示 */
export class DbUnavailableError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'DbUnavailableError';
  }
}

/** 匯入資料格式錯誤 */
export class DbImportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DbImportError';
  }
}

export interface RepositoryExt extends Repository {
  readonly deviceId: string;
  readonly name: string;
  /** 關閉連線（測試 / 整個資料庫要被刪除前使用） */
  close(): void;
}

export interface OpenRepositoryOptions {
  deviceId: string;
  /** 資料庫名稱，預設 "faceclock" */
  name?: string;
  /** 注入時間（測試用） */
  now?: () => number;
}

/* ═════════════════════════ 遷移 ═════════════════════════ */

/** 以 oldVersion 逐版升級；每一步皆冪等（匯出供測試） */
export function migrateSchema(
  db: Db,
  oldVersion: number,
  _newVersion: number | null,
  tx: IDBPTransaction<StudioDB, StoreNames<StudioDB>[], 'versionchange'>
): void {
  if (oldVersion < 1) {
    if (!db.objectStoreNames.contains('employees')) db.createObjectStore('employees', { keyPath: 'id' });
    if (!db.objectStoreNames.contains('punches')) db.createObjectStore('punches', { keyPath: 'id' });
    if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'key' });
    const punches = tx.objectStore('punches');
    if (!punches.indexNames.contains('ts')) punches.createIndex('ts', 'ts');
    if (!punches.indexNames.contains('employeeId')) punches.createIndex('employeeId', 'employeeId');
    if (!punches.indexNames.contains('employeeTs')) punches.createIndex('employeeTs', ['employeeId', 'ts']);
  }
  // 範例（日後新增索引）：
  // if (oldVersion < 2) {
  //   const punches = tx.objectStore('punches');
  //   if (!punches.indexNames.contains('deviceId')) punches.createIndex('deviceId', 'deviceId');
  // }
}

/* ═════════════════════════ 匯入驗證 ═════════════════════════ */

function isObj(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}
const isFiniteNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

function normalizeEmployee(raw: unknown, idx: number, errs: string[], nowTs: number): Employee | null {
  const at = `employees[${idx}]`;
  if (!isObj(raw)) {
    errs.push(`${at}：不是物件`);
    return null;
  }
  if (typeof raw.id !== 'string' || raw.id === '') {
    errs.push(`${at}：缺少 id`);
    return null;
  }
  if (typeof raw.name !== 'string') {
    errs.push(`${at}（${raw.id}）：name 需為文字`);
    return null;
  }
  if (raw.active !== undefined && typeof raw.active !== 'boolean') {
    errs.push(`${at}（${raw.id}）：active 需為 true/false`);
    return null;
  }
  let embeddings: number[][] = [];
  if (raw.embeddings !== undefined) {
    if (!Array.isArray(raw.embeddings)) {
      errs.push(`${at}（${raw.id}）：embeddings 需為陣列`);
      return null;
    }
    for (const vec of raw.embeddings) {
      if (!Array.isArray(vec) || !vec.every(isFiniteNum)) {
        errs.push(`${at}（${raw.id}）：embeddings 內含非數字向量`);
        return null;
      }
    }
    embeddings = raw.embeddings as number[][];
  }
  const e: Employee = {
    id: raw.id,
    name: raw.name,
    active: raw.active === undefined ? true : (raw.active as boolean),
    embeddings,
    embeddingModel: typeof raw.embeddingModel === 'string' ? raw.embeddingModel : '',
    createdAt: isFiniteNum(raw.createdAt) ? raw.createdAt : nowTs,
    updatedAt: isFiniteNum(raw.updatedAt) ? raw.updatedAt : isFiniteNum(raw.createdAt) ? raw.createdAt : nowTs
  };
  if (typeof raw.alias === 'string') e.alias = raw.alias;
  if (typeof raw.thumb === 'string') e.thumb = raw.thumb;
  return e;
}

function normalizePunch(raw: unknown, idx: number, errs: string[], fallbackDevice: string): PunchRecord | null {
  const at = `punches[${idx}]`;
  if (!isObj(raw)) {
    errs.push(`${at}：不是物件`);
    return null;
  }
  if (typeof raw.id !== 'string' || raw.id === '') {
    errs.push(`${at}：缺少 id`);
    return null;
  }
  if (typeof raw.employeeId !== 'string' || raw.employeeId === '') {
    errs.push(`${at}（${raw.id}）：缺少 employeeId`);
    return null;
  }
  if (raw.type !== 'in' && raw.type !== 'out') {
    errs.push(`${at}（${raw.id}）：type 需為 in / out`);
    return null;
  }
  if (!isFiniteNum(raw.ts)) {
    errs.push(`${at}（${raw.id}）：ts 需為數字`);
    return null;
  }
  const r: PunchRecord = {
    id: raw.id,
    employeeId: raw.employeeId,
    employeeName: typeof raw.employeeName === 'string' ? raw.employeeName : '',
    type: raw.type,
    ts: raw.ts,
    source: raw.source === 'finger' ? 'finger' : raw.source === 'manual' ? 'manual' : 'face',
    score: isFiniteNum(raw.score) ? Math.min(1, Math.max(0, raw.score)) : 0,
    deviceId: typeof raw.deviceId === 'string' && raw.deviceId ? raw.deviceId : fallbackDevice
  };
  if (typeof raw.employeeAlias === 'string') r.employeeAlias = raw.employeeAlias;
  if (typeof raw.simulated === 'boolean') r.simulated = raw.simulated;
  return r;
}

/** 驗證並正規化匯入資料（全有或全無：任何一筆不合法就整份拒絕） */
export function validateDump(dump: unknown, nowTs: number): { employees: Employee[]; punches: PunchRecord[] } {
  if (!isObj(dump)) throw new DbImportError('匯入資料不是有效的備份檔（需為 JSON 物件）');
  if (dump.version !== 1) throw new DbImportError(`不支援的備份版本：${String(dump.version)}（需為 1）`);
  if (!Array.isArray(dump.employees) || !Array.isArray(dump.punches)) {
    throw new DbImportError('匯入資料缺少 employees / punches 陣列');
  }
  const fallbackDevice = typeof dump.deviceId === 'string' && dump.deviceId ? dump.deviceId : 'imported';
  const errs: string[] = [];
  const employees: Employee[] = [];
  const punches: PunchRecord[] = [];
  dump.employees.forEach((e, i) => {
    const n = normalizeEmployee(e, i, errs, nowTs);
    if (n) employees.push(n);
  });
  dump.punches.forEach((p, i) => {
    const n = normalizePunch(p, i, errs, fallbackDevice);
    if (n) punches.push(n);
  });
  if (errs.length > 0) {
    const head = errs.slice(0, 5).join('；');
    const more = errs.length > 5 ? `（另有 ${errs.length - 5} 項錯誤）` : '';
    throw new DbImportError(`匯入資料驗證失敗：${head}${more}`);
  }
  return { employees, punches };
}

/* ═════════════════════════ 工具 ═════════════════════════ */

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

type LooseCursor = { value: PunchRecord; continue(): Promise<LooseCursor | null> };

/* ═════════════════════════ 主程式 ═════════════════════════ */

export async function openRepository(opts: OpenRepositoryOptions): Promise<RepositoryExt> {
  const name = opts.name ?? DB_NAME;
  const now = opts.now ?? (() => Date.now());
  const deviceId = opts.deviceId;

  if (typeof indexedDB === 'undefined' || !indexedDB) {
    throw new DbUnavailableError('此瀏覽器不支援或已封鎖 IndexedDB（無痕模式／儲存空間被停用？），無法儲存員工與打卡資料。');
  }

  let db: Db;
  try {
    db = await openDB<StudioDB>(name, DB_VERSION, {
      upgrade(database, oldVersion, newVersion, tx) {
        migrateSchema(database, oldVersion, newVersion, tx);
      },
      blocked() {
        console.warn('[db] 資料庫升級被另一個分頁擋住，請關閉其他 FaceClock 分頁');
      },
      blocking() {
        // 另一個分頁要升級：主動關閉連線讓路
        db?.close();
      }
    });
  } catch (e) {
    throw new DbUnavailableError(`無法開啟本機資料庫「${name}」：${errMsg(e)}（可能是無痕模式、儲存空間已滿或被封鎖）`, { cause: e });
  }

  /* —— onChange —— */
  const listeners = new Set<(kind: ChangeKind) => void>();
  function emit(kind: ChangeKind): void {
    for (const cb of [...listeners]) {
      try {
        cb(kind);
      } catch (e) {
        console.error('[db] onChange listener error', e);
      }
    }
  }

  async function scanPunches(first: Promise<LooseCursor | null>, keep: (p: PunchRecord) => boolean, limit: number): Promise<PunchRecord[]> {
    const out: PunchRecord[] = [];
    let cursor = await first;
    while (cursor) {
      if (keep(cursor.value)) {
        out.push(cursor.value);
        if (out.length >= limit) break;
      }
      cursor = await cursor.continue();
    }
    return out;
  }

  const repo: RepositoryExt = {
    deviceId,
    name,

    close() {
      listeners.clear();
      db.close();
    },

    /* ───────── employees ───────── */
    async listEmployees(o) {
      const all = await db.getAll('employees');
      const list = o?.includeInactive ? all : all.filter((e) => e.active);
      return list.sort((a, b) => a.createdAt - b.createdAt || a.name.localeCompare(b.name));
    },

    getEmployee(id) {
      return db.get('employees', id);
    },

    async putEmployee(e) {
      if (!e || typeof e.id !== 'string' || e.id === '') throw new Error('putEmployee：員工必須有 id');
      await db.put('employees', e);
      emit('employees');
    },

    async deleteEmployee(id) {
      await db.delete('employees', id);
      emit('employees');
    },

    /* ───────── punches ───────── */
    async addPunch(r) {
      if (!r || typeof r.id !== 'string' || r.id === '') throw new Error('addPunch：紀錄必須有 id');
      try {
        await db.add('punches', r);
      } catch (e) {
        if (e instanceof DOMException && e.name === 'ConstraintError') {
          throw new Error(`打卡紀錄 id 重複：${r.id}`, { cause: e });
        }
        throw e;
      }
      emit('punches');
    },

    async updatePunch(id, patch) {
      const tx = db.transaction('punches', 'readwrite');
      const existing = await tx.store.get(id);
      if (!existing) {
        tx.abort();
        await tx.done.catch(() => undefined);
        throw new Error(`找不到打卡紀錄：${id}`);
      }
      const next: Record<string, unknown> = { ...existing, ...patch, id };
      // patch 中值為 undefined 的欄位代表「移除」
      for (const k of Object.keys(next)) if (next[k] === undefined) delete next[k];
      await tx.store.put(next as unknown as PunchRecord);
      await tx.done;
      emit('punches');
    },

    async getLastPunch(employeeId) {
      const tx = db.transaction('punches');
      const range = IDBKeyRange.bound([employeeId, -Infinity], [employeeId, Infinity]);
      const cursor = await tx.store.index('employeeTs').openCursor(range, 'prev');
      return cursor?.value;
    },

    async listPunches(q: PunchQuery = {}) {
      const dir = (q.order ?? 'desc') === 'asc' ? 'next' : 'prev';
      const limit = q.limit && q.limit > 0 ? q.limit : Infinity;
      const lo = q.from ?? -Infinity;
      const hi = q.to ?? Infinity;
      if (lo > hi) return [];
      const keep = (p: PunchRecord) => q.employeeId === undefined || p.employeeId === q.employeeId;
      const tx = db.transaction('punches');
      if (q.employeeId !== undefined) {
        const range = IDBKeyRange.bound([q.employeeId, lo], [q.employeeId, hi]);
        return scanPunches(tx.store.index('employeeTs').openCursor(range, dir) as unknown as Promise<LooseCursor | null>, keep, limit);
      }
      const range = q.from === undefined && q.to === undefined ? null : IDBKeyRange.bound(lo, hi);
      return scanPunches(tx.store.index('ts').openCursor(range, dir) as unknown as Promise<LooseCursor | null>, keep, limit);
    },

    async countPunches() {
      return db.count('punches');
    },

    async clearPunches() {
      await db.clear('punches');
      emit('punches');
    },

    async clearAll() {
      const tx = db.transaction(['employees', 'punches', 'meta'], 'readwrite');
      await Promise.all([tx.objectStore('employees').clear(), tx.objectStore('punches').clear(), tx.objectStore('meta').clear()]);
      await tx.done;
      emit('employees');
      emit('punches');
    },

    /* ───────── meta ───────── */
    async getMeta<T = unknown>(key: string) {
      const row = await db.get('meta', key);
      return row?.value as T | undefined;
    },

    async setMeta(key, value) {
      await db.put('meta', { key, value });
    },

    /* ───────── 匯出 / 匯入 ───────── */
    async exportAll(o) {
      const tx = db.transaction(['employees', 'punches']);
      const [emps, punches] = await Promise.all([tx.objectStore('employees').getAll(), tx.objectStore('punches').index('ts').getAll()]);
      await tx.done;
      const employees = o?.includeThumbs
        ? emps
        : emps.map((e) => {
            const { thumb: _thumb, ...rest } = e;
            return rest as Employee;
          });
      return { version: 1, exportedAt: now(), deviceId, employees, punches };
    },

    async importAll(dump: DbDump, mode) {
      if (mode !== 'merge' && mode !== 'replace') throw new DbImportError(`未知的匯入模式：${String(mode)}`);
      const { employees, punches } = validateDump(dump, now());
      const tx = db.transaction(['employees', 'punches'], 'readwrite');
      const empStore = tx.objectStore('employees');
      const punchStore = tx.objectStore('punches');
      let empCount = 0;
      let punchCount = 0;
      try {
        if (mode === 'replace') {
          await Promise.all([empStore.clear(), punchStore.clear()]);
          await Promise.all([...employees.map((e) => empStore.put(e)), ...punches.map((p) => punchStore.put(p))]);
          empCount = employees.length;
          punchCount = punches.length;
        } else {
          for (const e of employees) {
            const existing = await empStore.get(e.id);
            if (!existing) {
              await empStore.put(e);
              empCount++;
            } else if (e.updatedAt > existing.updatedAt) {
              // 匯出預設不含縮圖：新資料沒帶縮圖時保留本機既有的
              await empStore.put(e.thumb === undefined && existing.thumb !== undefined ? { ...e, thumb: existing.thumb } : e);
              empCount++;
            }
          }
          for (const p of punches) {
            const existing = await punchStore.get(p.id);
            if (!existing) {
              await punchStore.put(p);
              punchCount++;
            }
          }
        }
        await tx.done;
      } catch (e) {
        try {
          tx.abort();
        } catch {
          /* 已經結束 */
        }
        await tx.done.catch(() => undefined);
        throw e;
      }
      if (empCount > 0 || mode === 'replace') emit('employees');
      if (punchCount > 0 || mode === 'replace') emit('punches');
      return { employees: empCount, punches: punchCount };
    },

    onChange(cb): Unsub {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    }
  };

  return repo;
}
