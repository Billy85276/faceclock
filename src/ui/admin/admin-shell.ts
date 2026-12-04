import type { AdminTab, AppContext } from '../../contracts';
import { h, clear, promptModal } from './ui-kit';
import { tabIconEl, tabShortLabel } from './icons';
import './admin.css';
import { employeesTab } from './tabs/employees';
import { recordsTab } from './tabs/records';
import { settingsTab } from './tabs/settings';
import { tuningTab } from './tabs/tuning';
import { diagnosticsTab } from './tabs/diagnostics';
import { toolsTab } from './tabs/tools';
import { layoutEditorTab } from './tabs/layout-editor';
import { detectTab } from './tabs/detect';
import { perfTab } from './tabs/perf';
import { injectStyle, reloadPage } from './tabs/panels/perf-controls';
import { getAdminMode, modeSwitch, onAdminMode } from './tabs/panels/controls';
import { getBootBackendPref, noteBootBackendPref, pendingBackendReload } from '../../recognition/perf-snapshot';

/** 後台分頁順序 */
export const ADMIN_TABS: AdminTab[] = [employeesTab, recordsTab, settingsTab, layoutEditorTab, tuningTab, detectTab, perfTab, diagnosticsTab, toolsTab];

/**
 * 「隱藏分頁」：仍註冊在 ADMIN_TABS（admin.open(id) 照常可用），但不出現在左側導覽列；
 * 值＝它的「父分頁」id，進入後導覽列會把父分頁標成選取。（不動 contracts 的 AdminTab，用 id 清單在外殼處理）
 * 效能檢測：從「辨識調參 → 偵測與效能」的入口卡片跳進去，頁內有「‹ 返回辨識調參」。
 */
export const HIDDEN_TABS: Readonly<Record<string, string>> = { perf: 'tuning' };

const RELOAD_BAR_CSS = `
.sc-admin-reloadbar { flex: none; display: flex; align-items: center; gap: 6px 10px; padding: 8px 14px; background: color-mix(in srgb, var(--a-warn) 20%, var(--a-surface)); border-bottom: 1px solid color-mix(in srgb, var(--a-warn) 55%, transparent); font-size: 13px; line-height: 1.4; z-index: 7; }
.sc-admin-reloadbar[hidden] { display: none !important; }
.sc-admin-reloadbar { flex-wrap: nowrap; }
.sc-admin-reloadbar .msg { flex: 1 1 auto; min-width: 0; font-weight: 700; overflow-wrap: anywhere; }
.sc-admin-reloadbar .msg small { display: block; font-weight: 400; font-size: 11.5px; color: var(--a-muted); }
.sc-admin-reloadbar .sc-btn { min-height: 36px; padding: 0 12px; flex: none; white-space: nowrap; }
@media (min-width: 621px) { .sc-admin-reloadbar .msg small { display: inline; margin-left: 8px; } }
`;

/**
 * 後台外殼：全螢幕覆蓋層 + 左側分頁 + 右側內容。
 * 開啟時：recognition.setPunchEnabled(false)（仍持續 telemetry 供建檔/調參）；關閉時還原。
 */
