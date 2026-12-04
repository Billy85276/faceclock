/**
 * 「偵測與效能」區的進階控制項：
 *   - createPerfEntryCard：醒目的「⚡ 開始效能檢測 ›」入口（顯示上次結果摘要），點了跳到（隱藏的）效能檢測頁。
 *   - createBackendControl：運算後端下拉選單＋「目前實際執行 / 上次檢測推薦（一鍵採用）」。調參頁與效能檢測頁共用，
 *     兩邊讀寫同一個設定，所以永遠同步；選項會標出實測幀率與推薦。
 *   - createFpsCapNote：「依你目前的推論時間，實際上限約 N 幀/秒，設更高不會更快」（放在偵測頻率滑桿下方）。
 *   - createPerfControls：待命速度 → 有人臉時加速 → 加速時最大佔用 的階層說明＋即時狀態列。
 *
 * 三個速度設定的關係（白話）：
 *   偵測頻率（detectFps）＝沒有人臉 / 待命時的速度。
 *   有人臉時加速（boostOnFace）＝一偵測到人臉就改用全速（不再受偵測頻率限制）。
 *   加速時最大佔用（maxLoadPct）＝全速時最多讓辨識占用多少比例的運算時間（80% ＝ 算完一幀就休息一小段，不燙手）。
 *   兩者不衝突：前者決定「何時全速」，後者決定「全速時多猛」。
 *
 * 說明列都訂閱 telemetry / settings，元素被移出 DOM 後會自動取消訂閱（不需要呼叫端清理）。
 * 樣式一律用 injectStyle 注入（不改動 admin.css / panels.css）。
 */
import type { AppContext, BenchBackend, RecognitionTelemetry } from '../../../../contracts';
import { BACKEND_LABEL } from '../../../../recognition/backends';
import { describePaceState, diagnosePace, fpsCapAdvice } from '../../../../recognition/perf-stats';
import { getBootBackendPref, loadPerfSnapshot, onPerfSnapshot, pendingBackendReload, summarizeSnapshot } from '../../../../recognition/perf-snapshot';
import { h, toast } from '../../ui-kit';
import { ago, liveText, toggleClass, type Kit } from './controls';

/** 說明列最多每隔這麼久更新一次文字（避免每個 telemetry 都改 DOM） */
const REFRESH_MS = 800;
/** 元素建立後這麼久都沒被放進 DOM，就放棄訂閱（呼叫端沒掛上去） */
const ATTACH_GRACE_MS = 8000;

