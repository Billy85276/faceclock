import { afterEach, describe, expect, it, vi } from 'vitest';
import 'fake-indexeddb/auto';
import { openDB } from 'idb';
import { DB_VERSION, DbImportError, DbUnavailableError, migrateSchema, openRepository, type RepositoryExt } from '../../src/core/db';
import type { DbDump } from '../../src/contracts';
import { makeClock, makeEmployee, makePunch, openTestDb, uniqueDbName } from './_data-layer-helpers';

const opened: RepositoryExt[] = [];
async function open(deviceId = 'dev-test', now?: () => number): Promise<RepositoryExt> {
  const db = await openTestDb(deviceId, now);
  opened.push(db);
  return db;
}
afterEach(() => {
  while (opened.length) opened.pop()?.close();
});

describe('db：員工 CRUD', () => {
  it('put / get / list / delete', async () => {
    const db = await open();
    const a = makeEmployee({ id: 'a', name: 'Alice', createdAt: 1 });
    const b = makeEmployee({ id: 'b', name: 'Bob', createdAt: 2 });
    await db.putEmployee(b);
    await db.putEmployee(a);
    expect((await db.getEmployee('a'))?.name).toBe('Alice');
    expect(await db.getEmployee('nope')).toBeUndefined();
    expect((await db.listEmployees()).map((e) => e.id)).toEqual(['a', 'b']); // 依建立時間
    await db.deleteEmployee('a');
    expect(await db.getEmployee('a')).toBeUndefined();
    await db.deleteEmployee('a'); // 刪除不存在的不會丟錯
  });

  it('putEmployee 以 id 覆寫更新', async () => {
    const db = await open();
    await db.putEmployee(makeEmployee({ id: 'a', name: '舊名' }));
    await db.putEmployee(makeEmployee({ id: 'a', name: '新名', alias: '' }));
    const list = await db.listEmployees();
    expect(list).toHaveLength(1);
    expect(list[0].name).toBe('新名');
  });

  it('listEmployees 預設排除停用者，includeInactive 才包含', async () => {
    const db = await open();
    await db.putEmployee(makeEmployee({ id: 'a', active: true, createdAt: 1 }));
    await db.putEmployee(makeEmployee({ id: 'b', active: false, createdAt: 2 }));
    expect((await db.listEmployees()).map((e) => e.id)).toEqual(['a']);
    expect((await db.listEmployees({ includeInactive: true })).map((e) => e.id)).toEqual(['a', 'b']);
  });

  it('沒有 id 的員工被拒絕', async () => {
    const db = await open();
    await expect(db.putEmployee({ ...makeEmployee(), id: '' })).rejects.toThrow();
  });

  it('向量（number[][]）原樣保存', async () => {
    const db = await open();
    const vec = Array.from({ length: 1024 }, (_, i) => i / 1024);
    await db.putEmployee(makeEmployee({ id: 'a', embeddings: [vec, vec.map((x) => x * 2)] }));
    const e = await db.getEmployee('a');
    expect(e?.embeddings).toHaveLength(2);
    expect(e?.embeddings[0]).toEqual(vec);
  });
});

