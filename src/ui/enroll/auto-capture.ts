/**
 * 自動建檔元件：把「階段狀態機（recognition/enroll-flow）」接到畫面。
 *
 * 畫面：預覽上方 = 進度環（3/6＋百分比）；預覽上疊臉部追蹤疊層（共用 ui/overlay/face-overlay）；
 *       下方 = 引導文字＋箭頭動畫＋階段縮圖列；達標時綠色 OK 閃光＋短促嗶聲（需使用者互動後才響，
 *       「開始錄入」按鈕就是那次互動）。
 * 沒有任何「拍攝第 N 張」按鈕：按一次「開始錄入」後全程免碰螢幕。
 *
 * 預覽元素（video/canvas）仍由 employees-enroll.ts 借用並放進 stage；本元件只負責疊層與下方面板。
 */
import type { AppContext, RecognitionTelemetry, Unsub } from '../../contracts';
import { h } from '../admin/ui-kit';
import { createEnrollFlow, STAGES, type EnrollFlow, type FlowShot, type FlowView } from '../../recognition/enroll-flow';
import { DEFAULT_EYE_ASYMMETRY_MAX } from '../../recognition/eye-check';
import { setEnrollOverrides } from '../../recognition/enroll';
import { createFaceOverlay, type FaceOverlay, type OverlayTone } from '../overlay/face-overlay';
import './enroll.css';

export interface AutoCaptureOpts {
  ctx: AppContext;
  /** 本次最多要收幾筆向量（new/replace = 6；append = 8 - 既有，最多 6） */
  capacity: number;
  /** 一致性比對的參考向量（append 時帶入既有向量） */
  reference?: number[][];
  /** 預覽區（stage）；疊層 canvas 與進度環會放進去 */
  stage: HTMLElement;
  /** 預覽是否被 CSS 鏡像（疊層的 mirror 由 mesh 自帶，這裡只給後備繪製用） */
  onDone(shots: FlowShot[]): void;
  /** 開始 / 結束時通知（外層用來鎖按鈕） */
  onRunningChange?(running: boolean): void;
}

export interface AutoCapture {
  /** 放進 stage 上方的進度環 */
  ringEl: HTMLElement;
  /** 放在預覽下方 / 側邊的引導面板 */
  panelEl: HTMLElement;
  start(): void;
  /** 預覽尺寸變了（外層 fit 後呼叫） */
  resize(w: number, h: number): void;
  isRunning(): boolean;
  dispose(): void;
}

/** 簡短嗶聲（WebAudio）。需使用者互動後才會真的出聲；失敗一律忽略。 */
let audioCtx: AudioContext | null = null;
function beep(freq = 880, ms = 110, vol = 0.08): void {
  try {
    const AC = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AC) return;
    audioCtx ??= new AC();
    if (audioCtx.state === 'suspended') void audioCtx.resume();
    const o = audioCtx.createOscillator();
    const g = audioCtx.createGain();
    o.frequency.value = freq;
    o.type = 'sine';
    g.gain.value = vol;
    o.connect(g).connect(audioCtx.destination);
    const t = audioCtx.currentTime;
    g.gain.setValueAtTime(vol, t);
    g.gain.exponentialRampToValueAtTime(0.0001, t + ms / 1000);
    o.start(t);
    o.stop(t + ms / 1000 + 0.02);
  } catch {
    /* 無音訊環境：忽略 */
  }
}

const ARROW_GLYPH: Record<string, string> = { left: '◀', right: '▶', up: '▲', down: '▼', none: '' };
const SVGNS = 'http://www.w3.org/2000/svg';
const RING_R = 22;
const RING_C = 2 * Math.PI * RING_R;

