/**
 * 版面編輯模式：直接在真實畫面上拖曳位置、縮放元件。
 *
 * 運作方式：
 *  - 全螢幕覆蓋層（z-index 8800）疊在 kiosk 上；每個版面元件（kiosk 以 [data-layout-id="<id>"] 標記）
 *    量出 getBoundingClientRect() 後畫一個可拖曳的選取框。隱藏中的元件畫成「幽靈框」，點一下就切成顯示。
 *  - 所有變更即時 settings.set()（rAF 節流）並持久化；「取消」才還原到開啟當下的快照。
 *  - 一次手勢（含拖曳 → 捏合 → 再拖曳）算復原堆疊的一步。
 *  - scope='confirm' 時以 kiosk.showConfirm({ durationMs: 0 }) 顯示常駐的範例確認畫面。
 *
 * 純計算（吸附、夾制、捏合比例、復原堆疊…）在 ./logic.ts。
 */
import type { ConfirmVariant, DeepPartial, KioskUI, LayoutEditorController, LayoutItem, Logger, Settings, SettingsStore, Unsub } from '../../contracts';
import { ORIENT_LABEL, defaultGroup, effectiveKey, orientationFor, resetPatchFor, type LayoutGroupKey, type Orient } from '../kiosk/orient';
import './edit.css';
import {
  clamp,
  clampCenter,
  chooseSideForRects,
  chooseToolbarSide,
  clampScale,
  createHistory,
  distance,
  fmtPct,
  fmtScale,
  guideKey,
  handleScale,
  pinchScale,
  rectAround,
  roundTo,
  snapRect,
  snapThresholds,
  snapshotToPatch,
  snapshotsEqual,
  stepScale,
  takeSnapshot,
  SCALE_MAX,
  SCALE_MIN,
  SCALE_STEP,
  type Guide,
  type History,
  type ItemGeom,
  type LayoutScope,
  type LayoutSnapshot,
  type PxRect
} from './logic';

export interface LayoutEditorDeps {
  settings: SettingsStore;
  kiosk: KioskUI;
  log: Logger;
  onClosed?: (reason: 'done' | 'cancel') => void;
  /** 選填：每次指標操作時呼叫（主程式可接 power.notifyActivity('touch')，避免編輯中被調暗/休眠） */
  onActivity?: () => void;
}

const VARIANTS: Array<[ConfirmVariant, string]> = [
  ['in', '上班'],
  ['out', '下班'],
  ['cooldown', '冷卻'],
  ['unknown', '未登錄']
];
const NAMES = ['王阿明', '王小明明', 'Alexander', 'Samantha 示範', 'Maximilian Alexander'];
const MIN_HIT_PX = 44;
const PREFS_KEY = 'faceclock.layoutEditor.prefs';

/** kiosk 尚未提供 data-layout-id 時的後備選擇器（依 src/ui/kiosk/index.ts 的 class） */
const FALLBACK_SELECTORS: Record<string, string> = {
  time: '.sc-it-time',
  date: '.sc-it-date',
  fpIcon: '.sc-it-icon[data-kind="finger"]',
  faceIcon: '.sc-it-icon[data-kind="face"]',
  confirmTitle: '.sc-it-title',
  confirmName: '.sc-it-name',
  confirmBadge: '.sc-it-badge',
  confirmTime: '.sc-it-ctime',
  confirmDate: '.sc-it-cdate'
};

interface Prefs {
  snap: boolean;
  grid: boolean;
  collapsed: boolean;
}

function loadPrefs(): Prefs {
  const d: Prefs = { snap: true, grid: false, collapsed: false };
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (raw) {
      const p = JSON.parse(raw) as Partial<Prefs>;
      return { snap: p.snap !== false, grid: p.grid === true, collapsed: p.collapsed === true };
    }
  } catch {
    /* 無法存取 localStorage → 用預設 */
  }
  return d;
}
function savePrefs(p: Prefs): void {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(p));
  } catch {
    /* ignore */
  }
}

function h<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', parent?: Node): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (parent) parent.appendChild(e);
  return e;
}

function button(parent: Node, act: string, label: string, opts: { cls?: string; title?: string; glyph?: string } = {}): HTMLButtonElement {
  const b = h('button', `scel-btn ${opts.cls ?? ''}`.trim(), parent);
  b.type = 'button';
  b.dataset.act = act;
  if (opts.title) {
    b.title = opts.title;
    b.setAttribute('aria-label', opts.title);
  }
  if (opts.glyph) h('span', 'scel-g', b).textContent = opts.glyph;
  if (label) h('span', opts.glyph ? 'scel-lbl' : '', b).textContent = label;
  return b;
}

interface View {
  id: string;
  item: LayoutItem;
  el: HTMLElement | null;
  box: HTMLElement;
  tag: HTMLElement;
  /** 實際元件框（視窗像素；幽靈則是暫時取消隱藏後量到的大小） */
  rect: PxRect;
  /** 半寬 / 半高（舞台 %） */
  hw: number;
  hh: number;
  /** 目前真的有畫在 kiosk 上（有版面框） */
  rendered: boolean;
}

type Gesture =
  | { kind: 'drag'; id: string; startPt: { x: number; y: number }; startX: number; startY: number }
  | { kind: 'resize'; id: string; startPt: { x: number; y: number }; startScale: number }
  | { kind: 'pinch'; id: string; startDist: number; startScale: number };