const STYLE_ID = 'sc-perf-style';
const CSS = `
.sc-perf-head { display: block; font-weight: 600; font-size: 13px; line-height: 1.45; overflow-wrap: anywhere; }
.sc-perf-tip { display: block; margin-top: 2px; overflow-wrap: anywhere; }
.sc-perf-pace { min-width: 0; padding: 8px 10px; border-radius: 10px; background: color-mix(in srgb, var(--a-info, #1d6fe8) 8%, var(--a-surface, #fff)); border: 1px solid color-mix(in srgb, var(--a-info, #1d6fe8) 25%, transparent); }

/* 入口卡片 */
.sc-perf-entry { all: unset; box-sizing: border-box; display: flex; align-items: center; gap: 12px; width: 100%; min-height: 64px; padding: 12px 14px; border-radius: 14px; cursor: pointer; background: color-mix(in srgb, var(--a-primary, #1d6fe8) 12%, var(--a-surface, #fff)); border: 1.5px solid color-mix(in srgb, var(--a-primary, #1d6fe8) 55%, transparent); color: var(--a-text, #15181d); -webkit-tap-highlight-color: transparent; }
.sc-perf-entry:active { transform: scale(.985); }
.sc-perf-entry:focus-visible { outline: 2px solid var(--a-primary, #1d6fe8); outline-offset: 2px; }
.sc-perf-entry .ico { flex: none; display: inline-flex; align-items: center; justify-content: center; width: 40px; height: 40px; border-radius: 12px; background: var(--a-primary, #1d6fe8); color: var(--a-primary-text, #fff); font-size: 20px; }
.sc-perf-entry .txt { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.sc-perf-entry .txt b { font-size: 15px; }
.sc-perf-entry .txt small { font-size: 12px; line-height: 1.4; color: var(--a-muted, #636c78); overflow-wrap: anywhere; }
.sc-perf-entry .chev { flex: none; font-size: 26px; line-height: 1; color: var(--a-primary, #1d6fe8); font-weight: 700; }

/* 後端選單旁的小提示 */
.sc-perf-assist { margin-top: 8px; display: flex; flex-direction: column; gap: 6px; font-size: 12px; line-height: 1.5; color: var(--a-muted, #636c78); min-width: 0; }
.sc-perf-assist .row { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; min-width: 0; }
.sc-perf-assist .row > span { min-width: 0; overflow-wrap: anywhere; flex: 1 1 160px; }
.sc-perf-assist b { color: var(--a-text, #15181d); }
.sc-perf-assist .warn { color: var(--a-warn, #d77a06); font-weight: 600; }

/* 速度設定的階層：待命 → 有人臉時加速 → 加速時最大佔用 */
.sc-perf-tree { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.sc-perf-tree-title { font-weight: 700; font-size: 14px; }
.sc-perf-step { min-width: 0; padding: 10px 12px; border-radius: 12px; border: 1px solid var(--a-border, #dfe3e8); background: var(--a-surface2, #f8f9fb); }
.sc-perf-step .t { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 8px; font-weight: 700; font-size: 13px; }
.sc-perf-step .n { display: inline-flex; align-items: center; justify-content: center; flex: none; width: 20px; height: 20px; border-radius: 999px; font-size: 12px; background: var(--a-primary, #1d6fe8); color: var(--a-primary-text, #fff); }
.sc-perf-step .v { margin-left: auto; font-variant-numeric: tabular-nums; color: var(--a-primary, #1d6fe8); }
.sc-perf-step .d { margin-top: 4px; font-size: 12px; line-height: 1.5; color: var(--a-muted, #636c78); overflow-wrap: anywhere; }
.sc-perf-step .sc-pn-switch, .sc-perf-step .sc-pn-slider { margin: 0; }
.sc-perf-sub { margin: 8px 0 0 10px; padding: 8px 0 0 10px; border-left: 3px solid color-mix(in srgb, var(--a-primary, #1d6fe8) 45%, transparent); }
.sc-perf-sub.off { opacity: .7; }
.sc-perf-sub .off-note { display: none; margin-top: 4px; font-size: 12px; color: var(--a-warn, #d77a06); }
.sc-perf-sub.off .off-note { display: block; }
.sc-perf-rel { padding: 8px 10px; border-radius: 10px; font-size: 12.5px; line-height: 1.55; background: color-mix(in srgb, var(--a-ok, #15924b) 10%, var(--a-surface, #fff)); border: 1px solid color-mix(in srgb, var(--a-ok, #15924b) 35%, transparent); overflow-wrap: anywhere; }
.sc-perf-state { padding: 8px 10px; border-radius: 10px; font-size: 13px; font-weight: 600; line-height: 1.5; border: 1px solid var(--a-border, #dfe3e8); background: var(--a-surface, #fff); overflow-wrap: anywhere; }
.sc-perf-state .k { color: var(--a-muted, #636c78); font-weight: 500; }
.sc-perf-state.boost { border-color: color-mix(in srgb, var(--a-warn, #d77a06) 55%, transparent); background: color-mix(in srgb, var(--a-warn, #d77a06) 10%, var(--a-surface, #fff)); }
.sc-perf-capnote { margin-top: 6px; font-size: 12px; line-height: 1.5; color: var(--a-muted, #636c78); overflow-wrap: anywhere; }
.sc-perf-capnote.over { color: var(--a-warn, #d77a06); font-weight: 600; }
.sc-perf-assist [hidden], .sc-perf-entry[hidden] { display: none !important; }
`;
/** 注入一次性的樣式（不改動 admin.css / panels.css）；同 id 只會注入一次 */
export function injectStyle(id: string, css: string): void {
  if (typeof document === 'undefined' || document.getElementById(id)) return;
  const el = document.createElement('style');
  el.id = id;
  el.textContent = css;
  document.head.append(el);
}
export const ensurePerfStyle = (): void => injectStyle(STYLE_ID, CSS);

/** 立即重新載入頁面（先讓設定有機會寫入 localStorage；pagehide 也會 flush） */
export function reloadPage(): void {
  setTimeout(() => {
    try {
      location.reload();
    } catch {
      /* 測試環境 */
    }
  }, 150);
}

/**
 * 「元素被移出 DOM 就自動取消訂閱」的小管家：
 * 元素掛上去之後才開始認；建立後 ATTACH_GRACE_MS 內都沒掛上去也放棄（呼叫端沒用到）。
 */
