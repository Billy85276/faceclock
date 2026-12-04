/**
 * human 引擎封裝：載入模型（含 backend 後備鏈）、單次偵測、可選的 description（人臉特徵向量）。
 *
 * 只啟用：face detector(blazeface 前鏡頭)、mesh(468)、iris、description(faceres 1024 維向量)。
 * 關閉：body / hand / object / gesture / segmentation / emotion / antispoof / liveness / gear / attention。
 * 模型一律由本機 `<BASE_URL>models/` 載入（不連外部 CDN）；不使用 human 內建的 IndexedDB 模型快取
 * （Service Worker 已預快取，避免兩份）。
 *
 * ── backend 選擇邏輯 ──
 *   settings.recognition.backend:
 *     'auto'  → 依序嘗試 webgl → wasm（只有 public/models/wasm/ 內有對應的 tfjs-backend-wasm*.wasm 才列入）→ cpu
 *     'webgl' | 'wasm' | 'cpu' | 'webgpu' → 先試指定的，失敗再依 webgl → wasm → cpu 的順序往後退（webgpu 不在 auto 內）
 *   每個後備都用「新的 Human 實例」重試，並實際做一次暖機偵測（確認真的能跑），失敗就記 log 並換下一個。
 *   載入成功後 human.tf.getBackend() 回報的才是實際使用的 backend（寫進 diagnostics 與 telemetry）。
 *
 * description 只在閘門通過後才跑（detect(input,{describe:true})），一般幀 description 關閉。
 */
import type { BackendBenchResult, BenchBackend, BenchmarkProgress, BenchmarkReport, Logger } from '../contracts';
import type { FaceObservation } from './metrics';
import { backendChain, collectDeviceInfo, probeBackends, probeWasmAssets, type BackendName } from './backends';
import { withStats } from './perf-stats';

export type { BackendName } from './backends';
export { backendChain } from './backends';

export interface DetectedFace extends FaceObservation {
  /** 1024 維描述向量（只有 describe:true 才有） */
  embedding?: number[];
}

export interface DetectResult {
  faces: DetectedFace[];
  /** 純推論耗時 ms */
  ms: number;
}

export interface EngineInfo {
  backend: string;
  humanVersion: string;
  modelsLoaded: boolean;
}

export interface Engine {
  /** 載入模型與暖機；可重複呼叫（已載入則直接回傳） */
  load(): Promise<EngineInfo>;
  detect(input: HTMLCanvasElement, opts?: { describe?: boolean }): Promise<DetectResult>;
  info(): EngineInfo;
  /** tfjs 目前的 tensor 數（偵測記憶體洩漏用） */
  tensorCount(): number;
  /** 臉部三角網格索引（human.faceTriangulation，每 3 個一組；468 點）。未載入回傳 null。每次回傳同一個陣列。 */
  triangles(): ArrayLike<number> | null;
  /**
   * 效能檢測：逐一量測各 backend 的推論時間，結束後把 tfjs 還原到原本的 backend。
   * 內部走 detect 的序列佇列（執行期間 detect 會排隊等待；呼叫端應先暫停推論迴圈）。需已載入模型。
   */
  benchmark(o: EngineBenchOptions): Promise<BenchmarkReport>;
  dispose(): void;
}

export interface EngineBenchOptions {
  backends: BenchBackend[];
  frames: number;
  warmupFrames: number;
  maxMsPerBackend: number;
  /** 相機畫面快照（獨立畫布）；沒有或畫面中沒人臉時改用內建測試人臉 */
  camera?: HTMLCanvasElement | null;
  isCancelled: () => boolean;
  onProgress?: (p: BenchmarkProgress) => void;
}

export interface EngineOptions {
  log: Logger;
  /** 使用者設定的偏好 backend */
  getBackendPref: () => 'auto' | BackendName;
  /** 預設 `${BASE_URL}models/` */
  modelBasePath?: string;
}

// human 的型別很大，這裡只宣告用到的部分以保持封裝（dynamic import 後以 any 處理）
/* eslint-disable @typescript-eslint/no-explicit-any */
type HumanInstance = any;

function baseUrl(): string {
  try {
    const b = (import.meta as unknown as { env?: { BASE_URL?: string } }).env?.BASE_URL;
    return b ?? '/';
  } catch {
    return '/';
  }
}