function findEl(id: string): HTMLElement | null {
  const direct = document.querySelector<HTMLElement>(`[data-layout-id="${id}"]`);
  if (direct) return direct;
  const sel = FALLBACK_SELECTORS[id];
  return sel ? document.querySelector<HTMLElement>(sel) : null;
}

export function createLayoutEditor(deps: LayoutEditorDeps): LayoutEditorController {
  const { settings, kiosk, log } = deps;

  let opened = false;
  let scope: LayoutScope = 'idle';
  let selected: string | null = null;
  let prefs = loadPrefs();
  let variant: ConfirmVariant = 'in';
  let nameIdx = 0;
  let sampleAt = 0;
  /** 目前視窗方向（自動對應）：橫向編輯 idle/confirm，直向編輯 idleP/confirmP */
  let orient: Orient = 'landscape';

  let history: History<LayoutSnapshot>;
  let openSnap: LayoutSnapshot;

  /* DOM */
  let root: HTMLElement;
  let gridEl: HTMLElement;
  let boxLayer: HTMLElement;
  let handlesEl: HTMLElement;
  let guideLayer: HTMLElement;
  let bar: HTMLElement;
  const handleEls: Record<string, HTMLElement> = {};
  let crossEl: HTMLElement;
  const ui: {
    scopeBtns: HTMLButtonElement[];
    name: HTMLElement;
    read: HTMLElement;
    range: HTMLInputElement;
    visible: HTMLButtonElement;
    resetItem: HTMLButtonElement;
    undo: HTMLButtonElement;
    redo: HTMLButtonElement;
    snap: HTMLButtonElement;
    grid: HTMLButtonElement;
    resetAll: HTMLButtonElement;
    cancel: HTMLButtonElement;
    orient: HTMLElement;
    sampleRow: HTMLElement;
    variantBtns: HTMLButtonElement[];
    nameSel: HTMLSelectElement;
    prev: HTMLButtonElement;
    next: HTMLButtonElement;
    minus: HTMLButtonElement;
    plus: HTMLButtonElement;
  } = {} as never;

  const views = new Map<string, View>();
  let stage: PxRect = { l: 0, t: 0, w: 1, h: 1 };
  let side: 'top' | 'bottom' = 'bottom';
  /** 使用者按了「⇅」手動指定工具列位置：維持到下次選取元件 */
  let sideLocked = false;

  const pointers = new Map<number, { x: number; y: number }>();
  let g: Gesture | null = null;
  let gDirty = false;
  let raf = 0;
  let pendingMove: { x: number; y: number } | null = null;
  let pendingScale: number | null = null;
  let lastGuideKey = '';
  let commitTimer: ReturnType<typeof setTimeout> | undefined;
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  const disposers: Array<() => void> = [];
  const armTimers = new Set<ReturnType<typeof setTimeout>>();

  /* ═════════════════════ 設定存取 ═════════════════════ */

  /** 目前正在編輯的版面組（Settings 的鍵）：依「畫面 × 視窗方向」決定 */
  const curKey = (): LayoutGroupKey => effectiveKey(settings.get(), scope, orient);
  const curGroup = (): Record<string, LayoutItem> => settings.get()[curKey()] as unknown as Record<string, LayoutItem>;
  const curItem = (id: string): LayoutItem | undefined => curGroup()[id];

  function setGeom(id: string, patch: Partial<ItemGeom>): void {
    settings.set({ [curKey()]: { [id]: patch } } as unknown as DeepPartial<Settings>);
  }

  function flushSettings(): void {
    try {
      (settings as { flush?: () => void }).flush?.();
    } catch {
      /* ignore */
    }
  }

  /* ═════════════════════ 量測 ═════════════════════ */

  function readStage(): PxRect {
    const firstId = Object.keys(settings.get().idle)[0];
    const el = (firstId ? findEl(firstId)?.closest<HTMLElement>('.sc-stage') : null) ?? document.querySelector<HTMLElement>(scope === 'idle' ? '.sc-idle .sc-stage' : '.sc-confirm .sc-stage');
    const r = el?.getBoundingClientRect();
    if (r && r.width > 0 && r.height > 0) return { l: r.left, t: r.top, w: r.width, h: r.height };
    return { l: 0, t: 0, w: window.innerWidth, h: window.innerHeight };
  }

  function createView(id: string): View {
    const box = h('div', 'scel-box', boxLayer);
    box.dataset.id = id;
    const tag = h('div', 'scel-tag', box);
    return { id, item: curItem(id)!, el: null, box, tag, rect: { l: 0, t: 0, w: 0, h: 0 }, hw: 0, hh: 0, rendered: false };
  }

  function measureView(v: View): void {
    const item = curItem(v.id);
    if (item) v.item = item;
    const el = findEl(v.id);
    v.el = el;
    v.rendered = false;
    let r: DOMRect | null = null;
    if (el) {
      if (el.getClientRects().length > 0) {
        r = el.getBoundingClientRect();
        v.rendered = true;
      } else if (el.hidden) {
        // 隱藏中：暫時取消 hidden 量大小（同一個 task 內還原，不會被繪製出來）
        el.hidden = false;
        if (el.getClientRects().length > 0) r = el.getBoundingClientRect();
        el.hidden = true;
      }
    }
    if (r && (r.width > 0 || r.height > 0)) {
      v.rect = { l: r.left, t: r.top, w: r.width, h: r.height };
    } else {
      const w = 72;
      const hgt = 48;
      v.rect = { l: stage.l + (v.item.x / 100) * stage.w - w / 2, t: stage.t + (v.item.y / 100) * stage.h - hgt / 2, w, h: hgt };
    }
    v.hw = (v.rect.w / stage.w) * 50;
    v.hh = (v.rect.h / stage.h) * 50;
  }

  function measureAll(): void {
    if (!opened) return;
    stage = readStage();
    orient = orientationFor(stage.w, stage.h);
    const group = curGroup();
    for (const id of Object.keys(group)) {
      let v = views.get(id);
      if (!v) {
        v = createView(id);
        views.set(id, v);
      }
      measureView(v);
    }
    for (const [id, v] of [...views]) {
      if (!(id in group)) {
        v.box.remove();
        views.delete(id);
      }
    }
    if (selected && !views.has(selected)) selected = null;
    layoutBoxes();
  }

  function isGhost(v: View): boolean {
    return !v.item.visible || !v.rendered;
  }

  /** 把 View 的資料畫到選取框 / 把手 / 格線上（只寫 style，不讀 DOM） */
  function layoutBoxes(): void {
    const order = [...views.values()].sort((a, b) => b.rect.w * b.rect.h - a.rect.w * a.rect.h);
    order.forEach((v, i) => {
      const w = Math.max(v.rect.w, MIN_HIT_PX);
      const hh = Math.max(v.rect.h, MIN_HIT_PX);
      const l = v.rect.l - (w - v.rect.w) / 2;
      const t = v.rect.t - (hh - v.rect.h) / 2;
      const s = v.box.style;
      s.left = `${l}px`;
      s.top = `${t}px`;
      s.width = `${w}px`;
      s.height = `${hh}px`;
      s.zIndex = String(i + 1);
      const ghost = isGhost(v);
      v.box.classList.toggle('is-ghost', ghost);
      v.box.classList.toggle('is-sel', v.id === selected);
      v.box.dataset.visible = v.item.visible ? '1' : '0';
      v.box.dataset.rendered = v.rendered ? '1' : '0';
      v.tag.textContent = v.item.label + (ghost ? (v.item.visible ? '（未顯示）' : '（已隱藏）') : '');
      v.tag.classList.toggle('below', t < 24);
    });

    // 縮放把手：四個角（夾在畫面內，邊緣的元件也抓得到）
    const sel = selected ? views.get(selected) : undefined;
    handlesEl.hidden = !sel;
    if (sel) {
      const w = Math.max(sel.rect.w, MIN_HIT_PX);
      const hh = Math.max(sel.rect.h, MIN_HIT_PX);
      const l = sel.rect.l - (w - sel.rect.w) / 2;
      const t = sel.rect.t - (hh - sel.rect.h) / 2;
      const cl = (v: number, max: number): number => clamp(v, 14, Math.max(14, max - 14));
      const W = window.innerWidth;
      const H = window.innerHeight;
      const corners: Record<string, [number, number]> = { nw: [l, t], ne: [l + w, t], sw: [l, t + hh], se: [l + w, t + hh] };
      for (const k of Object.keys(corners)) {
        const e = handleEls[k]!;
        e.style.left = `${cl(corners[k]![0], W)}px`;
        e.style.top = `${cl(corners[k]![1], H)}px`;
      }
      crossEl.style.left = `${l + w / 2}px`;
      crossEl.style.top = `${t + hh / 2}px`;
    }

    // 參考格線貼合舞台
    gridEl.style.left = `${stage.l}px`;
    gridEl.style.top = `${stage.t}px`;
    gridEl.style.width = `${stage.w}px`;
    gridEl.style.height = `${stage.h}px`;
    gridEl.hidden = !prefs.grid;

    if (!g) placeBar();
  }

  function placeBar(): void {
    if (!sideLocked) {
      const sel = selected ? views.get(selected) : undefined;
      side = sel
        ? chooseToolbarSide(sel.rect, bar.offsetHeight, window.innerHeight, window.innerWidth, side)
        : chooseSideForRects(
            [...views.values()].map((v) => v.rect),
            bar.offsetHeight,
            window.innerHeight,
            window.innerWidth,
            side
          );
    }
    bar.classList.toggle('at-top', side === 'top');
    bar.classList.toggle('at-bottom', side === 'bottom');
  }

  /* ═════════════════════ 工具列內容 ═════════════════════ */

  function refreshBar(): void {
    const v = selected ? views.get(selected) : undefined;
    const it = v?.item;
    ui.name.textContent = it ? it.label : '未選取';
    if (it) {
      ui.read.innerHTML = `X <b>${fmtPct(it.x)}</b> Y <b>${fmtPct(it.y)}</b> ×<b>${fmtScale(it.scale)}</b>`;
      if (document.activeElement !== ui.range || Number(ui.range.value) !== it.scale) ui.range.value = String(it.scale);
    } else {
      ui.read.innerHTML = '<span class="scel-hint">點選元件，拖曳移動</span>';
    }
    const has = !!it;
    ui.range.disabled = !has;
    ui.minus.disabled = !has || (it?.scale ?? 1) <= SCALE_MIN + 1e-9;
    ui.plus.disabled = !has || (it?.scale ?? 1) >= SCALE_MAX - 1e-9;
    ui.visible.disabled = !has;
    ui.visible.setAttribute('aria-pressed', String(!!it?.visible));
    ui.resetItem.disabled = !has;
    ui.prev.disabled = ui.next.disabled = Object.keys(curGroup()).length < 2;
    ui.undo.disabled = !history.canUndo();
    ui.redo.disabled = !history.canRedo();
    ui.snap.setAttribute('aria-pressed', String(prefs.snap));
    ui.grid.setAttribute('aria-pressed', String(prefs.grid));
    ui.scopeBtns.forEach((b) => b.setAttribute('aria-checked', String(b.dataset.scope === scope)));
    const oLabel = `正在編輯：${ORIENT_LABEL[orient]}版面`;
    if (ui.orient.dataset.orient !== orient) {
      ui.orient.dataset.orient = orient;
      ui.orient.textContent = '';
      h('b', '', ui.orient).textContent = oLabel;
      h('span', 'scel-orient-sub', ui.orient).textContent = orient === 'portrait' ? '旋轉手機可編輯橫向' : '旋轉手機可編輯直向';
    }
    ui.sampleRow.hidden = scope !== 'confirm';
    ui.variantBtns.forEach((b) => b.setAttribute('aria-checked', String(b.dataset.variant === variant)));
    ui.nameSel.value = String(nameIdx);
    ui.nameSel.disabled = variant === 'unknown';
    bar.dataset.collapsed = prefs.collapsed ? '1' : '0';
  }

  function arm(btn: HTMLButtonElement, armedLabel: string, action: () => void, shouldArm: () => boolean = () => true): void {
    const label = btn.querySelector('span:last-child') ?? btn;
    const orig = label.textContent ?? '';
    let timer: ReturnType<typeof setTimeout> | undefined;
    const disarm = (): void => {
      if (timer) {
        clearTimeout(timer);
        armTimers.delete(timer);
        timer = undefined;
      }
      btn.classList.remove('is-armed');
      label.textContent = orig;
    };
    btn.addEventListener('click', () => {
      if (!shouldArm() || btn.classList.contains('is-armed')) {
        disarm();
        action();
        return;
      }
      btn.classList.add('is-armed');
      label.textContent = armedLabel;
      timer = setTimeout(disarm, 3000);
      armTimers.add(timer);
    });
  }

  function buildBar(): void {
    bar = h('div', 'scel-bar at-bottom', root);
    bar.dataset.testid = 'scel-bar';

    /* 第 0 列：目前正在編輯哪一組版面（方向自動對應視窗；旋轉 / 縮放視窗即切換） */
    ui.orient = h('div', 'scel-orient', bar);
    ui.orient.dataset.testid = 'scel-orient';
    ui.orient.setAttribute('aria-live', 'polite');

    /* 第 1 列：範圍 / 元件導覽 / 座標 / 上一步下一步 / 工具列位置與收合 */
    const r1 = h('div', 'scel-row', bar);
    const seg = h('div', 'scel-seg scel-opt', r1);
    seg.setAttribute('role', 'radiogroup');
    ui.scopeBtns = (
      [
        ['idle', '常駐畫面'],
        ['confirm', '確認畫面']
      ] as const
    ).map(([sc, label]) => {
      const b = button(seg, `scope-${sc}`, label);
      b.dataset.scope = sc;
      b.setAttribute('role', 'radio');
      b.addEventListener('click', () => setScope(sc));
      return b;
    });
    const nav = h('div', 'scel-nav', r1);
    ui.prev = button(nav, 'prev', '', { title: '上一個元件', glyph: '‹' });
    ui.name = h('span', 'scel-name', nav);
    ui.name.dataset.testid = 'scel-name';
    ui.next = button(nav, 'next', '', { title: '下一個元件', glyph: '›' });
    ui.prev.addEventListener('click', () => cycle(-1));
    ui.next.addEventListener('click', () => cycle(1));
    ui.read = h('span', 'scel-read', r1);
    ui.read.dataset.testid = 'scel-read';
    ui.undo = button(r1, 'undo', '上一步', { title: '上一步（復原）', glyph: '↶' });
    ui.undo.style.marginLeft = 'auto';
    ui.redo = button(r1, 'redo', '下一步', { title: '下一步（重做）', glyph: '↷' });
    ui.undo.addEventListener('click', undo);
    ui.redo.addEventListener('click', redo);
    const flip = button(r1, 'flip', '', { title: '工具列移到上方 / 下方', glyph: '⇅' });
    flip.addEventListener('click', () => {
      side = side === 'top' ? 'bottom' : 'top';
      sideLocked = true;
      placeBar();
    });
    const chev = button(r1, 'collapse', '', { title: '收合 / 展開工具列', glyph: '▾', cls: 'scel-chev' });
    chev.addEventListener('click', () => {
      prefs = { ...prefs, collapsed: !prefs.collapsed };
      savePrefs(prefs);
      refreshBar();
      placeBar();
    });

    /* 第 2 列：確認畫面範例（上班/下班/冷卻/未登錄 + 名字） */
    ui.sampleRow = h('div', 'scel-row scel-opt', bar);
    const vseg = h('div', 'scel-seg', ui.sampleRow);
    vseg.setAttribute('role', 'radiogroup');
    ui.variantBtns = VARIANTS.map(([v, label]) => {
      const b = button(vseg, `variant-${v}`, label);
      b.dataset.variant = v;
      b.setAttribute('role', 'radio');
      b.addEventListener('click', () => {
        variant = v;
        showSample();
        refreshBar();
      });
      return b;
    });
    ui.nameSel = h('select', 'scel-select', ui.sampleRow);
    ui.nameSel.setAttribute('aria-label', '名字範例');
    ui.nameSel.dataset.testid = 'scel-name-sample';
    NAMES.forEach((n, i) => {
      const o = h('option', '', ui.nameSel);
      o.value = String(i);
      o.textContent = n;
    });
    ui.nameSel.addEventListener('change', () => {
      nameIdx = Number(ui.nameSel.value) || 0;
      if (variant === 'unknown') variant = 'in';
      showSample();
      refreshBar();
    });

    /* 第 3 列：縮放 / 顯示 / 還原 / 吸附 / 格線 / 取消 / 完成 */
    const r3 = h('div', 'scel-row', bar);
    const zoom = h('div', 'scel-zoom scel-opt', r3);
    ui.minus = button(zoom, 'scale-minus', '', { title: '縮小', glyph: '−' });
    ui.range = h('input', 'scel-range', zoom);
    ui.range.type = 'range';
    ui.range.min = String(SCALE_MIN);
    ui.range.max = String(SCALE_MAX);
    ui.range.step = String(SCALE_STEP);
    ui.range.setAttribute('aria-label', '元件大小');
    ui.range.dataset.testid = 'scel-range';
    ui.plus = button(zoom, 'scale-plus', '', { title: '放大', glyph: '＋' });
    ui.minus.addEventListener('click', () => nudgeScale(-1));
    ui.plus.addEventListener('click', () => nudgeScale(1));
    ui.range.addEventListener('input', () => {
      if (!selected) return;
      applyScaleNow(Number(ui.range.value));
    });
    ui.range.addEventListener('change', () => commit());
    ui.visible = button(r3, 'visible', '顯示', { cls: 'scel-opt', title: '顯示 / 隱藏此元件' });
    ui.visible.addEventListener('click', () => {
      if (!selected) return;
      const it = curItem(selected);
      if (!it) return;
      setGeom(selected, { visible: !it.visible });
      commit();
    });
    ui.resetItem = button(r3, 'reset-item', '還原此項', { cls: 'scel-opt', title: '還原此項預設' });
    ui.resetItem.addEventListener('click', () => {
      if (!selected) return;
      // 還原的是「目前方向」那一組的預設（橫向 / 直向各自獨立）
      const d = (defaultGroup(curKey()) as unknown as Record<string, ItemGeom | undefined>)[selected];
      if (!d) return;
      setGeom(selected, { x: d.x, y: d.y, scale: d.scale, visible: d.visible });
      commit();
    });
    ui.snap = button(r3, 'snap', '吸附', { cls: 'scel-opt', title: '對齊吸附 開 / 關' });
    ui.snap.addEventListener('click', () => {
      prefs = { ...prefs, snap: !prefs.snap };
      savePrefs(prefs);
      hideGuides();
      refreshBar();
    });
    ui.grid = button(r3, 'grid', '格線', { cls: 'scel-opt', title: '參考格線 開 / 關' });
    ui.grid.addEventListener('click', () => {
      prefs = { ...prefs, grid: !prefs.grid };
      savePrefs(prefs);
      layoutBoxes();
      refreshBar();
    });
    ui.resetAll = button(r3, 'reset-all', '全部還原', { cls: 'scel-opt', title: '還原目前方向的全部預設（常駐 + 確認畫面；另一個方向不受影響）' });
    arm(ui.resetAll, '再按確認', () => {
      settings.set(resetPatchFor(orient) as unknown as DeepPartial<Settings>);
      commit();
    });
    const sp = h('span', 'scel-grow', r3);
    sp.setAttribute('aria-hidden', 'true');
    ui.cancel = button(r3, 'cancel', '取消', { cls: 'scel-opt', title: '取消：還原到開啟編輯時的樣子' });
    arm(
      ui.cancel,
      '放棄？再按',
      () => close('cancel'),
      () => {
        flushCommitNow();
        return !snapshotsEqual(takeSnapshot(settings.get()), openSnap);
      }
    );
    const done = button(r3, 'done', '完成', { cls: 'scel-primary', title: '完成並儲存' });
    done.addEventListener('click', () => close('done'));
  }

  /* ═════════════════════ 選取 / 範圍 ═════════════════════ */

  function select(id: string | null): void {
    if (selected === id) return;
    selected = id;
    sideLocked = false;
    layoutBoxes();
    refreshBar();
  }

  function cycle(dir: 1 | -1): void {
    const ids = Object.keys(curGroup());
    if (!ids.length) return;
    const i = selected ? ids.indexOf(selected) : dir > 0 ? -1 : 0;
    select(ids[(i + dir + ids.length) % ids.length]!);
  }

  function setScope(next: LayoutScope): void {
    if (scope === next && opened) return;
    cancelGesture();
    scope = next;
    selected = null;
    for (const v of views.values()) v.box.remove();
    views.clear();
    if (scope === 'confirm') showSample();
    else if (kiosk.isConfirmVisible()) kiosk.hideConfirm();
    measureAll();
    refreshBar();
  }

  /** 範例確認畫面（durationMs: 0 = 常駐不消失，由 kiosk 實作） */
  function showSample(): void {
    const s = settings.get();
    kiosk.showConfirm({
      variant,
      name: variant === 'unknown' ? '' : NAMES[nameIdx] ?? NAMES[0]!,
      badgeText: s.behavior.badgeText[variant],
      ts: Date.now(),
      durationMs: 0,
      cooldown: variant === 'cooldown' ? { remainingMs: 28000, totalMs: 30000 } : undefined
    });
    sampleAt = Date.now();
    if (opened) measureAll();
  }

  /* ═════════════════════ 歷史 ═════════════════════ */

  function commit(): void {
    gDirty = false;
    history.push(takeSnapshot(settings.get()));
    refreshBar();
  }

  function commitSoon(): void {
    clearTimeout(commitTimer);
    commitTimer = setTimeout(() => {
      commitTimer = undefined;
      commit();
    }, 350);
  }

  function undo(): void {
    cancelGesture();
    flushCommitNow();
    const s = history.undo();
    if (s) settings.set(snapshotToPatch(s));
    refreshBar();
  }

  function redo(): void {
    cancelGesture();
    flushCommitNow();
    const s = history.redo();
    if (s) settings.set(snapshotToPatch(s));
    refreshBar();
  }

  function flushCommitNow(): void {
    if (commitTimer !== undefined) {
      clearTimeout(commitTimer);
      commitTimer = undefined;
      commit();
    }
  }

  /* ═════════════════════ 移動 / 縮放（寫入設定） ═════════════════════ */

  function showGuides(guides: Guide[]): void {
    const need = guides.length;
    const kids = guideLayer.children;
    while (kids.length < need) h('div', 'scel-guide', guideLayer);
    for (let i = 0; i < kids.length; i++) {
      const el = kids[i] as HTMLElement;
      if (i >= need) {
        el.hidden = true;
        continue;
      }
      const gd = guides[i]!;
      el.hidden = false;
      el.className = `scel-guide ${gd.axis === 'x' ? 'v' : 'h'}`;
      if (gd.axis === 'x') {
        el.style.left = `${stage.l + (gd.pos / 100) * stage.w}px`;
        el.style.top = '';
      } else {
        el.style.top = `${stage.t + (gd.pos / 100) * stage.h}px`;
        el.style.left = '';
      }
    }
  }

  function hideGuides(): void {
    lastGuideKey = '';
    showGuides([]);
  }

  function vibrate(): void {
    try {
      navigator.vibrate?.(8);
    } catch {
      /* 不支援就略過 */
    }
  }

  /** 把（未吸附的）中心座標夾制、吸附後寫入設定 */
  function moveTo(id: string, rx: number, ry: number, allowSnap: boolean): void {
    const v = views.get(id);
    if (!v) return;
    let cx = clampCenter(rx, v.hw);
    let cy = clampCenter(ry, v.hh);
    if (allowSnap && prefs.snap) {
      const others = [...views.values()]
        .filter((o) => o.id !== id && o.rendered && o.item.visible)
        .map((o) => rectAround(o.item.x, o.item.y, o.hw, o.hh));
      const thr = snapThresholds(stage.w, stage.h);
      const r = snapRect(rectAround(cx, cy, v.hw, v.hh), others, { thrX: thr.thrX, thrY: thr.thrY });
      cx = clampCenter(cx + r.dx, v.hw);
      cy = clampCenter(cy + r.dy, v.hh);
      showGuides(r.guides);
      const key = guideKey(r.guides);
      if (key && key !== lastGuideKey) vibrate();
      lastGuideKey = key;
    } else if (lastGuideKey) {
      hideGuides();
    }
    setGeom(id, { x: roundTo(cx, 2), y: roundTo(cy, 2) });
    gDirty = true;
  }

  function scaleTo(id: string, ns: number): void {
    const v = views.get(id);
    const it = curItem(id);
    if (!v || !it) return;
    const next = clampScale(ns);
    const ratio = it.scale > 0 ? next / it.scale : 1;
    const x = clampCenter(it.x, v.hw * ratio);
    const y = clampCenter(it.y, v.hh * ratio);
    setGeom(id, { scale: next, x: roundTo(x, 2), y: roundTo(y, 2) });
  }

  function applyScaleNow(ns: number): void {
    if (selected) scaleTo(selected, ns);
  }

  function nudgeScale(dir: 1 | -1): void {
    if (!selected) return;
    const it = curItem(selected);
    if (!it) return;
    scaleTo(selected, stepScale(it.scale, dir));
    commit();
  }

  function scheduleApply(): void {
    if (!raf) raf = requestAnimationFrame(flushPending);
  }

  function flushPending(): void {
    raf = 0;
    if (!g) {
      pendingMove = null;
      pendingScale = null;
      return;
    }
    if (pendingMove) {
      const p = pendingMove;
      pendingMove = null;
      moveTo(g.id, p.x, p.y, true);
    }
    if (pendingScale !== null) {
      const s = pendingScale;
      pendingScale = null;
      scaleTo(g.id, s);
      gDirty = true;
    }
  }

  /* ═════════════════════ 手勢 ═════════════════════ */

  function startDrag(id: string, pt: { x: number; y: number }): void {
    const it = curItem(id);
    if (!it) return;
    root.classList.add('is-active');
    g = { kind: 'drag', id, startPt: { x: pt.x, y: pt.y }, startX: it.x, startY: it.y };
  }

  function beginPinch(): void {
    if (!selected) return;
    const pts = [...pointers.values()];
    if (pts.length < 2) return;
    const it = curItem(selected);
    if (!it) return;
    flushPending();
    root.classList.add('is-active');
    g = { kind: 'pinch', id: selected, startDist: Math.max(8, distance(pts[0]!, pts[1]!)), startScale: it.scale };
  }

  function cancelGesture(): void {
    if (raf) {
      cancelAnimationFrame(raf);
      raf = 0;
    }
    pendingMove = pendingScale = null;
    pointers.clear();
    g = null;
    root.classList.remove('is-active');
    if (gDirty) {
      gDirty = false;
      commit();
    }
    hideGuides();
  }

  function endGesture(): void {
    if (raf) {
      cancelAnimationFrame(raf);
      raf = 0;
    }
    flushPending();
    g = null;
    root.classList.remove('is-active');
    hideGuides();
    if (gDirty) {
      gDirty = false;
      commit();
    }
    // 版面由設定訂閱端重新量測（kiosk 已套用新設定後）；沒有變更時也要重排工具列
    layoutBoxes();
    refreshBar();
  }

  function onPointerDown(e: PointerEvent): void {
    e.stopPropagation();
    deps.onActivity?.();
    const t = e.target as HTMLElement | null;
    if (!t || t.closest('.scel-bar')) return;
    e.preventDefault();
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    try {
      root.setPointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    if (pointers.size >= 2) {
      beginPinch();
      return;
    }
    const handle = t.closest<HTMLElement>('[data-handle]');
    const box = t.closest<HTMLElement>('.scel-box');
    if (handle && selected) {
      const it = curItem(selected);
      if (it) {
        root.classList.add('is-active');
        g = { kind: 'resize', id: selected, startPt: { x: e.clientX, y: e.clientY }, startScale: it.scale };
      }
      return;
    }
    if (box?.dataset.id) {
      const id = box.dataset.id;
      select(id);
      const it = curItem(id);
      if (it && !it.visible) {
        // 點幽靈框 → 切成顯示
        setGeom(id, { visible: true });
        gDirty = true;
      }
      startDrag(id, { x: e.clientX, y: e.clientY });
      return;
    }
    select(null);
    g = null;
  }

  function onPointerMove(e: PointerEvent): void {
    e.stopPropagation();
    const p = pointers.get(e.pointerId);
    if (!p) return;
    p.x = e.clientX;
    p.y = e.clientY;
    if (!g) return;
    if (g.kind === 'pinch') {
      const pts = [...pointers.values()];
      if (pts.length >= 2) {
        pendingScale = pinchScale(g.startScale, g.startDist, distance(pts[0]!, pts[1]!));
        scheduleApply();
      }
    } else if (g.kind === 'drag') {
      pendingMove = { x: g.startX + ((p.x - g.startPt.x) / stage.w) * 100, y: g.startY + ((p.y - g.startPt.y) / stage.h) * 100 };
      scheduleApply();
    } else {
      const v = views.get(g.id);
      if (!v) return;
      const center = { x: v.rect.l + v.rect.w / 2, y: v.rect.t + v.rect.h / 2 };
      pendingScale = handleScale(g.startScale, center, g.startPt, p);
      scheduleApply();
    }
  }

  function onPointerUp(e: PointerEvent): void {
    e.stopPropagation();
    if (!pointers.delete(e.pointerId)) return;
    if (!g) return;
    if (g.kind === 'pinch' && pointers.size === 1) {
      // 抬起一指：剩下的那指接續為拖曳（同一手勢，仍算同一步）
      flushPending();
      const rest = [...pointers.values()][0]!;
      startDrag(g.id, rest);
      return;
    }
    if (pointers.size === 0) endGesture();
  }

  function onWheel(e: WheelEvent): void {
    e.preventDefault();
    e.stopPropagation();
    if (!selected || (e.target as HTMLElement).closest('.scel-bar')) return;
    const it = curItem(selected);
    if (!it) return;
    scaleTo(selected, stepScale(it.scale, e.deltaY < 0 ? 1 : -1));
    commitSoon();
  }

  function onKey(e: KeyboardEvent): void {
    if (!opened) return;
    const tag = (e.target as HTMLElement | null)?.tagName;
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
    const k = e.key;
    if ((e.ctrlKey || e.metaKey) && (k === 'z' || k === 'Z')) {
      e.preventDefault();
      if (e.shiftKey) redo();
      else undo();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && (k === 'y' || k === 'Y')) {
      e.preventDefault();
      redo();
      return;
    }
    if (!selected) return;
    const it = curItem(selected);
    if (!it) return;
    const step = e.shiftKey ? 1 : 0.1;
    if (k === 'ArrowLeft' || k === 'ArrowRight' || k === 'ArrowUp' || k === 'ArrowDown') {
      e.preventDefault();
      const dx = k === 'ArrowLeft' ? -step : k === 'ArrowRight' ? step : 0;
      const dy = k === 'ArrowUp' ? -step : k === 'ArrowDown' ? step : 0;
      moveTo(selected, it.x + dx, it.y + dy, false);
      commitSoon();
    } else if (k === '+' || k === '=') {
      e.preventDefault();
      scaleTo(selected, stepScale(it.scale, 1));
      commitSoon();
    } else if (k === '-' || k === '_') {
      e.preventDefault();
      scaleTo(selected, stepScale(it.scale, -1));
      commitSoon();
    }
  }

  /* ═════════════════════ 開啟 / 關閉 ═════════════════════ */

  function onSettings(): void {
    if (!opened) return;
    if (g) {
      // 手勢中只重新量測正在動的那一個（其他元件大小不變，省 layout）
      const v = views.get(g.id);
      if (v) {
        stage = readStage();
        measureView(v);
        layoutBoxes();
      }
    } else {
      measureAll();
    }
    refreshBar();
  }

  function onResize(): void {
    measureAll();
    refreshBar();
    // 旋轉 / 縮放後 kiosk 可能晚一拍才換好版面 → 下一幀再量一次
    requestAnimationFrame(() => {
      if (!opened) return;
      measureAll();
      refreshBar();
    });
  }

  function poll(): void {
    if (!opened) return;
    if (scope === 'confirm') {
      if (!kiosk.isConfirmVisible() || (variant === 'cooldown' && Date.now() - sampleAt > 20000)) showSample();
    } else if (kiosk.isConfirmVisible()) {
      kiosk.hideConfirm();
    }
  }

  function open(sc: LayoutScope = 'idle'): void {
    if (opened) {
      setScope(sc);
      return;
    }
    opened = true;
    scope = sc;
    selected = null;
    prefs = loadPrefs();
    variant = 'in';
    nameIdx = 0;
    openSnap = takeSnapshot(settings.get());
    history = createHistory(openSnap);

    root = h('div', 'scel-root');
    root.dataset.testid = 'layout-editor';
    root.dataset.scope = scope;
    gridEl = h('div', 'scel-grid', root);
    h('i', 'v', gridEl);
    h('i', 'h', gridEl);
    h('i', 'm', gridEl);
    boxLayer = h('div', '', root);
    guideLayer = h('div', '', root);
    handlesEl = h('div', 'scel-handles', root);
    for (const k of ['nw', 'ne', 'sw', 'se']) {
      const e = h('div', 'scel-h', handlesEl);
      e.dataset.handle = k;
      handleEls[k] = e;
    }
    crossEl = h('div', 'scel-cross', handlesEl);
    buildBar();
    document.body.appendChild(root);

    root.addEventListener('pointerdown', onPointerDown);
    root.addEventListener('pointermove', onPointerMove);
    root.addEventListener('pointerup', onPointerUp);
    root.addEventListener('pointercancel', onPointerUp);
    root.addEventListener('wheel', onWheel, { passive: false });
    const swallow = (e: Event): void => {
      e.stopPropagation();
      if (e.type === 'contextmenu') e.preventDefault();
    };
    for (const t of ['click', 'dblclick', 'contextmenu', 'touchstart', 'touchmove', 'touchend', 'mousedown', 'mouseup', 'mousemove']) root.addEventListener(t, swallow);
    document.addEventListener('keydown', onKey);
    window.addEventListener('resize', onResize);
    window.addEventListener('orientationchange', onResize);
    const unsub: Unsub = settings.subscribe(onSettings);
    disposers.push(
      unsub,
      () => document.removeEventListener('keydown', onKey),
      () => window.removeEventListener('resize', onResize),
      () => window.removeEventListener('orientationchange', onResize)
    );
    pollTimer = setInterval(poll, 400);

    if (scope === 'confirm') showSample();
    else if (kiosk.isConfirmVisible()) kiosk.hideConfirm();
    measureAll();
    refreshBar();
    // 字型 / 版面穩定後再量一次
    requestAnimationFrame(() => requestAnimationFrame(() => opened && (measureAll(), refreshBar())));
    log.info('layout-edit', 'opened', { scope });
  }

  function close(reason: 'done' | 'cancel' = 'done'): void {
    if (!opened) return;
    if (raf) {
      cancelAnimationFrame(raf);
      raf = 0;
    }
    if (g) endGesture();
    flushCommitNow();
    if (reason === 'cancel') settings.set(snapshotToPatch(openSnap));
    const changed = !snapshotsEqual(takeSnapshot(settings.get()), openSnap);
    flushSettings();
    opened = false;
    clearTimeout(commitTimer);
    clearInterval(pollTimer);
    pollTimer = undefined;
    for (const t of armTimers) clearTimeout(t);
    armTimers.clear();
    for (const d of disposers.splice(0)) d();
    pointers.clear();
    views.clear();
    root.remove();
    if (kiosk.isConfirmVisible()) kiosk.hideConfirm();
    log.info('layout-edit', 'closed', { reason, changed });
    try {
      deps.onClosed?.(reason);
    } catch (err) {
      log.error('layout-edit', 'onClosed 回呼錯誤', String(err));
    }
  }

  return {
    open,
    close: () => close('done'),
    isOpen: () => opened
  };
}