class Watch {
  private dead = false;
  private wasConnected = false;
  private readonly created = Date.now();
  private readonly fns: Array<() => void> = [];
  private poll: ReturnType<typeof setInterval> | undefined;
  constructor(
    private readonly anchor: HTMLElement,
    private readonly repaint: (force: boolean) => void
  ) {
    this.poll = setInterval(() => this.tick(false), 2000);
  }
  add(unsub: () => void): void {
    this.fns.push(unsub);
  }
  /** 還活著回傳 true；已被移出 DOM 則清理並回傳 false */
  alive(): boolean {
    if (this.dead) return false;
    if (this.anchor.isConnected) this.wasConnected = true;
    else if (this.wasConnected || Date.now() - this.created > ATTACH_GRACE_MS) {
      this.dispose();
      return false;
    }
    return true;
  }
  tick(force: boolean): void {
    if (this.alive()) this.repaint(force);
  }
  dispose(): void {
    if (this.dead) return;
    this.dead = true;
    for (const f of this.fns.splice(0)) {
      try {
        f();
      } catch {
        /* ignore */
      }
    }
    if (this.poll) clearInterval(this.poll);
  }
}

const pc = (...n: Node[]) => h('div', { class: 'sc-pn-pcard', 'data-perf-ctl': '1' }, ...n);

/* ═════════════════════════ 入口卡片 ═════════════════════════ */

/** 「⚡ 開始效能檢測 ›」：放在調參頁「偵測與效能」最上方；點了進入（隱藏的）效能檢測頁 */
export function createPerfEntryCard(ctx: AppContext): HTMLElement {
  ensurePerfStyle();
  const sub = liveText('', '');
  const btn = h(
    'button',
    { class: 'sc-perf-entry', type: 'button', 'data-testid': 'perf-entry', 'aria-label': '開始效能檢測' },
    h('span', { class: 'ico', 'aria-hidden': 'true' }, '⚡'),
    h('span', { class: 'txt' }, h('b', {}, '開始效能檢測'), h('small', {}, sub.el)),
    h('span', { class: 'chev', 'aria-hidden': 'true' }, '›')
  );
  btn.addEventListener('click', () => ctx.admin.open('perf'));
  const wrap = h('div', { class: 'sc-pn-pcard', 'data-perf-entry': '1' }, btn);

  const paint = () => {
    const snap = loadPerfSnapshot();
    if (!snap) {
      sub.set('實測哪種加速方式最快，並告訴你幀率被誰卡住。還沒檢測過。');
      return;
    }
    const s = summarizeSnapshot(snap, ctx.recognition.diagnostics().backend, ctx.settings.get().recognition.backend);
    sub.set(`${s.text.replace(/webgpu|webgl|wasm|cpu/g, (m) => BACKEND_LABEL[m as BenchBackend] ?? m)}（${ago(snap.at)}）`);
  };
  const watch = new Watch(btn, () => paint());
  watch.add(onPerfSnapshot(paint));
  watch.add(ctx.settings.subscribe(() => watch.tick(true)));
  paint();
  return wrap;
}

/* ═════════════════════════ 運算後端下拉選單 ═════════════════════════ */

const BACKEND_OPTIONS: Array<{ value: 'auto' | BenchBackend; label: string }> = [
  { value: 'auto', label: '自動（預設，建議）' },
  { value: 'webgl', label: `${BACKEND_LABEL.webgl}` },
  { value: 'wasm', label: `${BACKEND_LABEL.wasm}・缺檔，不建議` },
  { value: 'webgpu', label: `${BACKEND_LABEL.webgpu}` },
  { value: 'cpu', label: `${BACKEND_LABEL.cpu}` }
];

/**
 * 運算後端選單（調參頁與效能檢測頁共用）。
 * 下方小提示：目前實際執行的後端 / 設定值（兩者不同＝等重新載入），以及「上次檢測推薦：…［採用］」。
 * 選項文字會標出上次實測的幀率與「★推薦」，所以檢測完一回到調參頁就看得到。
 */
