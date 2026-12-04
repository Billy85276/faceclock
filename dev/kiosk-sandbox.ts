/**
 * Kiosk UI 沙盒（僅供驗證與日後調整版面；不進 build，也不依賴 main.ts）。
 *
 *   /dev/kiosk-sandbox.html            → 控制面板 + 以 iframe 嵌入的 kiosk（可切換視窗尺寸，iframe 內的 vw/vh 才是真的）
 *   /dev/kiosk-sandbox.html?stage=1    → 只有 kiosk 本體（Playwright 直接用這個；window.__sb 可程式化控制）
 *   加上 ?showFp=1 會顯示指紋圖示（未安裝＝紅底大驚嘆號）
 */
import type { ConfirmVariant, Logger, ModuleState, PowerMode, Settings } from '../src/contracts';
import { createMemorySettings } from '../src/ui/kiosk/memory-settings';
import { createKioskUI } from '../src/ui/kiosk';
import { createPowerManager } from '../src/power';
import { TRANSITIONS, CURVES } from '../src/power/transitions';

const params = new URLSearchParams(location.search);

export interface SandboxApi {
  settings: ReturnType<typeof createMemorySettings>;
  kiosk: ReturnType<typeof createKioskUI>;
  power: ReturnType<typeof createPowerManager>;
  show(variant: ConfirmVariant, name?: string, o?: { durationMs?: number; remainingMs?: number; ts?: number }): void;
  setTheme(t: Settings['theme']): void;
  setState(which: 'face' | 'finger', s: ModuleState): void;
  setMode(m: PowerMode | null): void;
  patch(p: Record<string, unknown>): void;
  adminCount: number;
  touchCount: number;
  logs: string[];
}

declare global {
  interface Window {
    __sb?: SandboxApi;
  }
}

const NAMES = ['王阿明', '王小明明', 'Alexander', 'Samantha 示範', 'Maximilian Alexander'];

if (params.has('stage')) {
  mountStage();
} else {
  mountPanel();
}

/* ─────────────────────── stage：kiosk 本體 ─────────────────────── */

function mountStage(): void {
  const logs: string[] = [];
  const log: Logger = {
    debug: () => undefined,
    info: (t, m, d) => void logs.push(`INFO ${t}: ${m}${d ? ' ' + JSON.stringify(d) : ''}`),
    warn: (t, m, d) => void logs.push(`WARN ${t}: ${m}${d ? ' ' + JSON.stringify(d) : ''}`),
    error: (t, m, d) => void logs.push(`ERROR ${t}: ${m}${d ? ' ' + JSON.stringify(d) : ''}`),
    telemetry: () => undefined
  };
  // 預設關閉自動調暗/休眠排程（否則半夜開沙盒會是一片黑）；要測自動行為請加 ?power=1，或用 forceMode / patch
  const settings = createMemorySettings(
    params.get('power') === '1' ? undefined : { power: { dimEnabled: false, sleepScheduleEnabled: false } }
  );
  const kiosk = createKioskUI({ settings, log });
  const power = createPowerManager({ settings, kiosk, log });
  const root = document.getElementById('app') as HTMLElement;
  kiosk.mount(root);
  power.start();

  const api: SandboxApi = {
    settings,
    kiosk,
    power,
    adminCount: 0,
    touchCount: 0,
    logs,
    show(variant, name = '王阿明', o = {}) {
      const s = settings.get();
      kiosk.showConfirm({
        variant,
        name: variant === 'unknown' ? '' : name,
        badgeText: s.behavior.badgeText[variant],
        ts: o.ts ?? Date.now(),
        durationMs: o.durationMs ?? s.progressBar.duration * 1000,
        cooldown:
          variant === 'cooldown'
            ? { remainingMs: o.remainingMs ?? s.behavior.cooldownSec * 1000, totalMs: s.behavior.cooldownSec * 1000 }
            : undefined
      });
    },
    setTheme: (t) => void settings.set({ theme: t }),
    setState: (w, s) => kiosk.setModuleState(w, s),
    setMode: (m) => power.forceMode(m),
    patch: (p) => void settings.set(p as never)
  };
  kiosk.onAdminGesture(() => void api.adminCount++);
  kiosk.onTouch(() => void api.touchCount++);
  window.__sb = api;
}

/* ─────────────────────── 控制面板 ─────────────────────── */

const PRESETS: Array<[string, number, number]> = [
  ['20:9 · 915×412', 915, 412],
  ['19.5:9 · 844×390', 844, 390],
  ['18:9 · 780×360', 780, 360],
  ['16:9 · 667×375', 667, 375]
];

