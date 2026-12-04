/**
 * 後台四個分頁（外觀與行為 / 辨識調參 / 連線檢測 / 測試工具）的獨立 harness。
 *
 * 真實：settings-store、db(IndexedDB)、PunchService、Speech、KioskUI、PowerManager、EventBus、admin-shell。
 * 假的：RecognitionService（會動的預覽畫布 + 5Hz 假遙測，見 dev/panel-fakes.ts）。
 * 接線照 src/main.ts（辨識事件 → 打卡 → 確認畫面/語音），讓「測試工具」的流程模擬走真實管線。
 *
 * 網址參數：?theme=dark  ?tab=tuning  ?shell=mini（只掛四個面板分頁，不依賴員工／紀錄分頁的檔案）
 *          ?light=dark|bright|backlit  ?scenario=holding  ?emp=3（種 3 位員工）
 * 測試控制：window.__panelsHarness（見檔案底部）。
 */
import type { AppContext, ConfirmViewModel, Logger, PunchOutcome, PunchService, RecognitionEvent } from '../src/contracts';
import { createSettingsStore, createMemoryStorage } from '../src/config/settings-store';
import { openRepository } from '../src/core/db';
import { createPunchService } from '../src/core/punch-service';
import { createSpeech, formatVoiceText } from '../src/core/speech';
import { pickDisplayName } from '../src/core/display-name';
import { createEventBus } from '../src/core/event-bus';
import { uuidv4 } from '../src/core/uuid';
import { createKioskUI } from '../src/ui/kiosk';
import { createPowerManager } from '../src/power';
import { h, clear } from '../src/ui/admin/ui-kit';
import '../src/ui/admin/admin.css';
import { settingsTab } from '../src/ui/admin/tabs/settings';
import { tuningTab } from '../src/ui/admin/tabs/tuning';
import { diagnosticsTab } from '../src/ui/admin/tabs/diagnostics';
import { toolsTab } from '../src/ui/admin/tabs/tools';
import { createFakeRecognition, type LightMode, type Scenario } from './panel-fakes';

const q = new URLSearchParams(location.search);
const W = window as unknown as Record<string, unknown>;

// ?nohmr=1：自動化測試時，檔案被同步/編輯造成的 HMR 全頁重載會打斷流程，這裡把它擋掉（Vite 允許在 beforeFullReload 丟例外取消重載）
if (import.meta.hot && q.get('nohmr') === '1') {
  import.meta.hot.on('vite:beforeFullReload', () => {
    throw new Error('[harness] 已略過 HMR 全頁重載（nohmr=1）');
  });
}

/* ───── 記錄（不印到 console，避免干擾「零錯誤/警告」驗證） ───── */
const logs: Array<{ level: string; tag: string; msg: string; data?: unknown }> = [];
const push = (level: string) => (tag: string, msg: string, data?: unknown) => {
  logs.push({ level, tag, msg, data });
  if (logs.length > 800) logs.shift();
};
const log: Logger = { debug: push('debug'), info: push('info'), warn: push('warn'), error: push('error'), telemetry: () => undefined };