export function createEngine(opts: EngineOptions): Engine {
  const { log } = opts;
  const modelBase = opts.modelBasePath ?? `${baseUrl()}models/`;
  let human: HumanInstance | null = null;
  let loading: Promise<EngineInfo> | null = null;
  let infoState: EngineInfo = { backend: 'none', humanVersion: '', modelsLoaded: false };
  let queue: Promise<unknown> = Promise.resolve();
  let disposed = false;
  /** 效能檢測後重新載入時，強制先試這個 backend（其餘照後備鏈） */
  let forcePref: BackendName | null = null;

  function buildConfig(backend: BackendName, wasmPath: string) {
    return {
      backend,
      modelBasePath: modelBase,
      wasmPath,
      cacheModels: false,
      validateModels: false,
      debug: false,
      async: true,
      warmup: 'face',
      cacheSensitivity: 0, // 每幀都做完整偵測（不重用上一幀的框；我們本來就會丟幀）
      softwareKernels: true,
      deallocate: false,
      filter: { enabled: true, equalization: false, return: false },
      gesture: { enabled: false },
      body: { enabled: false },
      hand: { enabled: false },
      object: { enabled: false },
      segmentation: { enabled: false },
      face: {
        enabled: true,
        detector: { rotation: true, maxDetected: 3, minConfidence: 0.45, skipFrames: 0, skipTime: 0, return: false, mask: false },
        mesh: { enabled: true },
        attention: { enabled: false },
        iris: { enabled: true },
        // faceres 必須在 load 時就啟用才會載入；之後每幀以 config 切換
        description: { enabled: true },
        emotion: { enabled: false },
        antispoof: { enabled: false },
        liveness: { enabled: false },
        gear: { enabled: false }
      }
    };
  }

  async function tryBackend(Human: new (c: unknown) => HumanInstance, backend: BackendName, wasmPath: string): Promise<HumanInstance> {
    const h = new Human(buildConfig(backend, wasmPath));
    try {
      // human 的 env.initial 是模組層級旗標（第一次載入前為 true）；效能檢測後重新載入時它是 false，
      // 不設回 true 就不會重新檢查 / 切換 tfjs backend
      h.env.initial = true;
      await h.load();
      const actual = h.tf?.getBackend?.();
      if (actual !== backend) throw new Error(`backend 切換失敗（要求 ${backend}，實際 ${actual}）`);
      const loaded: string[] = h.models.loaded();
      for (const need of ['blazeface', 'facemesh', 'iris', 'faceres']) {
        if (!loaded.includes(need)) throw new Error(`模型 ${need} 未載入（已載入：${loaded.join(',')}）`);
      }
      // 暖機（內建人臉樣本，含 description），編譯 shader 並確認真的能推論
      const t0 = performance.now();
      await h.warmup();
      log.info('recognition', `backend=${backend} 暖機完成`, { ms: Math.round(performance.now() - t0) });
      h.config.face.description.enabled = false;
      return h;
    } catch (err) {
      // 讓下一個 backend 重新載入模型（human 的模型快取是模組層級，env.initial=true 才會重設）
      try {
        h.env.initial = true;
        h.models.reset();
      } catch {
        /* ignore */
      }
      throw err;
    }
  }

  async function doLoad(): Promise<EngineInfo> {
    const mod: any = await import('@vladmandic/human');
    const Human = mod.default ?? mod.Human;
    const wasmPath = `${modelBase}wasm/`;
    const wasmOk = (await probeWasmAssets(wasmPath)).available;
    const chain = backendChain(forcePref ?? opts.getBackendPref(), wasmOk);
    log.info('recognition', `載入人臉模型，backend 嘗試順序：${chain.join(' → ')}`, { wasmAssets: wasmOk });
    let lastErr: unknown = null;
    const t0 = performance.now();
    for (const backend of chain) {
      if (disposed) throw new Error('engine disposed');
      try {
        human = await tryBackend(Human, backend, wasmPath);
        infoState = { backend, humanVersion: human.version ?? '', modelsLoaded: true };
        log.info('recognition', `模型就緒 backend=${backend} human=${human.version}`, { ms: Math.round(performance.now() - t0) });
        return infoState;
      } catch (err) {
        lastErr = err;
        log.warn('recognition', `backend ${backend} 失敗，換下一個`, String((err as Error)?.message ?? err));
      }
    }
    human = null;
    throw new Error(`人臉模型載入失敗：${String((lastErr as Error)?.message ?? lastErr)}`);
  }

  function serialize<T>(fn: () => Promise<T>): Promise<T> {
    const run = queue.then(fn, fn);
    queue = run.catch(() => undefined);
    return run;
  }

  /* ───────────── 效能檢測 ───────────── */

  const OPEN_TIMEOUT_MS = 90_000;
  /** human.detect 內部若丟例外，它回傳的 Promise 永遠不會 resolve（async executor 的例外變成未處理的 rejection）→ 一定要有逾時，否則序列佇列會永遠卡住 */
  const DETECT_TIMEOUT_MS = 60_000;

  function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const t = new Promise<never>((_, rej) => {
      timer = setTimeout(() => rej(new Error(`${what}逾時（超過 ${Math.round(ms / 1000)} 秒）`)), ms);
    });
    return Promise.race([p, t]).finally(() => clearTimeout(timer));
  }

  /** 釋放一個暫時的 Human 實例佔用的模型權重（不呼叫 human.reset()：它會動到全域設定） */
  function disposeTemp(h: HumanInstance): void {
    try {
      const models = h.models?.models ?? {};
      for (const m of Object.values(models) as any[]) {
        try {
          m?.dispose?.();
        } catch {
          /* 忽略單一模型釋放失敗 */
        }
      }
      h.models?.reset?.();
    } catch {
      /* ignore */
    }
  }

  /** 開一個專用於檢測的 Human 實例（新載入模型、暖機）。失敗會丟出例外並自行清理。 */
  async function openTemp(Human: new (c: unknown) => HumanInstance, backend: BackendName, wasmPath: string): Promise<{ h: HumanInstance; loadMs: number }> {
    const h = new Human(buildConfig(backend, wasmPath));
    const t0 = performance.now();
    try {
      // human 的 env.initial 是模組層級旗標：設 true 才會對這個新實例重新檢查 / 切換 tfjs backend 並載入它自己的模型
      h.env.initial = true;
      await h.load();
      const actual = h.tf?.getBackend?.();
      if (actual !== backend) throw new Error(`backend 切換失敗（要求 ${backend}，實際 ${actual}）`);
      const loaded: string[] = h.models.loaded();
      for (const need of ['blazeface', 'facemesh', 'iris']) {
        if (!loaded.includes(need)) throw new Error(`模型 ${need} 未載入`);
      }
      await h.warmup(); // 編譯 shader / 確認真的能推論
      h.config.face.description.enabled = false;
      return { h, loadMs: Math.round(performance.now() - t0) };
    } catch (err) {
      disposeTemp(h);
      throw err;
    } finally {
      h.env.initial = false; // 主實例已載入完成，不能讓全域旗標停在 true（否則主實例下次偵測會整個重載模型）
    }
  }

  const yieldUi = () => new Promise<void>((r) => setTimeout(r, 0));

  async function benchmarkImpl(o: EngineBenchOptions): Promise<BenchmarkReport> {
    const main: HumanInstance | null = human;
    if (!main) throw new Error('engine not loaded');
    const mod: any = await import('@vladmandic/human');
    const Human = mod.default ?? mod.Human;
    const wasmPath = `${modelBase}wasm/`;
    const startedAt = Date.now();
    const t00 = performance.now();
    const orig = main.tf.getBackend() as BackendName;
    const total = o.backends.length;
    const emit = (p: BenchmarkProgress) => {
      try {
        o.onProgress?.(p);
      } catch {
        /* UI 回呼例外不影響檢測 */
      }
    };
    const results: BackendBenchResult[] = [];
    let cancelled = false;
    let input: HTMLCanvasElement | null = null;
    let inputKind: 'camera' | 'sample' = 'sample';
    let inputNote: string | undefined;
    let fatal: unknown = null;
    let tempUsed = false;

    try {
      emit({ phase: 'prepare', index: 0, total, message: '探測裝置與可用的運算後端…' });
      const probes = await probeBackends(wasmPath, await collectDeviceInfo());
      main.config.face.description.enabled = false;

      /* —— 量測用畫面：優先用真實相機畫面（要有人臉才有代表性），否則內建測試人臉 —— */
      if (o.camera && o.camera.width > 0 && o.camera.height > 0) {
        const r = await withTimeout<any>(main.detect(o.camera), DETECT_TIMEOUT_MS, '相機畫面偵測');
        if (r.face?.length) {
          input = o.camera;
          inputKind = 'camera';
        } else inputNote = '相機畫面中沒有偵測到人臉，改用內建測試人臉（想用真實畫面請站在鏡頭前再檢測）';
      } else inputNote = '沒有可用的相機畫面，使用內建測試人臉';
      if (!input) {
        await withTimeout(main.warmup(), DETECT_TIMEOUT_MS, '內建樣本暖機'); // 跑一次內建樣本，順便取得它的畫面
        const pc = main.process?.canvas;
        if (!pc || !pc.width || !pc.height) throw new Error('無法取得內建測試畫面');
        const c = document.createElement('canvas');
        c.width = pc.width;
        c.height = pc.height;
        const cx = c.getContext('2d');
        if (!cx) throw new Error('無法建立量測畫布');
        cx.drawImage(pc as CanvasImageSource, 0, 0);
        const v = await withTimeout<any>(main.detect(c), DETECT_TIMEOUT_MS, '內建樣本偵測');
        if (!v.face?.length) throw new Error('內建測試畫面偵測不到人臉（無法量測）');
        input = c;
        inputKind = 'sample';
      }

      /* —— 逐一量測：目前使用的 backend 先測（重用已載入的模型，不用重新載入） —— */
      const order = [...o.backends].sort((a, b) => (a === orig ? -1 : b === orig ? 1 : 0));
      let idx = 0;
      for (const b of order) {
        idx++;
        if (o.isCancelled()) {
          cancelled = true;
          break;
        }
        const probe = probes.find((p) => p.backend === b);
        if (b !== orig && probe && !probe.supported) {
          results.push({ backend: b, supported: false, reason: probe.reason ?? '不支援', frames: 0 });
          emit({ phase: 'load', backend: b, index: idx, total, message: `${b}：不支援（${probe.reason ?? '—'}）` });
          continue;
        }
        let h: HumanInstance | null = null;
        let temp = false;
        let loadMs: number | undefined;
        try {
          if (b === orig) h = main;
          else {
            emit({ phase: 'load', backend: b, index: idx, total, message: `載入 ${b} 並編譯模型…` });
            tempUsed = true; // 一旦動過 tfjs 的全域 backend / human 的模組層級模型，主實例就必須重新載入
            const t = await withTimeout(openTemp(Human, b, wasmPath), OPEN_TIMEOUT_MS, `${b} 載入`);
            h = t.h;
            loadMs = t.loadMs;
            temp = true;
          }
          // 暖機
          for (let k = 0; k < o.warmupFrames; k++) {
            if (o.isCancelled()) break;
            emit({ phase: 'warmup', backend: b, index: idx, total, frame: k + 1, frames: o.warmupFrames, message: `${b} 暖機 ${k + 1}/${o.warmupFrames}` });
            await withTimeout(h.detect(input), DETECT_TIMEOUT_MS, `${b} 暖機推論`);
            await yieldUi();
          }
          // 量測
          const samples: number[] = [];
          let faces = 0;
          let truncated = false;
          const tStart = performance.now();
          for (let f = 0; f < o.frames; f++) {
            if (o.isCancelled()) {
              truncated = true;
              cancelled = true;
              break;
            }
            if (samples.length >= 3 && performance.now() - tStart > o.maxMsPerBackend) {
              truncated = true; // 慢裝置：不要讓單一後端占掉太久
              break;
            }
            const t0 = performance.now();
            const r = await withTimeout<any>(h.detect(input), DETECT_TIMEOUT_MS, `${b} 推論`);
            samples.push(performance.now() - t0);
            faces = r.face?.length ?? 0;
            emit({ phase: 'measure', backend: b, index: idx, total, frame: f + 1, frames: o.frames, message: `${b} 量測 ${f + 1}/${o.frames}` });
            await yieldUi();
          }
          results.push(withStats({ backend: b, supported: true, loadMs, faces, truncated: truncated || undefined, current: b === orig || undefined }, samples));
        } catch (e) {
          const msg = String((e as Error)?.message ?? e);
          log.warn('perf', `backend ${b} 檢測失敗`, msg);
          results.push({ backend: b, supported: false, reason: `載入或推論失敗：${msg}`, frames: 0, current: b === orig || undefined });
        } finally {
          if (temp && h) disposeTemp(h);
          main.env.initial = false;
        }
        if (cancelled) break;
      }
    } catch (e) {
      fatal = e; // 準備階段失敗（例如沒有可量測的畫面）：仍要走下面的還原，最後再丟出
    }

    /* —— 還原：human 的 face 模組把 model / anchors 存在「模組層級」變數，暫時實例載入後會蓋掉主實例的（還釋放掉它們），
          所以只要開過暫時實例，主實例就必須整個重新載入（強制回原本的 backend，其餘照後備鏈）。沒動過就只驗證。 —— */
    emit({ phase: 'restore', index: total, total, message: '還原原本的運算後端…' });
    let restored = true;
    if (!tempUsed) {
      try {
        if (main.tf.getBackend() !== orig) throw new Error(`backend 變成 ${main.tf.getBackend()}`);
        const probeCanvas =
          input ??
          (() => {
            const c = document.createElement('canvas');
            c.width = c.height = 64;
            return c;
          })();
        main.config.face.description.enabled = false;
        await withTimeout(main.detect(probeCanvas), DETECT_TIMEOUT_MS, '還原後偵測');
      } catch (e) {
        restored = false;
        log.warn('perf', '還原驗證失敗，重新載入模型', String((e as Error)?.message ?? e));
      }
    } else restored = false;
    if (!restored) {
      emit({ phase: 'restore', index: total, total, message: '重新載入模型以還原運算後端…' });
      const old = human;
      human = null;
      loading = null;
      infoState = { backend: 'none', humanVersion: '', modelsLoaded: false };
      if (old) disposeTemp(old); // 釋放主實例原本佔用的權重
      forcePref = orig === 'webgl' || orig === 'cpu' || orig === 'wasm' || orig === 'webgpu' ? orig : null;
      loading = doLoad().catch((err) => {
        loading = null;
        throw err;
      });
      try {
        await loading;
      } finally {
        forcePref = null;
      }
    }
    if (fatal) throw fatal;
    const report: BenchmarkReport = {
      startedAt,
      durationMs: Math.round(performance.now() - t00),
      input: inputKind,
      inputNote,
      inputSize: input ? `${input.width}×${input.height}` : undefined,
      current: orig,
      cancelled,
      results,
      restored,
      backendAfter: infoState.backend
    };
    emit({ phase: 'done', index: total, total, message: cancelled ? '已取消' : '檢測完成' });
    return report;
  }

  return {
    load() {
      disposed = false;
      if (!loading) {
        loading = doLoad().catch((e) => {
          loading = null; // 允許之後重試
          throw e;
        });
      }
      return loading;
    },
    info: () => infoState,
    tensorCount() {
      try {
        return human?.tf?.engine?.().state?.numTensors ?? -1;
      } catch {
        return -1;
      }
    },
    triangles() {
      const t = human?.faceTriangulation;
      return Array.isArray(t) && t.length >= 3 ? (t as number[]) : null;
    },
    detect(input, o) {
      return serialize(async () => {
        if (!human) throw new Error('engine not loaded');
        if (!input.width || !input.height) return { faces: [], ms: 0 };
        human.config.face.description.enabled = !!o?.describe;
        const t0 = performance.now();
        const result = await withTimeout<any>(human.detect(input), DETECT_TIMEOUT_MS, '推論');
        const ms = performance.now() - t0;
        const faces: DetectedFace[] = [];
        for (const f of result.face as any[]) {
          if (!f.meshRaw?.length) continue;
          faces.push({
            meshRaw: f.meshRaw,
            angle: f.rotation?.angle ?? null,
            score: f.faceScore || f.score || 0,
            embedding: o?.describe && f.embedding?.length ? (f.embedding as number[]) : undefined
          });
        }
        return { faces, ms };
      });
    },
    benchmark(o) {
      return serialize(() => benchmarkImpl(o));
    },
    dispose() {
      disposed = true;
      human = null;
      loading = null;
      infoState = { backend: 'none', humanVersion: '', modelsLoaded: false };
    }
  };
}
