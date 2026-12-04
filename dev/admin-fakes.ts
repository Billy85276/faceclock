/**
 * 後台「員工 / 打卡紀錄」harness 專用假件：只替換尚不存在或不適合在 harness 使用的服務
 * （辨識服務、Kiosk、Power、Speech、PunchService）。資料層（db/settings）用專案真實實作。
 */
import type {
  EnrollFailReason,
  EnrollmentCapture,
  GateState,
  MockCameraControl,
  ModuleState,
  RecognitionRunState,
  RecognitionService,
  RecognitionTelemetry,
  SettingsStore,
  Unsub
} from '../src/contracts';

export type FakeMode = 'good' | 'noface' | 'far' | 'closed' | 'turned' | 'multi';

export interface FakeRecControl {
  mode: FakeMode;
  /** 相機是否「已啟動」（false → getPreviewElement 回 null，模擬相機未啟動） */
  cameraOn: boolean;
  /** 預覽元素是否像真實服務一樣用 CSS 鏡像（scaleX(-1)）；臉框座標仍是來源影像座標 */
  mirror: boolean;
  /** 若為 true，captureEnrollment 一律失敗（reason 由 mode 決定） */
  captureCalls: number;
  reloadCalls: number;
  startCalls: number;
  /** captureEnrollment 的人工延遲 */
  captureDelayMs: number;
  /** 預覽元素目前掛在哪（供測試驗證「離開後有放回」） */
  home: HTMLElement;
}

function rand1024(seed: number): number[] {
  // 可重現的偽隨機向量（不需真的像人臉）
  let s = (seed * 2654435761) >>> 0;
  const out: number[] = [];
  for (let i = 0; i < 1024; i++) {
    s = (s * 1664525 + 1013904223) >>> 0;
    out.push(Number(((s / 4294967296) * 2 - 1).toFixed(5)));
  }
  return out;
}

export function makeThumb(label: string, hue: number): string {
  const c = document.createElement('canvas');
  c.width = 96;
  c.height = 72;
  const g = c.getContext('2d')!;
  const grad = g.createLinearGradient(0, 0, 96, 72);
  grad.addColorStop(0, `hsl(${hue} 70% 62%)`);
  grad.addColorStop(1, `hsl(${(hue + 50) % 360} 65% 40%)`);
  g.fillStyle = grad;
  g.fillRect(0, 0, 96, 72);
  g.fillStyle = 'rgba(255,255,255,.85)';
  g.beginPath();
  g.arc(48, 30, 17, 0, Math.PI * 2);
  g.fill();
  g.fillRect(26, 50, 44, 22);
  g.fillStyle = '#fff';
  g.font = 'bold 14px sans-serif';
  g.textAlign = 'center';
  g.fillText(label, 48, 68);
  return c.toDataURL('image/jpeg', 0.7);
}

const HINTS: Record<FakeMode, { reason: EnrollFailReason; hint: string } | null> = {
  good: null,
  noface: { reason: 'no-face', hint: '沒有看到臉，請正對鏡頭' },
  far: { reason: 'too-small', hint: '臉太小了，請靠近一點' },
  closed: { reason: 'eyes-closed', hint: '請睜開眼睛' },
  turned: { reason: 'not-frontal', hint: '請把臉轉正，面向鏡頭' },
  multi: { reason: 'multi-face', hint: '畫面中有多張臉，請只留一個人' }
};

