/**
 * 備援手動打卡：鏡頭壞了 / 連不上、或指紋模組沒接上時，點右下角的模組圖示開啟。
 * 列出啟用中的員工，點一下就打卡：上一筆是上班 → 下班；上一筆是下班（或沒打過）→ 上班。
 * 打卡紀錄的來源為「manual（手動）」。
 */
import type { Logger, PunchService, Repository, RecognitionService, SettingsStore } from '../../contracts';
import { pickDisplayName } from '../../core/display-name';

export interface ManualPunchDeps {
  recognition: RecognitionService;
  punch: PunchService;
  db: Repository;
  settings: SettingsStore;
  log: Logger;
  /** 目前是否允許（例如後台 / 編輯模式開啟時不開） */
  enabled: () => boolean;
}

const CSS = `
.scm-root{position:fixed;inset:0;z-index:8700;display:flex;flex-direction:column;background:rgba(14,18,24,.96);color:#fff;font-family:"Noto Sans TC","Microsoft JhengHei",system-ui,sans-serif;padding:calc(12px + env(safe-area-inset-top,0px)) 14px calc(12px + env(safe-area-inset-bottom,0px))}
.scm-head{display:flex;align-items:center;gap:10px;margin-bottom:8px}
.scm-head h2{flex:1;margin:0;font-size:20px}
.scm-close{min-height:44px;padding:0 18px;border-radius:12px;border:0;background:#394150;color:#fff;font-size:16px;font-weight:700}
.scm-note{margin:0 0 10px;font-size:13px;color:#aab3c2;line-height:1.5}
.scm-list{flex:1;overflow:auto;display:grid;gap:10px;grid-template-columns:repeat(auto-fill,minmax(min(260px,100%),1fr));align-content:start}
.scm-item{display:flex;align-items:center;gap:12px;min-height:72px;padding:10px 14px;border-radius:16px;border:2px solid #2f3846;background:#1b222c;color:#fff;text-align:left;font-size:18px;cursor:pointer}
.scm-item:active{transform:scale(.98)}
.scm-name{flex:1;min-width:0;font-weight:800;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.scm-cur{display:block;font-size:12px;font-weight:500;color:#9aa6b8}
.scm-go{flex:none;padding:8px 14px;border-radius:999px;font-weight:800;font-size:16px}
.scm-go.in{background:#1f9d57}.scm-go.out{background:#2f7be0}
.scm-empty{padding:30px;text-align:center;color:#9aa6b8}
.scm-pill{position:fixed;left:50%;transform:translateX(-50%);bottom:calc(14vmin + env(safe-area-inset-bottom,0px));z-index:49;max-width:90vw;padding:10px 18px;border-radius:999px;background:rgba(200,60,40,.95);color:#fff;font:700 15px/1.3 "Noto Sans TC",system-ui,sans-serif;pointer-events:none;box-shadow:0 4px 16px rgba(0,0,0,.3)}
`;

export function installManualPunch(deps: ManualPunchDeps): () => void {
  const { recognition, punch, db, settings, log } = deps;
  const style = document.createElement('style');
  style.textContent = CSS;
  document.head.appendChild(style);

  let root: HTMLElement | null = null;
  const close = (): void => {
    root?.remove();
    root = null;
  };

  async function open(): Promise<void> {
    if (root || !deps.enabled()) return;
    log.info('manual', '開啟備援手動打卡');
    const r = document.createElement('div');
    r.className = 'scm-root';
    r.setAttribute('role', 'dialog');
    r.innerHTML =
      '<div class="scm-head"><h2>備援手動打卡</h2><button class="scm-close" type="button" data-testid="manual-close">關閉</button></div>' +
      '<p class="scm-note">點員工名字即打卡：上一筆是「上班」→ 這次記「下班」；上一筆是「下班」或還沒打過 → 記「上班」。紀錄的來源會標示為「手動」。</p>' +
      '<div class="scm-list" data-testid="manual-list"></div>';
    document.body.appendChild(r);
    root = r;
    (r.querySelector('.scm-close') as HTMLElement).addEventListener('click', close);
    const list = r.querySelector('.scm-list') as HTMLElement;
    const mode = settings.get().behavior.aliasMode;
    const emps = (await db.listEmployees({ includeInactive: false })).sort((a, b) => pickDisplayName(a, mode).localeCompare(pickDisplayName(b, mode), 'zh-Hant'));
    if (emps.length === 0) {
      list.innerHTML = '<div class="scm-empty">還沒有任何員工，請先到後台建檔。</div>';
      return;
    }
    const badge = settings.get().behavior.badgeText;
    for (const e of emps) {
      const last = await db.getLastPunch(e.id);
      const next = last?.type === 'in' ? 'out' : 'in';
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'scm-item';
      b.dataset.testid = `manual-emp-${e.id}`;
      const curText = last ? `目前：${last.type === 'in' ? badge.in : badge.out}（${new Date(last.ts).toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit', hour12: false })}）` : '目前：尚未打卡';
      b.innerHTML = `<span class="scm-name">${escapeHtml(pickDisplayName(e, mode))}<span class="scm-cur">${escapeHtml(curText)}</span></span><span class="scm-go ${next}">→ ${escapeHtml(next === 'in' ? badge.in : badge.out)}</span>`;
      b.addEventListener('click', () => {
        close();
        void punch.manualPunch(e.id).catch((err) => log.error('manual', '手動打卡失敗', String(err)));
      });
      list.appendChild(b);
    }
  }

  /* ───── 入口：點右下角的模組圖示（鏡頭異常 / 指紋模組未接） ───── */
  const hit = (el: Element | null, x: number, y: number): boolean => {
    if (!el || (el as HTMLElement).hidden) return false;
    const rc = el.getBoundingClientRect();
    return x >= rc.left - 8 && x <= rc.right + 8 && y >= rc.top - 8 && y <= rc.bottom + 8;
  };
  const cameraBroken = (): boolean => recognition.runState === 'error' || recognition.runState === 'stopped';
  const onUp = (e: PointerEvent): void => {
    if (root || !deps.enabled()) return;
    const face = document.querySelector('[data-layout-id="faceIcon"]');
    const fp = document.querySelector('[data-layout-id="fpIcon"]');
    if ((cameraBroken() && hit(face, e.clientX, e.clientY)) || hit(fp, e.clientX, e.clientY)) void open();
  };
  document.addEventListener('pointerup', onUp, true);

  /* 鏡頭異常時的提示條，告訴使用者有備援可用 */
  const pill = document.createElement('div');
  pill.className = 'scm-pill';
  pill.textContent = '鏡頭異常：點右下角圖示可改用手動打卡';
  pill.hidden = true;
  document.body.appendChild(pill);
  const sync = (): void => {
    pill.hidden = recognition.runState !== 'error' || !!root;
  };
  const off = recognition.onRunState(sync);
  const iv = setInterval(sync, 2000);
  sync();

  return () => {
    document.removeEventListener('pointerup', onUp, true);
    off();
    clearInterval(iv);
    pill.remove();
    style.remove();
    close();
  };
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);
}