describe('db：打卡紀錄與索引查詢', () => {
  it('addPunch 後可由 listPunches 讀回；重複 id 會被拒絕（不覆蓋）', async () => {
    const db = await open();
    const p = makePunch({ id: 'x1' });
    await db.addPunch(p);
    expect(await db.listPunches()).toEqual([p]);
    await expect(db.addPunch({ ...p, type: 'out' })).rejects.toThrow(/重複/);
    expect((await db.listPunches())[0].type).toBe('in');
  });

  it('getLastPunch：用 employeeId+ts 複合索引取最新一筆，且只看該員工', async () => {
    const db = await open();
    await db.addPunch(makePunch({ id: 'a1', employeeId: 'A', ts: 1000, type: 'in' }));
    await db.addPunch(makePunch({ id: 'a2', employeeId: 'A', ts: 3000, type: 'out' }));
    await db.addPunch(makePunch({ id: 'a3', employeeId: 'A', ts: 2000, type: 'in' }));
    await db.addPunch(makePunch({ id: 'b1', employeeId: 'B', ts: 9000, type: 'in' }));
    await db.addPunch(makePunch({ id: 'c1', employeeId: 'AA', ts: 99999, type: 'in' })); // 前綴相似的 id 不可混入
    expect((await db.getLastPunch('A'))?.id).toBe('a2');
    expect((await db.getLastPunch('B'))?.id).toBe('b1');
    expect(await db.getLastPunch('nobody')).toBeUndefined();
  });

  it('listPunches：預設新→舊；order/limit/from/to/employeeId 組合', async () => {
    const db = await open();
    const rows = [
      makePunch({ id: 'p1', employeeId: 'A', ts: 100 }),
      makePunch({ id: 'p2', employeeId: 'B', ts: 200 }),
      makePunch({ id: 'p3', employeeId: 'A', ts: 300 }),
      makePunch({ id: 'p4', employeeId: 'B', ts: 400 }),
      makePunch({ id: 'p5', employeeId: 'A', ts: 500 })
    ];
    for (const r of rows) await db.addPunch(r);
    const ids = async (q?: Parameters<typeof db.listPunches>[0]) => (await db.listPunches(q)).map((p) => p.id);

    expect(await ids()).toEqual(['p5', 'p4', 'p3', 'p2', 'p1']);
    expect(await ids({ order: 'asc' })).toEqual(['p1', 'p2', 'p3', 'p4', 'p5']);
    expect(await ids({ limit: 2 })).toEqual(['p5', 'p4']);
    expect(await ids({ order: 'asc', limit: 2 })).toEqual(['p1', 'p2']);
    expect(await ids({ from: 200, to: 400 })).toEqual(['p4', 'p3', 'p2']); // 含頭含尾
    expect(await ids({ from: 301 })).toEqual(['p5', 'p4']);
    expect(await ids({ to: 199 })).toEqual(['p1']);
    expect(await ids({ employeeId: 'A' })).toEqual(['p5', 'p3', 'p1']);
    expect(await ids({ employeeId: 'A', from: 200, order: 'asc' })).toEqual(['p3', 'p5']);
    expect(await ids({ employeeId: 'A', limit: 2 })).toEqual(['p5', 'p3']); // limit 套用在過濾之後
    expect(await ids({ employeeId: 'B', from: 300 })).toEqual(['p4']);
    expect(await ids({ from: 500, to: 100 })).toEqual([]); // 反向區間
    expect(await ids({ employeeId: 'nobody' })).toEqual([]);
  });

  it('countPunches：回傳總筆數', async () => {
    const db = await open();
    expect(await db.countPunches()).toBe(0);
    await db.addPunch(makePunch());
    await db.addPunch(makePunch());
    expect(await db.countPunches()).toBe(2);
  });

  it('updatePunch：合併欄位、id 不可變、undefined 代表移除欄位、不存在則丟錯', async () => {
    const db = await open();
    await db.addPunch(makePunch({ id: 'p1', employeeAlias: '阿明', score: 0.5 }));
    await db.updatePunch('p1', { score: 0.8, employeeAlias: undefined, id: 'hacked' } as never);
    const [p] = await db.listPunches();
    expect(p.id).toBe('p1');
    expect(p.score).toBe(0.8);
    expect('employeeAlias' in p).toBe(false);
    await expect(db.updatePunch('missing', { score: 1 })).rejects.toThrow(/找不到/);
  });

  it('clearPunches 只清打卡紀錄；clearAll 清員工 / 紀錄 / meta', async () => {
    const db = await open();
    await db.putEmployee(makeEmployee({ id: 'a' }));
    await db.addPunch(makePunch());
    await db.setMeta('k', 1);
    await db.clearPunches();
    expect(await db.listPunches()).toEqual([]);
    expect(await db.listEmployees()).toHaveLength(1);
    expect(await db.getMeta('k')).toBe(1);
    await db.addPunch(makePunch());
    await db.clearAll();
    expect(await db.listPunches()).toEqual([]);
    expect(await db.listEmployees({ includeInactive: true })).toEqual([]);
    expect(await db.getMeta('k')).toBeUndefined();
  });

  it('meta：任意值往返與覆寫', async () => {
    const db = await open();
    expect(await db.getMeta('x')).toBeUndefined();
    await db.setMeta('x', { a: [1, 2], b: 'z' });
    expect(await db.getMeta('x')).toEqual({ a: [1, 2], b: 'z' });
    await db.setMeta('x', 5);
    expect(await db.getMeta<number>('x')).toBe(5);
  });
});

