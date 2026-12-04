/**
 * 「外觀與行為 / 辨識調參 / 連線檢測 / 測試工具」四個分頁共用的小元件。
 * 設計原則：
 *  - 所有控制項「立即套用」：改動 → settings.set(patch) → 右上角淡淡的「已儲存」。
 *  - 設定被外部改動（匯入、還原、別的分頁）時，subscribe → sync() 只改值，不重建 DOM。
 *  - 即時數值（telemetry）只改 Text 節點的 data（characterData），不用 textContent（會觸發 childList）。
 */
import type { DeepPartial, Settings, SettingsStore, Unsub } from '../../../../contracts';
import { DEFAULT_SETTINGS } from '../../../../config/defaults';
import { h } from '../../ui-kit';
import './panels.css';

type Child = Node | string | number | null | undefined | false;

/* ───────────────────────── 基礎工具 ───────────────────────── */

/** 卸載時一次清掉所有 timer / 訂閱 */
export class Bag {
  private fns: Array<() => void> = [];
  add<T extends () => void>(fn: T): T {
    this.fns.push(fn);
    return fn;
  }
  interval(fn: () => void, ms: number): void {
    const id = setInterval(fn, ms);
    this.fns.push(() => clearInterval(id));
  }
  dispose(): void {
    for (const f of this.fns.splice(0)) {
      try {
        f();
      } catch {
        /* 卸載時的錯誤不影響其他清理 */
      }
    }
  }
}

/** 可高頻更新的文字節點（只在字串真的變了才寫入；寫入走 Text.data → 只產生 characterData 變動） */
export interface TextRef {
  node: Text;
  set(v: string): void;
  get(): string;
}
export function textRef(initial = ''): TextRef {
  const node = document.createTextNode(initial);
  let last = initial;
  return {
    node,
    set(v) {
      if (v !== last) {
        last = v;
        node.data = v;
      }
    },
    get: () => last
  };
}

/** 「<span>文字節點</span>」＋ set()：方便高頻更新 */
export function liveText(cls = '', initial = ''): { el: HTMLSpanElement; set(v: string): void } {
  const t = textRef(initial);
  const el = h('span', { class: cls });
  el.append(t.node);
  return { el, set: t.set };
}

/** class 開關（只在狀態變了才碰 DOM） */
export function toggleClass(el: Element, cls: string, on: boolean): void {
  if (el.classList.contains(cls) !== on) el.classList.toggle(cls, on);
}

export function setAttr(el: Element, name: string, value: string): void {
  if (el.getAttribute(name) !== value) el.setAttribute(name, value);
}

export const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

function decimalsOf(step: number): number {
  const s = String(step);
  const i = s.indexOf('.');
  return i < 0 ? 0 : s.length - i - 1;
}

/** 右上角「已儲存」小字 */
export function savedIndicator(): { el: HTMLElement; ping(): void; dispose(): void } {
  const t = textRef('已儲存 ✓');
  const el = h('span', { class: 'sc-pn-saved', 'aria-live': 'polite', 'data-testid': 'saved-indicator' });
  el.append(t.node);
  let timer: ReturnType<typeof setTimeout> | undefined;
  return {
    el,
    ping() {
      el.classList.add('on');
      clearTimeout(timer);
      timer = setTimeout(() => el.classList.remove('on'), 1600);
    },
    dispose() {
      clearTimeout(timer);
    }
  };
}

/** 分頁頂部（黏在上方）：標題 + 右側動作 + 已儲存 */
export function tabHead(title: string, ...right: Child[]): HTMLElement {
  return h('div', { class: 'sc-pn-tabhead' }, h('h3', {}, title), h('div', { class: 'sc-pn-tabhead-right' }, ...right));
}

/** 全頁說明橫幅 */
export function banner(kind: 'info' | 'warn' | 'err', ...children: Child[]): HTMLElement {
  return h('div', { class: `sc-pn-banner ${kind}`, role: 'note' }, ...children);
}

/* ───────────────────────── 可摺疊區塊 ───────────────────────── */

const foldState = new Map<string, boolean>();

