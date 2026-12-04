/**
 * harness 專用的「假辨識服務」：約 5Hz 吐會變化的 telemetry、畫面會動的預覽畫布、可控光線情境。
 * （真實的 src/recognition 由 D 負責；其餘服務 harness 直接用專案真實實作。）
 */
import type {
  GateState,
  MockCameraControl,
  ModuleState,
  RecognitionEvent,
  RecognitionRunState,
  RecognitionService,
  RecognitionTelemetry,
  Repository,
  SettingsStore,
  Unsub
} from '../src/contracts';

export type Scenario = 'auto' | 'no-face' | 'far' | 'not-frontal' | 'eyes-closed' | 'not-gazing' | 'holding' | 'matching' | 'locked';
export type LightMode = 'normal' | 'dark' | 'bright' | 'backlit';

export interface FakeRecControl {
  /** 'auto' = 依序輪播所有情境；其他 = 固定在該情境 */
  scenario: Scenario;
  light: LightMode;
  /** true → 預覽元素自己用 CSS 鏡像（模擬 D 的實作可能這樣做） */
  selfMirror: boolean;
  /** telemetry 頻率 Hz（預設 5） */
  hz: number;
  /** false → getPreviewElement() 回 null */
  cameraOn: boolean;
  punchEnabled: boolean;
  telemetryEmits: number;
  reloadCalls: number;
  /** 最近一次 telemetry */
  last: RecognitionTelemetry | null;
  emitEvent(ev: RecognitionEvent): void;
  setRunState(s: RecognitionRunState, msg?: string): void;
  readonly canvas: HTMLCanvasElement;
}

const CYCLE: Array<{ s: Exclude<Scenario, 'auto'>; ms: number }> = [
  { s: 'no-face', ms: 2500 },
  { s: 'far', ms: 1500 },
  { s: 'not-frontal', ms: 1500 },
  { s: 'eyes-closed', ms: 1200 },
  { s: 'not-gazing', ms: 1200 },
  { s: 'holding', ms: 1600 },
  { s: 'matching', ms: 700 },
  { s: 'locked', ms: 2500 }
];

const wob = (t: number, f: number, a: number, ph = 0) => Math.sin(t * f + ph) * a;