describe('db：onChange', () => {
  it('每次寫入後觸發，種類正確；取消訂閱後不再觸發', async () => {
    const db = await open();
    const events: string[] = [];
    const unsub = db.onChange((k) => events.push(k));
    await db.putEmployee(makeEmployee({ id: 'a' }));
    await db.addPunch(makePunch({ id: 'p1' }));
    await db.updatePunch('p1', { score: 0.1 });
    await db.deleteEmployee('a');
    await db.clearPunches();
    expect(events).toEqual(['employees', 'punches', 'punches', 'employees', 'punches']);
    unsub();
    await db.addPunch(makePunch());
    expect(events).toHaveLength(5);
  });

  it('寫入失敗不觸發；訂閱者丟例外不影響寫入與其他訂閱者', async () => {
    const db = await open();
    const spy = vi.fn();
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    db.onChange(() => {
      throw new Error('listener boom');
    });
    db.onChange(spy);
    await db.addPunch(makePunch({ id: 'p1' }));
    expect(spy).toHaveBeenCalledTimes(1);
    await expect(db.addPunch(makePunch({ id: 'p1' }))).rejects.toThrow();
    expect(spy).toHaveBeenCalledTimes(1);
    err.mockRestore();
  });

});

describe('db：exportAll / importAll', () => {
  async function seed(db: RepositoryExt) {
    await db.putEmployee(makeEmployee({ id: 'a', name: 'Alice', thumb: 'data:image/jpeg;base64,AAA', updatedAt: 100 }));
    await db.putEmployee(makeEmployee({ id: 'b', name: 'Bob', active: false, updatedAt: 100 }));
    await db.addPunch(makePunch({ id: 'p1', employeeId: 'a', ts: 300 }));
    await db.addPunch(makePunch({ id: 'p2', employeeId: 'a', ts: 100 }));
  }

  it('exportAll：預設不含縮圖，includeThumbs 才含；含停用員工；紀錄依 ts 升冪；帶 deviceId/version', async () => {
    const clock = makeClock(5555);
    const db = await open('dev-xyz', clock.now);
    await seed(db);
    const d = await db.exportAll();
    expect(d.version).toBe(1);
    expect(d.deviceId).toBe('dev-xyz');
    expect(d.exportedAt).toBe(5555);
    expect(d.employees.map((e) => e.id).sort()).toEqual(['a', 'b']);
    expect(d.employees.every((e) => !('thumb' in e))).toBe(true);
    expect(d.employees[0].embeddings.length).toBeGreaterThan(0); // 向量保留（備份還原用）
    expect(d.punches.map((p) => p.id)).toEqual(['p2', 'p1']);
    const withThumbs = await db.exportAll({ includeThumbs: true });
    expect(withThumbs.employees.find((e) => e.id === 'a')?.thumb).toBe('data:image/jpeg;base64,AAA');
    // 匯出內容可直接 JSON 化
    expect(() => JSON.stringify(d)).not.toThrow();
  });

  it('importAll replace：完全取代員工與紀錄（meta 不動）', async () => {
    const src = await open('src');
    await seed(src);
    const dump = await src.exportAll({ includeThumbs: true });

    const dst = await open('dst');
    await dst.putEmployee(makeEmployee({ id: 'zzz' }));
    await dst.addPunch(makePunch({ id: 'old' }));
    await dst.setMeta('keep', 'me');
    const events: string[] = [];
    dst.onChange((k) => events.push(k));
    expect(await dst.importAll(dump, 'replace')).toEqual({ employees: 2, punches: 2 });
    expect((await dst.listEmployees({ includeInactive: true })).map((e) => e.id).sort()).toEqual(['a', 'b']);
    expect((await dst.listPunches({ order: 'asc' })).map((p) => p.id)).toEqual(['p2', 'p1']);
    expect(await dst.getMeta('keep')).toBe('me');
    expect(await dst.countPunches()).toBe(2);
    expect(events.sort()).toEqual(['employees', 'punches']);
  });

  it('importAll merge：以 id 為鍵；員工 updatedAt 較新者勝；沒帶縮圖時保留本機縮圖；新增的會加入', async () => {
    const dst = await open();
    await dst.putEmployee(makeEmployee({ id: 'a', name: '本機名', thumb: 'LOCAL-THUMB', updatedAt: 200 }));
    await dst.putEmployee(makeEmployee({ id: 'c', name: 'C本機', updatedAt: 50 }));
    const dump: DbDump = {
      version: 1,
      exportedAt: 1,
      deviceId: 'other',
      employees: [
        makeEmployee({ id: 'a', name: '舊資料', updatedAt: 100 }), // 較舊 → 不覆蓋
        makeEmployee({ id: 'c', name: 'C新資料', updatedAt: 90 }), // 較新 → 覆蓋，但保留本機縮圖
        makeEmployee({ id: 'd', name: 'D新增', updatedAt: 1 })
      ],
      punches: []
    };
    await dst.putEmployee(makeEmployee({ id: 'c', name: 'C本機', thumb: 'C-THUMB', updatedAt: 50 }));
    const r = await dst.importAll(dump, 'merge');
    expect(r).toEqual({ employees: 2, punches: 0 });
    expect((await dst.getEmployee('a'))?.name).toBe('本機名');
    const c = await dst.getEmployee('c');
    expect(c?.name).toBe('C新資料');
    expect(c?.thumb).toBe('C-THUMB');
    expect((await dst.getEmployee('d'))?.name).toBe('D新增');
  });

  it('importAll merge：打卡紀錄已存在者（同 id）保留本機版本，只新增沒有的', async () => {
    const dst = await open();
    await dst.addPunch(makePunch({ id: 'same', ts: 30, score: 0.5 }));
    await dst.addPunch(makePunch({ id: 'local-only', ts: 20 }));
    const dump: DbDump = {
      version: 1,
      exportedAt: 1,
      deviceId: 'other',
      employees: [],
      punches: [makePunch({ id: 'same', ts: 30, score: 0.9 }), makePunch({ id: 'brand-new', ts: 40 })]
    };
    expect(await dst.importAll(dump, 'merge')).toEqual({ employees: 0, punches: 1 });
    const byId = new Map((await dst.listPunches()).map((p) => [p.id, p]));
    expect(byId.get('same')?.score).toBe(0.5);
    expect(byId.has('brand-new')).toBe(true);
    expect(byId.size).toBe(3);
  });

  it('importAll 驗證結構：非法資料整份拒絕且不改動任何東西（全有或全無）', async () => {
    const db = await open();
    await db.putEmployee(makeEmployee({ id: 'keep' }));
    await db.addPunch(makePunch({ id: 'keep-p' }));
    const bad: unknown[] = [
      null,
      'str',
      { version: 2, employees: [], punches: [] },
      { version: 1, employees: 'x', punches: [] },
      { version: 1, employees: [], punches: {} },
      { version: 1, employees: [{ name: 'no id' }], punches: [] },
      { version: 1, employees: [{ id: 'e', name: 'x', embeddings: [['a']] }], punches: [] },
      { version: 1, employees: [], punches: [{ id: 'p', employeeId: 'e', type: 'sideways', ts: 1 }] },
      { version: 1, employees: [], punches: [{ id: 'p', employeeId: 'e', type: 'in', ts: 'yesterday' }] },
      // 前面一筆合法、後面一筆不合法：整份都不能寫入
      { version: 1, employees: [{ id: 'new-e', name: 'ok' }], punches: [{ id: 'p', employeeId: 'e', type: 'in', ts: NaN }] }
    ];
    for (const dump of bad) {
      for (const mode of ['merge', 'replace'] as const) {
        await expect(db.importAll(dump as DbDump, mode), JSON.stringify(dump)).rejects.toBeInstanceOf(DbImportError);
      }
    }
    expect((await db.listEmployees({ includeInactive: true })).map((e) => e.id)).toEqual(['keep']);
    expect((await db.listPunches()).map((p) => p.id)).toEqual(['keep-p']);
    await expect(db.importAll({ version: 1, exportedAt: 0, deviceId: 'x', employees: [], punches: [] }, 'bogus' as never)).rejects.toThrow();
  });

  it('importAll 會補齊缺漏的選填欄位（active 預設 true、punch score/deviceId）', async () => {
    const db = await open();
    await db.importAll(
      {
        version: 1,
        exportedAt: 0,
        deviceId: 'src-device',
        employees: [{ id: 'e1', name: 'N' } as never],
        punches: [{ id: 'p1', employeeId: 'e1', type: 'out', ts: 5 } as never]
      },
      'replace'
    );
    expect((await db.getEmployee('e1'))?.active).toBe(true);
    const [p] = await db.listPunches();
    expect(p).toMatchObject({ score: 0, deviceId: 'src-device', source: 'face', employeeName: '' });
  });

  it('匯出 → 匯入 往返等價（replace）', async () => {
    const a = await open('a');
    await seed(a);
    const dump = JSON.parse(JSON.stringify(await a.exportAll({ includeThumbs: true }))) as DbDump;
    const b = await open('b');
    await b.importAll(dump, 'replace');
    const again = await b.exportAll({ includeThumbs: true });
    expect(again.employees.sort((x, y) => x.id.localeCompare(y.id))).toEqual(dump.employees.sort((x, y) => x.id.localeCompare(y.id)));
    expect(again.punches).toEqual(dump.punches);
  });
});