export function fold(id: string, title: string, children: Child[], opts: { defaultOpen?: boolean; right?: Child } = {}): HTMLDetailsElement {
  const open = foldState.get(id) ?? opts.defaultOpen ?? true;
  const d = h(
    'details',
    { class: 'sc-pn-fold', 'data-fold': id },
    h('summary', {}, h('span', { class: 't' }, title), opts.right ?? null, h('span', { class: 'chev', 'aria-hidden': 'true' }, '›')),
    h('div', { class: 'sc-pn-fold-body' }, ...children)
  );
  d.open = open;
  d.addEventListener('toggle', () => foldState.set(id, d.open));
  return d;
}

/* ───────────────────────── 設定路徑綁定 ───────────────────────── */

function getAt(obj: unknown, path: string[]): unknown {
  let o = obj as Record<string, unknown> | undefined;
  for (const k of path) o = o == null ? undefined : (o[k] as Record<string, unknown> | undefined);
  return o;
}
function patchOf(path: string[], value: unknown): DeepPartial<Settings> {
  let acc: unknown = value;
  for (let i = path.length - 1; i >= 0; i--) acc = { [path[i]]: acc };
  return acc as DeepPartial<Settings>;
}

export interface Ctl {
  el: HTMLElement;
  sync(): void;
}

export interface SliderSpec {
  label: string;
  hint?: string;
  min: number;
  max: number;
  step: number;
  unit?: string;
  /** 建議範圍文字，例如「5–8」 */
  recommend?: string;
  /** 顯示的小數位（預設依 step） */
  decimals?: number;
  /** 放在滑桿下方的額外節點（例如即時儀表條） */
  extra?: Node | null;
  /** 精簡版：不顯示說明/建議（版面微調用） */
  compact?: boolean;
  /** 覆寫預設值（預設取 DEFAULT_SETTINGS 同路徑） */
  defaultValue?: number;
  /** 值改變後（使用者操作）的額外動作 */
  after?: (v: number) => void;
  /** 顯示值轉換（例如 ms → 秒）；僅影響說明文字，不影響輸入 */
  note?: (v: number) => string;
}

export interface SwitchSpec {
  label: string;
  hint?: string;
  after?: (v: boolean) => void;
}
export interface SegSpec<T extends string | number | boolean> {
  label?: string;
  hint?: string;
  options: Array<{ value: T; label: string }>;
  after?: (v: T) => void;
  /** 小螢幕時讓整排佔滿寬度 */
  block?: boolean;
}
export interface SelectSpec<T extends string> {
  label: string;
  hint?: string;
  options: Array<{ value: T; label: string }>;
  after?: (v: T) => void;
}
export interface TextSpec {
  label: string;
  hint?: string;
  placeholder?: string;
  type?: 'text' | 'url' | 'password' | 'time';
  maxLength?: number;
  mono?: boolean;
  /** 寫入前的正規化；回傳 null 代表拒絕（還原舊值） */
  normalize?: (raw: string) => string | null;
  /** 輸入中即時提示（不阻擋存檔），回傳 null = 無提示 */
  warn?: (v: string) => string | null;
  /** 輸入欄右側追加的按鈕（例如顯示/隱藏 Token） */
  suffix?: Node | null;
  after?: (v: string) => void;
}

/**
 * 建立一組綁定 SettingsStore 的控制項。
 * 用法：const kit = createKit(settings, savedPing); kit.slider('recognition.detectFps', {...})
 */
