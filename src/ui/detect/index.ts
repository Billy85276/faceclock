/**
 * 檢測模式：全螢幕顯示「鏡頭畫面 ＋ 3D 臉部掃描 ＋ 辨識狀態階梯」，讓現場人員看到辨識到底進行到哪一步。
 *
 * 用法（主程式）：
 *   const detect = createDetectMode({ settings, recognition, db, bus, log });
 *   detect.open({ punchEnabled: true });   // 照常打卡（預設）；false = 僅檢測不打卡
 *   bus.on('detect:closed', () => admin.open('detect'));   // 關閉後接回後台（主程式自行決定）
 *
 * 開啟時：setMeshCapture(true)、依 opts.punchEnabled 呼叫 setPunchEnabled；關閉時一定還原
 * （punch 還原成「開啟前」的值，由 recognition.getPunchEnabled() 取得）。
 * 繪圖只在有新網格 / 新 telemetry 時才排一次 rAF（不空轉）。
 */
import type { DetectController, EventBus, Logger, MatchResultInfo, RecognitionRunState, RecognitionService, RecognitionTelemetry, Repository, SettingsStore, FaceMeshSnapshot, PowerMode, Unsub } from '../../contracts';
import { pickDisplayName } from '../../core/display-name';
import { DEFAULT_GATE_EYE_ASYMMETRY_MAX } from '../../recognition/eye-check';
import { DEFAULT_EYE_MIN_CONTRAST } from '../../recognition/eye-visibility';
import { LockedAbsenceTracker, STAGE_META, STEPPER_STAGES, deriveDetectStage, type DetectLimits, type DetectResultInfo, type DetectStageInfo } from '../../recognition/detect-stage';
import { uniqueEdges } from '../../recognition/mesh-snapshot';
import { h } from '../admin/ui-kit';
import './detect.css';
import { drawFaceModel, drawModelEmpty } from './draw-model';
import { TONE_RGB, computeView, drawOverlay, makeView, type RGB } from './draw-overlay';
import { computeHeadFrame, makeHeadFrame } from './geometry';
import { createGateChecks, createGateLamps, type GateChecksView, type GateLampsView } from './gate-checks';

export interface DetectDeps {
  settings: SettingsStore;
  recognition: RecognitionService;
  db: Repository;
  bus: EventBus;
  log: Logger;
}

export interface DetectStats {
  open: boolean;
  /** 繪圖次數（網格疊圖 + 3D 面板；每次 rAF 一回） */
  draws: number;
  lastDrawMs: number;
  avgDrawMs: number;
  maxDrawMs: number;
  /** 相機疊圖 / 3D 面板各自的平均耗時（EMA） */
  avgOverlayMs: number;
  avgModelMs: number;
  stage: string;
}

export type DetectModeHandle = DetectController & {
  stats(): DetectStats;
  resetStats(): void;
  /** 測試 / 視覺檢查用：OK / 未登錄回饋的顯示時間（預設 1500ms） */
  setResultHoldMs(ms: number): void;
};

interface Prefs {
  panel3d: boolean;
  mesh: boolean;
  data: boolean;
}
const PREF_KEY = 'faceclock.detect.prefs';
const DEFAULT_PREFS: Prefs = { panel3d: true, mesh: true, data: true };
const LONG_PRESS_MS = 1200;
const DEFAULT_RESULT_MS = 1500;

function loadPrefs(): Prefs {
  try {
    const raw = localStorage.getItem(PREF_KEY);
    if (raw) return { ...DEFAULT_PREFS, ...(JSON.parse(raw) as Partial<Prefs>) };
  } catch {
    /* ignore */
  }
  return { ...DEFAULT_PREFS };
}
function savePrefs(p: Prefs) {
  try {
    localStorage.setItem(PREF_KEY, JSON.stringify(p));
  } catch {
    /* ignore */
  }
}

const SVG_NS = 'http://www.w3.org/2000/svg';
function svg<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number> = {}, ...kids: SVGElement[]): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  for (const c of kids) el.append(c);
  return el;
}

/* ───────────── 數據條 ───────────── */
interface Meter {
  el: HTMLElement;
  setZone(from: number, to: number): void;
  set(v: number | null, ok?: boolean): void;
}
function createMeter(label: string, min: number, max: number, fmt: (v: number) => string, title: string): Meter {
  const zone = h('i', { class: 'z' });
  const mark = h('i', { class: 'k' });
  const val = document.createTextNode('—');
  const el = h('div', { class: 'sc-dt-m', title }, h('span', { class: 'l' }, label), h('div', { class: 'trk' }, zone, mark), h('span', { class: 'v' }, val));
  const pct = (v: number) => Math.max(0, Math.min(100, ((v - min) / (max - min)) * 100));
  let lastText = '—';
  let lastCls = '';
  let lastLeft = '';
  return {
    el,
    setZone(from, to) {
      const a = pct(from);
      const b = pct(to);
      zone.style.left = `${a}%`;
      zone.style.width = `${Math.max(0, b - a)}%`;
    },
    set(v, ok) {
      const has = v !== null && Number.isFinite(v);
      const text = has ? fmt(v as number) : '—';
      if (text !== lastText) {
        lastText = text;
        val.data = text;
      }
      const cls = `sc-dt-m${has ? ' has' : ''}${has && ok === true ? ' ok' : has && ok === false ? ' bad' : ''}`;
      if (cls !== lastCls) {
        lastCls = cls;
        el.className = cls;
      }
      if (has) {
        const left = `${pct(v as number).toFixed(1)}%`;
        if (left !== lastLeft) {
          lastLeft = left;
          mark.style.left = left;
        }
      }
    }
  };
}

const f1 = (v: number) => `${v < 0 ? '−' : ''}${Math.abs(v).toFixed(1)}°`;
const f2 = (v: number) => v.toFixed(2);
const f0pct = (v: number) => `${v.toFixed(0)}%`;
const f0 = (v: number) => v.toFixed(0);

