import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPunchService, decidePunchType, logicalDayKey } from '../../src/core/punch-service';
import type { PunchOutcome, RecognitionEvent } from '../../src/contracts';
import { createTestLogger, makeClock, makeEmployee, makePunch, makeSettings, openTestDb, seqUuid } from './_data-layer-helpers';
import type { RepositoryExt } from '../../src/core/db';

const SEC = 1000;
const local = (y: number, mo: number, d: number, h = 0, mi = 0, s = 0, ms = 0) => new Date(y, mo - 1, d, h, mi, s, ms).getTime();

const opened: RepositoryExt[] = [];
afterEach(() => {
  while (opened.length) opened.pop()?.close();
});

async function setup(opts: { start?: number; settings?: Parameters<typeof makeSettings>[0] } = {}) {
  const db = await openTestDb('dev-1');
  opened.push(db);
  const clock = makeClock(opts.start ?? local(2026, 12, 3, 9, 0, 0));
  const settings = makeSettings(opts.settings);
  const log = createTestLogger();
  const svc = createPunchService({ db, settings, log, deviceId: 'dev-1', now: clock.now, uuid: seqUuid('rec') });
  const alice = makeEmployee({ id: 'alice', name: '王阿明', alias: '阿明' });
  await db.putEmployee(alice);
  const bob = makeEmployee({ id: 'bob', name: 'Bob Chen', alias: '', createdAt: 2 });
  await db.putEmployee(bob);
  return { db, clock, settings, log, svc, alice, bob };
}

const ev = (employeeId: string | null, over: Partial<RecognitionEvent> = {}): RecognitionEvent => ({ source: 'face', ts: 0, employeeId, score: 0.93, ...over });

function expectPunched(o: PunchOutcome) {
  expect(o.kind).toBe('punched');
  if (o.kind !== 'punched') throw new Error('not punched');
  return o;
}
function expectCooldown(o: PunchOutcome) {
  expect(o.kind).toBe('cooldown');
  if (o.kind !== 'cooldown') throw new Error('not cooldown');
  return o;
}

describe('純函式：logicalDayKey / decidePunchType', () => {
  it('以 dayStartHour 為界：凌晨 4 點前算前一天', () => {
    expect(logicalDayKey(local(2026, 12, 4, 3, 59, 59, 999), 4)).toBe(logicalDayKey(local(2026, 12, 3, 12), 4));
    expect(logicalDayKey(local(2026, 12, 4, 4, 0, 0, 0), 4)).not.toBe(logicalDayKey(local(2026, 12, 3, 12), 4));
    expect(logicalDayKey(local(2026, 12, 4, 4, 0, 0, 0), 4)).toBe(logicalDayKey(local(2026, 12, 4, 23, 59), 4));
  });
  it('dayStartHour=0 即一般日曆日；跨月跨年也正確', () => {
    expect(logicalDayKey(local(2026, 12, 31, 23, 59), 0)).not.toBe(logicalDayKey(local(2027, 1, 1, 0, 0), 0));
    expect(logicalDayKey(local(2027, 1, 1, 3, 0), 4)).toBe(logicalDayKey(local(2026, 12, 31, 10, 0), 4));
  });
  it('decidePunchType：無紀錄 → in；同日相反；隔日 → in', () => {
    const t = local(2026, 12, 3, 9);
    expect(decidePunchType(undefined, t, 4)).toBe('in');
    expect(decidePunchType(makePunch({ type: 'in', ts: t }), t + 3_600_000, 4)).toBe('out');
    expect(decidePunchType(makePunch({ type: 'out', ts: t }), t + 3_600_000, 4)).toBe('in');
    expect(decidePunchType(makePunch({ type: 'in', ts: t }), t + 24 * 3_600_000, 4)).toBe('in');
  });
});

