/**
 * RecognitionService 實作：相機 → 推論迴圈 → 指標 → 閘門 → description → 1:N 比對 → 事件 / telemetry。
 * 流程與參數意義見 docs/RECOGNITION.md。
 */
import type {
  BenchmarkOptions,
  BenchmarkReport,
  EnrollmentCapture,
  FaceMeshSnapshot,
  Logger,
  MatchResultInfo,
  ModuleState,
  PaceInfo,
  RecognitionEvent,
  RecognitionRunState,
  RecognitionService,
  RecognitionTelemetry,
  Repository,
  SettingsStore,
  Unsub,
  GateState
} from '../contracts';
import { createCamera, type CameraLike } from './camera';
import { createMockCamera, type MockCamera } from './mock-camera';
import { createEngine, type DetectedFace, type Engine } from './engine';
import { DEFAULT_GATE_EYE_ASYMMETRY_MAX } from './eye-check';
import { GateMachine, sortByArea, type GateOutput, type GateParams } from './gate';
import { Matcher, checkIdentityChange, l2normalize } from './matcher';
import { EarSmoother, computeFaceMetrics, type FaceMetrics, type FrameSize } from './metrics';
import { evaluateEnrollment, makeThumb, roundEmbedding } from './enroll';
import { DEFAULT_EYE_MIN_CONTRAST, measureEyeContrast } from './eye-visibility';
import { IRIS_LEFT_IMG, IRIS_RIGHT_IMG, MESH_MAX_POINTS, convertMesh, meshZScale } from './mesh-snapshot';
import { decideWait, isFaceActiveState, shouldBoost, targetFps } from './pacing';
import { DEFAULT_BENCH_BACKENDS } from './backends';

export interface RecognitionDeps {
  settings: SettingsStore;
  db: Repository;
  log: Logger;
}

const SUCCESS_HOLD_MS = 1200;
const TELEMETRY_UI_INTERVAL_MS = 200; // 後台調參頁約 5Hz
const LOG_FACE_INTERVAL_MS = 1000; // 有臉時每秒最多 1 筆
const LOG_IDLE_INTERVAL_MS = 5000; // 無臉心跳
const CAPTURE_TIMEOUT_MS = 4000;
const GALLERY_DEBOUNCE_MS = 300;
const MAX_CONSECUTIVE_FAILURES = 5;
const RECENT_WINDOW_MS = 2500; // 建檔「最近幾幀」的時間窗
const RECENT_FRAMES = 3; // 含目前這幀（低幀率時；高幀率會依幀率放大，見 loop）
const EAR_WINDOW_MS = 400; // EAR 平滑至少涵蓋這麼久（高幀率時不會因為 3 幀只有 100ms 而失去眨眼容忍）
const BENCH_DEFAULT_FRAMES = 24;
const BENCH_DEFAULT_WARMUP = 3;
const BENCH_DEFAULT_MAX_MS = 25_000;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const r1 = (v: number) => (Number.isFinite(v) ? Math.round(v * 10) / 10 : v);
const r2 = (v: number) => (Number.isFinite(v) ? Math.round(v * 100) / 100 : v);
const r3 = (v: number) => (Number.isFinite(v) ? Math.round(v * 1000) / 1000 : v);

interface FrameCtx {
  ts: number; // performance.now() 取幀時間
  canvas: HTMLCanvasElement;
  frame: FrameSize;
  faces: FaceMetrics[];
  /** 這一幀之前最近幾幀的最大臉指標（建檔要求最近幾幀都睜眼；不含這一幀） */
  recent: FaceMetrics[];
}

