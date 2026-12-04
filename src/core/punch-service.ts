/**
 * 打卡領域邏輯。
 *
 * 流程：辨識事件 → 員工檢查 → 冷卻判斷 → 決定上/下班 → 寫入本機 IndexedDB → 回傳 punched。
 *  - 資料只存本機，不經網路。
 *  - 對「同一位員工」的處理以 Promise 鏈互斥，避免兩個幾乎同時的事件都通過冷卻判斷而重複打卡。
 *  - 資料庫寫入失敗會直接拋出（呼叫端必須處理；不吞掉，以免「畫面顯示成功但其實沒記錄」）。
 */
import type { Employee, Logger, PunchOutcome, PunchRecord, PunchService, PunchType, RecognitionEvent, Repository, SettingsStore } from '../contracts';
import { uuidv4 } from './uuid';

export interface PunchServiceDeps {
  db: Repository;
  settings: SettingsStore;
  log: Logger;
  deviceId: string;
  /** 取得目前時間 (epoch ms)，預設 Date.now；測試可注入 */
  now?: () => number;
  /** 產生紀錄 id，預設 UUID v4；測試可注入 */
  uuid?: () => string;
}

/**
 * 邏輯日鍵：以 dayStartHour 為界（預設凌晨 4 點前算前一天），回傳本地時區的 "YYYY-M-D"。
 * 例：dayStartHour=4 → 12/04 03:59 屬於 "…-12-3"；12/04 04:00 屬於 "…-12-4"。
 */
export function logicalDayKey(ts: number, dayStartHour: number): string {
  const d = new Date(ts - dayStartHour * 3_600_000);
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

/**
 * 決定這次該是上班還是下班：
 *  - 沒有紀錄 → in
 *  - 上一筆不在同一個邏輯日（忘記下班不影響新的一天）→ in
 *  - 同一邏輯日 → 與上一筆相反
 */
export function decidePunchType(last: PunchRecord | undefined, ts: number, dayStartHour: number): PunchType {
  if (!last) return 'in';
  if (logicalDayKey(last.ts, dayStartHour) !== logicalDayKey(ts, dayStartHour)) return 'in';
  return last.type === 'in' ? 'out' : 'in';
}

interface PunchContext {
  source: PunchRecord['source'];
  score: number;
  simulated: boolean;
  ignoreCooldown: boolean;
  forcedType?: PunchType;
}

export function createPunchService(deps: PunchServiceDeps): PunchService {
  const { db, settings, log, deviceId } = deps;
  const now = deps.now ?? (() => Date.now());
  const uuid = deps.uuid ?? uuidv4;

  /* —— 每位員工一把互斥鎖（Promise 鏈） —— */
  const tails = new Map<string, Promise<unknown>>();
  function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = tails.get(key) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail: Promise<unknown> = run.then(
      () => undefined,
      () => undefined
    );
    tails.set(key, tail);
    void tail.then(() => {
      if (tails.get(key) === tail) tails.delete(key);
    });
    return run;
  }

  function clampScore(s: number): number {
    return Number.isFinite(s) ? Math.min(1, Math.max(0, s)) : 0;
  }

  async function doPunch(employeeId: string, ctx: PunchContext): Promise<PunchOutcome> {
    const employee: Employee | undefined = await db.getEmployee(employeeId);
    if (!employee || !employee.active) {
      log.info('punch', employee ? '員工已停用，視為未登錄' : '找不到員工，視為未登錄', { employeeId });
      return { kind: 'unknown', score: ctx.score };
    }

    const current = settings.get();
    const cfg = current.behavior;
    const dayStartHour = cfg.dayStartHour;
    const ts = now();
    const last = await db.getLastPunch(employeeId);

    /* —— 冷卻：不寫入、不切換狀態 —— */
    const totalMs = Math.round(cfg.cooldownSec * 1000);
    if (last && !ctx.ignoreCooldown) {
      const elapsed = ts - last.ts;
      if (elapsed < 0) {
        // 裝置時鐘倒退（例如校時）：不能讓員工被鎖到時鐘追上為止，放行但留下警告
        log.warn('punch', '上一筆打卡時間在未來（裝置時鐘倒退？），略過冷卻判斷', { employeeId, elapsed });
      } else if (elapsed < totalMs) {
        const remainingMs = totalMs - elapsed;
        log.info('punch', '冷卻中，略過', { employeeId, remainingMs });
        return { kind: 'cooldown', employee, lastPunch: last, remainingMs, totalMs };
      }
    }

    const type = ctx.forcedType ?? decidePunchType(last, ts, dayStartHour);
    const alias = employee.alias?.trim();
    const record: PunchRecord = {
      id: uuid(),
      employeeId,
      employeeName: employee.name,
      type,
      ts,
      source: ctx.source,
      score: ctx.score,
      deviceId
    };
    if (alias) record.employeeAlias = alias;
    if (ctx.simulated) record.simulated = true;

    // 寫入本機，成功後立刻放行
    await db.addPunch(record);
    log.info('punch', '已打卡', { id: record.id, employeeId, type, ts, simulated: ctx.simulated });
    return { kind: 'punched', record, employee };
  }

  return {
    async handleRecognition(ev: RecognitionEvent): Promise<PunchOutcome> {
      const score = clampScore(ev.score);
      if (ev.employeeId === null || ev.employeeId === undefined || ev.employeeId === '') {
        log.info('punch', '辨識到未登錄的人', { score, best: ev.bestCandidateId });
        return { kind: 'unknown', score };
      }
      return withLock(ev.employeeId, () => doPunch(ev.employeeId as string, { source: ev.source, score, simulated: false, ignoreCooldown: false }));
    },

    async simulate(employeeId, opts) {
      return withLock(employeeId, () =>
        doPunch(employeeId, {
          source: 'face',
          score: 1,
          simulated: true,
          ignoreCooldown: opts?.ignoreCooldown === true,
          forcedType: opts?.type
        })
      );
    },

    async manualPunch(employeeId) {
      return withLock(employeeId, async () => {
        const last = await db.getLastPunch(employeeId);
        const forcedType: PunchType = last?.type === 'in' ? 'out' : 'in';
        return doPunch(employeeId, { source: 'manual', score: 1, simulated: false, ignoreCooldown: false, forcedType });
      });
    },

    async nextTypeFor(employeeId, at) {
      const last = await db.getLastPunch(employeeId);
      return decidePunchType(last, at ?? now(), settings.get().behavior.dayStartHour);
    }
  };
}