describe('PunchService：基本打卡', () => {
  it('第一次打卡 = 上班；紀錄含快照、deviceId，並已寫入本機', async () => {
    const { svc, db, clock } = await setup();
    const out = expectPunched(await svc.handleRecognition(ev('alice', { score: 0.91 })));
    expect(out.employee.id).toBe('alice');
    expect(out.record).toEqual({
      id: 'rec-0001',
      employeeId: 'alice',
      employeeName: '王阿明',
      employeeAlias: '阿明',
      type: 'in',
      ts: clock.now(),
      source: 'face',
      score: 0.91,
      deviceId: 'dev-1'
    });
    expect('simulated' in out.record).toBe(false);
    expect(await db.listPunches()).toEqual([out.record]);
  });

  it('沒有代稱的員工不會寫入空欄位', async () => {
    const { svc, db } = await setup();
    const out = expectPunched(await svc.handleRecognition(ev('bob')));
    expect('employeeAlias' in out.record).toBe(false);
    expect(await db.getLastPunch('bob')).toEqual(out.record);
  });

  it('打卡時間取自服務時鐘，不是事件上的 ts；分數夾在 0..1', async () => {
    const { svc, clock } = await setup();
    const a = expectPunched(await svc.handleRecognition(ev('alice', { ts: 12345, score: 1.7 })));
    expect(a.record.ts).toBe(clock.now());
    expect(a.record.score).toBe(1);
    clock.advance(40 * SEC);
    const b = expectPunched(await svc.handleRecognition(ev('alice', { score: Number.NaN })));
    expect(b.record.score).toBe(0);
  });

  it('來源（face / finger）會記錄到紀錄上', async () => {
    const { svc } = await setup();
    const out = expectPunched(await svc.handleRecognition(ev('alice', { source: 'finger' })));
    expect(out.record.source).toBe('finger');
  });

  it('上班 → 下班 → 上班 依序切換', async () => {
    const { svc, clock } = await setup();
    const types: string[] = [];
    for (let i = 0; i < 4; i++) {
      types.push(expectPunched(await svc.handleRecognition(ev('alice'))).record.type);
      clock.advance(2 * 3_600_000);
    }
    expect(types).toEqual(['in', 'out', 'in', 'out']);
  });

  it('不同員工的狀態互不影響', async () => {
    const { svc, clock } = await setup();
    expectPunched(await svc.handleRecognition(ev('alice')));
    clock.advance(5 * SEC);
    const b = expectPunched(await svc.handleRecognition(ev('bob')));
    expect(b.record.type).toBe('in');
  });

  it('資料庫寫入失敗會拋出（不吞掉），且之後的打卡仍可進行（鎖已釋放）', async () => {
    const { svc, db, clock } = await setup();
    const real = db.addPunch.bind(db);
    let fail = true;
    db.addPunch = async (r) => {
      if (fail) throw new Error('QuotaExceededError');
      return real(r);
    };
    await expect(svc.handleRecognition(ev('alice'))).rejects.toThrow('QuotaExceededError');
    expect(await db.listPunches()).toHaveLength(0);
    fail = false;
    clock.advance(1 * SEC);
    expectPunched(await svc.handleRecognition(ev('alice')));
  });
});

describe('PunchService：未登錄 / 停用', () => {
  it('employeeId === null → unknown（帶分數），不寫入', async () => {
    const { svc, db } = await setup();
    expect(await svc.handleRecognition(ev(null, { score: 0.42 }))).toEqual({ kind: 'unknown', score: 0.42 });
    expect(await db.listPunches()).toHaveLength(0);
  });

  it('employeeId 為空字串也視為 unknown', async () => {
    const { svc } = await setup();
    expect((await svc.handleRecognition(ev(''))).kind).toBe('unknown');
  });

  it('員工不存在 → unknown', async () => {
    const { svc, db } = await setup();
    expect((await svc.handleRecognition(ev('ghost'))).kind).toBe('unknown');
    expect(await db.listPunches()).toHaveLength(0);
  });

  it('員工停用 → unknown；恢復啟用後可以打卡', async () => {
    const { svc, db, alice } = await setup();
    await db.putEmployee({ ...alice, active: false });
    expect((await svc.handleRecognition(ev('alice'))).kind).toBe('unknown');
    expect(await db.listPunches()).toHaveLength(0);
    await db.putEmployee({ ...alice, active: true });
    expectPunched(await svc.handleRecognition(ev('alice')));
  });

  it('simulate 對不存在 / 停用的員工也回 unknown', async () => {
    const { svc, db, alice } = await setup();
    expect((await svc.simulate('ghost')).kind).toBe('unknown');
    await db.putEmployee({ ...alice, active: false });
    expect((await svc.simulate('alice')).kind).toBe('unknown');
  });
});

