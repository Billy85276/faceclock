// 備援手動打卡：類型與上一筆相反、來源 manual、非模擬、冷卻照常
import { afterEach, describe, expect, it } from 'vitest';
import { createPunchService } from '../../src/core/punch-service';
import { createTestLogger, makeClock, makeEmployee, makeSettings, openTestDb, seqUuid } from './_data-layer-helpers';
import type { RepositoryExt } from '../../src/core/db';

const opened: RepositoryExt[] = [];
afterEach(() => {
  while (opened.length) opened.pop()?.close();
});

async function setup() {
  const db = await openTestDb('dev-1');
  opened.push(db);
  const clock = makeClock(new Date(2026, 11, 3, 9, 0, 0).getTime());
  const svc = createPunchService({ db, settings: makeSettings(), log: createTestLogger(), deviceId: 'dev-1', now: clock.now, uuid: seqUuid('rec') });
  await db.putEmployee(makeEmployee({ id: 'alice', name: '王阿明' }));
  return { db, clock, svc };
}

describe('manualPunch', () => {
  it('沒打過卡 → 上班；source=manual、非模擬', async () => {
    const { svc } = await setup();
    const o = await svc.manualPunch('alice');
    expect(o.kind).toBe('punched');
    if (o.kind !== 'punched') return;
    expect(o.record.type).toBe('in');
    expect(o.record.source).toBe('manual');
    expect(o.record.simulated).toBeUndefined();
  });

  it('上一筆是上班 → 下班；上一筆是下班 → 上班（冷卻過後）', async () => {
    const { svc, clock } = await setup();
    await svc.manualPunch('alice');
    clock.advance(60_000);
    const o2 = await svc.manualPunch('alice');
    expect(o2.kind === 'punched' && o2.record.type).toBe('out');
    clock.advance(60_000);
    const o3 = await svc.manualPunch('alice');
    expect(o3.kind === 'punched' && o3.record.type).toBe('in');
  });

  it('冷卻內再點 → cooldown，不寫入', async () => {
    const { svc, db } = await setup();
    await svc.manualPunch('alice');
    const o = await svc.manualPunch('alice');
    expect(o.kind).toBe('cooldown');
    expect((await db.getLastPunch('alice'))?.type).toBe('in');
  });

  it('不存在的員工 → unknown', async () => {
    const { svc } = await setup();
    expect((await svc.manualPunch('nobody')).kind).toBe('unknown');
  });
});
