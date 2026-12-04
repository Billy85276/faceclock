/**
 * 運算後端（tfjs backend）探測與裝置資訊。純探測、不載入模型，可在檢測前快速呼叫。
 *
 * human 3.3.6 的瀏覽器打包（dist/human.esm.js）內含 tfjs 4.22.0 的 cpu / webgl / wasm / webgpu 四個後端（外加 human 自訂的 humangl）：
 *   cpu    純 JS，永遠可用（最慢）
 *   webgl  需要 WebGL（tfjs 內部優先用 WebGL2）；軟體渲染（SwiftShader / llvmpipe）時雖可用但很慢
 *   webgpu 需要 navigator.gpu 與可用的 GPU 轉接器（Android Chrome 121+ 部分機型、需 HTTPS）；human 標示為實驗性
 *   wasm   JS 膠水碼已在打包內，但「*.wasm 二進位檔」不在 human 套件裡（需 @tensorflow/tfjs-backend-wasm 的 dist/*.wasm，
 *          放到 public/models/wasm/）。沒有檔案 → 載入會失敗，所以這裡先 HEAD 探測，缺檔就老實標示「不支援」。
 *          tfjs 會依裝置能力挑檔：支援多執行緒（需 crossOriginIsolated）→ -threaded-simd，支援 SIMD → -simd，否則基本版。
 */
import type { BenchBackend } from '../contracts';
import { recommendedBackend } from './perf-snapshot';

export type BackendName = 'webgl' | 'wasm' | 'cpu' | 'webgpu';

export const BACKEND_LABEL: Record<BackendName, string> = {
  webgl: 'GPU 加速（WebGL）',
  webgpu: 'GPU 加速・新介面（WebGPU）',
  wasm: 'CPU 加速（WASM）',
  cpu: 'CPU 一般（最慢）'
};

/** 括號內的原技術名（給想知道的人看；一般使用者看白話名就好） */
export const BACKEND_TECH: Record<BackendName, string> = { webgl: 'WebGL', webgpu: 'WebGPU', wasm: 'WASM', cpu: 'CPU 純 JS' };

/** 結果表每列的大白話說明：這是什麼、適合誰 */
export const BACKEND_PLAIN: Record<BackendName, { what: string; who: string }> = {
  webgpu: { what: '一樣是用手機的 GPU（顯示晶片）算，只是改用瀏覽器較新的 WebGPU 介面（取代舊的 WebGL）。驅動額外開銷較小，通常比 WebGL 快；但 Chrome 仍標為實驗性，少數裝置可能不穩。', who: '較新的 Android（Chrome 新版）；若出現當機或辨識異常，改回 WebGL。' },
  webgl: { what: '用手機的 GPU（顯示晶片）算，透過瀏覽器的 WebGL 介面，是目前最通用、最穩定的做法。', who: '幾乎所有手機。' },
  wasm: { what: '用 CPU 執行預先編譯的 WebAssembly（可用 SIMD 指令加速），比純 JavaScript 的 CPU 快數倍，但在手機上通常仍比 GPU 慢。需要額外放一組 .wasm 檔案才能用。', who: '沒有可用 GPU 加速時的備援；已有 GPU 加速的手機不需要它。' },
  cpu: { what: '純 JavaScript 在 CPU 上算，沒有任何加速，最慢也最耗電。', who: '只在其他方式都不能用時才使用。' }
};

/** 檢測的預設順序（目前使用的後端會被引擎移到最前面先測，以便重用已載入的模型） */
export const DEFAULT_BENCH_BACKENDS: BenchBackend[] = ['webgl', 'webgpu', 'wasm', 'cpu'];

export interface BackendProbe {
  backend: BackendName;
  supported: boolean;
  /** 不支援的原因或補充說明（zh-TW） */
  reason?: string;
  /** 附註（支援但需留意，例如「軟體渲染」） */
  note?: string;
}

export interface WebglInfo {
  supported: boolean;
  /** 'WebGL 2.0' / 'WebGL 1.0' / undefined */
  version?: string;
  webgl2: boolean;
  vendor?: string;
  renderer?: string;
  /** 偵測為軟體渲染（SwiftShader / llvmpipe / Software）：可用但很慢 */
  software: boolean;
  maxTextureSize?: number;
  /** 是否能渲染到浮點紋理（tfjs webgl 需要） */
  floatRenderable?: boolean;
}

export interface DeviceInfo {
  hardwareConcurrency: number | null;
  /** navigator.deviceMemory（GB，Chrome 才有且為粗略值） */
  deviceMemory: number | null;
  userAgent: string;
  secureContext: boolean;
  crossOriginIsolated: boolean;
  wasmSimd: boolean;
  webgl: WebglInfo;
  webgpu: { supported: boolean; adapter?: string; reason?: string };
  devicePixelRatio: number;
  screen: string;
}