describe('PunchService：冷卻', () => {
  it('邊界：29.999 秒 → 冷卻；30.000 秒 → 放行', async () => {
    const { svc, db, clock } = await setup();
    const first = expectPunched(await svc.handleRecognition(ev('alice')));
    clock.advance(29_999);
    const cd = expectCooldown(await svc.handleRecognition(ev('alice')));
    expect(cd.remainingMs).toBe(1);
    expect(cd.totalMs).toBe(30_000);
    expect(cd.lastPunch).toEqual(first.record);
    expect(cd.employee.id).toBe('alice');
    expect(await db.listPunches()).toHaveLength(1); // 不寫入

    clock.advance(1); // 剛好 30.000 秒
    const second = expectPunched(await svc.handleRecognition(ev('alice')));
    expect(second.record.type).toBe('out');
  });

  it('冷卻期間剩餘時間遞減；冷卻不會切換上下班狀態', async () => {
    const { svc, clock } = await setup();
    expectPunched(await svc.handleRecognition(ev('alice'))); // in
    clock.advance(10 * SEC);
    expect(expectCooldown(await svc.handleRecognition(ev('alice'))).remainingMs).toBe(20_000);
    clock.advance(10 * SEC);
    expect(expectCooldown(await svc.handleRecognition(ev('alice'))).remainingMs).toBe(10_000);
    clock.advance(10 * SEC);
    // 若冷卻曾被誤當成一次打卡，這裡會變成 in
    expect(expectPunched(await svc.handleRecognition(ev('alice'))).record.type).toBe('out');
  });

  it('冷卻只針對同一位員工', async () => {
    const { svc, clock } = await setup();
    expectPunched(await svc.handleRecognition(ev('alice')));
    clock.advance(1 * SEC);
    expectCooldown(await svc.handleRecognition(ev('alice')));
    expectPunched(await svc.handleRecognition(ev('bob')));
  });

  it('冷卻秒數讀取目前設定（可即時調整，如 15 / 60 秒）', async () => {
    const { svc, settings, clock } = await setup({ settings: { behavior: { cooldownSec: 15 } } });
    expectPunched(await svc.handleRecognition(ev('alice')));
    clock.advance(14_999);
    expect(expectCooldown(await svc.handleRecognition(ev('alice'))).totalMs).toBe(15_000);
    clock.advance(1);
    expectPunched(await svc.handleRecognition(ev('alice')));
    settings.set({ behavior: { cooldownSec: 60 } });
    clock.advance(59_999);
    expect(expectCooldown(await svc.handleRecognition(ev('alice'))).totalMs).toBe(60_000);
    clock.advance(1);
    expectPunched(await svc.handleRecognition(ev('alice')));
  });

  it('上一筆在「未來」（裝置時鐘倒退）→ 不鎖死員工，放行並警告', async () => {
    const { svc, db, clock, log } = await setup();
    await db.addPunch(makePunch({ id: 'future', employeeId: 'alice', type: 'in', ts: clock.now() + 3_600_000 }));
    const out = expectPunched(await svc.handleRecognition(ev('alice')));
    expect(out.record.type).toBe('out'); // 邏輯日相同、上一筆是 in → 切換為 out
    expect(log.entries.some((e) => e.level === 'warn')).toBe(true);
  });
});