export function createKit(settings: SettingsStore, onSaved: () => void) {
  // 手機原生 <select> 下拉關閉後，殘留的點擊可能穿透到正上方的滑桿（實機：改運算後端 → 休眠偵測頻率 2 變 2.5）。
  // 剛操作過下拉的 700ms 內，忽略滑桿 / 數字框的 input，避免誤改其他設定。
  let selectAt = -1e9;
  const justSelected = (): boolean => performance.now() - selectAt < 700;
  const ctls: Ctl[] = [];
  const syncAll = () => {
    for (const c of ctls) c.sync();
  };
  const unsub: Unsub = settings.subscribe(syncAll);
  const reg = <T extends Ctl>(c: T): T => {
    ctls.push(c);
    return c;
  };

  const bind = (pathStr: string) => {
    const path = pathStr.split('.');
    return {
      get: () => getAt(settings.get(), path),
      def: () => getAt(DEFAULT_SETTINGS, path),
      set: (v: unknown) => {
        settings.set(patchOf(path, v));
      }
    };
  };

  function slider(pathStr: string, spec: SliderSpec): Ctl & { range: HTMLInputElement } {
    return sliderWith(pathStr, bind(pathStr), spec);
  }

  /** 不綁 Settings 的滑桿（例如測試用的自訂控制）：自行提供 get / set / 預設值 */
  function sliderWith(id: string, b: { get(): unknown; def(): unknown; set(v: unknown): void }, spec: SliderSpec): Ctl & { range: HTMLInputElement } {
    const pathStr = id;
    const dec = spec.decimals ?? decimalsOf(spec.step);
    const defVal = spec.compact ? undefined : (spec.defaultValue ?? (b.def() as number | undefined));
    const norm = (v: number) => Number(clamp(v, spec.min, spec.max).toFixed(dec));
    const cur = () => Number(b.get());
    const range = h('input', { class: 'sc-range', type: 'range', min: String(spec.min), max: String(spec.max), step: String(spec.step), 'aria-label': spec.label });
    const num = h('input', {
      class: 'sc-input sc-pn-num',
      type: 'number',
      inputMode: dec > 0 ? 'decimal' : 'numeric',
      min: String(spec.min),
      max: String(spec.max),
      step: String(spec.step),
      'aria-label': `${spec.label}（數值）`
    });
    const noteT = textRef('');
    const noteEl = spec.note ? h('span', { class: 'sc-pn-note sc-mono' }) : null;
    noteEl?.append(noteT.node);
    const resetBtn =
      defVal === undefined
        ? null
        : h('button', { class: 'sc-btn sc-btn-sm sc-btn-ghost sc-pn-reset', type: 'button', title: '還原此項預設值', on: { click: () => apply(defVal) } }, '還原');

    function apply(v: number) {
      const nv = norm(v);
      if (nv !== cur()) {
        b.set(nv);
        onSaved();
        spec.after?.(nv);
      }
      sync();
      if (document.activeElement !== num) num.value = cur().toFixed(dec);
    }
    function sync() {
      const v = cur();
      if (!Number.isFinite(v)) return;
      const sv = String(v);
      if (range.value !== sv) range.value = sv;
      if (document.activeElement !== num) {
        const s = v.toFixed(dec);
        if (num.value !== s) num.value = s;
      }
      if (resetBtn) {
        const isDef = Math.abs(v - (defVal as number)) < 1e-9;
        resetBtn.setAttribute('aria-disabled', String(isDef));
        resetBtn.disabled = isDef;
      }
      if (spec.note) noteT.set(spec.note(v));
    }
    range.addEventListener('input', () => {
      if (justSelected()) {
        sync();
        return;
      }
      const v = Number(range.value);
      if (Number.isFinite(v)) {
        const nv = norm(v);
        if (nv !== cur()) {
          b.set(nv);
          onSaved();
          spec.after?.(nv);
        }
        num.value = nv.toFixed(dec);
        if (spec.note) noteT.set(spec.note(nv));
        if (resetBtn) {
          const isDef = Math.abs(nv - (defVal as number)) < 1e-9;
          resetBtn.disabled = isDef;
          resetBtn.setAttribute('aria-disabled', String(isDef));
        }
      }
    });
    num.addEventListener('input', () => {
      if (justSelected()) {
        sync();
        return;
      }
      const v = parseFloat(num.value);
      if (Number.isFinite(v) && v >= spec.min && v <= spec.max) {
        const nv = norm(v);
        if (nv !== cur()) {
          b.set(nv);
          onSaved();
          spec.after?.(nv);
        }
        range.value = String(nv);
        if (spec.note) noteT.set(spec.note(nv));
      }
    });
    num.addEventListener('change', () => {
      const v = parseFloat(num.value);
      if (!Number.isFinite(v)) {
        num.value = cur().toFixed(dec);
        return;
      }
      apply(v);
      num.value = cur().toFixed(dec);
    });

    const hintParts = [spec.hint, spec.recommend ? `建議 ${spec.recommend}` : ''].filter(Boolean).join('　');
    const el = h(
      'div',
      { class: `sc-pn-slider${spec.compact ? ' compact' : ''}`, 'data-path': pathStr },
      h(
        'div',
        { class: 'sc-pn-slider-head' },
        h('span', { class: 'name' }, spec.label),
        h('div', { class: 'sc-pn-numwrap' }, num, spec.unit ? h('span', { class: 'unit' }, spec.unit) : null, resetBtn)
      ),
      range,
      !spec.compact && hintParts ? h('div', { class: 'sc-muted sc-pn-hint' }, hintParts) : null,
      noteEl,
      spec.extra ?? null
    );
    const c = reg({ el, sync, range });
    sync();
    return c;
  }

  function sw(pathStr: string, spec: SwitchSpec): Ctl {
    const b = bind(pathStr);
    const input = h('input', { type: 'checkbox', 'aria-label': spec.label });
    input.addEventListener('change', () => {
      b.set(input.checked);
      onSaved();
      spec.after?.(input.checked);
    });
    const el = h(
      'div',
      { class: 'sc-pn-switch', 'data-path': pathStr },
      h('label', { class: 'sc-switch' }, input, h('span', {}, spec.label)),
      spec.hint ? h('div', { class: 'sc-muted sc-pn-hint' }, spec.hint) : null
    );
    const sync = () => {
      input.checked = !!b.get();
    };
    const c = reg({ el, sync });
    sync();
    return c;
  }

  function seg<T extends string | number | boolean>(pathStr: string, spec: SegSpec<T>): Ctl {
    const b = bind(pathStr);
    const btns = spec.options.map((o) =>
      h(
        'button',
        {
          type: 'button',
          role: 'radio',
          class: 'sc-pn-segbtn',
          'aria-checked': 'false',
          'data-value': String(o.value),
          on: {
            click: () => {
              if (b.get() === o.value) return;
              b.set(o.value);
              onSaved();
              spec.after?.(o.value);
              sync();
            }
          }
        },
        o.label
      )
    );
    const el = h(
      'div',
      { class: 'sc-pn-field', 'data-path': pathStr },
      spec.label ? h('span', { class: 'name' }, spec.label) : null,
      h('div', { class: `sc-pn-seg${spec.block ? ' block' : ''}`, role: 'radiogroup', 'aria-label': spec.label ?? pathStr }, ...btns),
      spec.hint ? h('div', { class: 'sc-muted sc-pn-hint' }, spec.hint) : null
    );
    function sync() {
      const v = b.get();
      spec.options.forEach((o, i) => setAttr(btns[i], 'aria-checked', String(o.value === v)));
    }
    const c = reg({ el, sync });
    sync();
    return c;
  }

  function select<T extends string>(pathStr: string, spec: SelectSpec<T>): Ctl {
    const b = bind(pathStr);
    const sel = h('select', { class: 'sc-select', 'aria-label': spec.label }, ...spec.options.map((o) => h('option', { value: o.value }, o.label)));
    sel.addEventListener('change', () => {
      selectAt = performance.now();
      b.set(sel.value);
      onSaved();
      spec.after?.(sel.value as T);
    });
    const el = h(
      'label',
      { class: 'sc-pn-field', 'data-path': pathStr },
      h('span', { class: 'name' }, spec.label),
      sel,
      spec.hint ? h('div', { class: 'sc-muted sc-pn-hint' }, spec.hint) : null
    );
    const sync = () => {
      const v = String(b.get());
      if (sel.value !== v) sel.value = v;
    };
    const c = reg({ el, sync });
    sync();
    return c;
  }

  function text(pathStr: string, spec: TextSpec): Ctl & { input: HTMLInputElement } {
    const b = bind(pathStr);
    const input = h('input', {
      class: `sc-input${spec.mono ? ' sc-mono' : ''}`,
      type: spec.type ?? 'text',
      placeholder: spec.placeholder ?? '',
      autocomplete: 'off',
      spellcheck: false,
      'aria-label': spec.label
    });
    if (spec.maxLength) input.maxLength = spec.maxLength;
    const warnEl = h('div', { class: 'sc-pn-warn', hidden: true });
    const warnT = textRef('');
    warnEl.append(warnT.node);
    const showWarn = () => {
      const w = spec.warn?.(input.value) ?? null;
      warnT.set(w ?? '');
      warnEl.hidden = !w;
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const commit = () => {
      clearTimeout(timer);
      const raw = input.value;
      const nv = spec.normalize ? spec.normalize(raw) : raw;
      if (nv === null) {
        sync(true);
        return;
      }
      if (nv !== String(b.get())) {
        b.set(nv);
        onSaved();
        spec.after?.(nv);
      }
      if (document.activeElement !== input) input.value = String(b.get());
      showWarn();
    };
    input.addEventListener('input', () => {
      showWarn();
      clearTimeout(timer);
      timer = setTimeout(commit, 700);
    });
    input.addEventListener('change', commit);
    input.addEventListener('keydown', (e) => {
      if ((e as KeyboardEvent).key === 'Enter') commit();
    });
    const el = h(
      'div',
      { class: 'sc-pn-field', 'data-path': pathStr },
      h('span', { class: 'name' }, spec.label),
      spec.suffix ? h('div', { class: 'sc-pn-inputrow' }, input, spec.suffix) : input,
      warnEl,
      spec.hint ? h('div', { class: 'sc-muted sc-pn-hint' }, spec.hint) : null
    );
    function sync(force = false) {
      const v = String(b.get() ?? '');
      if ((force || document.activeElement !== input) && input.value !== v) input.value = v;
      showWarn();
    }
    const c = reg({ el, sync: () => sync(), input });
    sync();
    return c;
  }

  return {
    slider,
    sliderWith,
    sw,
    seg,
    select,
    text,
    reg,
    syncAll,
    bind,
    dispose: () => unsub()
  };
}
export type Kit = ReturnType<typeof createKit>;

/* ───────────────────────── 即時儀表條 ───────────────────────── */

export interface MeterSpec {
  label?: string;
  min: number;
  max: number;
  /** 綠區（容許範圍） */
  zoneFrom: number;
  zoneTo: number;
  unit?: string;
  decimals?: number;
  /** true = 值需落在綠區內才算好（預設）；用於上色 */
  title?: string;
}
export interface Meter {
  el: HTMLElement;
  setValue(v: number | null): void;
  setZone(from: number, to: number): void;
}

/** 橫向儀表：底軌 + 綠區 + 目前值游標。更新只動 style.left/width 與 Text.data。 */
export function meter(spec: MeterSpec): Meter {
  const dec = spec.decimals ?? 1;
  const zone = h('div', { class: 'zone' });
  const mark = h('div', { class: 'mark', hidden: true });
  const track = h('div', { class: 'track' }, zone, mark);
  const val = liveText('val sc-mono', '—');
  const el = h('div', { class: 'sc-pn-meter', title: spec.title ?? '' }, spec.label ? h('span', { class: 'lab' }, spec.label) : null, track, val.el);
  const span = spec.max - spec.min;
  const pct = (v: number) => clamp(((v - spec.min) / span) * 100, 0, 100);
  let zf = spec.zoneFrom;
  let zt = spec.zoneTo;
  let lastLeft = '';
  let lastIn: boolean | null = null;
  let lastV: number | null = null;
  const setZone = (from: number, to: number) => {
    zf = from;
    zt = to;
    const l = pct(Math.min(from, to));
    const w = pct(Math.max(from, to)) - l;
    zone.style.left = `${l}%`;
    zone.style.width = `${w}%`;
    if (lastV !== null) setValue(lastV);
  };
  function setValue(v: number | null) {
    lastV = v;
    if (v === null || !Number.isFinite(v)) {
      if (!mark.hidden) mark.hidden = true;
      val.set('—');
      return;
    }
    if (mark.hidden) mark.hidden = false;
    const left = `${pct(v).toFixed(1)}%`;
    if (left !== lastLeft) {
      lastLeft = left;
      mark.style.left = left;
    }
    const inZone = v >= Math.min(zf, zt) && v <= Math.max(zf, zt);
    if (inZone !== lastIn) {
      lastIn = inZone;
      mark.classList.toggle('in', inZone);
      mark.classList.toggle('out', !inZone);
    }
    val.set(`${v.toFixed(dec)}${spec.unit ?? ''}`);
  }
  setZone(spec.zoneFrom, spec.zoneTo);
  return { el, setValue, setZone };
}

/* ───────────────────────── Modal（自帶色彩變數，避免 body 層級缺 --a-* ） ───────────────────────── */

function openOverlay(modal: HTMLElement): { close(): void } {
  const overlay = h('div', { class: 'sc-modal-overlay', role: 'dialog', 'aria-modal': 'true' }, modal);
  document.body.append(overlay);
  requestAnimationFrame(() => overlay.classList.add('show'));
  return {
    close() {
      overlay.classList.remove('show');
      setTimeout(() => overlay.remove(), 200);
    }
  };
}

/** 要求輸入指定字樣才能確認（危險操作） */
export function typedConfirm(opts: { title: string; body: Child | Child[]; phrase: string; confirmText: string }): Promise<boolean> {
  return new Promise((resolve) => {
    const input = h('input', { class: 'sc-input', type: 'text', placeholder: `請輸入「${opts.phrase}」`, autocomplete: 'off', 'data-testid': 'typed-confirm-input' });
    const ok = h('button', { class: 'sc-btn sc-btn-danger', type: 'button', disabled: true, 'data-testid': 'typed-confirm-ok' }, opts.confirmText);
    const cancel = h('button', { class: 'sc-btn', type: 'button', 'data-testid': 'typed-confirm-cancel' }, '取消');
    const modal = h(
      'div',
      { class: 'sc-modal sc-pn-modal' },
      h('h3', {}, opts.title),
      h('div', { class: 'sc-modal-body' }, ...(Array.isArray(opts.body) ? opts.body : [opts.body])),
      h('label', { class: 'sc-field', style: 'margin-top:10px' }, h('span', {}, `輸入「${opts.phrase}」以確認`), input),
      h('div', { class: 'sc-modal-actions' }, cancel, ok)
    );
    const ov = openOverlay(modal);
    const done = (v: boolean) => {
      ov.close();
      resolve(v);
    };
    input.addEventListener('input', () => {
      ok.disabled = input.value.trim() !== opts.phrase;
    });
    cancel.addEventListener('click', () => done(false));
    ok.addEventListener('click', () => {
      if (input.value.trim() === opts.phrase) done(true);
    });
    setTimeout(() => input.focus(), 60);
  });
}

/** 一般確認（自帶色彩變數） */
export function confirmBox(opts: { title: string; body?: Child | Child[]; confirmText?: string; cancelText?: string; danger?: boolean }): Promise<boolean> {
  return new Promise((resolve) => {
    const ok = h('button', { class: `sc-btn ${opts.danger ? 'sc-btn-danger' : 'sc-btn-primary'}`, type: 'button', 'data-testid': 'confirm-ok' }, opts.confirmText ?? '確定');
    const cancel = h('button', { class: 'sc-btn', type: 'button', 'data-testid': 'confirm-cancel' }, opts.cancelText ?? '取消');
    const modal = h(
      'div',
      { class: 'sc-modal sc-pn-modal' },
      h('h3', {}, opts.title),
      opts.body ? h('div', { class: 'sc-modal-body' }, ...(Array.isArray(opts.body) ? opts.body : [opts.body])) : null,
      h('div', { class: 'sc-modal-actions' }, cancel, ok)
    );
    const ov = openOverlay(modal);
    const done = (v: boolean) => {
      ov.close();
      resolve(v);
    };
    cancel.addEventListener('click', () => done(false));
    ok.addEventListener('click', () => done(true));
  });
}

/** 設定 PIN：輸入兩次，4–8 位數字 */
export function pinModal(): Promise<string | null> {
  return new Promise((resolve) => {
    const a = h('input', { class: 'sc-input sc-mono', type: 'password', inputMode: 'numeric', maxLength: 8, placeholder: '4–8 位數字', autocomplete: 'off', 'data-testid': 'pin-input-1' });
    const b = h('input', { class: 'sc-input sc-mono', type: 'password', inputMode: 'numeric', maxLength: 8, placeholder: '再輸入一次', autocomplete: 'off', 'data-testid': 'pin-input-2' });
    const err = liveText('sc-pn-warn', '');
    err.el.hidden = true;
    const ok = h('button', { class: 'sc-btn sc-btn-primary', type: 'button', 'data-testid': 'pin-ok' }, '設定 PIN');
    const cancel = h('button', { class: 'sc-btn', type: 'button', 'data-testid': 'pin-cancel' }, '取消');
    const modal = h(
      'div',
      { class: 'sc-modal sc-pn-modal' },
      h('h3', {}, '設定管理 PIN'),
      h('div', { class: 'sc-muted', style: 'margin-bottom:8px' }, '之後長按進入後台時需輸入此 PIN。請避免使用生日或 1234。'),
      h('label', { class: 'sc-field' }, h('span', {}, '新 PIN'), a),
      h('label', { class: 'sc-field' }, h('span', {}, '確認 PIN'), b),
      err.el,
      h('div', { class: 'sc-modal-actions' }, cancel, ok)
    );
    const ov = openOverlay(modal);
    const done = (v: string | null) => {
      ov.close();
      resolve(v);
    };
    const submit = () => {
      const v = a.value.trim();
      let msg = '';
      if (!/^\d{4,8}$/.test(v)) msg = 'PIN 需為 4–8 位數字';
      else if (v !== b.value.trim()) msg = '兩次輸入不一致';
      err.set(msg);
      err.el.hidden = !msg;
      if (!msg) done(v);
    };
    cancel.addEventListener('click', () => done(null));
    ok.addEventListener('click', submit);
    for (const i of [a, b]) i.addEventListener('keydown', (e) => (e as KeyboardEvent).key === 'Enter' && submit());
    setTimeout(() => a.focus(), 60);
  });
}

/* ───────────────────────── 其他小東西 ───────────────────────── */

export function fieldGrid(...children: Child[]): HTMLElement {
  return h('div', { class: 'sc-pn-grid' }, ...children);
}

/** 狀態徽章（in-place 更新用） */
export function statusBadge(kind: 'ok' | 'warn' | 'err' | 'info' | '' = '', text = ''): { el: HTMLElement; set(kind: 'ok' | 'warn' | 'err' | 'info' | '', text: string): void } {
  const t = textRef(text);
  const el = h('span', { class: `sc-badge ${kind}` });
  el.append(t.node);
  let last = kind;
  return {
    el,
    set(k, txt) {
      if (k !== last) {
        el.className = `sc-badge ${k}`;
        last = k;
      }
      t.set(txt);
    }
  };
}

/** 稍微友善的相對時間（秒/分/時/天前） */
export function ago(ts: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - ts) / 1000));
  if (s < 5) return '剛剛';
  if (s < 60) return `${s} 秒前`;
  if (s < 3600) return `${Math.floor(s / 60)} 分鐘前`;
  if (s < 86400) return `${Math.floor(s / 3600)} 小時前`;
  return `${Math.floor(s / 86400)} 天前`;
}