/** 三角網格邊（不重複）。同一份三角網格只算一次。 */
const edgeCache = new WeakMap<object, Uint16Array>();
function edgesOf(tri: ArrayLike<number> | null): Uint16Array | null {
  if (!tri) return null;
  const key = tri as object;
  let e = edgeCache.get(key);
  if (!e) {
    e = uniqueEdges(tri);
    edgeCache.set(key, e);
  }
  return e;
}

export function createDetectMode(deps: DetectDeps): DetectModeHandle {
  const { settings, recognition, db, bus, log } = deps;
  let session: Session | null = null;
  const stat = { draws: 0, last: 0, avg: 0, max: 0, ovl: 0, mdl: 0 };
  let resultMs = DEFAULT_RESULT_MS;

  class Session {
    readonly destroyFns: Array<() => void> = [];
    private destroyed = false;
    private readonly prefs = loadPrefs();
    private readonly punchBefore: boolean;
    punchEnabled: boolean;

    /* DOM */
    private readonly root: HTMLElement;
    private readonly stage: HTMLElement;
    private readonly ov: HTMLCanvasElement;
    private readonly ovCtx: CanvasRenderingContext2D | null;
    private readonly m3dCanvas: HTMLCanvasElement;
    private readonly m3dCtx: CanvasRenderingContext2D | null;
    private readonly noCam: HTMLElement;
    private readonly scanBox: HTMLElement;
    private readonly tag: HTMLElement;
    private readonly bTitle: Text;
    private readonly bHint: Text;
    private readonly ringBox: HTMLElement;
    private readonly ringArc: SVGCircleElement;
    private readonly ringTx: Text;
    private readonly steps: Array<{ stage: string; li: HTMLElement; n: Text; title: Text; hint: Text; hsWrap: HTMLElement; hsBar: HTMLElement; hsTx: Text }> = [];
    private readonly glow: HTMLElement;
    private readonly res: HTMLElement;
    private readonly resName: Text;
    private readonly resSub: Text;
    private readonly resScore: Text;
    private readonly chips: Record<'only' | 'm3d' | 'mesh' | 'data', HTMLButtonElement>;
    private readonly devEls: { yaw: HTMLElement; pitch: HTMLElement; roll: HTMLElement };
    private readonly devTxt: { yaw: Text; pitch: Text; roll: Text };
    private readonly meters: Record<'yaw' | 'pitch' | 'roll' | 'earL' | 'earR' | 'gaze' | 'size' | 'contrast' | 'score', Meter>;
    private readonly gc: GateChecksView;
    private readonly gl: GateLampsView;
    private readonly absence = new LockedAbsenceTracker();
    private readonly statTxt: { fps: Text; inf: Text; backend: Text; faces: Text; draw: Text; cand: Text };

    /* 狀態 */
    private tel: RecognitionTelemetry | null = null;
    private runState: RecognitionRunState = 'running';
    private runMsg: string | undefined;
    private power: PowerMode = 'active';
    private lastResult: DetectResultInfo | null = null;
    private info: DetectStageInfo;
    private lastStage = '';
    get stageName(): string {
      return this.info.stage;
    }
    private lastTone = '';
    private raf = 0;
    private resultTimer: ReturnType<typeof setTimeout> | null = null;
    private expiryTimer: ReturnType<typeof setTimeout> | null = null;
    private houseTimer: ReturnType<typeof setInterval> | null = null;
    private pressTimer: ReturnType<typeof setTimeout> | null = null;
    private pvEl: HTMLVideoElement | HTMLCanvasElement | null = null;
    private pvParent: Node | null = null;
    private pvNext: Node | null = null;
    private pvStyle: string | null = null;
    private cw = 0;
    private ch = 0;
    private dpr = 1;
    private mw = 0;
    private mh = 0;
    private readonly view = makeView();
    private readonly hf = makeHeadFrame();
    private lastFit = '';
    private readonly nameCache = new Map<string, string>();
    private candPending = '';
    private lastCand = '';
    private lastScoreKey = '';
    private ro: ResizeObserver | null = null;
    private edges: Uint16Array | null = null;

    constructor(opts: { punchEnabled?: boolean }) {
      this.punchBefore = recognition.getPunchEnabled ? recognition.getPunchEnabled() : true;
      this.punchEnabled = opts.punchEnabled ?? true;
      this.info = deriveDetectStage({ telemetry: null, runState: recognition.runState, gazeHoldMs: settings.get().recognition.gazeHoldMs, limits: this.limits() });
      this.runState = recognition.runState;
      this.runMsg = recognition.errorMessage;

      /* ───── DOM ───── */
      this.ov = h('canvas', { class: 'sc-dt-ov', 'data-testid': 'detect-overlay' });
      this.ovCtx = this.ov.getContext('2d');
      this.noCam = h('div', { class: 'sc-dt-nocam' }, '尚無相機畫面（辨識尚未啟動，或相機被占用／未授權）');
      this.scanBox = h('div', { class: 'sc-dt-scanbox', 'data-testid': 'detect-scan' }, h('div', { class: 'sc-dt-scanline' }));
      this.tag = h('div', { class: 'sc-dt-tag', 'data-testid': 'detect-only-tag' }, '僅檢測（不打卡）');
      const closeBtn = h('button', { class: 'sc-dt-close', type: 'button', 'data-testid': 'detect-close', 'aria-label': '關閉檢測模式', on: { click: () => closeSession() } }, '✕ 關閉');

      // 保持環
      this.ringArc = svg('circle', { class: 'arc', cx: 31, cy: 31, r: 25 });
      this.ringArc.style.strokeDasharray = String(RING_C);
      this.ringArc.style.strokeDashoffset = String(RING_C);
      const ringSvg = svg('svg', { class: 'sc-dt-ring', viewBox: '0 0 62 62' }, svg('circle', { class: 'trk', cx: 31, cy: 31, r: 25 }), this.ringArc);
      this.ringTx = document.createTextNode('尚未計時');
      const ringT = h('div', { class: 'sc-dt-ringt' }, this.ringTx);
      this.ringBox = h('div', { class: 'sc-dt-ringbox', 'data-testid': 'detect-ring' }, ringSvg, ringT);

      this.bTitle = document.createTextNode('');
      this.bHint = document.createTextNode('');
      this.gl = createGateLamps('detect-lamps');
      this.gl.el.classList.add('sc-dt-lamps');
      const banner = h('div', { class: 'sc-dt-banner' }, h('div', { class: 'sc-dt-btitle', 'data-testid': 'detect-title' }, h('i', { class: 'sc-dt-dot' }), h('span', {}, this.bTitle)), h('div', { class: 'sc-dt-bhint', 'data-testid': 'detect-hint' }, this.bHint), this.gl.el);

      this.stage = h('div', { class: 'sc-dt-stage', 'data-testid': 'detect-stage' }, this.noCam, h('div', { class: 'sc-dt-shade' }), this.ov, this.scanBox, this.ringBox, banner, this.tag, closeBtn);

      // 控制晶片
      const mkChip = (text: string, key: string, cls = '') => h('button', { class: `sc-dt-chip ${cls}`.trim(), type: 'button', 'aria-pressed': 'false', 'data-testid': `detect-chip-${key}` }, text);
      this.chips = { only: mkChip('僅檢測·不打卡', 'only', 'only'), m3d: mkChip('3D 面板', 'm3d'), mesh: mkChip('網格', 'mesh'), data: mkChip('數據', 'data') };
      const ctl = h('div', { class: 'sc-dt-ctl' }, this.chips.only, this.chips.m3d, this.chips.mesh, this.chips.data);

      // 狀態階梯
      const stepsEl = h('ol', { class: 'sc-dt-steps', 'data-testid': 'detect-steps' });
      STEPPER_STAGES.forEach((st, i) => {
        const meta = STAGE_META[st];
        const title = document.createTextNode(meta.title);
        const hint = document.createTextNode(meta.hint);
        const hsBar = h('i');
        const hsTx = document.createTextNode('尚未開始計時');
        const hsWrap = h('div', { class: 'sc-dt-hs', 'data-testid': 'detect-hold' }, h('div', { class: 'bar' }, hsBar), h('div', { class: 'tx' }, hsTx));
        const nTxt = document.createTextNode(String(i + 1));
        const li = h('li', { class: 'sc-dt-step', 'data-stage': st, 'data-testid': `step-${st}` }, h('span', { class: 'n' }, nTxt), h('div', {}, h('div', { class: 't' }, title), h('div', { class: 'h' }, hint), st === 'holding' ? hsWrap : null));
        stepsEl.append(li);
        this.steps.push({ stage: st, li, n: nTxt, title, hint, hsWrap, hsBar, hsTx });
      });

      // 3D 面板
      this.m3dCanvas = h('canvas', { 'data-testid': 'detect-m3d-canvas' });
      this.m3dCtx = this.m3dCanvas.getContext('2d');
      const devEl = (cls: string) => h('span', { class: cls });
      this.devTxt = { yaw: document.createTextNode('—'), pitch: document.createTextNode('—'), roll: document.createTextNode('—') };
      this.devEls = { yaw: devEl(''), pitch: devEl(''), roll: devEl('') };
      this.devEls.yaw.append('左右 ', this.devTxt.yaw);
      this.devEls.pitch.append('上下 ', this.devTxt.pitch);
      this.devEls.roll.append('歪頭 ', this.devTxt.roll);
      const m3d = h(
        'section',
        { class: 'sc-dt-card sc-dt-m3d', 'data-testid': 'detect-m3d' },
        h('div', { class: 'sc-dt-ct' }, '3D 臉部模型', h('small', {}, '虛線＝目標正臉')),
        h('div', { class: 'cv' }, this.m3dCanvas),
        h('div', { class: 'sc-dt-dev', 'data-testid': 'detect-dev' }, this.devEls.yaw, this.devEls.pitch, this.devEls.roll)
      );

      // 數據條
      const r0 = settings.get().recognition;
      this.meters = {
        yaw: createMeter('左右', -45, 45, f1, 'Yaw：左右轉頭（綠區＝容許範圍）'),
        pitch: createMeter('上下', -45, 45, f1, 'Pitch：上下點頭（綠區＝容許範圍）'),
        roll: createMeter('歪頭', -45, 45, f1, 'Roll：歪頭（綠區＝容許範圍）'),
        earL: createMeter('左眼', 0, 0.5, f2, '左眼睜眼比 EAR（綠區＝算睜眼）'),
        earR: createMeter('右眼', 0, 0.5, f2, '右眼睜眼比 EAR（綠區＝算睜眼）'),
        gaze: createMeter('視線', 0, 1, f2, '視線偏移（0＝正視鏡頭；綠區＝容許）'),
        size: createMeter('臉大小', 0, 100, f0pct, '臉框高度占畫面%（綠區＝夠近）'),
        contrast: createMeter('眼對比', 0, 60, f0, '眼睛區域對比（綠區＝看得到眼睛）'),
        score: createMeter('分數', 0, 1, f2, '最近一次比對的相似度（綠區＝達門檻）')
      };
      const mg = h('div', { class: 'sc-dt-mgrid', 'data-testid': 'detect-meters' }, ...Object.values(this.meters).map((m) => m.el));
      const data = h('section', { class: 'sc-dt-card sc-dt-data', 'data-testid': 'detect-data' }, h('div', { class: 'sc-dt-ct' }, '即時數據', h('small', {}, '綠區＝通過門檻')), mg);

      // 統計列
      this.statTxt = { fps: document.createTextNode('—'), inf: document.createTextNode('—'), backend: document.createTextNode('—'), faces: document.createTextNode('0'), draw: document.createTextNode('—'), cand: document.createTextNode('—') };
      const sp = (k: string, t: Text) => h('span', {}, `${k} `, h('b', {}, t));
      const stats = h('div', { class: 'sc-dt-stats', 'data-testid': 'detect-stats' }, sp('FPS', this.statTxt.fps), sp('推論', this.statTxt.inf), sp('後端', this.statTxt.backend), sp('臉數', this.statTxt.faces), sp('繪圖', this.statTxt.draw), sp('最近比對', this.statTxt.cand));

      this.gc = createGateChecks();
      this.gc.el.classList.add('sc-dt-chk');
      const panel = h('div', { class: 'sc-dt-panel', 'data-testid': 'detect-panel' }, ctl, this.gc.el, stepsEl, m3d, data, stats);
      for (const [el, area] of [
        [ctl, 'ctl'],
        [stepsEl, 'steps'],
        [m3d, 'm3d'],
        [data, 'data'],
        [stats, 'stats']
      ] as Array<[HTMLElement, string]>) {
        el.style.gridArea = area;
      }

      this.glow = h('div', { class: 'sc-dt-glow', 'data-testid': 'detect-glow' });
      const checkSvg = svg(
        'svg',
        { viewBox: '0 0 64 64' },
        svg('circle', { cx: 32, cy: 32, r: 28 }),
        svg('path', { class: 'okp', d: 'M18 33 L28 43 L46 22' }),
        svg('path', { class: 'unp', d: 'M23 23 L41 41 M41 23 L23 41' })
      );
      this.resName = document.createTextNode('');
      this.resSub = document.createTextNode('');
      this.resScore = document.createTextNode('');
      this.res = h('div', { class: 'sc-dt-res', 'data-testid': 'detect-result', role: 'status' }, checkSvg, h('div', { class: 'nm' }, this.resName), h('div', { class: 'sub' }, this.resSub), h('div', { class: 'sc' }, this.resScore));

      this.root = h('div', { class: 'sc-dt', role: 'dialog', 'aria-label': '檢測模式', 'data-testid': 'detect-root', 'data-stage': '', 'data-tone': 'idle' }, this.stage, panel, this.glow, this.res);

      /* ───── 掛載、啟動 ───── */
      recognition.setMeshCapture?.(true);
      recognition.setPunchEnabled(this.punchEnabled);
      document.body.append(this.root);
      this.applyPrefs();
      this.applyZones();
      this.bindEvents();
      this.attachPreview();
      this.measure();
      this.recompute(true);
      this.schedule();
      log.info('detect', `檢測模式開啟（${this.punchEnabled ? '照常打卡' : '僅檢測不打卡'}）`);
    }

    /* ───────────── 事件綁定 ───────────── */
    private bindEvents() {
      const on = (u: Unsub | undefined) => {
        if (u) this.destroyFns.push(u);
      };
      on(recognition.onTelemetry((t) => this.onTelemetry(t)));
      on(recognition.onRunState((s, m) => {
        this.runState = s;
        this.runMsg = m;
        this.recompute();
      }));
      on(recognition.onMesh?.(() => this.schedule()));
      if (recognition.onMatchResult) on(recognition.onMatchResult((r) => this.onMatch(r)));
      else
        on(recognition.onEvent((ev) =>
          this.onMatch({ ts: ev.ts, employeeId: ev.employeeId, score: ev.score, bestCandidateId: ev.bestCandidateId, emitted: true })
        ));
      on(bus.on('power:mode', (m) => {
        this.power = m;
        this.recompute();
      }));
      on(bus.on('punch:outcome', ({ outcome }) => this.onOutcome(outcome)));
      on(settings.subscribe(() => {
        this.applyZones();
        this.applyMirror();
        this.recompute();
        this.schedule();
      }));

      // 控制晶片
      const toggle = (btn: HTMLButtonElement, fn: (pressed: boolean) => void) => {
        const handler = () => {
          const next = btn.getAttribute('aria-pressed') !== 'true';
          btn.setAttribute('aria-pressed', String(next));
          fn(next);
        };
        btn.addEventListener('click', handler);
        this.destroyFns.push(() => btn.removeEventListener('click', handler));
      };
      toggle(this.chips.only, (v) => this.setPunch(!v));
      toggle(this.chips.m3d, (v) => {
        this.prefs.panel3d = v;
        this.afterPrefs();
      });
      toggle(this.chips.mesh, (v) => {
        this.prefs.mesh = v;
        this.afterPrefs();
      });
      toggle(this.chips.data, (v) => {
        this.prefs.data = v;
        this.afterPrefs();
      });

      // Esc 關閉
      const onKey = (e: KeyboardEvent) => {
        if (e.key === 'Escape') closeSession();
      };
      document.addEventListener('keydown', onKey, true);
      this.destroyFns.push(() => document.removeEventListener('keydown', onKey, true));

      // 長按相機區關閉
      let sx = 0;
      let sy = 0;
      const clearPress = () => {
        if (this.pressTimer) clearTimeout(this.pressTimer);
        this.pressTimer = null;
      };
      const down = (e: PointerEvent) => {
        if ((e.target as Element | null)?.closest('.sc-dt-close')) return;
        sx = e.clientX;
        sy = e.clientY;
        clearPress();
        this.pressTimer = setTimeout(() => closeSession(), LONG_PRESS_MS);
      };
      const move = (e: PointerEvent) => {
        if (this.pressTimer && Math.hypot(e.clientX - sx, e.clientY - sy) > 14) clearPress();
      };
      this.stage.addEventListener('pointerdown', down);
      this.stage.addEventListener('pointermove', move);
      this.stage.addEventListener('pointerup', clearPress);
      this.stage.addEventListener('pointercancel', clearPress);
      this.stage.addEventListener('pointerleave', clearPress);
      this.destroyFns.push(() => {
        clearPress();
        this.stage.removeEventListener('pointerdown', down);
        this.stage.removeEventListener('pointermove', move);
        this.stage.removeEventListener('pointerup', clearPress);
        this.stage.removeEventListener('pointercancel', clearPress);
        this.stage.removeEventListener('pointerleave', clearPress);
      });

      // 尺寸
      if (typeof ResizeObserver !== 'undefined') {
        this.ro = new ResizeObserver(() => {
          this.measure();
          this.schedule();
        });
        this.ro.observe(this.root);
        this.ro.observe(this.stage);
        this.ro.observe(this.m3dCanvas.parentElement as Element);
      }
      const onWin = () => {
        this.measure();
        this.schedule();
      };
      window.addEventListener('resize', onWin);
      this.destroyFns.push(() => window.removeEventListener('resize', onWin));

      // 每秒：補抓預覽元素、結果逾時重算階段
      this.houseTimer = setInterval(() => {
        if (!this.pvEl) this.attachPreview();
        this.recompute();
      }, 1000);
    }

    /* ───────────── 控制 ───────────── */
    setPunch(enabled: boolean) {
      this.punchEnabled = enabled;
      recognition.setPunchEnabled(enabled);
      this.tag.hidden = enabled;
      this.chips.only.setAttribute('aria-pressed', String(!enabled));
      log.info('detect', enabled ? '切換：照常打卡' : '切換：僅檢測（不打卡）');
    }
    private applyPrefs() {
      this.chips.m3d.setAttribute('aria-pressed', String(this.prefs.panel3d));
      this.chips.mesh.setAttribute('aria-pressed', String(this.prefs.mesh));
      this.chips.data.setAttribute('aria-pressed', String(this.prefs.data));
      this.chips.only.setAttribute('aria-pressed', String(!this.punchEnabled));
      this.tag.hidden = this.punchEnabled;
      this.root.classList.toggle('no3d', !this.prefs.panel3d);
      this.root.classList.toggle('nodata', !this.prefs.data);
    }
    private afterPrefs() {
      savePrefs(this.prefs);
      this.applyPrefs();
      this.measure();
      this.schedule();
    }

    /* ───────────── 預覽元素 ───────────── */
    private applyMirror() {
      const el = this.pvEl;
      if (!el) return;
      el.style.transform = settings.get().recognition.camera.mirror ? 'scaleX(-1)' : '';
    }
    private attachPreview() {
      const el = recognition.getPreviewElement();
      if (!el || el === this.pvEl) return;
      this.detachPreview();
      this.pvEl = el;
      this.pvParent = el.parentNode;
      this.pvNext = el.nextSibling;
      this.pvStyle = el.getAttribute('style');
      el.classList.add('sc-dt-video');
      this.stage.insertBefore(el, this.stage.firstChild);
      this.noCam.hidden = true;
      this.applyMirror();
      if (el instanceof HTMLVideoElement) void el.play().catch(() => undefined);
    }
    private detachPreview() {
      const el = this.pvEl;
      if (!el) return;
      this.pvEl = null;
      const tf = el.style.transform; // 保留目前的鏡像（可能在檢測期間被設定改過）
      el.classList.remove('sc-dt-video');
      if (this.pvStyle === null) el.removeAttribute('style');
      else el.setAttribute('style', this.pvStyle);
      el.style.transform = tf;
      if (this.pvParent && this.pvParent.isConnected) this.pvParent.insertBefore(el, this.pvNext && this.pvNext.parentNode === this.pvParent ? this.pvNext : null);
      else el.remove();
      this.pvParent = this.pvNext = null;
    }
    private previewAspect(): number {
      const el = this.pvEl;
      if (el instanceof HTMLVideoElement && el.videoWidth > 0) return el.videoWidth / el.videoHeight;
      if (el instanceof HTMLCanvasElement && el.height > 0) return el.width / el.height;
      return 4 / 3;
    }

    /* ───────────── 尺寸 ───────────── */
    private measure() {
      const rw = this.root.clientWidth || innerWidth;
      const rh = this.root.clientHeight || innerHeight;
      const port = rw < rh * 1.08;
      this.root.classList.toggle('port', port);
      this.root.classList.toggle('land', !port);
      this.dpr = Math.min(2, window.devicePixelRatio || 1);
      const cw = this.stage.clientWidth;
      const ch = this.stage.clientHeight;
      if (cw !== this.cw || ch !== this.ch || this.ov.width !== Math.round(cw * this.dpr)) {
        this.cw = cw;
        this.ch = ch;
        this.ov.width = Math.max(1, Math.round(cw * this.dpr));
        this.ov.height = Math.max(1, Math.round(ch * this.dpr));
      }
      const box = this.m3dCanvas.parentElement as HTMLElement;
      const mw = box.clientWidth;
      const mh = box.clientHeight;
      if (mw !== this.mw || mh !== this.mh || this.m3dCanvas.width !== Math.round(mw * this.dpr)) {
        this.mw = mw;
        this.mh = mh;
        this.m3dCanvas.width = Math.max(1, Math.round(mw * this.dpr));
        this.m3dCanvas.height = Math.max(1, Math.round(mh * this.dpr));
      }
    }

    /* ───────────── 資料 → 階段 ───────────── */
    private applyZones() {
      const r = settings.get().recognition;
      const m = this.meters;
      m.yaw.setZone(-r.maxYawDeg, r.maxYawDeg);
      m.pitch.setZone(-r.maxPitchDeg, r.maxPitchDeg);
      m.roll.setZone(-r.maxRollDeg, r.maxRollDeg);
      m.earL.setZone(r.earMin, 0.5);
      m.earR.setZone(r.earMin, 0.5);
      m.gaze.setZone(0, r.gazeMaxOffset);
      m.size.setZone(r.minFaceSizePct, 100);
      m.contrast.setZone(r.eyeMinContrast ?? DEFAULT_EYE_MIN_CONTRAST, 60);
      m.score.setZone(r.matchThreshold, 1);
    }

    /** 三條件診斷用的門檻（隨設定即時更新） */
    private limits(): DetectLimits {
      const r = settings.get().recognition;
      return {
        maxYawDeg: r.maxYawDeg,
        maxPitchDeg: r.maxPitchDeg,
        maxRollDeg: r.maxRollDeg,
        earMin: r.earMin,
        eyeAsymmetryMax: r.gateEyeAsymmetryMax ?? DEFAULT_GATE_EYE_ASYMMETRY_MAX,
        gazeMaxOffset: r.gazeMaxOffset,
        minFaceSizePct: r.minFaceSizePct,
        rearmAbsentMs: r.rearmAbsentMs,
        eyeMinContrast: r.eyeMinContrast ?? DEFAULT_EYE_MIN_CONTRAST
      };
    }

    private onTelemetry(t: RecognitionTelemetry) {
      this.tel = t;
      this.absence.update(t, settings.get().recognition.minFaceSizePct, Date.now());
      this.recompute();
      this.updateData(t);
      this.schedule();
    }

    private recompute(force = false) {
      if (this.destroyed) return;
      const r = settings.get().recognition;
      const info = deriveDetectStage({
        telemetry: this.tel,
        powerMode: this.power,
        runState: this.runState,
        runMessage: this.runMsg,
        result: this.lastResult,
        resultHoldMs: resultMs,
        now: Date.now(),
        staleCheck: true, // telemetry 太久沒更新（辨識暫停/凍結）時不顯示舊的 ✓
        gazeHoldMs: r.gazeHoldMs,
        limits: this.limits(),
        lockedAbsentMs: this.absence.absentMs(Date.now())
      });
      this.info = info;
      this.applyInfo(info, force);
    }

    private applyInfo(info: DetectStageInfo, force: boolean) {
      const tone = info.tone;
      if (force || info.stage !== this.lastStage) {
        this.lastStage = info.stage;
        this.root.dataset.stage = info.stage;
        this.markSteps(info);
      }
      if (force || tone !== this.lastTone) {
        this.lastTone = tone;
        this.root.dataset.tone = tone;
      }
      if (this.bTitle.data !== info.title) this.bTitle.data = info.title;
      if (this.bHint.data !== info.hint) this.bHint.data = info.hint;
      // 三條件常駐診斷（任何階段，含 locked / 無人臉）
      this.gc.update(info.diag);
      this.gl.update(info.diag);
      // 階梯：目前這階的提示（動態）
      const idx = this.activeStep(info);
      if (idx >= 0) {
        const s = this.steps[idx];
        const t = info.stage === 'unknown' ? STAGE_META.unknown.title : info.stage === 'locked' ? STAGE_META.locked.title : STAGE_META[s.stage as keyof typeof STAGE_META].title;
        if (s.title.data !== t) s.title.data = t;
        if (s.hint.data !== info.hint) s.hint.data = info.hint;
      }
      // 保持環 + 階梯內的保持條
      const running = info.holdRunning;
      const full = info.stage === 'matching' || info.stage === 'ok' || info.stage === 'unknown';
      const showArc = running || full;
      this.ringBox.classList.toggle('run', showArc);
      const off = RING_C * (1 - (showArc ? info.holdProgress : 0));
      const offS = off.toFixed(1);
      if (this.ringArc.style.strokeDashoffset !== offS) this.ringArc.style.strokeDashoffset = offS;
      const ringText = running ? `${Math.round(info.holdMs)} / ${Math.round(info.holdTargetMs)} ms` : info.stage === 'matching' ? '比對中' : info.stage === 'ok' ? '完成' : info.stage === 'unknown' ? '完成' : '尚未計時';
      if (this.ringTx.data !== ringText) this.ringTx.data = ringText;
      const hs = this.steps[STEPPER_STAGES.indexOf('holding')];
      hs.hsWrap.classList.toggle('run', running);
      const tf = `scaleX(${(running ? info.holdProgress : full ? 1 : 0).toFixed(3)})`;
      if (hs.hsBar.style.transform !== tf) hs.hsBar.style.transform = tf;
      const hsText = running ? `穩定維持中 ${Math.round(info.holdMs)} / ${Math.round(info.holdTargetMs)} 毫秒${info.diag.flow.grace ? '（容忍中）' : ''}` : full ? '穩定維持完成' : '尚未開始計時（需三條件同時成立）';
      if (hs.hsTx.data !== hsText) hs.hsTx.data = hsText;
    }

    private activeStep(info: DetectStageInfo): number {
      if (info.stepIndex >= 0) return info.stepIndex;
      if (info.stage === 'unknown' || info.stage === 'locked') return STEPPER_STAGES.length - 1;
      return -1;
    }

    private markSteps(info: DetectStageInfo) {
      const idx = this.activeStep(info);
      this.steps.forEach((s, i) => {
        s.li.classList.toggle('on', i === idx);
        const past = idx >= 0 && i < idx && idx >= 2; // 從「掃描中」開始才標記已通過
        s.li.classList.toggle('past', past);
        const nTxt = past ? '✓' : String(i + 1);
        if (s.n.data !== nTxt) s.n.data = nTxt;
        if (i !== idx) {
          const meta = STAGE_META[s.stage as keyof typeof STAGE_META];
          if (s.title.data !== meta.title) s.title.data = meta.title;
          if (s.hint.data !== meta.hint) s.hint.data = meta.hint;
        }
        s.li.setAttribute('aria-current', i === idx ? 'step' : 'false');
      });
    }

    private updateData(t: RecognitionTelemetry) {
      const r = settings.get().recognition;
      const has = t.faceCount > 0;
      const m = this.meters;
      m.yaw.set(has ? t.yawDeg : null, Math.abs(t.yawDeg) <= r.maxYawDeg);
      m.pitch.set(has ? t.pitchDeg : null, Math.abs(t.pitchDeg) <= r.maxPitchDeg);
      m.roll.set(has ? t.rollDeg : null, Math.abs(t.rollDeg) <= r.maxRollDeg);
      m.earL.set(has ? t.earL : null, t.earL >= r.earMin);
      m.earR.set(has ? t.earR : null, t.earR >= r.earMin);
      m.gaze.set(has && t.gazeOffset < 9 ? t.gazeOffset : null, t.gazeOffset <= r.gazeMaxOffset);
      m.size.set(has ? t.faceSizePct : null, t.faceSizePct >= r.minFaceSizePct);
      m.contrast.set(has && t.eyeContrast !== undefined ? t.eyeContrast : null, (t.eyeContrast ?? 99) >= (r.eyeMinContrast ?? DEFAULT_EYE_MIN_CONTRAST));
      m.score.set(t.lastScore ?? null, (t.lastScore ?? 0) >= r.matchThreshold);
      const setT = (n: Text, s: string) => {
        if (n.data !== s) n.data = s;
      };
      setT(this.statTxt.fps, t.fps.toFixed(1));
      setT(this.statTxt.inf, `${t.inferenceMs}ms`);
      setT(this.statTxt.backend, t.backend || '—');
      setT(this.statTxt.faces, String(t.faceCount));
      setT(this.statTxt.draw, stat.draws ? `${stat.avg.toFixed(1)}ms` : '—');
      // 最近比對候選
      const key = `${t.lastCandidateId ?? ''}|${t.lastScore ?? ''}`;
      if (key !== this.lastScoreKey) {
        this.lastScoreKey = key;
        if (t.lastScore === undefined) setT(this.statTxt.cand, '—');
        else void this.resolveName(t.lastCandidateId).then((n) => setT(this.statTxt.cand, `${t.lastCandidateId ? n : '未登錄'} ${t.lastScore!.toFixed(2)}`));
      }
      // 3D 面板的偏差（以 human 的角度，與閘門一致）
      const dv = (el: HTMLElement, txt: Text, v: number, lim: number) => {
        const s = has ? f1(v) : '—';
        if (txt.data !== s) txt.data = s;
        const cls = has ? (Math.abs(v) <= lim ? 'good' : 'bad') : '';
        if (el.className !== cls) el.className = cls;
      };
      dv(this.devEls.yaw, this.devTxt.yaw, t.yawDeg, r.maxYawDeg);
      dv(this.devEls.pitch, this.devTxt.pitch, t.pitchDeg, r.maxPitchDeg);
      dv(this.devEls.roll, this.devTxt.roll, t.rollDeg, r.maxRollDeg);
    }

    /* ───────────── 名字 ───────────── */
    private async resolveName(id: string | undefined): Promise<string> {
      if (!id) return '未登錄';
      const c = this.nameCache.get(id);
      if (c !== undefined) return c;
      try {
        const e = await db.getEmployee(id);
        const n = e ? pickDisplayName(e, settings.get().behavior.aliasMode) : '（已刪除的員工）';
        this.nameCache.set(id, n);
        return n;
      } catch {
        return '（讀取失敗）';
      }
    }

    /* ───────────── 比對結果回饋 ───────────── */
    private onMatch(r: MatchResultInfo) {
      const res: DetectResultInfo = { kind: r.employeeId ? 'ok' : 'unknown', ts: Date.now(), score: r.score };
      this.lastResult = res;
      this.showResult(res, r.employeeId ? '…' : '未登錄');
      if (r.employeeId) {
        void this.resolveName(r.employeeId).then((n) => {
          if (this.destroyed || this.lastResult !== res) return;
          res.name = n;
          this.resName.data = n;
          this.recompute();
        });
      }
      this.recompute();
      if (this.expiryTimer) clearTimeout(this.expiryTimer);
      this.expiryTimer = setTimeout(() => {
        this.expiryTimer = null;
        this.recompute();
      }, resultMs + 60);
    }

    private onOutcome(outcome: { kind: string; record?: { type: string }; employee?: { id: string } }) {
      if (!this.lastResult || this.lastResult.kind !== 'ok' || Date.now() - this.lastResult.ts > 4000) return;
      const badge = settings.get().behavior.badgeText;
      if (outcome.kind === 'punched' && outcome.record) this.resSub.data = `${outcome.record.type === 'in' ? badge.in : badge.out}打卡完成`;
      else if (outcome.kind === 'cooldown') this.resSub.data = badge.cooldown;
    }

    private showResult(res: DetectResultInfo, name: string) {
      const unknown = res.kind === 'unknown';
      this.resName.data = name;
      this.resSub.data = unknown ? '通過檢查，但找不到這張臉' : this.punchEnabled ? '辨識成功' : '辨識成功（僅檢測）';
      this.resScore.data = `${unknown ? '最接近' : '相似度'} ${Math.round(res.score * 100)}%`;
      for (const el of [this.glow, this.res]) {
        el.style.setProperty('--dt-res-ms', `${resultMs}ms`);
        el.classList.toggle('unknown', unknown);
        el.classList.remove('show');
        void el.offsetWidth; // 重啟動畫
        el.classList.add('show');
      }
      if (this.resultTimer) clearTimeout(this.resultTimer);
      this.resultTimer = setTimeout(() => {
        this.resultTimer = null;
        this.glow.classList.remove('show');
        this.res.classList.remove('show');
      }, resultMs + 80);
    }

    /** 立刻收起 OK / 未登錄回饋卡片（測試用；一般由計時器收起） */
    hideResult() {
      if (this.resultTimer) clearTimeout(this.resultTimer);
      this.resultTimer = null;
      this.glow.classList.remove('show');
      this.res.classList.remove('show');
    }

    /* ───────────── 繪圖（有新資料才排 rAF） ───────────── */
    schedule() {
      if (this.raf || this.destroyed) return;
      this.raf = requestAnimationFrame(() => {
        this.raf = 0;
        this.frame();
      });
    }

    private frame() {
      if (this.destroyed) return;
      const t0 = performance.now();
      if (!this.cw || !this.ch) this.measure();
      const mesh: FaceMeshSnapshot | null = recognition.getLastMesh();
      if (!this.edges) this.edges = edgesOf(recognition.getMeshTriangles());
      const aspect = mesh?.frameAspect ?? this.previewAspect();
      computeView(this.cw, this.ch, aspect, this.view);
      if (this.pvEl && this.view.fit !== this.lastFit) {
        this.lastFit = this.view.fit;
        this.pvEl.style.objectFit = this.view.fit;
      }
      const hfOk = !!mesh && computeHeadFrame(mesh.points, aspect, this.hf);
      const tone = TONE_RGB[this.info.tone] as RGB;
      const g = this.ovCtx;
      const tOv = performance.now();
      let box = null as null | { x: number; y: number; w: number; h: number };
      let hasFace = false;
      if (g) {
        g.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
        const r = drawOverlay(g, {
          view: this.view,
          mesh,
          edges: this.edges,
          headFrame: hfOk ? this.hf : null,
          tone,
          showMesh: this.prefs.mesh,
          gazing: this.tel?.gazing ?? false,
          guide: true
        });
        box = r.box;
        hasFace = r.hasFace;
      }
      // 掃描線（CSS 動畫）：只在「有臉且還沒完成」時顯示，跟著臉框
      if (box) {
        const sb = this.scanBox.style;
        sb.left = `${box.x.toFixed(1)}px`;
        sb.top = `${box.y.toFixed(1)}px`;
        sb.width = `${box.w.toFixed(1)}px`;
        sb.height = `${box.h.toFixed(1)}px`;
      }
      const scanning = hasFace && this.prefs.mesh && this.info.stage !== 'ok' && this.info.stage !== 'unknown' && this.info.stage !== 'locked';
      this.scanBox.classList.toggle('on', scanning);
      const tMd = performance.now();
      // 3D 面板
      if (this.prefs.panel3d && this.m3dCtx && this.mw > 0) {
        const mg = this.m3dCtx;
        mg.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
        if (mesh && hfOk) drawFaceModel(mg, this.mw, this.mh, { points: mesh.points, aspect, hf: this.hf, edges: this.edges, tone });
        else drawModelEmpty(mg, this.mw, this.mh);
      }
      const t1 = performance.now();
      const ms = t1 - t0;
      stat.ovl = stat.draws === 0 ? tMd - tOv : stat.ovl * 0.9 + (tMd - tOv) * 0.1;
      stat.mdl = stat.draws === 0 ? t1 - tMd : stat.mdl * 0.9 + (t1 - tMd) * 0.1;
      stat.draws++;
      stat.last = ms;
      stat.avg = stat.draws === 1 ? ms : stat.avg * 0.9 + ms * 0.1;
      if (ms > stat.max) stat.max = ms;
    }

    /* ───────────── 關閉 ───────────── */
    destroy() {
      if (this.destroyed) return;
      this.destroyed = true;
      if (this.raf) cancelAnimationFrame(this.raf);
      this.raf = 0;
      for (const t of [this.resultTimer, this.expiryTimer, this.pressTimer]) if (t) clearTimeout(t);
      if (this.houseTimer) clearInterval(this.houseTimer);
      this.resultTimer = this.expiryTimer = this.pressTimer = null;
      this.houseTimer = null;
      this.ro?.disconnect();
      this.ro = null;
      for (const fn of this.destroyFns.splice(0)) {
        try {
          fn();
        } catch {
          /* ignore */
        }
      }
      this.detachPreview();
      // 還原：網格擷取關閉、打卡設定回到開啟前
      recognition.setMeshCapture?.(false);
      recognition.setPunchEnabled(this.punchBefore);
      this.root.remove();
      this.ov.width = this.ov.height = 0;
      this.m3dCanvas.width = this.m3dCanvas.height = 0;
      log.info('detect', `檢測模式關閉（打卡設定還原為 ${this.punchBefore ? '啟用' : '停用'}）`);
    }
  }

  function closeSession() {
    const s = session;
    if (!s) return;
    session = null;
    s.destroy();
    bus.emit('detect:closed', {});
  }

  return {
    open(opts) {
      if (session) {
        if (opts?.punchEnabled !== undefined) session.setPunch(opts.punchEnabled);
        return;
      }
      session = new Session(opts ?? {});
      bus.emit('detect:opened', { punchEnabled: session.punchEnabled });
    },
    close: closeSession,
    isOpen: () => session !== null,
    stats: () => ({ open: session !== null, draws: stat.draws, lastDrawMs: stat.last, avgDrawMs: stat.avg, maxDrawMs: stat.max, avgOverlayMs: stat.ovl, avgModelMs: stat.mdl, stage: (session as Session | null)?.stageName ?? '' }),
    resetStats() {
      stat.draws = 0;
      stat.last = stat.avg = stat.max = stat.ovl = stat.mdl = 0;
    },
    setResultHoldMs(ms) {
      resultMs = Math.max(200, ms);
      session?.hideResult();
    }
  };
}

/** 保持環周長：2π × 25 */
const RING_C = 2 * Math.PI * 25;