export function createBackendControl(ctx: AppContext, kit: Kit): HTMLElement {
  ensurePerfStyle();
  const ctl = kit.select('recognition.backend', {
    label: '運算後端',
    hint: '預設「自動」：有做過檢測就用檢測挑出的最快方案，沒檢測過就用最穩的「顯示晶片加速」。改變後需重新載入頁面才會生效。不確定選哪個，按「自動檢測」就好。',
    options: BACKEND_OPTIONS.map((o) => ({ value: o.value, label: o.label }))
  });
  const sel = ctl.el.querySelector('select') as HTMLSelectElement;
  const runLine = liveText('', '');
  const recText = liveText('', '');
  const adoptBtn = h('button', { class: 'sc-btn sc-btn-sm sc-btn-primary', type: 'button', hidden: true, 'data-testid': 'backend-adopt' }, '採用');
  const recRow = h('div', { class: 'row', 'data-testid': 'backend-rec' }, h('span', {}, recText.el), adoptBtn);
  const assist = h('div', { class: 'sc-perf-assist', 'data-testid': 'backend-assist' }, h('div', { class: 'row' }, h('span', {}, runLine.el)), recRow);

  let bestNow: BenchBackend | null = null;
  adoptBtn.addEventListener('click', () => {
    if (!bestNow) return;
    ctx.settings.set({ recognition: { backend: bestNow } });
    toast(`已將運算後端設為「${BACKEND_LABEL[bestNow]}」，需重新載入頁面後生效`, 'ok');
  });

  const decorate = (fps: Partial<Record<BenchBackend, number>>, best: BenchBackend | null) => {
    for (const opt of Array.from(sel.options)) {
      const base = BACKEND_OPTIONS.find((o) => o.value === opt.value)?.label ?? opt.value;
      const f = fps[opt.value as BenchBackend];
      // 有實測值就附上幀率與推薦：「顯示晶片加速（GPU） · 14.9 幀/秒 ★推薦」
      const text = f ? `${BACKEND_LABEL[opt.value as BenchBackend] ?? base} · ${f} 幀/秒${best && opt.value === best ? ' ★推薦' : ''}` : base;
      if (opt.text !== text) opt.text = text;
    }
  };

  const paint = () => {
    const pref = ctx.settings.get().recognition.backend;
    const live = ctx.recognition.diagnostics().backend;
    const snap = loadPerfSnapshot();
    const s = summarizeSnapshot(snap, live, pref);
    bestNow = s.best;
    decorate(s.fpsByBackend, s.best);
    const pending = pendingBackendReload(pref, getBootBackendPref(), live);
    const liveLabel = live || '—';
    const lname = (b: string) => BACKEND_LABEL[b as BenchBackend] ?? b;
    runLine.set(pending ? `目前實際執行：${lname(liveLabel)} ／ 設定：${pref === 'auto' ? '自動' : lname(pref)}（重新載入頁面後才會換）` : `目前實際執行：${lname(liveLabel)}${pref === 'auto' ? '（設定：自動）' : ''}`);
    toggleClass(runLine.el, 'warn', pending);
    recRow.hidden = !s.has;
    recText.set(s.has ? `${s.text.replace(/webgpu|webgl|wasm|cpu/g, (m) => BACKEND_LABEL[m as BenchBackend] ?? m)}（${snap ? ago(snap.at) : ''}）` : '');
    adoptBtn.hidden = !s.canAdopt;
    if (s.best) adoptBtn.textContent = `採用${BACKEND_LABEL[s.best]}`;
  };
  const watch = new Watch(assist, () => paint());
  watch.add(onPerfSnapshot(paint));
  watch.add(ctx.settings.subscribe(() => watch.tick(true)));
  paint();
  return pc(ctl.el, assist);
}

/* ═════════════════════════ 偵測頻率下方：實際上限 ═════════════════════════ */

/** 「依你目前的推論時間，實際上限約 N 幀/秒，設更高不會更快」（放在偵測頻率滑桿的 extra） */
export function createFpsCapNote(ctx: AppContext): HTMLElement {
  ensurePerfStyle();
  const t = liveText('', '');
  const el = h('div', { class: 'sc-perf-capnote', 'data-testid': 'perf-capnote' }, t.el);
  let last: RecognitionTelemetry | null = null;
  let lastPaint = 0;
  const paint = (force = false) => {
    const now = performance.now();
    if (!force && now - lastPaint < REFRESH_MS) return;
    lastPaint = now;
    const a = fpsCapAdvice({ detectFps: ctx.settings.get().recognition.detectFps, inferenceMs: last?.inferenceMs ?? 0, busyMs: last?.pace?.busyMs });
    t.set(a.text);
    toggleClass(el, 'over', a.over);
  };
  const watch = new Watch(el, (force) => paint(force));
  watch.add(
    ctx.recognition.onTelemetry((tel) => {
      last = tel;
      if (watch.alive()) paint();
    })
  );
  watch.add(ctx.settings.subscribe(() => watch.tick(true)));
  paint(true);
  return el;
}

/* ═════════════════════════ 待命 → 加速 → 最大佔用 ═════════════════════════ */

