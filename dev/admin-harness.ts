/**
 * 後台「員工 / 打卡紀錄」分頁的獨立 harness（不依賴 main.ts）。
 *
 * 真實：settings-store、db(IndexedDB)、EventBus、export/display-name、ui-kit、admin.css。
 * 假的：RecognitionService（合成預覽畫布 + 假遙測 + 假建檔）、Kiosk/Power/Speech/PunchService（空殼）。
 *
 * 網址參數：?theme=dark  ?tab=records  ?emp=5  ?punches=300  ?cam=off  ?mirror=1  ?keep=1  ?shell=real
 * 測試控制：window.__adminHarness（見檔案底部）。
 */
import type { AppContext, Employee, KioskUI, Logger, PowerManager, PunchRecord, PunchService, Speech } from '../src/contracts';
import { createSettingsStore, createMemoryStorage } from '../src/config/settings-store';
import { openRepository } from '../src/core/db';
import { createEventBus } from '../src/core/event-bus';
import { uuidv4 } from '../src/core/uuid';
import { h, clear } from '../src/ui/admin/ui-kit';
import '../src/ui/admin/admin.css';
import { employeesTab } from '../src/ui/admin/tabs/employees';
import { recordsTab } from '../src/ui/admin/tabs/records';
import { createFakeRecognition, makeThumb } from './admin-fakes';

const q = new URLSearchParams(location.search);
const theme = q.get('theme') === 'dark' ? 'dark' : 'light';
document.documentElement.dataset.theme = theme;

/* ───── 記錄（不印到 console，避免干擾「零錯誤/警告」驗證） ───── */
const logs: Array<{ level: string; tag: string; msg: string; data?: unknown }> = [];
const push = (level: string) => (tag: string, msg: string, data?: unknown) => {
  logs.push({ level, tag, msg, data });
  if (logs.length > 500) logs.shift();
};
const log: Logger = { debug: push('debug'), info: push('info'), warn: push('warn'), error: push('error'), telemetry: () => undefined };

const NAMES: Array<{ name: string; alias?: string }> = [
  { name: '王阿明', alias: '阿明' },
  { name: '林小美', alias: '小美' },
  { name: '陳大文' },
  { name: 'Alexander', alias: 'Alex' },
  { name: 'Samantha 示範', alias: 'Samantha' },
  { name: '張雅婷', alias: '雅婷' },
  { name: '李四維' },
  { name: '黃小花', alias: '小花' }
];