/* ───────────────────────── 「簡易／進階」模式（後台共用） ───────────────────────── */

export type AdminMode = 'simple' | 'advanced';
/** 只存在這個瀏覽器的 localStorage；不寫入 settings、不進設定匯出 */
export const ADMIN_MODE_KEY = 'faceclock.adminMode';

/**
 * 決定目前模式（純函式，可單元測試）：
 *  1. localStorage 有記住 'simple' / 'advanced' → 用它；
 *  2. 沒記住：測試環境（網址帶 mockCam=1 / nogate=1，或測試頁 /dev/…）預設「進階」，讓既有 e2e 選得到全部控制項；
 *  3. 其餘（正式使用）預設「簡易」。
 */
export function resolveAdminMode(stored: string | null | undefined, search: string, pathname: string): AdminMode {
  if (stored === 'simple' || stored === 'advanced') return stored;
  const q = new URLSearchParams(search);
  if (q.get('mockCam') === '1' || q.get('nogate') === '1' || pathname.startsWith('/dev/')) return 'advanced';
  return 'simple';
}

const modeListeners = new Set<(m: AdminMode) => void>();
/** localStorage 存不進去時的記憶體後備（本次頁面內仍可切換） */
let memMode: AdminMode | null = null;

export function getAdminMode(): AdminMode {
  let stored: string | null = null;
  try {
    stored = localStorage.getItem(ADMIN_MODE_KEY);
  } catch {
    /* 私密模式 / 被擋 → 當作沒記住 */
  }
  if (stored !== 'simple' && stored !== 'advanced' && memMode) return memMode;
  let search = '';
  let pathname = '';
  try {
    search = location.search;
    pathname = location.pathname;
  } catch {
    /* 非瀏覽器環境 */
  }
  return resolveAdminMode(stored, search, pathname);
}