describe('db：開啟 / 遷移 / 不可用', () => {
  it('資料持久：關閉後以同名重新開啟仍讀得到資料', async () => {
    const name = uniqueDbName();
    const a = await openRepository({ deviceId: 'd', name });
    await a.putEmployee(makeEmployee({ id: 'persist' }));
    await a.addPunch(makePunch({ id: 'pp' }));
    a.close();
    const b = await openRepository({ deviceId: 'd', name });
    opened.push(b);
    expect((await b.getEmployee('persist'))?.id).toBe('persist');
    expect((await b.getLastPunch('emp-1'))?.id).toBe('pp');
  });

  it('建立的資料表與索引符合規格', async () => {
    const name = uniqueDbName();
    const repo = await openRepository({ deviceId: 'd', name });
    repo.close();
    const raw = await openDB(name);
    expect(raw.version).toBe(DB_VERSION);
    expect(Array.from(raw.objectStoreNames).sort()).toEqual(['employees', 'meta', 'punches']);
    const tx = raw.transaction(['employees', 'punches', 'meta']);
    expect(tx.objectStore('employees').keyPath).toBe('id');
    expect(tx.objectStore('meta').keyPath).toBe('key');
    const punches = tx.objectStore('punches');
    expect(punches.keyPath).toBe('id');
    expect(Array.from(punches.indexNames).sort()).toEqual(['employeeId', 'employeeTs', 'ts']);
    expect(punches.index('employeeTs').keyPath).toEqual(['employeeId', 'ts']);
    raw.close();
  });

  it('遷移是冪等的：在已有部分結構與資料的資料庫上補齊索引，不丟資料', async () => {
    const name = uniqueDbName();
    // 模擬「早期版本」：punches 只有 ts 索引、缺 meta store，但已有資料
    const legacy = await openDB(name, 1, {
      upgrade(db) {
        db.createObjectStore('employees', { keyPath: 'id' }).put(makeEmployee({ id: 'legacy-emp' }));
        const p = db.createObjectStore('punches', { keyPath: 'id' });
        p.createIndex('ts', 'ts');
        p.put(makePunch({ id: 'legacy-p', employeeId: 'legacy-emp', ts: 42 }));
      }
    });
    legacy.close();
    // 升級到下一版：migrateSchema 只會建立「缺少的」東西
    const upgraded = await openDB(name, 2, {
      upgrade(db, _old, newVersion, tx) {
        migrateSchema(db as never, 0, newVersion, tx as never);
      }
    });
    expect(Array.from(upgraded.objectStoreNames).sort()).toEqual(['employees', 'meta', 'punches']);
    const tx = upgraded.transaction(['punches', 'employees']);
    expect(Array.from(tx.objectStore('punches').indexNames).sort()).toEqual(['employeeId', 'employeeTs', 'ts']);
    expect(await tx.objectStore('punches').index('employeeTs').get(['legacy-emp', 42])).toMatchObject({ id: 'legacy-p' });
    expect((await tx.objectStore('employees').get('legacy-emp'))?.id).toBe('legacy-emp');
    upgraded.close();
  });

  it('IndexedDB 不存在時拋出可理解的 DbUnavailableError', async () => {
    const saved = (globalThis as { indexedDB?: IDBFactory }).indexedDB;
    (globalThis as { indexedDB?: IDBFactory }).indexedDB = undefined;
    try {
      const err = await openRepository({ deviceId: 'd', name: uniqueDbName() }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(DbUnavailableError);
      expect((err as Error).message).toContain('IndexedDB');
    } finally {
      (globalThis as { indexedDB?: IDBFactory }).indexedDB = saved;
    }
  });

  it('開啟時被拒絕（例如被封鎖 / 無痕）→ DbUnavailableError 並保留 cause', async () => {
    const real = indexedDB.open.bind(indexedDB);
    const boom = new DOMException('The operation is insecure.', 'SecurityError');
    (indexedDB as { open: unknown }).open = () => {
      throw boom;
    };
    try {
      const err = await openRepository({ deviceId: 'd', name: uniqueDbName() }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(DbUnavailableError);
      expect((err as Error).message).toContain('無法開啟本機資料庫');
      expect((err as Error & { cause?: unknown }).cause).toBe(boom);
    } finally {
      (indexedDB as { open: unknown }).open = real;
    }
  });
});