async function main(): Promise<void> {
  const settings = createSettingsStore({ storage: createMemoryStorage(), debounceMs: 0 });
  const db = await openRepository({ deviceId: 'dev-admin', name: 'faceclock-admin-harness' });
  if (q.get('keep') !== '1') await db.clearAll();
  const rec = createFakeRecognition(settings, { cameraOn: q.get('cam') !== 'off', mirror: q.get('mirror') === '1' });
  const bus = createEventBus();

  const ctx: AppContext = {
    deviceId: 'dev-admin',
    settings,
    log,
    db,
    punch: {} as unknown as PunchService,
    speech: { available: false, speak() {}, cancel() {}, unlock() {} } as Speech,
    recognition: rec,
    kiosk: {} as unknown as KioskUI,
    power: {} as unknown as PowerManager,
    bus,
    admin: { open() {}, close() {}, isOpen: () => true, peek() {} },
  layoutEditor: { open() {}, close() {}, isOpen: () => false },
  detect: { open() {}, close() {}, isOpen: () => false }
  };

  /* ───── 種子資料 ───── */
  async function seedEmployees(n: number): Promise<Employee[]> {
    const out: Employee[] = [];
    const now = Date.now();
    for (let i = 0; i < n; i++) {
      const base = NAMES[i % NAMES.length];
      const suffix = i >= NAMES.length ? `${Math.floor(i / NAMES.length) + 1}` : '';
      const e: Employee = {
        id: uuidv4(),
        name: base.name + suffix,
        active: true,
        embeddings: [0, 1, 2].map((k) => Array.from({ length: 64 }, (_, j) => Math.sin((i + 1) * (j + 1) * (k + 2)))),
        embeddingModel: 'human-faceres',
        thumb: makeThumb(String(i + 1), (i * 53) % 360),
        createdAt: now - (n - i) * 3_600_000,
        updatedAt: now - (n - i) * 3_600_000
      };
      if (base.alias) e.alias = base.alias;
      await db.putEmployee(e);
      out.push(e);
    }
    return out;
  }

  async function seedPunches(n: number): Promise<number> {
    const emps = await db.listEmployees({ includeInactive: true });
    const people = emps.map((e) => ({ id: e.id, name: e.name, alias: e.alias }));
    people.push({ id: 'ghost-employee', name: '已離職的人', alias: undefined });
    const now = Date.now();
    let ts = now - 60_000;
    for (let i = 0; i < n; i++) {
      const p = people[i % people.length];
      const recent = i < 100;
      ts -= recent ? 9 * 60_000 : 62 * 60_000;
      const r: PunchRecord = {
        id: uuidv4(),
        employeeId: p.id,
        employeeName: p.name,
        type: i % 2 === 0 ? 'out' : 'in',
        ts,
        source: 'face',
        score: 0.78 + ((i * 37) % 20) / 100,
        deviceId: 'dev-admin'
      };
      if (p.alias) r.employeeAlias = p.alias;
      if (i % 11 === 5) {
        r.simulated = true;
        r.score = 1;
      }
      await db.addPunch(r);
    }
    return n;
  }

  const empN = Number(q.get('emp') ?? 0);
  const punchN = Number(q.get('punches') ?? 0);
  if (empN > 0) await seedEmployees(empN);
  if (punchN > 0) await seedPunches(punchN);

  /* ───── 外殼（與真實 admin-shell 相同的 DOM 結構；?shell=real 則改用真實外殼） ───── */
  const app = document.getElementById('app')!;
  const tabs = [employeesTab, recordsTab];
  let unmount: (() => void) | void;
  let current = '';

  if (q.get('shell') === 'real') {
    const { createAdminController } = await import('../src/ui/admin/admin-shell');
    const admin = createAdminController(() => ctx);
    admin.open(q.get('tab') ?? 'employees');
    (window as unknown as Record<string, unknown>).__harnessAdmin = admin;
  } else {
    const main = h('main', { class: 'sc-admin-main' });
    const nav = h(
      'nav',
      { class: 'sc-admin-nav', role: 'tablist' },
      ...tabs.map((t) => h('button', { type: 'button', role: 'tab', 'data-tab': t.id, 'data-testid': `admin-tab-${t.id}`, on: { click: () => select(t.id) } }, h('span', {}, t.icon ?? '•'), h('span', { class: 'lbl' }, t.title)))
    );
    const root = h(
      'div',
      { class: 'sc-admin', role: 'dialog', 'aria-label': '本機管理' },
      h('header', { class: 'sc-admin-head' }, h('h2', {}, 'FaceClock 本機管理'), h('span', { class: 'sc-muted sc-mono' }, ctx.deviceId), h('button', { class: 'sc-btn sc-btn-primary', type: 'button' }, '完成並關閉')),
      h('div', { class: 'sc-admin-body' }, nav, main)
    );
    app.append(root);
    const select = (id: string) => {
      if (typeof unmount === 'function') unmount();
      unmount = undefined;
      current = id;
      nav.querySelectorAll<HTMLButtonElement>('button').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.tab === id)));
      clear(main);
      main.scrollTop = 0;
      unmount = tabs.find((t) => t.id === id)!.mount(main, ctx);
    };
    select(q.get('tab') === 'records' ? 'records' : 'employees');
    (window as unknown as Record<string, unknown>).__harnessSelect = select;
    (window as unknown as Record<string, unknown>).__harnessUnmount = () => {
      if (typeof unmount === 'function') unmount();
      unmount = undefined;
    };
  }

  /* ───── 測試控制 ───── */
  (window as unknown as Record<string, unknown>).__adminHarness = {
    ctx,
    rec: rec.ctl,
    logs,
    seedEmployees,
    seedPunches,
    get current() {
      return current;
    },
    async addPunchNow(over: Partial<PunchRecord> = {}) {
      const emps = await db.listEmployees({ includeInactive: true });
      const p = emps[0];
      const r: PunchRecord = {
        id: uuidv4(),
        employeeId: p?.id ?? 'x',
        employeeName: p?.name ?? '測試',
        type: 'in',
        ts: Date.now(),
        source: 'face',
        score: 0.9,
        deviceId: 'dev-admin',
        ...over
      };
      await db.addPunch(r);
      return r.id;
    }
  };
  document.documentElement.dataset.ready = '1';
}

main().catch((e) => {
  console.error('[harness] 啟動失敗', e);
  document.documentElement.dataset.ready = 'error';
});