/** WebAssembly SIMD 特徵探測（wasm-feature-detect 的最小模組） */
const SIMD_PROBE = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11]);

export function wasmSimdSupported(): boolean {
  try {
    return typeof WebAssembly === 'object' && WebAssembly.validate(SIMD_PROBE);
  } catch {
    return false;
  }
}

/** tfjs-backend-wasm 4.22 依能力選擇的檔名 */
export function wasmFileFor(simd: boolean, threaded: boolean): string {
  if (threaded && simd) return 'tfjs-backend-wasm-threaded-simd.wasm';
  if (simd) return 'tfjs-backend-wasm-simd.wasm';
  return 'tfjs-backend-wasm.wasm';
}

export interface WasmProbe {
  available: boolean;
  /** 實際需要的檔名 */
  file: string;
  reason?: string;
}

/** 探測 wasm 二進位檔是否存在於 wasmPath（結尾含 /）。Vite 對不存在的路徑會回 index.html（text/html），要排除。 */
export async function probeWasmAssets(wasmPath: string, fetcher: typeof fetch = fetch): Promise<WasmProbe> {
  const simd = wasmSimdSupported();
  // 沒有 COOP/COEP 時不會有多執行緒（SharedArrayBuffer 不可用）
  const threaded = typeof crossOriginIsolated !== 'undefined' && crossOriginIsolated === true && typeof SharedArrayBuffer !== 'undefined';
  const file = wasmFileFor(simd, threaded);
  try {
    const res = await fetcher(`${wasmPath}${file}`, { method: 'HEAD' });
    if (!res.ok) return { available: false, file, reason: `缺少 ${file}（HTTP ${res.status}）；請把 @tensorflow/tfjs-backend-wasm@4.22.0 的 dist/*.wasm 放到 public/models/wasm/` };
    const ct = res.headers.get('content-type') ?? '';
    if (/text\/html/i.test(ct)) return { available: false, file, reason: `缺少 ${file}（伺服器回傳網頁而非檔案）；請放到 public/models/wasm/` };
    return { available: true, file };
  } catch (e) {
    return { available: false, file, reason: `無法讀取 ${file}：${String((e as Error)?.message ?? e)}` };
  }
}

/**
 * 依偏好與 wasm 是否可用，算出 backend 嘗試順序。
 * auto：優先用「上次效能檢測的推薦」(hint)，其後接保守順序 webgl → wasm → cpu；沒有推薦時就是保守順序（不含 webgpu）。
 * hint 預設讀 localStorage 裡的上次檢測結果（由 autoHint 提供），也可由呼叫端明確傳入（測試用；傳 null＝不使用）。
 */
export function backendChain(pref: 'auto' | BackendName, wasmAvailable: boolean, hint: BackendName | null = autoHint()): BackendName[] {
  const order: BackendName[] = wasmAvailable ? ['webgl', 'wasm', 'cpu'] : ['webgl', 'cpu'];
  if (pref === 'auto') {
    if (!hint || (hint === 'wasm' && !wasmAvailable)) return order;
    return [hint, ...order.filter((b) => b !== hint)];
  }
  if (pref === 'wasm' && !wasmAvailable) return order; // 想用 wasm 但沒檔案 → 照一般順序
  const rest = order.filter((b) => b !== pref);
  return [pref, ...rest];
}

/** 上次效能檢測的推薦後端（讀 localStorage；沒有或讀不到回 null）。auto 模式靠它自動選最佳。 */
export function autoHint(): BackendName | null {
  try {
    return recommendedBackend();
  } catch {
    return null;
  }
}

/* ───────────── WebGL / WebGPU / 裝置資訊 ───────────── */

