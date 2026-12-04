/**
 * 合成鏡頭（Mock Camera）：不呼叫 getUserMedia，以 canvas 當作畫面來源。
 *
 * 啟用方式：網址 `?mockCam=1`，或 settings.recognition.cameraSource === 'mock'。
 * 選用的場景清單：`/__fixtures__/faces/manifest.json`（本專案不附帶；找不到時自動退回內建 `empty` 場景，不會報錯。自己的測試素材請放在 .gitignore 的 tests/fixtures/faces/ 並自行提供清單）
 *   { "width":640, "height":480, "scenes": { "<id>": { "file": "person-front.jpg", "desc": "…" } } }
 * 內建場景：`empty`（純背景，永遠存在）。預設場景：`?mockScene=<id>`，否則 'empty'。
 *
 * 場景圖片本身就是「一個相機畫面」（4:3），以 cover 方式畫滿 canvas。
 * 為了貼近真實相機，每幀加入 ±1px 微抖動、極輕微的亮度起伏與顆粒雜訊（opts.noise=false 可關閉）。
 */
import type { Logger, MockCameraControl, Unsub } from '../contracts';
import type { CameraLike, CameraState } from './camera';

export interface MockSceneDef {
  file: string;
  desc?: string;
}
export interface MockManifest {
  width?: number;
  height?: number;
  scenes: Record<string, MockSceneDef>;
}

export interface MockCameraOptions {
  log: Logger;
  width: number;
  height: number;
  initialScene?: string;
  noise?: boolean;
  /** 預設 '/__fixtures__/faces' */
  fixturesBase?: string;
  /** 畫面更新頻率，預設 15fps（貼近真實相機） */
  fps?: number;
}

export type MockCamera = CameraLike & { readonly control: MockCameraControl };

export const EMPTY_SCENE = 'empty';

