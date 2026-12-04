/**
 * ?debug=1 除錯面板（只在網址帶 debug=1 時由 main.ts 動態載入並建立，正式使用零成本）。
 *
 * 固定在首頁左下角的半透明小面板，可收合。即時顯示（來自辨識 telemetry，EAR 為平滑後的值）：
 *   左眼 EAR、右眼 EAR、|L−R|、earMin（earThreshold）、eyeAsymmetryMax（日常閘門差距上限）、
 *   yaw/pitch/roll、gazeOffset(H/V)、faceSizePct、gate 狀態、holdMs、fps、推論 ms。
 * 數值超出門檻者標紅；earMin 與兩個差距上限（日常 / 建檔）有 +/- 微調鈕，直接寫入 settings，方便實機微調。
 * 純邏輯部分（buildDebugRows / stepValue）與 DOM 分開，可單元測試。
 */
import type { RecognitionService, RecognitionTelemetry, Settings, SettingsStore } from '../../contracts';
import { DEFAULT_GATE_EYE_ASYMMETRY_MAX } from '../../recognition/eye-check';
import './debug.css';

export interface DebugRow {
  key: string;
  label: string;
  value: string;
  /** 門檻說明（例如「≥ 0.20」）；沒有門檻為空字串 */
  limit: string;
  /** 超出門檻 → 標紅 */
  bad: boolean;
}

type Rec = Settings['recognition'];

const EMPTY_TEL: RecognitionTelemetry = {
  ts: 0, fps: 0, inferenceMs: 0, faceCount: 0, faceSizePct: 0, yawDeg: 0, pitchDeg: 0, rollDeg: 0, earL: 0, earR: 0, gazeOffset: 0,
  frontal: false, eyesOpen: false, gazing: false, gateState: 'no-face', holdMs: 0, backend: ''
};

const f2 = (v: number): string => (Number.isFinite(v) ? v.toFixed(2) : '—');
const f1 = (v: number): string => (Number.isFinite(v) ? v.toFixed(1) : '—');

/** 由 telemetry + 目前設定組出要顯示的列（純函式）。t 為 null 表示還沒收到資料。 */
export function buildDebugRows(tel: RecognitionTelemetry | null, rec: Rec, peakAsym?: number): DebugRow[] {
  const asymMax = rec.gateEyeAsymmetryMax ?? DEFAULT_GATE_EYE_ASYMMETRY_MAX;
  // 還沒收到資料：以「沒有人臉」的空資料呈現（門檻列仍照常顯示）
  const t: RecognitionTelemetry = tel ?? EMPTY_TEL;
  const row = (key: string, label: string, value: string, limit = '', bad = false): DebugRow => ({ key, label, value, limit, bad });
  const has = t.faceCount > 0;
  const asym = Math.abs(t.earL - t.earR);
  const eyeBad = (ear: number, side: 'left' | 'right'): boolean =>
    has && (!(Number.isFinite(ear)) || ear < rec.earMin - 1e-9 || (t.eyeFail?.[side] ?? false));
  const gazeBad = (v: number | undefined): boolean => has && v !== undefined && (!Number.isFinite(v) || v >= 9 || v > rec.gazeMaxOffset);
  const num = (v: number | undefined) => (v === undefined ? '—' : v >= 9 ? '—' : f2(v));
  const rows: DebugRow[] = [
    row('earL', '左眼 EAR', has ? f2(t.earL) : '—', `≥ ${f2(rec.earMin)}`, eyeBad(t.earL, 'left')),
    row('earR', '右眼 EAR', has ? f2(t.earR) : '—', `≥ ${f2(rec.earMin)}`, eyeBad(t.earR, 'right')),
    row('asym', '|L−R|', has ? f2(asym) : '—', `≤ ${f2(asymMax)}`, has && (!Number.isFinite(asym) || asym > asymMax + 1e-9)),
    row('peak', '|L−R| 近5秒峰值', peakAsym === undefined ? '—' : f2(peakAsym), `≤ ${f2(asymMax)}`, peakAsym !== undefined && peakAsym > asymMax + 1e-9),
    row('earMin', 'earMin（earThreshold）', f2(rec.earMin)),
    row('asymMax', 'eyeAsymmetryMax（日常）', f2(asymMax)),
    row('asymEnroll', 'eyeAsymmetryMax（建檔）', f2(rec.eyeAsymmetryMax ?? 0.08)),
    row('yaw', 'yaw', has ? `${f1(t.yawDeg)}°` : '—', `±${Math.round(rec.maxYawDeg)}°`, has && Math.abs(t.yawDeg) > rec.maxYawDeg),
    row('pitch', 'pitch', has ? `${f1(t.pitchDeg)}°` : '—', `±${Math.round(rec.maxPitchDeg)}°`, has && Math.abs(t.pitchDeg) > rec.maxPitchDeg),
    row('roll', 'roll', has ? `${f1(t.rollDeg)}°` : '—', `±${Math.round(rec.maxRollDeg)}°`, has && Math.abs(t.rollDeg) > rec.maxRollDeg),
    row('gaze', 'gazeOffset', has ? num(t.gazeOffset) : '—', `≤ ${f2(rec.gazeMaxOffset)}`, gazeBad(t.gazeOffset)),
    row('gazeHV', 'gaze H / V', has ? `${num(t.gazeH)} / ${num(t.gazeV)}` : '—'),
    row('size', 'faceSizePct', has ? `${f1(t.faceSizePct)}%` : '—', `≥ ${Math.round(rec.minFaceSizePct)}%`, has && t.faceSizePct < rec.minFaceSizePct),
    row('gate', 'gate', `${t.gateState}${t.graceActive ? '（容忍中）' : ''}`, '', t.gateState === 'eyes-closed' || t.gateState === 'not-frontal' || t.gateState === 'not-gazing'),
    row('hold', 'holdMs', `${Math.round(t.holdMs)} / ${rec.gazeHoldMs}`),
    row('fps', 'fps', f1(t.fps)),
    row('inf', '推論 ms', String(Math.round(t.inferenceMs)))
  ];
  if (t.eyeFail) {
    const side = t.eyeFail.reason === 'asymmetry' ? '單眼閉合' : t.eyeFail.left && t.eyeFail.right ? '雙眼' : t.eyeFail.left ? '左眼' : '右眼';
    rows.splice(3, 0, row('why', '眼睛判定', `${side}（${t.eyeFail.reason}）`, '', true));
  }
  return rows;
}