export function createFakeRecognition(settings: SettingsStore, db: Repository): RecognitionService & { ctl: FakeRecControl } {
  const canvas = document.createElement('canvas');
  canvas.width = 320;
  canvas.height = 240;
  canvas.dataset.fakePreview = '1';
  const g = canvas.getContext('2d')!;

  let runState: RecognitionRunState = 'running';
  let errorMessage: string | undefined;
  let moduleState: ModuleState = 'standby';
  const evSubs = new Set<(e: RecognitionEvent) => void>();
  const telSubs = new Set<(t: RecognitionTelemetry) => void>();
  const rsSubs = new Set<(s: RecognitionRunState, m?: string) => void>();
  const msSubs = new Set<(s: ModuleState) => void>();

  let box: { x: number; y: number; w: number; h: number } | null = null;
  let sceneId = 'empty';
  let lastScore: number | undefined;
  let lastCand: string | undefined;
  let lastMatchedAt = -1;

  const ctl: FakeRecControl = {
    scenario: 'auto',
    light: 'normal',
    selfMirror: false,
    hz: 5,
    cameraOn: true,
    punchEnabled: true,
    telemetryEmits: 0,
    reloadCalls: 0,
    last: null,
    emitEvent: (ev) => evSubs.forEach((cb) => cb(ev)),
    setRunState: (s, m) => {
      runState = s;
      errorMessage = m;
      rsSubs.forEach((cb) => cb(s, m));
    },
    canvas
  };

  /* ───────── 預覽畫布（會動） ───────── */
  const LIGHTS: Record<LightMode, { bg: [number, number]; face: [number, number, number] }> = {
    normal: { bg: [105, 135], face: [205, 165, 135] },
    dark: { bg: [14, 30], face: [58, 44, 36] },
    bright: { bg: [225, 248], face: [255, 238, 222] },
    backlit: { bg: [225, 250], face: [42, 30, 26] }
  };
  function drawPreview(now: number) {
    const L = LIGHTS[ctl.light];
    const gr = g.createLinearGradient(0, 0, 320, 240);
    gr.addColorStop(0, `rgb(${L.bg[0]},${L.bg[0]},${L.bg[0] + 6})`);
    gr.addColorStop(1, `rgb(${L.bg[1]},${L.bg[1]},${L.bg[1] + 6})`);
    g.fillStyle = gr;
    g.fillRect(0, 0, 320, 240);
    // 背景移動的格線，讓畫面明顯在動
    g.strokeStyle = 'rgba(0,0,0,.08)';
    g.lineWidth = 1;
    const off = (now / 40) % 32;
    for (let x = -32; x < 352; x += 32) {
      g.beginPath();
      g.moveTo(x + off, 0);
      g.lineTo(x + off, 240);
      g.stroke();
    }
    if (box) {
      const bx = box.x * 320;
      const by = box.y * 240;
      const bw = box.w * 320;
      const bh = box.h * 240;
      g.fillStyle = `rgb(${L.face[0]},${L.face[1]},${L.face[2]})`;
      g.beginPath();
      g.ellipse(bx + bw / 2, by + bh / 2, bw / 2, bh / 2, 0, 0, Math.PI * 2);
      g.fill();
      g.fillStyle = 'rgba(0,0,0,.55)';
      g.beginPath();
      g.arc(bx + bw * 0.33, by + bh * 0.4, Math.max(2, bw * 0.06), 0, Math.PI * 2);
      g.arc(bx + bw * 0.67, by + bh * 0.4, Math.max(2, bw * 0.06), 0, Math.PI * 2);
      g.fill();
    }
    // 角落的「LIVE」小字（只是讓人知道這是假畫面）
    g.fillStyle = 'rgba(255,255,255,.7)';
    g.font = '10px sans-serif';
    g.fillText('FAKE CAM', 8, 14);
  }
  const drawTimer = setInterval(() => drawPreview(performance.now()), 83);

  /* ───────── 遙測 ───────── */
  const t0 = performance.now();
  function pickScenario(now: number): { s: Exclude<Scenario, 'auto'>; elapsed: number } {
    if (ctl.scenario !== 'auto') return { s: ctl.scenario, elapsed: (now - t0) % 100000 };
    const total = CYCLE.reduce((a, c) => a + c.ms, 0);
    let t = (now - t0) % total;
    for (const c of CYCLE) {
      if (t < c.ms) return { s: c.s, elapsed: t };
      t -= c.ms;
    }
    return { s: 'no-face', elapsed: 0 };
  }

  function tick() {
    if (telSubs.size === 0 && !ctl.cameraOn) return;
    const now = performance.now();
    const cfg = settings.get().recognition;
    const { s, elapsed } = pickScenario(now);
    const sec = now / 1000;
    const has = s !== 'no-face';
    let size = has ? 38 + wob(sec, 1.3, 3) : 0;
    let yaw = has ? wob(sec, 1.7, 5) : 0;
    let pitch = has ? wob(sec, 1.1, 4, 1) : 0;
    let roll = has ? wob(sec, 0.9, 5, 2) : 0;
    let ear = has ? 0.28 + wob(sec, 2.1, 0.02) : 0;
    let gaze = has ? 0.12 + Math.abs(wob(sec, 1.9, 0.07)) : 0;
    if (s === 'far') size = Math.max(6, cfg.minFaceSizePct * 0.55 + wob(sec, 1.4, 1.5));
    if (s === 'not-frontal') yaw = cfg.maxYawDeg * 1.7 + wob(sec, 2, 3);
    if (s === 'eyes-closed') ear = 0.06 + Math.abs(wob(sec, 3, 0.02));
    if (s === 'not-gazing') gaze = cfg.gazeMaxOffset * 2.1 + Math.abs(wob(sec, 2, 0.05));
    const earL = ear + wob(sec, 2.7, 0.012);
    const earR = ear + wob(sec, 2.3, 0.012, 1);
    const frontal = has && size >= cfg.minFaceSizePct && Math.abs(yaw) <= cfg.maxYawDeg && Math.abs(pitch) <= cfg.maxPitchDeg && Math.abs(roll) <= cfg.maxRollDeg;
    const eyesOpen = has && Math.min(earL, earR) >= cfg.earMin;
    const gazing = has && gaze <= cfg.gazeMaxOffset;
    let gate: GateState = 'no-face';
    let hold = 0;
    if (s === 'no-face') gate = 'no-face';
    else if (s === 'far' || size < cfg.minFaceSizePct) gate = 'far';
    else if (!frontal) gate = 'not-frontal';
    else if (!eyesOpen) gate = 'eyes-closed';
    else if (!gazing) gate = 'not-gazing';
    else if (s === 'holding') {
      gate = 'holding';
      hold = Math.min(cfg.gazeHoldMs - 1, (elapsed / 1500) * cfg.gazeHoldMs);
    } else if (s === 'matching') {
      gate = 'matching';
      hold = cfg.gazeHoldMs;
    } else if (s === 'locked') {
      gate = 'locked';
      hold = cfg.gazeHoldMs;
    } else {
      gate = 'holding';
      hold = Math.min(cfg.gazeHoldMs - 1, 120 + wob(sec, 3, 80) + 80);
    }
    if (gate === 'matching' && lastMatchedAt !== Math.floor((now - t0) / 8000)) {
      lastMatchedAt = Math.floor((now - t0) / 8000);
      lastScore = 0.55 + ((Math.sin(sec * 7) + 1) / 2) * 0.3;
      void db.listEmployees().then((l) => {
        lastCand = l[0]?.id;
      });
    }
    // 臉框
    if (has) {
      const h = size / 100;
      const w = h * 0.6;
      box = { x: 0.5 - w / 2 + wob(sec, 0.8, 0.03), y: 0.5 - h / 2 + wob(sec, 1.2, 0.02), w, h };
    } else box = null;
    const t: RecognitionTelemetry = {
      ts: Date.now(),
      fps: 5.6 + wob(sec, 0.7, 0.5),
      inferenceMs: 42 + wob(sec, 1.5, 8),
      faceCount: has ? 1 : 0,
      faceSizePct: has ? size : 0,
      yawDeg: yaw,
      pitchDeg: pitch,
      rollDeg: roll,
      earL: has ? earL : 0,
      earR: has ? earR : 0,
      gazeOffset: gaze,
      frontal,
      eyesOpen,
      gazing,
      gateState: gate,
      holdMs: hold,
      lastScore,
      lastCandidateId: lastCand,
      backend: 'webgl'
    };
    ctl.last = t;
    ctl.telemetryEmits++;
    telSubs.forEach((cb) => cb(t));
  }
  let tickTimer = setInterval(tick, 1000 / ctl.hz);
  let curHz = ctl.hz;
  const hzWatch = setInterval(() => {
    if (ctl.hz !== curHz) {
      curHz = ctl.hz;
      clearInterval(tickTimer);
      tickTimer = setInterval(tick, 1000 / Math.max(0.5, curHz));
    }
    const want = ctl.selfMirror ? 'scaleX(-1)' : '';
    if (canvas.style.transform !== want) canvas.style.transform = want;
  }, 250);
  drawPreview(0);

  const mock: MockCameraControl = {
    scenes: () => ['empty', 'alice-front', 'alice-away', 'bob-front'],
    setScene: async (id) => {
      sceneId = id;
    },
    currentScene: () => sceneId
  };

  const svc: RecognitionService & { ctl: FakeRecControl } = {
    ctl,
    get runState() {
      return runState;
    },
    get errorMessage() {
      return errorMessage;
    },
    async start() {
      ctl.setRunState('running');
    },
    stop() {
      ctl.setRunState('stopped');
    },
    setPunchEnabled(v) {
      ctl.punchEnabled = v;
    },
    async reloadGallery() {
      ctl.reloadCalls++;
    },
    setDetectMode() {},
    onEvent(cb): Unsub {
      evSubs.add(cb);
      return () => evSubs.delete(cb);
    },
    onTelemetry(cb): Unsub {
      telSubs.add(cb);
      return () => telSubs.delete(cb);
    },
    onRunState(cb): Unsub {
      rsSubs.add(cb);
      return () => rsSubs.delete(cb);
    },
    onModuleState(cb): Unsub {
      msSubs.add(cb);
      return () => msSubs.delete(cb);
    },
    get moduleState() {
      return moduleState;
    },
    async captureEnrollment() {
      return { ok: false, reason: 'no-face', hint: '（harness 假辨識，不支援建檔）' };
    },
    getPreviewElement() {
      return ctl.cameraOn ? canvas : null;
    },
    getLastMesh() {
    return null;
  },
  getMeshTriangles() {
    return null;
  },
  getLastFaceBox() {
      return box ? { ...box } : null;
    },
    mock,
    diagnostics() {
      return { backend: 'webgl', modelsLoaded: true, cameraLabel: 'Fake Camera (harness)', resolution: '640×480', humanVersion: '3.3.6' };
    }
  };
  void msSubs;
  void clearInterval;
  void drawTimer;
  void hzWatch;
  return svc;
}

