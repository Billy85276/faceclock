/**
 * 版面編輯器 harness（僅 dev；不進 build）。
 * 真實的 SettingsStore（localStorage）+ 真實的 KioskUI + 真實的 LayoutEditor；其餘全部不接。
 *
 *   /dev/editor-harness.html                → kiosk，window.__eh 可程式化控制
 *   ?open=idle|confirm                      → 載入後直接進入編輯器
 *   ?theme=dark                             → 一開始套用暗色
 */
import type { Logger } from '../src/contracts';
import { createSettingsStore } from '../src/config/settings-store';
import { createKioskUI } from '../src/ui/kiosk';
import { createLayoutEditor } from '../src/ui/edit';

const params = new URLSearchParams(location.search);

const logs: string[] = [];
const fmt = (lvl: string, t: string, m: string, d?: unknown): void => void logs.push(`${lvl} ${t}: ${m}${d ? ' ' + JSON.stringify(d) : ''}`);
const log: Logger = {
  debug: () => undefined,
  info: (t, m, d) => fmt('INFO', t, m, d),
  warn: (t, m, d) => fmt('WARN', t, m, d),
  error: (t, m, d) => fmt('ERROR', t, m, d),
  telemetry: () => undefined
};

const settings = createSettingsStore();
if (params.get('theme') === 'dark' || params.get('theme') === 'light') settings.set({ theme: params.get('theme') as 'dark' | 'light' });

const kiosk = createKioskUI({ settings, log });
kiosk.mount(document.getElementById('app') as HTMLElement);

const closed: string[] = [];
let activity = 0;
let adminCount = 0;
kiosk.onAdminGesture(() => void adminCount++);
const editor = createLayoutEditor({
  settings,
  kiosk,
  log,
  onClosed: (reason) => void closed.push(reason),
  onActivity: () => void activity++
});

const api = {
  settings,
  kiosk,
  editor,
  logs,
  closed,
  get activity() {
    return activity;
  },
  get adminCount() {
    return adminCount;
  }
};
declare global {
  interface Window {
    __eh?: typeof api;
  }
}
window.__eh = api;

const open = params.get('open');
if (open === 'idle' || open === 'confirm') editor.open(open);