describe('PunchService：換日規則（dayStartHour）', () => {
  it('忘記下班：前一天最後一筆是上班，隔天第一筆仍是上班', async () => {
    const { svc, db } = await setup({ start: local(2026, 12, 3, 18, 0, 0) });
    expectPunched(await svc.handleRecognition(ev('alice'))); // 12/3 18:00 in（之後忘了打下班）
    const next = local(2026, 12, 4, 9, 0, 0);
    const clock2 = makeClock(next);
    const svc2 = createPunchService({ db, settings: makeSettings(), log: createTestLogger(), deviceId: 'dev-1', now: clock2.now, uuid: seqUuid('b') });
    expect(expectPunched(await svc2.handleRecognition(ev('alice'))).record.type).toBe('in');
  });

  it('跨午夜但仍在同一邏輯日（凌晨 4 點前）→ 照常切換成下班', async () => {
    const { svc, clock } = await setup({ start: local(2026, 12, 3, 22, 0, 0) });
    expect(expectPunched(await svc.handleRecognition(ev('alice'))).record.type).toBe('in');
    clock.set(local(2026, 12, 4, 1, 30, 0));
    expect(expectPunched(await svc.handleRecognition(ev('alice'))).record.type).toBe('out');
  });

  it('邊界：03:59:xx 屬於前一天；04:00:00 起算新的一天', async () => {
    const { svc, clock } = await setup({ start: local(2026, 12, 4, 3, 59, 0) });
    expect(expectPunched(await svc.handleRecognition(ev('alice'))).record.type).toBe('in'); // 邏輯日 12/3
    clock.set(local(2026, 12, 4, 4, 0, 0)); // 已過冷卻、且跨過 04:00 → 新的一天 → in（而不是 out）
    expect(expectPunched(await svc.handleRecognition(ev('alice'))).record.type).toBe('in');
    clock.set(local(2026, 12, 4, 4, 1, 0)); // 與上一筆同一邏輯日 → out
    expect(expectPunched(await svc.handleRecognition(ev('alice'))).record.type).toBe('out');
  });

  it('dayStartHour 可調：設 6 時，05:30 與 06:30 屬於不同邏輯日', async () => {
    const { svc, clock } = await setup({ start: local(2026, 12, 4, 5, 30, 0), settings: { behavior: { dayStartHour: 6 } } });
    expect(expectPunched(await svc.handleRecognition(ev('alice'))).record.type).toBe('in');
    clock.set(local(2026, 12, 4, 6, 30, 0));
    expect(expectPunched(await svc.handleRecognition(ev('alice'))).record.type).toBe('in');
  });

  it('dayStartHour = 0：午夜即換日', async () => {
    const { svc, clock } = await setup({ start: local(2026, 12, 3, 23, 50, 0), settings: { behavior: { dayStartHour: 0 } } });
    expect(expectPunched(await svc.handleRecognition(ev('alice'))).record.type).toBe('in');
    clock.set(local(2026, 12, 4, 0, 10, 0));
    expect(expectPunched(await svc.handleRecognition(ev('alice'))).record.type).toBe('in');
  });

  it('nextTypeFor：無紀錄 → in；之後 → out；隔日 → in；可指定時間；不寫入', async () => {
    const { svc, db, clock } = await setup();
    expect(await svc.nextTypeFor('alice')).toBe('in');
    expectPunched(await svc.handleRecognition(ev('alice')));
    expect(await svc.nextTypeFor('alice')).toBe('out');
    expect(await svc.nextTypeFor('alice', clock.now() + 3 * 3_600_000)).toBe('out');
    expect(await svc.nextTypeFor('alice', clock.now() + 24 * 3_600_000)).toBe('in');
    expect(await svc.nextTypeFor('alice', local(2026, 12, 4, 3, 0, 0))).toBe('out'); // 仍是 12/3 邏輯日
    expect(await svc.nextTypeFor('alice', local(2026, 12, 4, 4, 0, 0))).toBe('in');
    expect(await db.listPunches()).toHaveLength(1);
  });
});