export function createPerfControls(ctx: AppContext, kit: Kit): HTMLElement[] {
  ensurePerfStyle();

  const load = kit.slider('recognition.maxLoadPct', {
    label: '加速時最大佔用',
    min: 10,
    max: 100,
    step: 5,
    unit: '%',
    recommend: '40–70（預設 60）',
    hint: '全速時，最多讓辨識占用多少比例的運算時間。預設 60%：每算完一幀就休息一小段，手機比較不燙；100% ＝ 不休息，跑最快但最燙。手機發燙就調低。'
  });
  const boost = kit.sw('recognition.boostOnFace', {
    label: '有人臉時加速',
    hint: '一偵測到人臉，就改用全速（不再受上面「偵測頻率」限制）。沒有人臉、或剛打完卡人還站著，就不加速。'
  });

  const standbyVal = liveText('', '');
  const loadOffNote = h('div', { class: 'off-note' }, '「有人臉時加速」已關閉：這個上限仍然有效（任何時候都不會超過），只是待命速度通常用不到它。');
  const sub = h('div', { class: 'sc-perf-sub', 'data-testid': 'perf-load-sub' }, load.el, loadOffNote);

  const step1 = h(
    'div',
    { class: 'sc-perf-step', 'data-step': 'standby' },
    h('div', { class: 't' }, h('span', { class: 'n' }, '1'), '待命速度＝偵測頻率', h('span', { class: 'v' }, standbyVal.el)),
    h('div', { class: 'd' }, '沒有人臉（或休眠）時，每秒偵測幾次。要改請拉上方的「偵測頻率」滑桿。')
  );
  const step2 = h(
    'div',
    { class: 'sc-perf-step', 'data-step': 'boost' },
    h('div', { class: 't' }, h('span', { class: 'n' }, '2'), '何時全速？'),
    boost.el,
    h('div', { class: 't', style: 'margin-top:10px' }, h('span', { class: 'n' }, '3'), '全速時多猛？（上面開關的下一層）'),
    sub
  );
  const rel = h(
    'div',
    { class: 'sc-perf-rel', 'data-testid': 'perf-relation' },
    h('b', {}, '兩個不衝突：'),
    '「有人臉時加速」決定「何時」全速；「加速時最大佔用」決定全速時「多猛」。偵測頻率只管沒人、待命時的速度。'
  );

  /* 即時狀態：待命 / 全速中 */
  const stateT = liveText('', '—');
  const state = h('div', { class: 'sc-perf-state', 'data-testid': 'perf-state', 'aria-live': 'off' }, h('span', { class: 'k' }, '目前狀態：'), stateT.el);

  /* 說明列：目前實際幀率受誰限制 */
  const headline = liveText('sc-perf-head', '實際幀率：—');
  const tip = liveText('sc-muted sc-pn-hint sc-perf-tip', '');
  const info = h('div', { class: 'sc-perf-pace', 'data-testid': 'perf-pace', 'aria-live': 'off' }, headline.el, tip.el);

  const tree = h('div', { class: 'sc-perf-tree', 'data-testid': 'perf-tree' }, h('div', { class: 'sc-perf-tree-title' }, '速度怎麼分配（待命 → 加速 → 最大佔用）'), step1, step2, rel, state);

  let last: RecognitionTelemetry | null = null;
  let lastPaint = 0;
  const paint = (force = false) => {
    const now = performance.now();
    if (!force && now - lastPaint < REFRESH_MS) return;
    lastPaint = now;
    const r = ctx.settings.get().recognition;
    standbyVal.set(`${r.detectFps} 幀/秒`);
    toggleClass(sub, 'off', r.boostOnFace === false);
    if (!last || !(last.fps > 0)) {
      stateT.set('—（辨識尚未跑起來或相機未就緒）');
      toggleClass(state, 'boost', false);
      headline.set('實際幀率：—（辨識尚未跑起來或相機未就緒）');
      tip.set('');
      return;
    }
    const ps = describePaceState({ fps: last.fps, pace: last.pace, gateState: last.gateState, faceCount: last.faceCount, detectFps: r.detectFps, boostOnFace: r.boostOnFace });
    stateT.set(ps.text);
    toggleClass(state, 'boost', ps.mode === 'boost');
    const d = diagnosePace({
      fps: last.fps,
      inferenceMs: last.inferenceMs,
      detectFps: r.detectFps,
      idleDetectFps: r.idleDetectFps,
      backend: last.backend,
      pace: last.pace,
      hasFace: last.faceCount > 0
    });
    const boosted = last.pace?.boosted ? '（全速中）' : '';
    headline.set(`實際 ${last.fps.toFixed(1)} 幀/秒${boosted} · 推論 ${last.inferenceMs} ms · ${d.headline}`);
    tip.set(d.tips.join(' '));
  };
  const watch = new Watch(info, (force) => paint(force));
  watch.add(
    ctx.recognition.onTelemetry((t) => {
      last = t;
      if (watch.alive()) paint();
    })
  );
  watch.add(ctx.settings.subscribe(() => watch.tick(true)));
  paint(true);

  return [pc(tree), pc(info)];
}