function mountPanel(): void {
  const style = document.createElement('style');
  style.textContent = `
    html,body{overflow:auto!important;user-select:auto!important;-webkit-user-select:auto!important;touch-action:auto!important;height:auto!important}
    #app{position:static!important}
    .sb{font:13px/1.45 "Noto Sans TC","Microsoft JhengHei",system-ui,sans-serif;padding:14px;max-width:1280px;margin:0 auto;color:#10141a;background:#e9ecf0}
    .sb h1{font-size:16px;margin:0 0 10px}
    .sb-grid{display:grid;grid-template-columns:minmax(0,1fr) 300px;gap:14px;align-items:start}
    @media(max-width:900px){.sb-grid{grid-template-columns:1fr}}
    .sb-frame{background:#222;padding:10px;border-radius:14px;overflow:auto;display:inline-block;max-width:100%}
    .sb-frame iframe{display:block;border:0;border-radius:6px;background:#fff}
    .sb-card{background:#fff;border-radius:12px;padding:10px 12px;margin-bottom:10px;box-shadow:0 1px 3px rgba(0,0,0,.08)}
    .sb-card h2{font-size:12px;margin:0 0 6px;color:#5b6573}
    .sb-row{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
    .sb button,.sb select{font:inherit;padding:5px 10px;border:1px solid #cdd3da;background:#f6f7f9;border-radius:8px;cursor:pointer}
    .sb button:hover{background:#eef1f5}
    .sb button.on{background:#1d6fe8;color:#fff;border-color:#1d6fe8}
    .sb label{display:inline-flex;gap:4px;align-items:center}
    .sb input[type=range]{width:120px}
  `;
  document.head.appendChild(style);

  const q = new URLSearchParams(location.search);
  let w = 915;
  let hgt = 412;
  const stageSrc = (): string => {
    const p = new URLSearchParams(q);
    p.set('stage', '1');
    return `${location.pathname}?${p.toString()}`;
  };

  const app = document.getElementById('app')!;
  app.innerHTML = `
    <div class="sb">
      <h1>FaceClock · Kiosk UI 沙盒</h1>
      <div class="sb-grid">
        <div><div class="sb-frame"><iframe id="sbf" width="${w}" height="${hgt}"></iframe></div></div>
        <div id="sbc"></div>
      </div>
    </div>`;
  const frame = document.getElementById('sbf') as HTMLIFrameElement;
  frame.src = stageSrc();
  const ctl = document.getElementById('sbc')!;
  const sb = (): SandboxApi | undefined => frame.contentWindow?.__sb;
  let sel = { name: NAMES[0]!, variant: 'in' as ConfirmVariant };

  const card = (title: string): HTMLElement => {
    const c = document.createElement('div');
    c.className = 'sb-card';
    c.innerHTML = `<h2>${title}</h2><div class="sb-row"></div>`;
    ctl.appendChild(c);
    return c.querySelector('.sb-row') as HTMLElement;
  };
  const btn = (row: HTMLElement, label: string, fn: () => void, group?: string): HTMLButtonElement => {
    const b = document.createElement('button');
    b.textContent = label;
    if (group) b.dataset.group = group;
    b.addEventListener('click', () => {
      fn();
      if (group) {
        row.querySelectorAll(`[data-group="${group}"]`).forEach((x) => x.classList.remove('on'));
        b.classList.add('on');
      }
    });
    row.appendChild(b);
    return b;
  };

  // 視窗尺寸
  const rSize = card('視窗尺寸（橫版）');
  PRESETS.forEach(([label, pw, ph], i) => {
    const b = btn(rSize, label, () => {
      w = pw;
      hgt = ph;
      frame.width = String(pw);
      frame.height = String(ph);
    }, 'size');
    if (i === 0) b.classList.add('on');
  });

  // 主題
  const rTheme = card('主題');
  btn(rTheme, '明亮', () => sb()?.setTheme('light'), 'theme').classList.add('on');
  btn(rTheme, '深色', () => sb()?.setTheme('dark'), 'theme');

  // 確認畫面
  const rConf = card('確認畫面（點了就顯示）');
  (['in', 'out', 'cooldown', 'unknown'] as ConfirmVariant[]).forEach((v) => {
    const label = { in: '上班', out: '下班', cooldown: '冷卻', unknown: '未登錄' }[v];
    btn(rConf, label, () => {
      sel.variant = v;
      sb()?.show(v, sel.name);
    });
  });
  const rName = card('名字範例');
  NAMES.forEach((n, i) => {
    const b = btn(rName, n, () => {
      sel.name = n;
      sb()?.show(sel.variant === 'unknown' ? 'in' : sel.variant, n);
    }, 'name');
    if (i === 0) b.classList.add('on');
  });
  btn(rName, '收起', () => sb()?.kiosk.hideConfirm());

  // 圖示狀態
  const rIcon = card('模組圖示狀態（人臉 / 指紋，預設在右下角）');
  (['standby', 'sensing', 'success', 'error', 'uninstalled'] as ModuleState[]).forEach((s) => {
    btn(rIcon, s, () => {
      sb()?.setState('face', s);
      sb()?.setState('finger', s);
    });
  });
  const lbl = document.createElement('label');
  lbl.innerHTML = '<input type="checkbox" id="sbfp"> 顯示指紋圖示（?showFp=1）';
  rIcon.appendChild(lbl);
  (lbl.querySelector('input') as HTMLInputElement).addEventListener('change', (e) => {
    if ((e.target as HTMLInputElement).checked) q.set('showFp', '1');
    else q.delete('showFp');
    frame.src = stageSrc();
  });

  // 電源
  const rPow = card('電源模式');
  ([['自動', null], ['active', 'active'], ['dim', 'dim'], ['sleep', 'sleep']] as Array<[string, PowerMode | null]>).forEach(([l, m]) =>
    btn(rPow, l, () => sb()?.setMode(m), 'pow')
  );

  // 待機轉場 / 待機時鐘大小
  const rTx = card('待機轉場（先按 sleep 進入、再按 active 離開）');
  const txSel = document.createElement('select');
  txSel.innerHTML = TRANSITIONS.map((t) => `<option value="${t.id}">${t.name}（${t.id}）</option>`).join('');
  txSel.addEventListener('change', () => sb()?.patch({ power: { transition: txSel.value } }));
  rTx.append('方案 ', txSel);
  const txMs = document.createElement('input');
  txMs.type = 'range';
  txMs.min = '300';
  txMs.max = '1500';
  txMs.step = '50';
  txMs.value = '700';
  txMs.addEventListener('input', () => sb()?.patch({ power: { transitionMs: Number(txMs.value) } }));
  rTx.append(' 時長 ', txMs);
  const clkScale = document.createElement('input');
  clkScale.type = 'range';
  clkScale.min = '0.5';
  clkScale.max = '6';
  clkScale.step = '0.1';
  clkScale.value = '2.2';
  clkScale.addEventListener('input', () => sb()?.patch({ power: { sleepClockScale: Number(clkScale.value) } }));
  rTx.append(' 待機時鐘大小 ', clkScale);
  // 轉場曲線（soft/ease/out/spring/linear/custom）
  const curveSel = document.createElement('select');
  curveSel.innerHTML = CURVES.map((c) => `<option value="${c.id}">${c.name}（${c.id}）</option>`).join('');
  curveSel.addEventListener('change', () => sb()?.patch({ power: { transitionCurve: curveSel.value } }));
  rTx.append(' 曲線 ', curveSel);
  // 待機時鐘顯示秒數（字級連動 timeConfig.secondsScale）
  const secLbl = document.createElement('label');
  secLbl.innerHTML = '<input type="checkbox"> 待機時鐘顯示秒數';
  (secLbl.querySelector('input') as HTMLInputElement).addEventListener('change', (e) =>
    sb()?.patch({ power: { sleepShowClock: true, sleepShowSeconds: (e.target as HTMLInputElement).checked } })
  );
  rTx.append(' ', secLbl);

  // 外觀
  const rLook = card('外觀');
  const aura = document.createElement('select');
  aura.innerHTML = '<option value="edge-aura">edge-aura</option><option value="solid">solid</option><option value="none">none</option>';
  aura.addEventListener('change', () => sb()?.patch({ confirmBg: { style: aura.value } }));
  rLook.append('光效 ', aura);
  const pos = document.createElement('select');
  pos.innerHTML = '<option value="bottom">進度條靠下</option><option value="top">進度條靠上</option>';
  pos.addEventListener('change', () => sb()?.patch({ progressBar: { position: pos.value } }));
  rLook.append(pos);
  // 倒數進度條走法：fill 由左往右填滿（預設）/ drain-ltr / drain-rtl（改 .sc-kiosk[data-pb-dir]）
  const pbDir = document.createElement('select');
  pbDir.innerHTML = '<option value="fill">進度條：由左往右填滿（fill）</option><option value="drain-ltr">進度條：由左往右消耗（drain-ltr）</option><option value="drain-rtl">進度條：由右往左消耗（drain-rtl）</option>';
  pbDir.addEventListener('change', () => sb()?.patch({ progressBar: { direction: pbDir.value } }));
  rLook.append(pbDir);
  const inten = document.createElement('input');
  inten.type = 'range';
  inten.min = '0';
  inten.max = '100';
  inten.value = '55';
  inten.addEventListener('input', () => sb()?.patch({ confirmBg: { intensity: Number(inten.value) } }));
  rLook.append('強度 ', inten);
  const h12 = document.createElement('label');
  h12.innerHTML = '<input type="checkbox"> 12 小時制';
  (h12.querySelector('input') as HTMLInputElement).addEventListener('change', (e) =>
    sb()?.patch({ timeConfig: { hour12: (e.target as HTMLInputElement).checked } })
  );
  rLook.append(h12);
  const hpad = document.createElement('label');
  hpad.innerHTML = '<input type="checkbox" checked> 小時補零（06 / 6）';
  (hpad.querySelector('input') as HTMLInputElement).addEventListener('change', (e) =>
    sb()?.patch({ timeConfig: { hourPad: (e.target as HTMLInputElement).checked } })
  );
  rLook.append(hpad);
}