async function main(): Promise<void> {
  const deviceId = 'dev-panels';
  const settings = createSettingsStore({ storage: createMemoryStorage(), debounceMs: 0, onIssue: () => undefined });
  const initTheme = q.get('theme');
  if (initTheme === 'dark' || initTheme === 'light') settings.set({ theme: initTheme });
  // 預設關閉「休眠排程」，避免畫面依賴執行測試當下的時間（?sleep=1 可保留預設的 22:00–07:00）
  if (q.get('sleep') !== '1') settings.set({ power: { sleepScheduleEnabled: false } });
  const bus = createEventBus();
  settings.subscribe((s) => bus.emit('settings:changed', s));

  const db = await openRepository({ deviceId, name: 'faceclock-panels-harness' });
  if (q.get('keep') !== '1') await db.clearAll();

  /* 語音：包一層記錄呼叫（真實 createSpeech 在 headless 不一定有聲音） */
  const speechReal = createSpeech({ settings, log });
  const speechCalls: string[] = [];
  const speech = {
    get available() {
      return speechReal.available;
    },
    speak(t: string) {
      speechCalls.push(t);
      speechReal.speak(t);
    },
    cancel: () => speechReal.cancel(),
    unlock: () => speechReal.unlock()
  };

  /* 打卡服務：與 main.ts 相同的包裝（simulate / handleRecognition 都會發 punch:outcome） */
  const rawPunch = createPunchService({ db, settings, log, deviceId });
  const punch: PunchService = {
    async handleRecognition(ev) {
      const outcome = await rawPunch.handleRecognition(ev);
      bus.emit('punch:outcome', { outcome, ev });
      return outcome;
    },
    async simulate(employeeId, opts) {
      const outcome = await rawPunch.simulate(employeeId, opts);
      bus.emit('punch:outcome', { outcome });
      return outcome;
    },
    manualPunch: (id) => rawPunch.manualPunch(id),
    nextTypeFor: (id, now) => rawPunch.nextTypeFor(id, now)
  };

  const kiosk = createKioskUI({ settings, log });
  const kioskCalls: Array<{ fn: string; arg?: unknown; at: number }> = [];
  {
    const k = kiosk as unknown as Record<string, (...a: unknown[]) => unknown>;
    for (const fn of ['showConfirm', 'hideConfirm', 'setModuleState'] as const) {
      const orig = k[fn].bind(kiosk);
      k[fn] = (...a: unknown[]) => {
        kioskCalls.push({ fn, arg: a.length > 1 ? a : a[0], at: Date.now() });
        return orig(...a);
      };
    }
  }
  const power = createPowerManager({ settings, kiosk, log });
  const powerCalls: Array<{ mode: unknown; at: number }> = [];
  {
    const p = power as unknown as { forceMode: (m: unknown) => void };
    const orig = p.forceMode.bind(power);
    p.forceMode = (m) => {
      powerCalls.push({ mode: m, at: Date.now() });
      orig(m);
    };
  }
  const recognition = createFakeRecognition(settings, db);
  recognition.ctl.light = (['dark', 'bright', 'backlit'].includes(q.get('light') ?? '') ? q.get('light') : 'normal') as LightMode;
  const sc = q.get('scenario');
  if (sc) recognition.ctl.scenario = sc as Scenario;
  if (q.get('selfMirror') === '1') recognition.ctl.selfMirror = true;

  const ctxRef: { current?: AppContext } = {};
  const peeks: number[] = [];
  let admin: AppContext['admin'];
  const mini = q.get('shell') === 'mini';
  if (mini) {
    admin = createMiniAdmin(() => ctxRef.current!, peeks);
  } else {
    const { createAdminController } = await import('../src/ui/admin/admin-shell');
    const real = createAdminController(() => ctxRef.current!);
    const origPeek = real.peek.bind(real);
    admin = { ...real, peek: (ms: number) => (peeks.push(ms), origPeek(ms)) };
  }
  const ctx: AppContext = { deviceId, settings, log, db, punch, speech, recognition, kiosk, power, bus, admin, layoutEditor: { open() {}, close() {}, isOpen: () => false }, detect: { open() {}, close() {}, isOpen: () => false } };
  ctxRef.current = ctx;

  const root = document.getElementById('app')!;
  kiosk.mount(root);
  kiosk.setModuleState('finger', 'uninstalled');
  kiosk.setModuleState('face', 'standby');

  /* ───── 與 main.ts 相同的接線 ───── */
  recognition.onEvent((ev) => bus.emit('recognition:event', ev));
  bus.on('recognition:event', async (ev: RecognitionEvent) => {
    try {
      await punch.handleRecognition(ev);
    } catch (e) {
      log.error('pipeline', '打卡處理失敗', String(e));
    }
  });
  function toViewModel(outcome: PunchOutcome): ConfirmViewModel {
    const s = settings.get();
    const durationMs = s.progressBar.duration * 1000;
    const mode = s.behavior.aliasMode;
    switch (outcome.kind) {
      case 'punched':
        return { variant: outcome.record.type, name: pickDisplayName(outcome.employee, mode), badgeText: s.behavior.badgeText[outcome.record.type], ts: outcome.record.ts, durationMs };
      case 'cooldown':
        return { variant: 'cooldown', name: pickDisplayName(outcome.employee, mode), badgeText: s.behavior.badgeText.cooldown, ts: outcome.lastPunch.ts, durationMs, cooldown: { remainingMs: outcome.remainingMs, totalMs: outcome.totalMs } };
      default:
        return { variant: 'unknown', name: '', badgeText: s.behavior.badgeText.unknown, ts: Date.now(), durationMs };
    }
  }
  bus.on('punch:outcome', ({ outcome }) => {
    const vm = toViewModel(outcome);
    kiosk.showConfirm(vm);
    bus.emit('confirm:shown', vm);
    power.notifyActivity('punch');
    if (outcome.kind === 'punched') speech.speak(formatVoiceText(settings.get().behavior.voiceTemplate, vm.name, vm.badgeText));
  });
  recognition.onModuleState((s) => kiosk.setModuleState('face', s));
  power.onMode((m) => bus.emit('power:mode', m));
  kiosk.onTouch(() => power.notifyActivity('touch'));
  power.start();

  /* 種子員工（?emp=N） */
  async function seedEmployees(n: number) {
    const now = Date.now();
    const names = [
      ['王阿明', '阿明'],
      ['林小美', '小美'],
      ['Samantha 示範', 'Samantha']
    ];
    for (let i = 0; i < n; i++) {
      const [name, alias] = names[i % names.length];
      await db.putEmployee({ id: uuidv4(), name: name + (i >= names.length ? String(i) : ''), alias, active: true, embeddings: [], embeddingModel: 'seed', createdAt: now, updatedAt: now });
    }
  }
  const empN = Number(q.get('emp') ?? 0);
  if (empN > 0) await seedEmployees(empN);

  /* 啟動時開啟後台 */
  const openBtn = h('button', { class: 'sc-btn sc-btn-primary', type: 'button', 'data-testid': 'open-admin', style: 'position:fixed;left:8px;top:8px;z-index:8000;opacity:.15', on: { click: () => admin.open() } }, '開啟後台');
  document.body.append(openBtn);
  admin.open(q.get('tab') ?? 'settings');

  W.__panelsHarness = {
    ctx,
    rec: recognition.ctl,
    logs,
    speechCalls,
    kioskCalls,
    powerCalls,
    peeks,
    seedEmployees,
    admin
  };
}