export function probeWebgl(): WebglInfo {
  const none: WebglInfo = { supported: false, webgl2: false, software: false };
  try {
    if (typeof document === 'undefined') return none;
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    let gl = canvas.getContext('webgl2') as WebGL2RenderingContext | WebGLRenderingContext | null;
    let webgl2 = !!gl;
    if (!gl) {
      gl = (canvas.getContext('webgl') || canvas.getContext('experimental-webgl')) as WebGLRenderingContext | null;
      webgl2 = false;
    }
    if (!gl) return none;
    let vendor: string | undefined;
    let renderer: string | undefined;
    const dbg = gl.getExtension('WEBGL_debug_renderer_info');
    if (dbg) {
      vendor = String(gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) ?? '');
      renderer = String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) ?? '');
    } else {
      vendor = String(gl.getParameter(gl.VENDOR) ?? '');
      renderer = String(gl.getParameter(gl.RENDERER) ?? '');
    }
    const info: WebglInfo = {
      supported: true,
      webgl2,
      version: String(gl.getParameter(gl.VERSION) ?? ''),
      vendor,
      renderer,
      software: /swiftshader|llvmpipe|software|softpipe/i.test(`${renderer} ${vendor}`),
      maxTextureSize: Number(gl.getParameter(gl.MAX_TEXTURE_SIZE)) || undefined,
      floatRenderable: !!(gl.getExtension('EXT_color_buffer_float') || gl.getExtension('EXT_color_buffer_half_float') || gl.getExtension('WEBGL_color_buffer_float'))
    };
    gl.getExtension('WEBGL_lose_context')?.loseContext(); // 馬上釋放，不佔用 GL context 配額
    return info;
  } catch {
    return none;
  }
}

export async function probeWebgpu(): Promise<{ supported: boolean; adapter?: string; reason?: string }> {
  try {
    const nav = navigator as Navigator & { gpu?: { requestAdapter(): Promise<unknown> } };
    if (typeof nav === 'undefined' || !nav.gpu) {
      return { supported: false, reason: typeof isSecureContext !== 'undefined' && !isSecureContext ? '需要 HTTPS（安全連線）才有 WebGPU' : '此瀏覽器不支援 WebGPU' };
    }
    const adapter = (await nav.gpu.requestAdapter()) as { info?: { vendor?: string; architecture?: string; description?: string }; requestAdapterInfo?: () => Promise<{ vendor?: string; architecture?: string; description?: string }> } | null;
    if (!adapter) return { supported: false, reason: '瀏覽器回報沒有可用的 GPU 轉接器' };
    let info = adapter.info;
    if (!info && typeof adapter.requestAdapterInfo === 'function') {
      try {
        info = await adapter.requestAdapterInfo();
      } catch {
        /* 忽略 */
      }
    }
    const name = [info?.vendor, info?.architecture, info?.description].filter(Boolean).join(' ');
    return { supported: true, adapter: name || undefined };
  } catch (e) {
    return { supported: false, reason: `WebGPU 探測失敗：${String((e as Error)?.message ?? e)}` };
  }
}

export async function collectDeviceInfo(): Promise<DeviceInfo> {
  const nav = (typeof navigator !== 'undefined' ? navigator : {}) as Navigator & { deviceMemory?: number };
  const [webgpu] = await Promise.all([probeWebgpu()]);
  return {
    hardwareConcurrency: typeof nav.hardwareConcurrency === 'number' ? nav.hardwareConcurrency : null,
    deviceMemory: typeof nav.deviceMemory === 'number' ? nav.deviceMemory : null,
    userAgent: typeof nav.userAgent === 'string' ? nav.userAgent : '',
    secureContext: typeof isSecureContext !== 'undefined' ? isSecureContext : false,
    crossOriginIsolated: typeof crossOriginIsolated !== 'undefined' ? crossOriginIsolated : false,
    wasmSimd: wasmSimdSupported(),
    webgl: probeWebgl(),
    webgpu,
    devicePixelRatio: typeof devicePixelRatio === 'number' ? devicePixelRatio : 1,
    screen: typeof screen !== 'undefined' ? `${screen.width}×${screen.height}` : ''
  };
}

/** 彙整四個後端「理論上能不能跑」（還沒載入模型；真正能不能跑以實測為準） */
export async function probeBackends(wasmPath: string, info?: DeviceInfo, fetcher?: typeof fetch): Promise<BackendProbe[]> {
  const dev = info ?? (await collectDeviceInfo());
  const wasm = await probeWasmAssets(wasmPath, fetcher);
  const out: BackendProbe[] = [];
  out.push(
    dev.webgl.supported
      ? { backend: 'webgl', supported: true, note: dev.webgl.software ? '軟體渲染（沒有硬體 GPU 加速，會很慢）' : dev.webgl.webgl2 ? undefined : '僅 WebGL 1（可能較慢或不穩）' }
      : { backend: 'webgl', supported: false, reason: '瀏覽器沒有提供 WebGL' }
  );
  out.push(dev.webgpu.supported ? { backend: 'webgpu', supported: true, note: '實驗性' } : { backend: 'webgpu', supported: false, reason: dev.webgpu.reason ?? '不支援 WebGPU' });
  out.push(wasm.available ? { backend: 'wasm', supported: true, note: dev.wasmSimd ? 'SIMD' : '無 SIMD（較慢）' } : { backend: 'wasm', supported: false, reason: wasm.reason });
  out.push({ backend: 'cpu', supported: true });
  return out;
}