export function setAdminMode(m: AdminMode): void {
  memMode = m;
  try {
    localStorage.setItem(ADMIN_MODE_KEY, m);
  } catch {
    /* 存不進去也能切換，只是重新整理後不記得 */
  }
  for (const cb of [...modeListeners]) cb(m);
}

/** 訂閱模式變更；回傳取消訂閱函式 */
export function onAdminMode(cb: (m: AdminMode) => void): () => void {
  modeListeners.add(cb);
  return () => modeListeners.delete(cb);
}

/** 標記「只在進階模式顯示」（純 CSS 隱藏：切換即時、不重建 DOM；元素仍在 DOM 內，所以既有 data-testid 照舊存在） */
export function adv<T extends Element>(el: T): T {
  el.classList.add('sc-adv-only');
  return el;
}
/** 標記「只在簡易模式顯示」 */
export function simpleOnly<T extends Element>(el: T): T {
  el.classList.add('sc-simple-only');
  return el;
}

/** 頂部「簡易｜進階」切換（分段按鈕）。點擊即時生效並記住；外部改動（別處切換）也會同步 */
export function modeSwitch(): { el: HTMLElement; dispose(): void } {
  const mk = (m: AdminMode, label: string, tip: string) =>
    h('button', { type: 'button', role: 'radio', class: 'sc-pn-segbtn', 'aria-checked': 'false', 'data-value': m, 'data-testid': `admin-mode-${m}`, title: tip, on: { click: () => setAdminMode(m) } }, label);
  const btns = [mk('simple', '簡易', '只顯示日常會用到的少數設定'), mk('advanced', '進階', '顯示全部設定與測試工具')];
  const el = h('div', { class: 'sc-pn-seg sc-admin-modesw', role: 'radiogroup', 'aria-label': '後台模式', 'data-testid': 'admin-mode-switch' }, ...btns);
  const paint = (m: AdminMode) => btns.forEach((b) => b.setAttribute('aria-checked', String(b.dataset.value === m)));
  paint(getAdminMode());
  const off = onAdminMode(paint);
  return { el, dispose: off };
}