/** 微調一個數值：加減 step、夾在 [min,max]、四捨五入到 2 位小數（純函式）。 */
export function stepValue(cur: number, dir: 1 | -1, step: number, min: number, max: number): number {
  const v = Math.round((cur + dir * step) * 100) / 100;
  return Math.min(max, Math.max(min, v));
}

export interface DebugPanelDeps {
  settings: SettingsStore;
  recognition: Pick<RecognitionService, 'onTelemetry'>;
  /** 掛載位置，預設 document.body */
  host?: HTMLElement;
}

interface Tunable {
  key: 'earMin' | 'gateEyeAsymmetryMax' | 'eyeAsymmetryMax';
  label: string;
  min: number;
  max: number;
  step: number;
  get: (r: Rec) => number;
}

const TUNABLES: Tunable[] = [
  { key: 'earMin', label: 'earMin', min: 0.02, max: 0.5, step: 0.01, get: (r) => r.earMin },
  { key: 'gateEyeAsymmetryMax', label: 'asymMax 日常', min: 0.02, max: 0.3, step: 0.01, get: (r) => r.gateEyeAsymmetryMax ?? DEFAULT_GATE_EYE_ASYMMETRY_MAX },
  { key: 'eyeAsymmetryMax', label: 'asymMax 建檔', min: 0.02, max: 0.3, step: 0.01, get: (r) => r.eyeAsymmetryMax ?? 0.08 }
];

const PEAK_WINDOW_MS = 5000;
const COLLAPSE_KEY = 'faceclock.debugPanel.collapsed';