interface PendingCapture {
  resolve: (c: EnrollmentCapture) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** description 階段（同一幀）取面積最大且有向量的那張臉。 */
function pickLargestWithEmbedding(faces: DetectedFace[], frame: FrameSize): { face: DetectedFace; metrics: FaceMetrics } | null {
  let best: { face: DetectedFace; metrics: FaceMetrics } | null = null;
  for (const face of faces) {
    if (!face.embedding?.length) continue;
    const metrics = computeFaceMetrics(face, frame);
    if (!metrics) continue;
    if (!best || metrics.areaPct > best.metrics.areaPct) best = { face, metrics };
  }
  return best;
}

function wantMock(settings: SettingsStore): boolean {
  try {
    if (new URLSearchParams(location.search).get('mockCam') === '1') return true;
  } catch {
    /* ignore */
  }
  return settings.get().recognition.cameraSource === 'mock';
}

export function createRecognitionService(deps: RecognitionDeps): RecognitionService {
  const { settings, db, log } = deps;

  const cfg = () => settings.get().recognition;
  const gateParams = (): GateParams => {
    const r = cfg();
    return {
      minFaceSizePct: r.minFaceSizePct,
      maxYawDeg: r.maxYawDeg,
      maxPitchDeg: r.maxPitchDeg,
      maxRollDeg: r.maxRollDeg,
      earMin: r.earMin,
      eyeAsymmetryMax: r.gateEyeAsymmetryMax ?? DEFAULT_GATE_EYE_ASYMMETRY_MAX,
      gazeMaxOffset: r.gazeMaxOffset,
      gazeHoldMs: r.gazeHoldMs,
      graceMs: r.graceMs,
      rearmAbsentMs: r.rearmAbsentMs,
      eyeMinContrast: r.eyeMinContrast ?? DEFAULT_EYE_MIN_CONTRAST,
      // 裝置很慢（幀間隔 > 1s）時，放寬「取樣中斷」判定，否則永遠累計不到 gazeHoldMs
      staleGapMs: Math.max(1000, infEma * 2.5)
    };
  };

  const gate = new GateMachine(gateParams);
  const matcher = new Matcher();
  const earSmoother = new EarSmoother(3, 2500, EAR_WINDOW_MS);
  const engine: Engine = createEngine({ log, getBackendPref: () => cfg().backend });

  /* ───── 狀態 ───── */
  let runState: RecognitionRunState = 'stopped';
  let errorMessage: string | undefined;
  let moduleState: ModuleState = 'standby';
  let camera: CameraLike = makeCamera();
  let loopToken = 0;
  let startPromise: Promise<void> | null = null;
  // 預設啟用（後台開啟時 admin-shell 會 setPunchEnabled(false)、關閉時還原）
  let punchEnabled = true;
  let detectMode: 'active' | 'idle' = 'active';
  let successUntil = 0;
  let successTimer: ReturnType<typeof setTimeout> | null = null;
  let lastCameraError: string | undefined;
  let lastScore: number | undefined;
  let lastCandidateId: string | undefined;
  let lastUnknownEventTs = -Infinity;
  /** 觸發本次 locked 的那個人的向量（換人偵測用；未登錄者也有） */
  let lockedRef: Float32Array | null = null;
  let lastRecheckAt = 0;
  let lastGateState: GateState = 'no-face';
  let lastBox: { x: number; y: number; w: number; h: number; at: number } | null = null;
  let fpsEma = 0;
  let infEma = 0;
  let lastFrameAt = 0;
  let overBudget = false;
  /** 配速：最近一次「有人臉狀態」的時間（boost 臉剛離開的緩衝用）、每幀忙碌毫秒 EMA、最近一次配速決策 */
  let lastFaceActiveAt = 0;
  let busyEma = 0;
  let lastPace: PaceInfo | undefined;
  /** 效能檢測：進行中旗標 / 取消旗標 / 世代（防止檢測前就送出的觸發在檢測後用過期畫面打卡） */
  let benchActive = false;
  let benchCancelled = false;
  let benchEpoch = 0;
  let galleryTimer: ReturnType<typeof setTimeout> | null = null;
  let unsubDb: Unsub | null = null;
  let unsubSettings: Unsub | null = null;
  let unsubCamera: Unsub | null = null;
  const pendingCaptures: PendingCapture[] = [];
  /** 最近幾幀的「最大臉」指標（建檔時要求最近幾幀都睜眼） */
  let recentPrimary: Array<{ ts: number; m: FaceMetrics }> = [];
  let work: HTMLCanvasElement | null = null;
  let workCtx: CanvasRenderingContext2D | null = null;

  /* ───── 臉部網格擷取（檢測模式；預設關閉＝零額外成本） ───── */
  let meshCapture = false;
  /** 可重用的緩衝（478 點 × xyz），不會每幀配置新陣列 */
  const meshBuf = new Float32Array(MESH_MAX_POINTS * 3);
  const meshBox = { x: 0, y: 0, w: 0, h: 0 };
  const meshIrisL = { x: 0, y: 0 };
  const meshIrisR = { x: 0, y: 0 };
  let meshViews: ArrayLike<number> | null = null;
  let meshViewN = 0;
  let meshAt = 0;
  let meshValid = false;
  const meshSnap: FaceMeshSnapshot = {
    ts: 0,
    points: meshBuf,
    box: meshBox,
    irisL: meshIrisL,
    irisR: meshIrisR,
    yawDeg: 0,
    pitchDeg: 0,
    rollDeg: 0,
    frameAspect: 1
  };
  let triCache: ArrayLike<number> | null = null;

  const eventCbs = new Set<(ev: RecognitionEvent) => void>();
  const matchCbs = new Set<(r: MatchResultInfo) => void>();
  const meshCbs = new Set<(m: FaceMeshSnapshot | null) => void>();
  const telemetryCbs = new Set<(t: RecognitionTelemetry) => void>();
  const runStateCbs = new Set<(s: RecognitionRunState, m?: string) => void>();
  const moduleCbs = new Set<(s: ModuleState) => void>();

  let lastUiTelemetryAt = 0;
  let lastLogAt = 0;

  function makeCamera(): CameraLike {
    if (wantMock(settings)) {
      const r = settings.get().recognition;
      let scene: string | undefined;
      let noise = true;
      try {
        const q = new URLSearchParams(location.search);
        scene = q.get('mockScene') ?? undefined;
        noise = q.get('mockNoise') !== '0'; // ?mockNoise=0 關閉微抖動/雜訊
      } catch {
        /* ignore */
      }
      return createMockCamera({ log, width: r.camera.width, height: r.camera.height, initialScene: scene, noise });
    }
    return createCamera({ log, getConfig: () => settings.get().recognition.camera });
  }

  /* ───── 狀態廣播 ───── */
  function emitModule(next: ModuleState) {
    if (next === moduleState) return;
    moduleState = next;
    for (const cb of [...moduleCbs]) safe(() => cb(next));
  }
  function computeModuleState(gs: GateState): ModuleState {
    if (runState === 'error') return 'error';
    if (performance.now() < successUntil) return 'success';
    if (gs === 'holding' || gs === 'matching') return 'sensing';
    return 'standby';
  }
  function setRunState(s: RecognitionRunState, message?: string) {
    if (runState === s && errorMessage === message) return;
    runState = s;
    errorMessage = s === 'error' ? message : undefined;
    log[s === 'error' ? 'error' : 'info']('recognition', `runState → ${s}${message ? `：${message}` : ''}`);
    for (const cb of [...runStateCbs]) safe(() => cb(s, message));
    emitModule(computeModuleState(lastGateState));
  }
  function safe(fn: () => void) {
    try {
      fn();
    } catch (e) {
      log.error('recognition', 'listener 例外', String((e as Error)?.message ?? e));
    }
  }
  function flashSuccess() {
    successUntil = performance.now() + SUCCESS_HOLD_MS;
    emitModule('success');
    if (successTimer) clearTimeout(successTimer);
    successTimer = setTimeout(() => {
      successTimer = null;
      emitModule(computeModuleState(lastGateState));
    }, SUCCESS_HOLD_MS + 20);
  }

  /* ───── 比對庫 ───── */
  async function reloadGallery(): Promise<void> {
    try {
      const list = await db.listEmployees();
      const n = matcher.load(list);
      log.info('recognition', `比對庫已載入 ${n} 位員工 / ${matcher.vectorCount} 筆向量`);
    } catch (e) {
      log.error('recognition', '載入員工特徵失敗（沿用舊比對庫）', String((e as Error)?.message ?? e));
    }
  }
  function scheduleGalleryReload() {
    if (galleryTimer) clearTimeout(galleryTimer);
    galleryTimer = setTimeout(() => {
      galleryTimer = null;
      void reloadGallery();
    }, GALLERY_DEBOUNCE_MS);
  }

  /* ───── 取幀 ───── */
  function grabFrame(): { canvas: HTMLCanvasElement; frame: FrameSize } | null {
    const srcW = camera.width();
    const srcH = camera.height();
    if (!srcW || !srcH) return null;
    const cam = cfg().camera;
    const cap = Math.max(cam.width, cam.height, 320);
    const scale = Math.min(1, cap / Math.max(srcW, srcH));
    const w = Math.max(2, Math.round(srcW * scale));
    const h = Math.max(2, Math.round(srcH * scale));
    if (!work) {
      work = document.createElement('canvas');
      workCtx = null;
    }
    if (work.width !== w || work.height !== h) {
      work.width = w;
      work.height = h;
      workCtx = null;
    }
    if (!workCtx) workCtx = work.getContext('2d', { willReadFrequently: true }); // 之後要讀眼睛區域像素
    if (!workCtx) return null;
    workCtx.drawImage(camera.element, 0, 0, w, h);
    return { canvas: work, frame: { width: w, height: h } };
  }

  /** 把最大臉的網格轉成顯示座標快照（只在 meshCapture 開啟時呼叫） */
  function captureMesh(mesh: DetectedFace['meshRaw'], m: FaceMetrics, frame: FrameSize) {
    const mirror = cfg().camera.mirror;
    const n = convertMesh(meshBuf, mesh, { mirror, zScale: meshZScale(m.box.w, m.box.h, frame.width, frame.height) });
    if (n < 468) {
      meshValid = false;
      return;
    }
    if (!meshViews || meshViewN !== n) {
      meshViews = n === MESH_MAX_POINTS ? meshBuf : meshBuf.subarray(0, n * 3);
      meshViewN = n;
      meshSnap.points = meshViews;
    }
    const b = m.box;
    meshBox.x = mirror ? 1 - b.x - b.w : b.x;
    meshBox.y = b.y;
    meshBox.w = b.w;
    meshBox.h = b.h;
    if (n >= 478) {
      // 影像左側虹膜 473 / 右側 468 → 顯示座標下 x 較小者為 irisL
      const a = IRIS_LEFT_IMG * 3;
      const c = IRIS_RIGHT_IMG * 3;
      const leftFirst = meshBuf[a] <= meshBuf[c];
      const l = leftFirst ? a : c;
      const r = leftFirst ? c : a;
      meshIrisL.x = meshBuf[l];
      meshIrisL.y = meshBuf[l + 1];
      meshIrisR.x = meshBuf[r];
      meshIrisR.y = meshBuf[r + 1];
      meshSnap.irisL = meshIrisL;
      meshSnap.irisR = meshIrisR;
    } else {
      meshSnap.irisL = undefined;
      meshSnap.irisR = undefined;
    }
    meshSnap.ts = Date.now();
    meshSnap.yawDeg = r1(m.yawDeg);
    meshSnap.pitchDeg = r1(m.pitchDeg);
    meshSnap.rollDeg = r1(m.rollDeg);
    meshSnap.frameAspect = frame.height > 0 ? frame.width / frame.height : 1;
    meshAt = performance.now();
    meshValid = true;
  }

  /* ───── Telemetry ───── */
  function buildTelemetry(out: GateOutput, inferenceMs: number): RecognitionTelemetry {
    const p = out.primary;
    return {
      ts: Date.now(),
      fps: r1(fpsEma),
      inferenceMs: Math.round(inferenceMs),
      faceCount: out.faceCount,
      faceSizePct: p ? r1(p.sizePct) : 0,
      yawDeg: p ? r1(p.yawDeg) : 0,
      pitchDeg: p ? r1(p.pitchDeg) : 0,
      rollDeg: p ? r1(p.rollDeg) : 0,
      earL: p ? r3(p.earL) : 0,
      earR: p ? r3(p.earR) : 0,
      ear: p ? r3((p.earL + p.earR) / 2) : 0,
      eyeContrast: p?.eyeContrast !== undefined ? r1(p.eyeContrast) : undefined,
      gazeOffset: p ? (Number.isFinite(p.gazeOffset) ? r3(p.gazeOffset) : 9.99) : 0,
      frontal: out.frontal,
      eyesOpen: out.eyesOpen,
      gazing: out.gazing,
      eyeAsym: p && Number.isFinite(p.earL) && Number.isFinite(p.earR) ? r3(Math.abs(p.earL - p.earR)) : undefined,
      eyeFail: out.eyeCheck && !out.eyeCheck.ok ? { left: out.eyeCheck.left === 'bad', right: out.eyeCheck.right === 'bad', reason: out.eyeCheck.reason ?? 'unknown' } : undefined,
      gateState: out.state,
      holdMs: Math.round(out.holdMs),
      lastScore,
      lastCandidateId,
      backend: engine.info().backend,
      multiFace: out.ambiguous || undefined,
      pace: lastPace,
      gazeH: p && p.gazeH !== undefined ? (Number.isFinite(p.gazeH) ? r3(p.gazeH) : 9.99) : undefined,
      gazeV: p && p.gazeV !== undefined ? (Number.isFinite(p.gazeV) ? r3(p.gazeV) : 9.99) : undefined,
      graceActive: out.inGrace || undefined,
      holdSamples: out.holdSamples,
      needSamples: out.needSamples
    };
  }

  function logTelemetry(t: RecognitionTelemetry, force = false, extra?: Record<string, unknown>) {
    const now = performance.now();
    const interval = t.faceCount > 0 ? LOG_FACE_INTERVAL_MS : LOG_IDLE_INTERVAL_MS;
    const stateChanged = t.gateState !== lastGateState;
    if (!force && !stateChanged && now - lastLogAt < interval) return;
    lastLogAt = now;
    // 注意：絕不放向量 / 縮圖
    log.telemetry('face', {
      fps: t.fps,
      inf: t.inferenceMs,
      faces: t.faceCount,
      size: t.faceSizePct,
      yaw: t.yawDeg,
      pitch: t.pitchDeg,
      roll: t.rollDeg,
      earL: t.earL,
      earR: t.earR,
      contrast: t.eyeContrast,
      gaze: t.gazeOffset,
      frontal: t.frontal,
      eyes: t.eyesOpen,
      asym: t.eyeAsym,
      eyeFail: t.eyeFail ? `${t.eyeFail.left ? 'L' : ''}${t.eyeFail.right ? 'R' : ''}:${t.eyeFail.reason}` : undefined,
      gazing: t.gazing,
      gate: t.gateState,
      hold: t.holdMs,
      gh: t.gazeH,
      gv: t.gazeV,
      grace: t.graceActive,
      multi: t.multiFace,
      score: t.lastScore,
      cand: t.lastCandidateId,
      backend: t.backend,
      lim: t.pace?.limit,
      boost: t.pace?.boosted || undefined,
      ...extra
    });
  }

  /* ───── 閘門通過後：description → 比對 → 事件 ───── */
  async function handleTrigger(token: number, fc: FrameCtx, out: GateOutput, inferenceMs: number) {
    const t0 = performance.now();
    const ep = benchEpoch;
    const r = await engine.detect(fc.canvas, { describe: true });
    if (token !== loopToken) return;
    if (ep !== benchEpoch || benchActive) {
      // 排隊期間跑過效能檢測：這一幀已過期，不可用它打卡
      gate.reset();
      return;
    }
    const face = pickLargestWithEmbedding(r.faces, fc.frame)?.face;
    if (!face?.embedding) {
      log.warn('recognition', '閘門通過但 description 階段沒有取得向量，放棄本次並重新武裝');
      gate.reset();
      return;
    }
    const rc = cfg();
    lockedRef = l2normalize(face.embedding);
    lastRecheckAt = performance.now();
    const res = matcher.match(face.embedding as number[], { threshold: rc.matchThreshold, margin: rc.matchMargin });
    lastScore = r3(res.score);
    lastCandidateId = res.bestCandidateId;
    const descMs = Math.round(performance.now() - t0);
    const tel = buildTelemetry({ ...out, state: 'matching' }, inferenceMs);
    tel.lastScore = lastScore;
    tel.lastCandidateId = lastCandidateId;
    const base = {
      score: lastScore,
      second: r3(res.secondScore),
      margin: r3(res.margin),
      cand: res.bestCandidateId,
      reason: res.reason,
      descMs,
      gallery: matcher.size
    };
    const ts = Date.now();

    if (res.employeeId) {
      logTelemetry(tel, true, { match: 'hit', employeeId: res.employeeId, ...base, emitted: punchEnabled });
      emitMatch({ ts, employeeId: res.employeeId, score: lastScore, bestCandidateId: res.bestCandidateId, emitted: punchEnabled });
      if (punchEnabled) {
        emit({ source: 'face', ts, employeeId: res.employeeId, score: lastScore, bestCandidateId: res.bestCandidateId });
        flashSuccess();
      }
      return;
    }
    // 未登錄
    const sinceUnknown = performance.now() - lastUnknownEventTs;
    const suppressed = sinceUnknown < rc.unknownCooldownMs;
    logTelemetry(tel, true, { match: 'unknown', ...base, emitted: punchEnabled && !suppressed, suppressed: suppressed || undefined });
    emitMatch({ ts, employeeId: null, score: lastScore, bestCandidateId: res.bestCandidateId, emitted: punchEnabled && !suppressed });
    if (punchEnabled && !suppressed) {
      lastUnknownEventTs = performance.now();
      emit({ source: 'face', ts, employeeId: null, score: lastScore, bestCandidateId: res.bestCandidateId });
    }
  }

  function emit(ev: RecognitionEvent) {
    for (const cb of [...eventCbs]) safe(() => cb(ev));
  }
  function emitMatch(r: MatchResultInfo) {
    if (!matchCbs.size) return;
    for (const cb of [...matchCbs]) safe(() => cb(r));
  }

  /**
   * locked 期間偵測換人：A 打完卡還站著、B 貼上來接替（畫面一直有臉，沒有空窗）時，
   * 每隔 identityRecheckMs 在最大臉上跑一次 description，與觸發當下的向量比；明顯不像 → 重新武裝，
   * 新的臉走正常閘門流程（正臉＋睜眼＋凝視保持後才觸發），不是直接觸發。
   * 只在 locked＋有夠大的臉時才跑；迴圈是序列的（推論忙碌時根本不會走到這裡）；慢裝置間隔 ≥ 3×平均推論時間。
   */
  async function recheckIdentity(token: number, fc: FrameCtx, out: GateOutput, inferenceMs: number) {
    const rc = cfg();
    const every = rc.identityRecheckMs ?? 1500;
    if (!lockedRef || every <= 0) return;
    const p = out.primary;
    if (!p || p.sizePct < rc.minFaceSizePct) return;
    if (performance.now() - lastRecheckAt < Math.max(every, infEma * 3)) return;
    lastRecheckAt = performance.now();
    const t0 = performance.now();
    const ep = benchEpoch;
    const r = await engine.detect(fc.canvas, { describe: true });
    if (token !== loopToken) return;
    if (ep !== benchEpoch || benchActive) return;
    lastRecheckAt = performance.now();
    const best = pickLargestWithEmbedding(r.faces, fc.frame);
    if (!best?.face.embedding || !lockedRef) return;
    const chk = checkIdentityChange(lockedRef, best.face.embedding, rc.matchThreshold);
    logTelemetry(buildTelemetry(out, inferenceMs), true, { recheck: true, sim: r3(chk.similarity), thr: r3(chk.threshold), changed: chk.changed, descMs: Math.round(performance.now() - t0) });
    if (chk.changed) {
      log.info('recognition', `locked 期間偵測到換人（相似度 ${r3(chk.similarity)} < ${r3(chk.threshold)}），重新武裝`);
      lockedRef = null;
      gate.reset();
    }
  }

  /* ───── 建檔：在「目前最新一幀」處理 ───── */
  async function serveCaptures(token: number, fc: FrameCtx) {
    if (!pendingCaptures.length) return;
    const waiting = pendingCaptures.splice(0);
    for (const p of waiting) clearTimeout(p.timer);
    const rc = cfg();
    const check = evaluateEnrollment(fc.faces, rc, fc.recent);
    let result: EnrollmentCapture;
    if (!check.ok || !check.face) {
      result = { ok: false, reason: check.reason, hint: check.hint };
    } else {
      try {
        const ep = benchEpoch;
        const r = await engine.detect(fc.canvas, { describe: true });
        const best = ep !== benchEpoch || benchActive ? null : pickLargestWithEmbedding(r.faces, fc.frame);
        if (!best?.face.embedding) {
          result = { ok: false, reason: 'low-quality', hint: '無法取得人臉特徵，請稍微調整位置後再試' };
        } else {
          result = {
            ok: true,
            embedding: roundEmbedding(best.face.embedding),
            thumb: makeThumb(fc.canvas, fc.frame, best.metrics),
            quality: check.quality
          };
        }
      } catch (e) {
        log.error('recognition', '建檔取特徵失敗', String((e as Error)?.message ?? e));
        result = { ok: false, reason: 'low-quality', hint: '取得人臉特徵時發生錯誤，請再試一次' };
      }
    }
    if (token !== loopToken) return;
    log.info('recognition', result.ok ? '建檔拍攝成功' : `建檔拍攝失敗：${result.reason}`, result.ok ? result.quality : undefined);
    for (const p of waiting) p.resolve(result);
  }

  /* ───── 主迴圈 ───── */
  async function loop(token: number) {
    let failures = 0;
    log.info('recognition', '推論迴圈啟動');
    while (token === loopToken) {
      const rc = cfg();
      // 幀預算只看「基準頻率」（detectFps / idleDetectFps），不含臉出現時的全速，避免警告在兩種狀態間來回切換
      const period = 1000 / targetFps(rc, detectMode, false);
      const t0 = performance.now();
      try {
        if (benchActive) {
          // 效能檢測中：不取幀、不推論（相機與預覽照常運作）
          await sleep(100);
          continue;
        }
        const hiddenBg = camera.kind === 'camera' && typeof document !== 'undefined' && document.visibilityState === 'hidden';
        if (!camera.ready() || hiddenBg) {
          await sleep(hiddenBg ? 500 : 150);
          continue;
        }
        const grabbed = grabFrame();
        if (!grabbed) {
          await sleep(100);
          continue;
        }
        const ts = performance.now();
        const det = await engine.detect(grabbed.canvas);
        if (token !== loopToken) return;
        failures = 0;
        if (runState === 'error' && camera.state.state === 'ready') setRunState('running');

        // FPS / 推論耗時（EMA）
        if (lastFrameAt) {
          const inst = 1000 / Math.max(1, ts - lastFrameAt);
          fpsEma = fpsEma ? fpsEma * 0.8 + inst * 0.2 : inst;
        }
        lastFrameAt = ts;
        infEma = infEma ? infEma * 0.8 + det.ms * 0.2 : det.ms;

        const faces: FaceMetrics[] = [];
        let largest: { m: FaceMetrics; mesh: DetectedFace['meshRaw'] } | null = null;
        for (const f of det.faces) {
          const m = computeFaceMetrics(f, grabbed.frame);
          if (!m) continue;
          faces.push(m);
          if (!largest || m.areaPct > largest.m.areaPct) largest = { m, mesh: f.meshRaw };
        }
        // 只量最大那張臉的眼睛區域對比（偵測「眼睛被遮住」，每幀只讀兩小塊像素）
        if (largest && workCtx) largest.m.eyeContrast = measureEyeContrast(workCtx, largest.mesh, grabbed.frame);
        // EAR 取最近 3 幀平均（抑制閉眼時的單幀抖動；一次眨眼也不會讓平均掉出睜眼範圍）。臉消失就重置。
        if (largest) {
          const sm = earSmoother.push(ts, largest.m.earL, largest.m.earR);
          largest.m.earL = sm.l;
          largest.m.earR = sm.r;
        } else earSmoother.reset();
        const out = gate.update({ ts, faces });
        if (isFaceActiveState(out.state)) lastFaceActiveAt = performance.now();
        const primary = sortByArea(faces)[0];
        // 最近幾幀的最大臉（不含這一幀），供建檔檢查；臉消失就清空
        // 建檔要求「最近一小段時間」都睜眼：低幀率 = 最近 3 幀；高幀率依幀率放大（約 400ms），最多 8 幀
        const recentN = Math.min(8, Math.max(RECENT_FRAMES, Math.round((fpsEma * EAR_WINDOW_MS) / 1000)));
        recentPrimary = recentPrimary.filter((r) => ts - r.ts <= RECENT_WINDOW_MS).slice(-(recentN - 1));
        const fc: FrameCtx = { ts, canvas: grabbed.canvas, frame: grabbed.frame, faces, recent: recentPrimary.map((r) => r.m) };
        if (primary) recentPrimary.push({ ts, m: primary });
        else recentPrimary = [];
        if (primary) {
          const b = primary.box;
          lastBox = { x: cfg().camera.mirror ? 1 - b.x - b.w : b.x, y: b.y, w: b.w, h: b.h, at: performance.now() };
        } else {
          lastBox = null;
        }
        if (meshCapture) {
          if (largest) captureMesh(largest.mesh, largest.m, grabbed.frame);
          else meshValid = false;
        }

        const tel = buildTelemetry(out, det.ms);
        const now = performance.now();
        const stateChanged = out.state !== lastGateState;
        if (stateChanged || now - lastUiTelemetryAt >= TELEMETRY_UI_INTERVAL_MS) {
          lastUiTelemetryAt = now;
          for (const cb of [...telemetryCbs]) safe(() => cb(tel));
        }
        if (!out.trigger) logTelemetry(tel);
        lastGateState = out.state;
        emitModule(computeModuleState(out.state));
        if (meshCapture && meshCbs.size) {
          const snap = meshValid ? meshSnap : null;
          for (const cb of [...meshCbs]) safe(() => cb(snap));
        }

        // 推論速度預算（超過就會自動降頻：迴圈改為背靠背執行）
        const over = infEma > period * 0.9;
        if (over !== overBudget) {
          overBudget = over;
          if (over) log.warn('recognition', `平均推論 ${Math.round(infEma)}ms 超過 ${Math.round(period)}ms 的幀預算，自動降頻（實際約 ${r1(1000 / (infEma + 10))} fps）`);
          else log.info('recognition', `推論速度恢復（平均 ${Math.round(infEma)}ms）`);
        }

        if (out.trigger) await handleTrigger(token, fc, out, det.ms);
        else if (out.state === 'locked') await recheckIdentity(token, fc, out, det.ms);
        if (token !== loopToken) return;
        await serveCaptures(token, fc);
      } catch (e) {
        if (token !== loopToken) return;
        failures++;
        log.error('recognition', `推論例外（第 ${failures} 次）`, String((e as Error)?.message ?? e));
        if (failures >= MAX_CONSECUTIVE_FAILURES) {
          failures = 0;
          log.error('recognition', '連續推論失敗，重新載入模型');
          setRunState('loading');
          engine.dispose();
          try {
            await engine.load();
            if (token !== loopToken) return;
            gate.reset();
            setRunState(camera.state.state === 'ready' ? 'running' : 'error', camera.state.message);
          } catch (e2) {
            setRunState('error', `人臉模型載入失敗：${String((e2 as Error)?.message ?? e2)}`);
            await sleep(5000);
          }
        } else {
          await sleep(300);
        }
        continue;
      }
      // 配速：丟幀不排隊——處理完才取下一幀。休息時間 = max(頻率設定, 最大佔用比例, 最低讓出時間)（見 pacing.ts）
      const nowMs = performance.now();
      const spent = nowMs - t0;
      busyEma = busyEma ? busyEma * 0.8 + spent * 0.2 : spent;
      const rcNow = cfg();
      const boosted = shouldBoost(rcNow, lastGateState, nowMs, lastFaceActiveAt);
      const d = decideWait({ cfg: rcNow, mode: detectMode, boosted, spentMs: spent, infEmaMs: infEma });
      lastPace = { targetFps: d.targetFps, boosted: d.boosted, busyMs: Math.round(busyEma), limit: d.limit, maxLoadPct: d.maxLoadPct };
      await sleep(d.waitMs);
    }
    log.info('recognition', '推論迴圈結束');
  }

  /* ───── start / stop ───── */
  async function doStart(): Promise<void> {
    if (runState === 'running' || runState === 'loading') return;
    const token = ++loopToken;
    setRunState('loading');
    // 若來源設定變了（例如改成 mock），在未執行時重建相機
    const wantsMock = wantMock(settings);
    if ((camera.kind === 'mock') !== wantsMock) camera = makeCamera();
    camera.setMirror(cfg().camera.mirror);
    lastCameraError = undefined;
    unsubCamera = camera.onState((s) => {
      if (token !== loopToken) return;
      if (s.state === 'error') {
        lastCameraError = s.message;
        setRunState('error', s.message);
      } else if (s.state === 'ready' && engine.info().modelsLoaded && runState === 'error') setRunState('running');
    });
    unsubSettings = settings.subscribe((s) => camera.setMirror(s.recognition.camera.mirror));
    unsubDb = db.onChange((kind) => {
      if (kind === 'employees') scheduleGalleryReload();
    });
    const camP = camera.start();
    void reloadGallery();
    try {
      await engine.load();
    } catch (e) {
      if (token !== loopToken) return;
      camera.stop();
      cleanupSubscriptions();
      setRunState('error', `人臉模型載入失敗：${String((e as Error)?.message ?? e)}`);
      return;
    }
    if (token !== loopToken) return;
    const camOk = await camP;
    if (token !== loopToken) return;
    gate.reset();
    if (camOk) setRunState('running');
    else setRunState('error', camera.state.message ?? lastCameraError ?? '相機無法使用');
    void loop(token);
  }

  function cleanupSubscriptions() {
    unsubCamera?.();
    unsubSettings?.();
    unsubDb?.();
    unsubCamera = unsubSettings = unsubDb = null;
    if (galleryTimer) clearTimeout(galleryTimer);
    galleryTimer = null;
  }

  /* ───── 效能檢測（暫停打卡 → 量測各 backend → 還原） ───── */
  async function runBenchmark(opts: BenchmarkOptions = {}): Promise<BenchmarkReport> {
    if (benchActive) throw new Error('效能檢測進行中');
    benchActive = true;
    benchCancelled = false;
    benchEpoch++;
    const prevPunch = punchEnabled;
    punchEnabled = false; // 檢測期間絕不發出打卡事件
    const frames = Math.max(3, Math.min(120, Math.round(opts.frames ?? BENCH_DEFAULT_FRAMES)));
    const warmupFrames = Math.max(0, Math.min(10, Math.round(opts.warmupFrames ?? BENCH_DEFAULT_WARMUP)));
    const backends = opts.backends?.length ? opts.backends : DEFAULT_BENCH_BACKENDS;
    log.info('perf', '效能檢測開始', { backends, frames, warmupFrames, current: engine.info().backend, cameraSource: camera.kind });
    try {
      if (!engine.info().modelsLoaded) await engine.load();
      // 取一張目前的相機畫面（獨立畫布；沒有相機 / 沒畫面就用內建測試人臉）
      let snap: HTMLCanvasElement | null = null;
      try {
        if (camera.ready()) {
          const g = grabFrame();
          if (g) {
            snap = document.createElement('canvas');
            snap.width = g.canvas.width;
            snap.height = g.canvas.height;
            snap.getContext('2d')?.drawImage(g.canvas, 0, 0);
          }
        }
      } catch {
        snap = null;
      }
      const report = await engine.benchmark({
        backends,
        frames,
        warmupFrames,
        maxMsPerBackend: opts.maxMsPerBackend ?? BENCH_DEFAULT_MAX_MS,
        camera: snap,
        isCancelled: () => benchCancelled,
        onProgress: opts.onProgress
      });
      for (const r of report.results) {
        log.info(
          'perf',
          r.supported
            ? `${r.backend}：平均 ${r.avgMs}ms · 中位 ${r.medianMs}ms · p95 ${r.p95Ms}ms · 約 ${r.fps} fps（${r.frames} 幀${r.truncated ? '，提早結束' : ''}${r.loadMs ? `，載入 ${r.loadMs}ms` : ''}）`
            : `${r.backend}：不支援（${r.reason ?? '—'}）`,
          { faces: r.faces }
        );
      }
      log.info('perf', `效能檢測${report.cancelled ? '已取消' : '完成'}`, { input: report.input, durationMs: report.durationMs, restored: report.restored, backend: engine.info().backend });
      return report;
    } catch (e) {
      log.error('perf', '效能檢測失敗', String((e as Error)?.message ?? e));
      throw e;
    } finally {
      // 無論完成 / 取消 / 例外都要還原：打卡開關、閘門與平滑狀態（相機從頭到尾沒有被關掉）
      benchEpoch++;
      benchActive = false;
      benchCancelled = false;
      punchEnabled = prevPunch;
      gate.reset();
      earSmoother.reset();
      recentPrimary = [];
      lockedRef = null;
      lastFrameAt = 0; // 檢測期間迴圈暫停，別把暫停時間算進 fps
      pendingBenchRestoreNote();
    }
  }
  function pendingBenchRestoreNote() {
    log.info('perf', `辨識已恢復（backend=${engine.info().backend}，打卡事件=${punchEnabled ? '啟用' : '停用'}）`);
  }

  const service: RecognitionService = {
    get runState() {
      return runState;
    },
    get errorMessage() {
      return errorMessage;
    },
    start() {
      if (!startPromise) {
        startPromise = doStart().finally(() => {
          startPromise = null;
        });
      }
      return startPromise;
    },
    stop() {
      loopToken++; // 讓進行中的迴圈 / 啟動流程在下一個 await 後自行結束（冪等）
      cleanupSubscriptions();
      camera.stop();
      if (successTimer) clearTimeout(successTimer);
      successTimer = null;
      successUntil = 0;
      for (const p of pendingCaptures.splice(0)) {
        clearTimeout(p.timer);
        p.resolve({ ok: false, reason: 'not-running', hint: '辨識已停止' });
      }
      lastBox = null;
      meshValid = false;
      lastFrameAt = 0;
      fpsEma = 0;
      infEma = 0;
      overBudget = false;
      lastFaceActiveAt = 0;
      busyEma = 0;
      lastPace = undefined;
      gate.reset();
      earSmoother.reset();
      recentPrimary = [];
      lockedRef = null;
      lastGateState = 'no-face';
      runState = 'stopped';
      errorMessage = undefined;
      for (const cb of [...runStateCbs]) safe(() => cb('stopped'));
      emitModule('standby');
      log.info('recognition', '已停止');
    },
    setPunchEnabled(enabled) {
      if (punchEnabled !== enabled) log.info('recognition', `打卡事件 ${enabled ? '啟用' : '停用（仍持續 telemetry）'}`);
      punchEnabled = enabled;
    },
    reloadGallery,
    runBenchmark,
    cancelBenchmark() {
      if (benchActive) {
        benchCancelled = true;
        log.info('perf', '使用者取消效能檢測');
      }
    },
    isBenchmarking() {
      return benchActive;
    },
    setDetectMode(mode) {
      if (detectMode !== mode) log.info('recognition', `偵測模式 → ${mode}`);
      detectMode = mode;
    },
    onEvent(cb) {
      eventCbs.add(cb);
      return () => eventCbs.delete(cb);
    },
    onTelemetry(cb) {
      telemetryCbs.add(cb);
      return () => telemetryCbs.delete(cb);
    },
    onRunState(cb) {
      runStateCbs.add(cb);
      return () => runStateCbs.delete(cb);
    },
    onModuleState(cb) {
      moduleCbs.add(cb);
      return () => moduleCbs.delete(cb);
    },
    get moduleState() {
      return moduleState;
    },
    captureEnrollment() {
      if (runState !== 'running') {
        return Promise.resolve<EnrollmentCapture>({ ok: false, reason: 'not-running', hint: '辨識尚未就緒，請稍候或檢查相機' });
      }
      return new Promise<EnrollmentCapture>((resolve) => {
        const entry: PendingCapture = {
          resolve,
          timer: setTimeout(() => {
            const i = pendingCaptures.indexOf(entry);
            if (i >= 0) pendingCaptures.splice(i, 1);
            resolve({ ok: false, reason: 'not-running', hint: '等不到新畫面，請檢查相機是否正常' });
          }, CAPTURE_TIMEOUT_MS)
        };
        pendingCaptures.push(entry);
      });
    },
    getPreviewElement() {
      return camera.getPreview();
    },
    getLastFaceBox() {
      if (!lastBox || performance.now() - lastBox.at > 1000) return null;
      const { x, y, w, h } = lastBox;
      return { x, y, w, h };
    },
    getLastMesh() {
      // 取用時不複製：回傳的是同一個可重用的快照物件與緩衝（呼叫端請在同一個 tick 內讀完，不要長期持有）
      // 超過 max(1 秒, 3 倍平均推論時間) 沒更新就視為沒有臉（慢裝置每幀 > 1 秒時才不會閃爍）
      if (!meshCapture || !meshValid || performance.now() - meshAt > Math.max(1000, infEma * 3)) return null;
      return meshSnap;
    },
    getMeshTriangles() {
      return (triCache ??= engine.triangles());
    },
    getPunchEnabled() {
      return punchEnabled;
    },
    onMesh(cb) {
      meshCbs.add(cb);
      return () => meshCbs.delete(cb);
    },
    setMeshCapture(enabled) {
      if (meshCapture !== enabled) log.info('recognition', `臉部網格擷取 ${enabled ? '開啟（檢測模式）' : '關閉'}`);
      meshCapture = enabled;
      if (!enabled) meshValid = false;
    },
    onMatchResult(cb) {
      matchCbs.add(cb);
      return () => matchCbs.delete(cb);
    },
    get mock() {
      return camera.kind === 'mock' ? (camera as MockCamera).control : null;
    },
    diagnostics() {
      const info = engine.info();
      const w = camera.width();
      const h = camera.height();
      return {
        backend: info.backend,
        modelsLoaded: info.modelsLoaded,
        cameraLabel: camera.label(),
        resolution: w && h ? `${w}x${h}` : undefined,
        humanVersion: info.humanVersion || undefined,
        cameraSource: camera.kind,
        fps: r1(fpsEma),
        inferenceMs: Math.round(infEma),
        galleryEmployees: matcher.size,
        galleryVectors: matcher.vectorCount,
        tensors: engine.tensorCount()
      };
    }
  };
  return service;
}