describe('PunchService：並發互斥', () => {
  it('同一員工兩個幾乎同時的事件：只寫一筆，另一個回冷卻', async () => {
    const { svc, db } = await setup();
    const [a, b] = await Promise.all([svc.handleRecognition(ev('alice')), svc.handleRecognition(ev('alice'))]);
    const kinds = [a.kind, b.kind].sort();
    expect(kinds).toEqual(['cooldown', 'punched']);
    expect(await db.listPunches()).toHaveLength(1);
  });

  it('同一員工 10 個並發事件（含模擬）→ 恰好 1 筆；順序為先到先處理', async () => {
    const { svc, db } = await setup();
    const results = await Promise.all([
      svc.handleRecognition(ev('alice')),
      ...Array.from({ length: 8 }, () => svc.handleRecognition(ev('alice'))),
      svc.simulate('alice')
    ]);
    expect(results.filter((r) => r.kind === 'punched')).toHaveLength(1);
    expect(results.filter((r) => r.kind === 'cooldown')).toHaveLength(9);
    expect(results[0].kind).toBe('punched'); // 第一個送出的拿到打卡
    expect(await db.listPunches()).toHaveLength(1);
  });

  it('不同員工的事件可同時處理，各寫各的', async () => {
    const { svc, db } = await setup();
    const [a, b] = await Promise.all([svc.handleRecognition(ev('alice')), svc.handleRecognition(ev('bob'))]);
    expect([a.kind, b.kind]).toEqual(['punched', 'punched']);
    expect(await db.listPunches()).toHaveLength(2);
  });

  it('前一個事件失敗不會卡住同一員工的後續事件', async () => {
    const { svc, db, clock } = await setup();
    const real = db.getLastPunch.bind(db);
    let calls = 0;
    db.getLastPunch = async (id) => {
      if (calls++ === 0) throw new Error('read failed');
      return real(id);
    };
    const [a, b] = await Promise.allSettled([svc.handleRecognition(ev('alice')), svc.handleRecognition(ev('alice'))]);
    expect(a.status).toBe('rejected');
    expect(b.status).toBe('fulfilled');
    clock.advance(SEC);
  });
});

describe('PunchService：simulate', () => {
  it('標記 simulated=true、score=1、source=face；其餘規則相同', async () => {
    const { svc, db } = await setup();
    const out = expectPunched(await svc.simulate('alice'));
    expect(out.record).toMatchObject({ simulated: true, score: 1, source: 'face', type: 'in', employeeName: '王阿明' });
    expect(await db.listPunches()).toHaveLength(1);
  });

  it('預設遵守冷卻；ignoreCooldown 才可連續打卡（仍照切換規則）', async () => {
    const { svc, db, clock } = await setup();
    expectPunched(await svc.simulate('alice'));
    clock.advance(1 * SEC);
    expect((await svc.simulate('alice')).kind).toBe('cooldown');
    expect((await svc.simulate('alice', { ignoreCooldown: false })).kind).toBe('cooldown');
    const forced = expectPunched(await svc.simulate('alice', { ignoreCooldown: true }));
    expect(forced.record.type).toBe('out');
    expect(await db.listPunches()).toHaveLength(2);
  });

  it('可指定 type（覆蓋自動切換）', async () => {
    const { svc, clock } = await setup();
    expect(expectPunched(await svc.simulate('alice', { type: 'out' })).record.type).toBe('out');
    clock.advance(40 * SEC);
    expect(expectPunched(await svc.simulate('alice', { type: 'out' })).record.type).toBe('out');
    clock.advance(40 * SEC);
    expect(expectPunched(await svc.simulate('alice')).record.type).toBe('in'); // 自動：上一筆 out → in
  });

  it('模擬與真實事件共用同一把鎖與同一份狀態', async () => {
    const { svc, db } = await setup();
    const [a, b] = await Promise.all([svc.simulate('alice'), svc.handleRecognition(ev('alice'))]);
    expect([a.kind, b.kind]).toEqual(['punched', 'cooldown']);
    expect(await db.listPunches()).toHaveLength(1);
  });
});

describe('PunchService：寫入本機後才放行', () => {
  it('打卡完成當下紀錄已在 IndexedDB（回傳前就寫好了）', async () => {
    const { svc, db } = await setup();
    const spy = vi.spyOn(db, 'addPunch');
    const out = expectPunched(await svc.handleRecognition(ev('alice')));
    expect(spy).toHaveBeenCalledTimes(1);
    expect((await db.getLastPunch('alice'))?.id).toBe(out.record.id);
  });
});

describe('PunchService：預設依賴', () => {
  it('未注入 now / uuid 時使用 Date.now 與 UUID v4', async () => {
    const db = await openTestDb('dev-1');
    opened.push(db);
    await db.putEmployee(makeEmployee({ id: 'alice' }));
    const svc = createPunchService({ db, settings: makeSettings(), log: createTestLogger(), deviceId: 'dev-1' });
    const before = Date.now();
    const out = expectPunched(await svc.handleRecognition(ev('alice')));
    expect(out.record.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(out.record.ts).toBeGreaterThanOrEqual(before);
    expect(out.record.ts).toBeLessThanOrEqual(Date.now());
  });
});