export function createDebugPanel(deps: DebugPanelDeps): { el: HTMLElement; destroy(): void } {
  const { settings, recognition } = deps;
  const host = deps.host ?? document.body;
  const root = document.createElement('div');
  root.className = 'sc-dbg';
  root.setAttribute('data-testid', 'debug-panel');

  let collapsed = false;
  try {
    collapsed = localStorage.getItem(COLLAPSE_KEY) === '1';
  } catch {
    /* 無法存取就用預設 */
  }

  const head = document.createElement('button');
  head.type = 'button';
  head.className = 'sc-dbg-head';
  const body = document.createElement('div');
  body.className = 'sc-dbg-body';
  const rowsEl = document.createElement('div');
  rowsEl.className = 'sc-dbg-rows';
  const tuneEl = document.createElement('div');
  tuneEl.className = 'sc-dbg-tune';
  body.append(rowsEl, tuneEl);
  root.append(head, body);

  const applyCollapsed = () => {
    root.classList.toggle('sc-dbg-collapsed', collapsed);
    head.textContent = collapsed ? 'DEBUG ▸' : 'DEBUG ▾（?debug=1）';
    head.setAttribute('aria-expanded', String(!collapsed));
    body.hidden = collapsed;
  };
  head.addEventListener('click', () => {
    collapsed = !collapsed;
    try {
      localStorage.setItem(COLLAPSE_KEY, collapsed ? '1' : '0');
    } catch {
      /* ignore */
    }
    applyCollapsed();
    render();
  });
  // 面板上的觸碰不要被「點左上角進後台 / 喚醒」之類的手勢誤收（面板在左下角，只擋冒泡）
  root.addEventListener('pointerdown', (e) => e.stopPropagation());

  /* 微調鈕：[label  值  −  +] */
  const valueEls = new Map<string, HTMLElement>();
  for (const tn of TUNABLES) {
    const line = document.createElement('div');
    line.className = 'sc-dbg-tline';
    const name = document.createElement('span');
    name.className = 'sc-dbg-tname';
    name.textContent = tn.label;
    const val = document.createElement('span');
    val.className = 'sc-dbg-tval';
    valueEls.set(tn.key, val);
    const mk = (txt: string, dir: 1 | -1) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'sc-dbg-btn';
      b.textContent = txt;
      b.setAttribute('data-act', `${tn.key}${dir > 0 ? '+' : '-'}`);
      b.addEventListener('click', () => {
        const cur = tn.get(settings.get().recognition);
        settings.set({ recognition: { [tn.key]: stepValue(cur, dir, tn.step, tn.min, tn.max) } });
        render();
      });
      return b;
    };
    line.append(name, val, mk('−', -1), mk('+', 1));
    tuneEl.append(line);
  }

  let last: RecognitionTelemetry | null = null;
  const samples: Array<{ ts: number; asym: number }> = [];
  let raf = 0;
  let destroyed = false;

  function peak(now: number): number | undefined {
    while (samples.length && now - samples[0].ts > PEAK_WINDOW_MS) samples.shift();
    if (!samples.length) return undefined;
    let m = 0;
    for (const s of samples) if (s.asym > m) m = s.asym;
    return m;
  }

  const rowEls = new Map<string, { row: HTMLElement; val: HTMLElement; lim: HTMLElement }>();
  function render() {
    raf = 0;
    if (destroyed) return;
    const rec = settings.get().recognition;
    for (const tn of TUNABLES) {
      const el = valueEls.get(tn.key);
      if (el) el.textContent = tn.get(rec).toFixed(2);
    }
    if (collapsed) return;
    const rows = buildDebugRows(last, rec, peak(Date.now()));
    const seen = new Set<string>();
    for (const r of rows) {
      seen.add(r.key);
      let e = rowEls.get(r.key);
      if (!e) {
        const row = document.createElement('div');
        row.className = 'sc-dbg-row';
        row.setAttribute('data-key', r.key);
        const lab = document.createElement('span');
        lab.className = 'sc-dbg-lab';
        lab.textContent = r.label;
        const val = document.createElement('span');
        val.className = 'sc-dbg-val';
        const lim = document.createElement('span');
        lim.className = 'sc-dbg-lim';
        row.append(lab, val, lim);
        rowsEl.append(row);
        e = { row, val, lim };
        rowEls.set(r.key, e);
      }
      e.val.textContent = r.value;
      e.lim.textContent = r.limit;
      e.row.classList.toggle('sc-dbg-bad', r.bad);
    }
    // 動態列（例如「眼睛判定」）消失時移除
    for (const [k, e] of rowEls) {
      if (!seen.has(k)) {
        e.row.remove();
        rowEls.delete(k);
      }
    }
    // 保持列順序與 rows 一致（動態列插入位置）
    let prev: Element | null = null;
    for (const r of rows) {
      const e = rowEls.get(r.key)!;
      if (prev ? prev.nextElementSibling !== e.row : rowsEl.firstElementChild !== e.row) rowsEl.insertBefore(e.row, prev ? prev.nextElementSibling : rowsEl.firstElementChild);
      prev = e.row;
    }
  }
  const schedule = () => {
    if (!raf && !destroyed) raf = requestAnimationFrame(render);
  };

  const offTel = recognition.onTelemetry((t) => {
    last = t;
    if (t.faceCount > 0 && Number.isFinite(t.earL) && Number.isFinite(t.earR)) samples.push({ ts: Date.now(), asym: Math.abs(t.earL - t.earR) });
    schedule();
  });
  const offSet = settings.subscribe(() => schedule());

  applyCollapsed();
  host.append(root);
  render();

  return {
    el: root,
    destroy() {
      destroyed = true;
      if (raf) cancelAnimationFrame(raf);
      offTel();
      offSet();
      root.remove();
    }
  };
}