/**
 * 「群組卡片」：標題＋一句話說明＋內容，群組之間有明確的卡片邊框與間距。
 * 用在把一個大摺疊區切成幾個各自獨立、一眼看得出在管什麼的群組。
 */
export function groupCard(id: string, title: string, desc: string, ...children: Child[]): HTMLElement {
  return h('section', { class: 'sc-pn-group', 'data-group-card': id }, h('h4', { class: 'sc-pn-group-title' }, title), h('p', { class: 'sc-pn-group-desc' }, desc), ...children);
}

/** 摺疊區頂端的一句話說明（這個區塊在管什麼） */
export function foldDesc(text: string): HTMLElement {
  return h('p', { class: 'sc-pn-folddesc' }, text);
}

/** 簡易模式下的提示條：說明目前只顯示常用項目，並提供一鍵切到進階 */
export function simpleModeNote(text: string): HTMLElement {
  return simpleOnly(
    h(
      'div',
      { class: 'sc-pn-banner info sc-pn-modenote', role: 'note', 'data-testid': 'simple-note' },
      h('span', { class: 'msg' }, text),
      h('button', { class: 'sc-btn sc-btn-sm', type: 'button', 'data-testid': 'simple-note-adv', on: { click: () => setAdminMode('advanced') } }, '切到進階')
    )
  );
}