export function createMockCamera(opts: MockCameraOptions): MockCamera {
  const { log } = opts;
  const base = opts.fixturesBase ?? '/__fixtures__/faces';
  const W = opts.width;
  const H = opts.height;
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  canvas.setAttribute('data-mock-camera', '1');
  const ctx = canvas.getContext('2d', { alpha: false }) as CanvasRenderingContext2D;

  let manifest: MockManifest = { scenes: {} };
  let manifestLoaded: Promise<void> | null = null;
  const bitmaps = new Map<string, CanvasImageSource>();
  let current = EMPTY_SCENE;
  let timer: ReturnType<typeof setInterval> | null = null;
  let running = false;
  let cur: CameraState = { state: 'idle' };
  const listeners = new Set<(s: CameraState) => void>();
  const noise = opts.noise !== false;

  // 預先產生一張雜訊貼圖（64x64），每幀隨機位移疊上，成本極低
  const noiseTile = document.createElement('canvas');
  noiseTile.width = 64;
  noiseTile.height = 64;
  {
    const g = noiseTile.getContext('2d')!;
    const img = g.createImageData(64, 64);
    for (let i = 0; i < img.data.length; i += 4) {
      const v = Math.random() * 255;
      img.data[i] = img.data[i + 1] = img.data[i + 2] = v;
      img.data[i + 3] = 255;
    }
    g.putImageData(img, 0, 0);
  }

  const setState = (s: CameraState) => {
    cur = s;
    for (const cb of [...listeners]) cb(s);
  };

  function loadManifest(): Promise<void> {
    if (!manifestLoaded) {
      manifestLoaded = (async () => {
        try {
          const res = await fetch(`${base}/manifest.json`, { cache: 'no-store' });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const json = (await res.json()) as MockManifest;
          if (!json || typeof json.scenes !== 'object') throw new Error('manifest 格式錯誤');
          manifest = json;
          log.info('mockcam', `載入 ${Object.keys(json.scenes).length} 個場景`);
        } catch (e) {
          log.warn('mockcam', `找不到場景清單（${base}/manifest.json），只有 'empty' 場景可用`, String((e as Error)?.message ?? e));
        }
      })();
    }
    return manifestLoaded;
  }

  async function loadBitmap(id: string): Promise<CanvasImageSource | null> {
    if (id === EMPTY_SCENE) return null;
    const cached = bitmaps.get(id);
    if (cached) return cached;
    await loadManifest();
    const def = manifest.scenes[id];
    if (!def) throw new Error(`未知的 mock 場景：${id}（可用：${[EMPTY_SCENE, ...Object.keys(manifest.scenes)].join(', ')}）`);
    const res = await fetch(`${base}/${def.file}`, { cache: 'force-cache' });
    if (!res.ok) throw new Error(`場景圖片載入失敗：${def.file} (HTTP ${res.status})`);
    const blob = await res.blob();
    const bmp = await createImageBitmap(blob);
    bitmaps.set(id, bmp);
    return bmp;
  }

  let frameNo = 0;
  function draw() {
    const bmp = bitmaps.get(current) ?? null;
    ctx.save();
    if (!bmp) {
      const g = ctx.createLinearGradient(0, 0, 0, H);
      g.addColorStop(0, '#2b3038');
      g.addColorStop(1, '#1c2026');
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, W, H);
    } else {
      const jx = noise ? (Math.random() - 0.5) * 2 : 0;
      const jy = noise ? (Math.random() - 0.5) * 2 : 0;
      const sw = (bmp as ImageBitmap).width;
      const sh = (bmp as ImageBitmap).height;
      // cover
      const s = Math.max(W / sw, H / sh);
      const dw = sw * s;
      const dh = sh * s;
      ctx.drawImage(bmp, (W - dw) / 2 + jx, (H - dh) / 2 + jy, dw, dh);
    }
    if (noise) {
      // 亮度起伏 ±2%
      ctx.globalAlpha = 0.02;
      ctx.fillStyle = frameNo % 2 ? '#fff' : '#000';
      ctx.fillRect(0, 0, W, H);
      // 顆粒雜訊（很淡）
      ctx.globalAlpha = 0.035;
      ctx.globalCompositeOperation = 'overlay';
      const ox = -Math.floor(Math.random() * 64);
      const oy = -Math.floor(Math.random() * 64);
      for (let x = ox; x < W; x += 64) for (let y = oy; y < H; y += 64) ctx.drawImage(noiseTile, x, y);
    }
    ctx.restore();
    frameNo++;
  }

  const control: MockCameraControl = {
    scenes: () => [EMPTY_SCENE, ...Object.keys(manifest.scenes)],
    currentScene: () => current,
    async setScene(id: string) {
      await loadBitmap(id);
      current = id;
      draw(); // 立即更新，讓下一次取幀就是新場景
      log.info('mockcam', `場景 → ${id}`);
    }
  };

  return {
    kind: 'mock',
    element: canvas,
    control,
    get state() {
      return cur;
    },
    async start() {
      if (running) return true;
      running = true;
      setState({ state: 'starting' });
      await loadManifest();
      // 預載全部場景，之後切換是瞬間的
      await Promise.all(
        Object.keys(manifest.scenes).map((id) =>
          loadBitmap(id).catch((e) => log.warn('mockcam', `場景 ${id} 預載失敗`, String((e as Error)?.message ?? e)))
        )
      );
      const want = opts.initialScene ?? EMPTY_SCENE;
      try {
        await control.setScene(want);
      } catch (e) {
        log.warn('mockcam', `預設場景 ${want} 不可用，改用 ${EMPTY_SCENE}`, String((e as Error)?.message ?? e));
        current = EMPTY_SCENE;
        draw();
      }
      timer = setInterval(draw, Math.round(1000 / (opts.fps ?? 15)));
      setState({ state: 'ready' });
      return true;
    },
    stop() {
      running = false;
      if (timer) clearInterval(timer);
      timer = null;
      setState({ state: 'idle' });
    },
    ready: () => cur.state === 'ready',
    width: () => W,
    height: () => H,
    label: () => 'Mock Camera（合成鏡頭）',
    getPreview: () => canvas,
    setMirror(mirror: boolean) {
      canvas.style.transform = mirror ? 'scaleX(-1)' : '';
    },
    onState(cb: (s: CameraState) => void): Unsub {
      listeners.add(cb);
      return () => listeners.delete(cb);
    }
  };
}