export function createAdminController(ctx: () => AppContext): AppContext['admin'] {
  let root: HTMLElement | null = null;
  let unmountTab: (() => void) | void = undefined;
  let currentId = '';
  let reloadBar: { el: HTMLElement; dispose(): void } | null = null;
  let modeSw: { el: HTMLElement; dispose(): void } | null = null;
  let offMode: (() => void) | null = null;

  /**
   * 頂端黏住的「需重新載入才能生效」提示列（不在捲動區內，所以不管捲到哪都看得到）。
   * 條件：運算後端的設定自頁面載入後改過、而實際執行的後端還不是它（見 perf-snapshot.pendingBackendReload）。
   */
  function buildReloadBar(c: AppContext): { el: HTMLElement; dispose(): void } {
    const msgMain = h('span', {}, '需重新載入才能生效');
    const msgSub = h('small', {}, '');
    const msg = h('span', { class: 'msg' }, msgMain, msgSub);
    const el = h(
      'div',
      { class: 'sc-admin-reloadbar', hidden: true, role: 'status', 'data-testid': 'reload-bar' },
      h('span', { 'aria-hidden': 'true' }, '⚠'),
      msg,
      h('button', { class: 'sc-btn sc-btn-sm sc-btn-primary', type: 'button', 'data-testid': 'reload-bar-btn', on: { click: () => reloadPage() } }, '立即重新載入')
    );
    const paint = () => {
      const pref = c.settings.get().recognition.backend;
      const live = c.recognition.diagnostics().backend;
      const pending = pendingBackendReload(pref, getBootBackendPref(), live);
      el.hidden = !pending;
      if (pending) msgSub.textContent = `運算後端已改為 ${pref}（目前執行 ${live || '—'}）`;
    };
    const unsub = c.settings.subscribe(paint);
    const timer = setInterval(paint, 2000);
    paint();
    return {
      el,
      dispose() {
        unsub();
        clearInterval(timer);
      }
    };
  }

  function selectTab(id: string) {
    const c = ctx();
    const tab = ADMIN_TABS.find((t) => t.id === id) ?? ADMIN_TABS[0];
    currentId = tab.id;
    if (!root) return;
    try {
      if (typeof unmountTab === 'function') unmountTab();
    } catch (e) {
      c.log.warn('admin', `tab ${currentId} unmount error`, String(e));
    }
    unmountTab = undefined;
    const navId = HIDDEN_TABS[tab.id] ?? tab.id; // 隱藏分頁 → 導覽列標出它的父分頁
    root.querySelectorAll<HTMLButtonElement>('.sc-admin-nav button').forEach((b) => {
      const on = b.dataset.tab === navId;
      b.setAttribute('aria-selected', String(on));
      if (on) b.scrollIntoView?.({ block: 'nearest' });
    });
    const main = root.querySelector<HTMLElement>('.sc-admin-main')!;
    clear(main);
    main.scrollTop = 0;
    try {
      unmountTab = tab.mount(main, c);
    } catch (e) {
      c.log.error('admin', `tab ${tab.id} mount error`, String(e));
      main.append(h('div', { class: 'sc-card' }, `「${tab.title}」載入失敗：${String(e)}`));
    }
  }

  async function open(tabId?: string) {
    const c = ctx();
    if (root) {
      selectTab(tabId ?? currentId);
      return;
    }
    const pin = c.settings.get().admin.pin;
    if (pin) {
      const v = await promptModal({ title: '請輸入管理 PIN', type: 'password', placeholder: '••••' });
      if (v !== pin) {
        c.log.warn('admin', 'PIN 錯誤或取消');
        return;
      }
    }
    c.recognition.setPunchEnabled(false);
    injectStyle('sc-admin-reloadbar-style', RELOAD_BAR_CSS);
    noteBootBackendPref(c.settings.get().recognition.backend);
    reloadBar = buildReloadBar(c);
    modeSw = modeSwitch();
    root = h(
      'div',
      { class: 'sc-admin', role: 'dialog', 'aria-label': '本機管理' },
      h(
        'header',
        { class: 'sc-admin-head' },
        h('h2', {}, 'FaceClock', h('span', { class: 'sc-head-sub' }, ' 本機管理')),
        h('span', { class: 'sc-muted sc-mono' }, c.deviceId),
        modeSw.el,
        h('button', { class: 'sc-btn sc-btn-primary', type: 'button', 'data-testid': 'admin-close', on: { click: () => close() } }, '完成並關閉')
      ),
      reloadBar.el,
      h(
        'div',
        { class: 'sc-admin-body' },
        h(
          'nav',
          { class: 'sc-admin-nav', role: 'tablist', 'aria-orientation': 'vertical', 'aria-label': '後台分頁' },
          // 依 ADMIN_TABS 動態產生：新增分頁時圖示／簡稱由 icons.ts 依 id 對照（未知 id 有後備）
          ...ADMIN_TABS.filter((t) => !(t.id in HIDDEN_TABS)).map((t) =>
            h(
              'button',
              { type: 'button', role: 'tab', title: t.title, 'aria-label': t.title, 'data-tab': t.id, 'data-testid': `admin-tab-${t.id}`, on: { click: () => selectTab(t.id) } },
              tabIconEl(t.id),
              // 寬螢幕顯示全名（.lbl）；窄螢幕（直向）顯示圖示下方的簡稱（.short）
              h('span', { class: 'lbl', 'aria-hidden': 'true' }, t.title),
              h('span', { class: 'short', 'aria-hidden': 'true' }, tabShortLabel(t.id, t.title))
            )
          )
        ),
        h('main', { class: 'sc-admin-main' })
      )
    );
    // 「簡易／進階」：以 data-admin-mode 標在外殼根節點，各分頁用 .sc-adv-only 等 class 由 CSS 即時顯示／隱藏（不重建分頁）
    const shellRoot = root;
    shellRoot.dataset.adminMode = getAdminMode();
    offMode = onAdminMode((m) => (shellRoot.dataset.adminMode = m));
    document.body.append(root);
    selectTab(tabId ?? ADMIN_TABS[0].id);
    c.bus.emit('admin:opened', { tabId: currentId });
    c.log.info('admin', 'opened', { tab: currentId });
  }

  function close() {
    const c = ctx();
    if (!root) return;
    try {
      if (typeof unmountTab === 'function') unmountTab();
    } catch (e) {
      c.log.warn('admin', 'unmount error', String(e));
    }
    unmountTab = undefined;
    root.remove();
    root = null;
    reloadBar?.dispose();
    reloadBar = null;
    modeSw?.dispose();
    modeSw = null;
    offMode?.();
    offMode = null;
    c.recognition.setPunchEnabled(true);
    c.bus.emit('admin:closed', {});
    c.log.info('admin', 'closed');
  }

  let peekTimer: ReturnType<typeof setTimeout> | undefined;
  function peek(ms: number) {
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

  return { open: (t) => void open(t), close, isOpen: () => root !== null, peek };
}