export function createFakeRecognition(settings: SettingsStore, opts: { cameraOn?: boolean; mirror?: boolean } = {}): RecognitionService & { ctl: FakeRecControl } {
  const home = document.createElement('div');
  home.id = 'fake-camera-home';
  home.style.cssText = 'position:fixed;left:-9999px;top:0;width:10px;height:10px;overflow:hidden';
  document.body.append(home);

  const ctl: FakeRecControl = {
    mode: 'good',
    cameraOn: opts.cameraOn ?? true,
    mirror: opts.mirror ?? false,
    captureCalls: 0,
    reloadCalls: 0,
    startCalls: 0,
    captureDelayMs: 140,
    home
  };

  const canvas = document.createElement('canvas');
  canvas.width = 640;
  canvas.height = 480;
  canvas.id = 'fake-camera';
  canvas.style.cssText = 'display:none;width:100%;height:100%';
  home.append(canvas);
  const g = canvas.getContext('2d')!;
  let tFrame = 0;
  function draw(): void {
    tFrame++;
    const grad = g.createLinearGradient(0, 0, 640, 480);
    grad.addColorStop(0, '#324a6d');
    grad.addColorStop(1, '#101a2b');
    g.fillStyle = grad;
    g.fillRect(0, 0, 640, 480);
    g.fillStyle = 'rgba(255,255,255,.08)';
    for (let i = 0; i < 8; i++) g.fillRect(i * 80, 0, 2, 480);
    // 「人臉」：來源座標 x 偏左（鏡像時會顯示在右邊，方便肉眼驗證臉框有跟著鏡像）
    const b = faceBox();
    if (b) {
      g.fillStyle = '#e8c4a0';
      g.beginPath();
      g.ellipse((b.x + b.w / 2) * 640, (b.y + b.h / 2) * 480, (b.w / 2) * 640, (b.h / 2) * 480, 0, 0, Math.PI * 2);
      g.fill();
      g.fillStyle = '#222';
      const ey = (b.y + b.h * 0.4) * 480;
      g.fillRect((b.x + b.w * 0.28) * 640, ey, 14, ctl.mode === 'closed' ? 2 : 8);
      g.fillRect((b.x + b.w * 0.62) * 640, ey, 14, ctl.mode === 'closed' ? 2 : 8);
    }
    g.fillStyle = '#fff';
    g.font = 'bold 28px sans-serif';
    g.fillText('FAKE CAMERA 假鏡頭', 24, 44);
    g.font = '18px monospace';
    g.fillText(`mode=${ctl.mode}  frame=${tFrame}`, 24, 72);
  }
  function faceBox(): { x: number; y: number; w: number; h: number } | null {
    const wob = Math.sin(tFrame / 6) * 0.01;
    switch (ctl.mode) {
      case 'noface':
        return null;
      case 'far':
        return { x: 0.2 + wob, y: 0.35, w: 0.1, h: 0.14 };
      default:
        return { x: 0.18 + wob, y: 0.2, w: 0.3, h: 0.5 };
    }
  }
  draw();
  setInterval(draw, 160);

  const runCbs = new Set<(s: RecognitionRunState, m?: string) => void>();
  const telCbs = new Set<(t: RecognitionTelemetry) => void>();
  const modCbs = new Set<(s: ModuleState) => void>();
  let runState: RecognitionRunState = ctl.cameraOn ? 'running' : 'stopped';

  function applyCamera(): void {
    canvas.style.transform = ctl.mirror ? 'scaleX(-1)' : '';
    canvas.style.display = ctl.cameraOn ? 'block' : 'none';
  }
  applyCamera();

  function telemetry(): RecognitionTelemetry {
    const m = ctl.mode;
    const gate: GateState = m === 'noface' ? 'no-face' : m === 'far' ? 'far' : m === 'closed' ? 'eyes-closed' : m === 'turned' ? 'not-frontal' : 'holding';
    return {
      ts: Date.now(),
      fps: 6,
      inferenceMs: 42,
      faceCount: m === 'noface' ? 0 : m === 'multi' ? 2 : 1,
      faceSizePct: m === 'far' ? 9 : m === 'noface' ? 0 : 48,
      yawDeg: m === 'turned' ? 31 : 3,
      pitchDeg: -2,
      rollDeg: 1,
      earL: m === 'closed' ? 0.05 : 0.28,
      earR: m === 'closed' ? 0.05 : 0.28,
      gazeOffset: 0.1,
      frontal: m !== 'turned',
      eyesOpen: m !== 'closed',
      gazing: true,
      gateState: gate,
      holdMs: 0,
      backend: 'fake'
    };
  }
  setInterval(() => {
    if (!ctl.cameraOn || telCbs.size === 0) return;
    const t = telemetry();
    for (const cb of [...telCbs]) cb(t);
  }, 160);

  const rec = {
    ctl,
    get runState(): RecognitionRunState {
      return runState;
    },
    get errorMessage(): string | undefined {
      return runState === 'error' ? '（假）相機權限被拒' : undefined;
    },
    async start(): Promise<void> {
      ctl.startCalls++;
      runState = 'loading';
      for (const cb of [...runCbs]) cb(runState);
      await new Promise((r) => setTimeout(r, 350));
      ctl.cameraOn = true;
      applyCamera();
      runState = 'running';
      for (const cb of [...runCbs]) cb(runState);
    },
    stop(): void {
      ctl.cameraOn = false;
      applyCamera();
      runState = 'stopped';
      for (const cb of [...runCbs]) cb(runState);
    },
    setPunchEnabled(): void {},
    async reloadGallery(): Promise<void> {
      ctl.reloadCalls++;
    },
    setDetectMode(): void {},
    onEvent(): Unsub {
      return () => undefined;
    },
    onTelemetry(cb: (t: RecognitionTelemetry) => void): Unsub {
      telCbs.add(cb);
      return () => telCbs.delete(cb);
    },
    onRunState(cb: (s: RecognitionRunState, m?: string) => void): Unsub {
      runCbs.add(cb);
      return () => runCbs.delete(cb);
    },
    onModuleState(cb: (s: ModuleState) => void): Unsub {
      modCbs.add(cb);
      return () => modCbs.delete(cb);
    },
    moduleState: 'standby' as ModuleState,
    async captureEnrollment(): Promise<EnrollmentCapture> {
      ctl.captureCalls++;
      await new Promise((r) => setTimeout(r, ctl.captureDelayMs));
      const fail = HINTS[ctl.mode];
      if (fail) return { ok: false, reason: fail.reason, hint: fail.hint };
      if (!ctl.cameraOn) return { ok: false, reason: 'not-running' };
      const n = ctl.captureCalls;
      return {
        ok: true,
        embedding: rand1024(n),
        thumb: makeThumb(`#${n}`, (n * 67) % 360),
        quality: { yawDeg: 3, pitchDeg: -2, faceSizePct: 48, ear: 0.28, score: 0.92 }
      };
    },
    getPreviewElement(): HTMLCanvasElement | null {
      return ctl.cameraOn ? canvas : null;
    },
    getLastMesh() {
    return null;
  },
  getMeshTriangles() {
    return null;
  },
  getLastFaceBox(): { x: number; y: number; w: number; h: number } | null {
      return ctl.cameraOn ? faceBox() : null;
    },
    mock: null as MockCameraControl | null,
    diagnostics() {
      return { backend: 'fake', modelsLoaded: true, cameraLabel: 'Fake', resolution: '640x480' };
    }
  };
  void settings;
  return rec as unknown as RecognitionService & { ctl: FakeRecControl };
}