/** 只掛四個面板分頁的最小外殼（DOM 結構與 peek 行為同 admin-shell；?shell=mini） */
function createMiniAdmin(getCtx: () => AppContext, peeks: number[]): AppContext['admin'] {
  const tabs = [settingsTab, tuningTab, diagnosticsTab, toolsTab];
  let root: HTMLElement | null = null;
  let unmount: (() => void) | void;
  let current = '';
  function select(id: string) {
    if (!root) return;
    if (typeof unmount === 'function') unmount();
    unmount = undefined;
    const tab = tabs.find((t) => t.id === id) ?? tabs[0];
    current = tab.id;
    root.querySelectorAll<HTMLButtonElement>('.sc-admin-nav button').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.tab === tab.id)));
    const main = root.querySelector<HTMLElement>('.sc-admin-main')!;
    clear(main);
    main.scrollTop = 0;
    unmount = tab.mount(main, getCtx());
  }
  let peekTimer: ReturnType<typeof setTimeout> | undefined;
  return {
    open(tabId) {
      if (root) return select(tabId ?? current);
      root = h(
        'div',
        { class: 'sc-admin', role: 'dialog' },
        h('header', { class: 'sc-admin-head' }, h('h2', {}, 'FaceClock 本機管理（mini）'), h('button', { class: 'sc-btn sc-btn-primary', type: 'button', on: { click: () => this.close() } }, '完成並關閉')),
        h(
          'div',
          { class: 'sc-admin-body' },
          h('nav', { class: 'sc-admin-nav', role: 'tablist' }, ...tabs.map((t) => h('button', { type: 'button', role: 'tab', 'data-tab': t.id, 'data-testid': `admin-tab-${t.id}`, on: { click: () => select(t.id) } }, h('span', {}, t.icon ?? '•'), h('span', { class: 'lbl' }, t.title)))),
          h('main', { class: 'sc-admin-main' })
        )
      );
      document.body.append(root);
      select(tabId ?? tabs[0].id);
    },
    close() {
      if (!root) return;
      if (typeof unmount === 'function') unmount();
      unmount = undefined;
      root.remove();
      root = null;
    },
    isOpen: () => root !== null,
    peek(ms) {
      peeks.push(ms);
      if (!root) return;
      const el = root;
      el.style.visibility = 'hidden';
      el.style.pointerEvents = 'none';
      clearTimeout(peekTimer);
      peekTimer = setTimeout(() => {
        el.style.visibility = '';
        el.style.pointerEvents = '';
      }, Math.max(500, ms));
    }
  };
}

main().catch((e) => {
  console.error('[harness-panels] 啟動失敗', e);
  document.body.textContent = `harness 啟動失敗：${String(e)}`;
});