export function createAutoCapture(o: AutoCaptureOpts): AutoCapture {
  const { ctx } = o;
  const total = Math.max(1, Math.min(STAGES.length, o.capacity));
  let disposed = false;
  let running = false;
  let latest: RecognitionTelemetry | null = null;
  let unsubTel: Unsub | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let capturing = false;
  let okTimer: ReturnType<typeof setTimeout> | undefined;
  let flow: EnrollFlow | null = null;
  let lastKey = '';
  let doneNotified = false;

  /* ───── 進度環 ───── */
  const svg = document.createElementNS(SVGNS, 'svg');
  svg.setAttribute('viewBox', '0 0 56 56');
  svg.setAttribute('class', 'scn-ring-svg');
  const track = document.createElementNS(SVGNS, 'circle');
  const arc = document.createElementNS(SVGNS, 'circle');
  for (const c of [track, arc]) {
    c.setAttribute('cx', '28');
    c.setAttribute('cy', '28');
    c.setAttribute('r', String(RING_R));
    c.setAttribute('fill', 'none');
    c.setAttribute('stroke-width', '5');
  }
  track.setAttribute('class', 'scn-ring-track');
  arc.setAttribute('class', 'scn-ring-arc');
  arc.setAttribute('stroke-linecap', 'round');
  arc.setAttribute('stroke-dasharray', String(RING_C));
  arc.setAttribute('stroke-dashoffset', String(RING_C));
  arc.setAttribute('transform', 'rotate(-90 28 28)');
  svg.append(track, arc);
  const stageTxt = document.createTextNode(`0/${total}`);
  const pctTxt = document.createTextNode('0%');
  // 原本「2/6 17%」進度環的位置改成浮動的動態方向箭頭（進度改看下方 6 格步驟）。
  // ringEl 仍保留 data-testid="enroll-progress" 與 data-stage/percent 屬性（既有測試與狀態用），內容改為箭頭。
  const arrowEl = h('div', { class: 'scn-arrow', 'data-dir': 'none', 'aria-hidden': 'true' });
  void svg;
  void stageTxt;
  void pctTxt;
  const ringEl = h(
    'div',
    { class: 'scn-ring', 'data-testid': 'enroll-progress', 'data-percent': '0', 'data-stage': '0', 'data-total': String(total), role: 'status', 'aria-live': 'polite' },
    arrowEl
  );

  /* ───── 疊層 canvas ───── */
  const canvas = h('canvas', { class: 'scn-overlay', 'aria-hidden': 'true' });
  let overlay: FaceOverlay | null = null;
  try {
    overlay = createFaceOverlay(canvas);
  } catch {
    overlay = null;
  }
  const okBadge = h('div', { class: 'scn-ok', 'aria-hidden': 'true' }, h('b', {}, '✓'), h('span', {}, 'OK'));
  const pauseBadge = h('div', { class: 'scn-pause', hidden: true, 'data-testid': 'enroll-pause' });
  o.stage.append(canvas, okBadge, pauseBadge, ringEl);

  /* ───── 下方面板 ───── */
  const guideText = document.createTextNode('按下「開始錄入」後，跟著畫面提示慢慢晃頭即可，不需要再碰螢幕');
  const guideEl = h('div', { class: 'sce-guide scn-guide', 'data-tone': 'idle', 'data-testid': 'enroll-guide', 'aria-live': 'polite' }, guideText);
  const hintEl = h('p', { class: 'sce-fail scn-hint', 'data-testid': 'enroll-hint', role: 'status', hidden: true });
  const remainEl = h('div', { class: 'scn-remain', hidden: true });
  const startBtn = h('button', { class: 'sc-btn sc-btn-primary scn-start', type: 'button', 'data-testid': 'enroll-start', on: { click: () => start() } }, '開始錄入');
  const retryBtn = h('button', { class: 'sc-btn sc-btn-primary', type: 'button', hidden: true, 'data-testid': 'enroll-retry-stage', on: { click: () => flow?.retryStage(Date.now()) } }, '再試一次');
  const skipBtn = h('button', { class: 'sc-btn sc-btn-ghost', type: 'button', hidden: true, 'data-testid': 'enroll-skip-stage', on: { click: () => flow?.skipStage(Date.now()) } }, '略過此階段');
  const restartBtn = h('button', { class: 'sc-btn sc-btn-primary', type: 'button', hidden: true, 'data-testid': 'enroll-restart', on: { click: () => flow?.restart(Date.now()) } }, '重新開始');
  const sameBtn = h('button', { class: 'sc-btn sc-btn-primary', type: 'button', hidden: true, 'data-testid': 'enroll-confirm-same', on: { click: () => flow?.confirmSame(Date.now()) } }, '確認同一人，繼續');
  const retryStepBtn = h('button', { class: 'sc-btn sc-btn-ghost', type: 'button', hidden: true, 'data-testid': 'enroll-retry-step', on: { click: () => flow?.retryStage(Date.now()) } }, '重錄這一步');
  const btnRow = h('div', { class: 'scn-btns' }, startBtn, sameBtn, retryStepBtn, retryBtn, skipBtn, restartBtn);
  const slotsEl = h('div', { class: 'sce-slots scn-slots', 'data-testid': 'enroll-slots' });
  const panelEl = h('div', { class: 'scn-panel' }, h('div', { class: 'scn-guiderow' }, guideEl), remainEl, hintEl, btnRow, slotsEl);

  const slotEls: HTMLElement[] = [];
  for (let i = 0; i < total; i++) {
    const el = h('div', { class: 'sce-slot scn-slot', 'data-testid': `enroll-slot-${i + 1}` }, h('span', { class: 'sce-slot-n' }, String(i + 1)), h('span', { class: 'sce-slot-cap' }, STAGES[i].title));
    slotEls.push(el);
    slotsEl.append(el);
  }

  function paintSlots(v: FlowView, shots: FlowShot[]): void {
    for (let i = 0; i < slotEls.length; i++) {
      const el = slotEls[i];
      const s = shots[i];
      el.classList.toggle('done', !!s);
      el.classList.toggle('current', running && !v.done && i === v.stageIndex);
      if (s && !el.dataset.filled) {
        el.dataset.filled = '1';
        el.textContent = '';
        if (s.thumb) el.append(h('img', { src: s.thumb, alt: '' }));
        else el.append(h('span', { class: 'sce-slot-n' }, String(i + 1)));
        el.append(h('b', { class: 'sce-tick', 'aria-hidden': 'true' }, '✓'), h('span', { class: 'sce-slot-cap' }, STAGES[i].title));
      } else if (!s && el.dataset.filled) {
        delete el.dataset.filled;
        el.textContent = '';
        el.append(h('span', { class: 'sce-slot-n' }, String(i + 1)), h('span', { class: 'sce-slot-cap' }, STAGES[i].title));
      }
    }
  }

  function toneOf(v: FlowView): 'ok' | 'warn' | 'idle' {
    if (v.phase === 'paused' || v.phase === 'timeout' || v.phase === 'mismatch') return 'warn';
    if (v.phase === 'running' || v.phase === 'capturing' || v.phase === 'done') return v.poseOk || v.done ? 'ok' : 'idle';
    return 'idle';
  }

  function render(v: FlowView): void {
    const tone = toneOf(v);
    const shown = v.done ? total : v.stageIndex + 1;
    const pct = v.percent;
    const key = `${v.phase}|${v.stageIndex}|${pct}|${v.arrow}|${v.hint}|${v.prompt}|${v.poseOk}|${v.remainSec}|${v.pauseReason ?? ''}|${v.eyes?.left}|${v.eyes?.right}`;
    if (key === lastKey) return;
    lastKey = key;
    stageTxt.nodeValue = v.phase === 'idle' ? `0/${total}` : `${shown}/${total}`;
    pctTxt.nodeValue = `${pct}%`;
    arc.setAttribute('stroke-dashoffset', String(RING_C * (1 - v.progress)));
    ringEl.dataset.percent = String(pct);
    ringEl.dataset.stage = String(v.phase === 'idle' ? 0 : shown);
    ringEl.dataset.phase = v.phase;
    ringEl.dataset.tone = tone;
    o.stage.dataset.tone = tone;
    o.stage.dataset.phase = v.phase;
    o.stage.dataset.stageId = v.stage.id;
    o.stage.dataset.stageIndex = String(v.stageIndex);
    guideEl.dataset.tone = tone;
    const text = v.phase === 'idle' ? (guideText.nodeValue ?? '') : v.phase === 'timeout' || v.phase === 'mismatch' ? v.hint : v.prompt;
    if (guideText.nodeValue !== text) guideText.nodeValue = text;
    arrowEl.dataset.dir = v.phase === 'running' || v.phase === 'paused' ? v.arrow : 'none';
    arrowEl.textContent = ARROW_GLYPH[arrowEl.dataset.dir] ?? '';
    const showHint = v.phase === 'paused' && !!v.hint;
    hintEl.hidden = !showHint;
    hintEl.textContent = showHint ? v.hint : '';
    pauseBadge.hidden = v.phase !== 'paused';
    pauseBadge.textContent = v.phase === 'paused' ? `⏸ ${v.hint}` : '';
    remainEl.hidden = !(v.phase === 'running' && v.remainSec <= 8);
    remainEl.textContent = `剩 ${v.remainSec} 秒`;
    startBtn.hidden = v.phase !== 'idle';
    retryBtn.hidden = v.phase !== 'timeout';
    skipBtn.hidden = v.phase !== 'timeout';
    sameBtn.hidden = v.phase !== 'mismatch';
    retryStepBtn.hidden = v.phase !== 'mismatch';
    restartBtn.hidden = v.phase !== 'mismatch';
  }

  function flashOk(): void {
    okBadge.classList.remove('go');
    void okBadge.offsetWidth;
    okBadge.classList.add('go');
    clearTimeout(okTimer);
    okTimer = setTimeout(() => okBadge.classList.remove('go'), 900);
  }

  /* ───── 疊層繪製 ───── */
  function drawOverlay(v: FlowView | null): void {
    if (!overlay) return;
    let mesh = null;
    try {
      mesh = ctx.recognition.getLastMesh();
    } catch {
      mesh = null;
    }
    const tone: OverlayTone = v && v.phase === 'paused' ? 'warn' : v && (v.poseOk || v.done) ? 'locked' : 'tracking';
    const e = v?.eyes;
    overlay.draw(mesh, { tone, leftEye: e ? e.left : 'unknown', rightEye: e ? e.right : 'unknown', mirror: false, guide: !mesh });
  }

  /* ───── 主迴圈（100ms） ───── */
  function loop(): void {
    if (disposed) return;
    const now = Date.now();
    const t = latest;
    let v: FlowView;
    if (flow && running) {
      const r = flow.update({
        nowMs: now,
        ts: t?.ts,
        faceCount: t ? t.faceCount : 0,
        faceSizePct: t?.faceSizePct ?? 0,
        yawDeg: t?.yawDeg ?? 0,
        pitchDeg: t?.pitchDeg ?? 0,
        earL: t?.earL ?? 0,
        earR: t?.earR ?? 0,
        eyeContrast: t?.eyeContrast
      });
      v = r.view;
      if (r.wantCapture && !capturing) void doCapture();
    } else {
      v = flow ? flow.view(now) : idleView();
    }
    render(v);
    paintSlots(v, flow?.shots() ?? []);
    drawOverlay(v);
    if (flow && flow.phase === 'done' && !doneNotified) {
      doneNotified = true;
      running = false;
      o.onRunningChange?.(false);
      setTimeout(() => {
        if (!disposed) o.onDone(flow!.shots());
      }, 700);
    }
  }

  function idleView(): FlowView {
    const stage = STAGES[0];
    return { phase: 'idle', stageIndex: 0, total, stage, arrow: 'none', prompt: '', hint: '', hold: 0, progress: 0, percent: 0, eyes: null, poseOk: false, remainSec: 0, done: false };
  }

  async function doCapture(): Promise<void> {
    if (!flow || capturing) return;
    capturing = true;
    let res;
    try {
      res = await ctx.recognition.captureEnrollment();
    } catch (e) {
      res = { ok: false, hint: `擷取時發生錯誤：${e instanceof Error ? e.message : String(e)}` } as const;
    }
    capturing = false;
    if (disposed || !flow) return;
    if (res.ok && res.embedding && res.embedding.length > 0) {
      const r = flow.commit(res.embedding, res.thumb, Date.now());
      if (r === 'ok') {
        flashOk();
        beep(flow.phase === 'done' ? 1175 : 880, flow.phase === 'done' ? 220 : 110);
      } else {
        beep(300, 260);
      }
    } else {
      flow.captureFailed(Date.now(), res.hint);
    }
  }

  function start(): void {
    if (disposed || running) return;
    const rc = ctx.settings.get().recognition;
    flow = createEnrollFlow(
      {
        stageCount: total,
        earMin: rc.earMin,
        eyeAsymmetryMax: rc.eyeAsymmetryMax ?? DEFAULT_EYE_ASYMMETRY_MAX,
        minFaceSizePct: rc.minFaceSizePct
      },
      o.reference ?? []
    );
    // 建檔服務端的角度檢查要放寬（要拍微轉頭 / 抬頭 / 低頭），並套用單眼門檻
    setEnrollOverrides({ angleRelax: 2.2, eyeAsymmetryMax: rc.eyeAsymmetryMax ?? DEFAULT_EYE_ASYMMETRY_MAX });
    flow.start(Date.now());
    doneNotified = false;
    running = true;
    lastKey = '';
    o.onRunningChange?.(true);
    beep(660, 70, 0.04); // 解鎖音訊（使用者剛按了按鈕）
    try {
      ctx.recognition.setMeshCapture?.(true);
    } catch {
      /* 忽略 */
    }
    loop();
  }

  unsubTel = ctx.recognition.onTelemetry((t) => {
    latest = t;
  });
  try {
    ctx.recognition.setMeshCapture?.(true); // 讓待機時也有網格疊層回饋
  } catch {
    /* 忽略 */
  }
  timer = setInterval(loop, 100);
  loop();

  return {
    ringEl,
    panelEl,
    start,
    resize(w, hh) {
      overlay?.resize(w, hh);
    },
    isRunning: () => running,
    dispose() {
      if (disposed) return;
      disposed = true;
      clearInterval(timer);
      clearTimeout(okTimer);
      unsubTel?.();
      setEnrollOverrides(null);
      try {
        ctx.recognition.setMeshCapture?.(false);
      } catch {
        /* 忽略 */
      }
      try {
        overlay?.dispose();
      } catch {
        /* 忽略 */
      }
      for (const el of [canvas, okBadge, pauseBadge, ringEl]) el.remove();
    }
  };
}
