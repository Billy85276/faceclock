/**
 * 相機層：真實前鏡頭（getUserMedia）與合成鏡頭（見 mock-camera.ts）共用的 CameraLike 介面。
 *
 * 真實相機特性：
 *  - 約束：facingMode:'user'、設定檔的解析度（ideal）、frameRate ideal 15 / max 30、無音訊。
 *  - 隱藏的 <video playsinline muted autoplay> 在 DOM 內（不能 display:none，否則部分瀏覽器會暫停解碼）。
 *  - 軌道 ended / mute、devicechange、分頁回到前景 → 自動重連（指數退避 1s,2s,4s … 最長 30s；回前景/插拔裝置時立刻重試）。
 *  - 權限 / 找不到相機 / 被占用 → state:'error' + 繁中訊息，並持續在背景重試（使用者之後允許權限即自動恢復）。
 */
import type { Logger, Unsub } from '../contracts';

export type CameraStateName = 'idle' | 'starting' | 'ready' | 'error';
export interface CameraState {
  state: CameraStateName;
  message?: string;
}

export interface CameraLike {
  readonly kind: 'camera' | 'mock';
  /** 啟動。resolve = 第一次嘗試是否成功（失敗不 throw，會在背景持續重試）。重複呼叫冪等。 */
  start(): Promise<boolean>;
  stop(): void;
  /** 供推論讀取像素的來源元素 */
  readonly element: HTMLVideoElement | HTMLCanvasElement;
  ready(): boolean;
  width(): number;
  height(): number;
  label(): string | undefined;
  /** 後台預覽元素（每次回傳同一個；不可 stop 它） */
  getPreview(): HTMLVideoElement | HTMLCanvasElement;
  /** 設定預覽是否鏡像（CSS） */
  setMirror(mirror: boolean): void;
  onState(cb: (s: CameraState) => void): Unsub;
  readonly state: CameraState;
}

export interface CameraOptions {
  log: Logger;
  getConfig: () => { width: number; height: number; mirror: boolean };
}

/** 把 getUserMedia 的錯誤轉成繁中、可直接顯示給現場人員的訊息。 */
export function describeCameraError(err: unknown): string {
  const name = (err as { name?: string })?.name ?? '';
  const msg = (err as { message?: string })?.message ?? String(err);
  if (typeof window !== 'undefined' && window.isSecureContext === false) {
    return '無法使用相機：需要 HTTPS（或 localhost）連線才能開啟相機';
  }
  switch (name) {
    case 'NotAllowedError':
    case 'PermissionDeniedError':
    case 'SecurityError':
      return '無法使用相機：請在瀏覽器網址列允許相機權限';
    case 'NotFoundError':
    case 'DevicesNotFoundError':
    case 'OverconstrainedError':
      return '找不到相機：請確認裝置有前鏡頭且未被停用';
    case 'NotReadableError':
    case 'TrackStartError':
    case 'AbortError':
      return '相機被其他程式占用或無法讀取：請關閉其他使用相機的 App 後重試';
    default:
      return `相機啟動失敗：${msg}`;
  }
}

const HIDDEN_STYLE =
  'position:fixed;left:0;top:0;width:2px;height:2px;opacity:0;pointer-events:none;z-index:-1;';

export function createCamera(opts: CameraOptions): CameraLike {
  const { log } = opts;
  const video = document.createElement('video');
  video.setAttribute('playsinline', '');
  video.setAttribute('autoplay', '');
  video.muted = true;
  video.playsInline = true;
  video.autoplay = true;
  video.setAttribute('aria-hidden', 'true');
  video.style.cssText = HIDDEN_STYLE;

  let preview: HTMLVideoElement | null = null;
  let stream: MediaStream | null = null;
  let trackLabel: string | undefined;
  let running = false;
  let starting: Promise<boolean> | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let retryCount = 0;
  let cur: CameraState = { state: 'idle' };
  const listeners = new Set<(s: CameraState) => void>();
  const cleanups: Array<() => void> = [];

  const setState = (s: CameraState) => {
    if (cur.state === s.state && cur.message === s.message) return;
    cur = s;
    for (const cb of [...listeners]) {
      try {
        cb(s);
      } catch (e) {
        log.error('camera', 'state listener error', String(e));
      }
    }
  };

  const applyMirror = (mirror: boolean) => {
    if (preview) preview.style.transform = mirror ? 'scaleX(-1)' : '';
  };

  const releaseStream = () => {
    if (stream) {
      for (const t of stream.getTracks()) {
        t.onended = null;
        t.onmute = null;
        t.onunmute = null;
        try {
          t.stop();
        } catch {
          /* ignore */
        }
      }
    }
    stream = null;
    video.srcObject = null;
    if (preview) preview.srcObject = null;
  };

  const clearRetry = () => {
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;
  };

  const scheduleRetry = (reason: string) => {
    if (!running) return;
    clearRetry();
    const delay = Math.min(1000 * 2 ** retryCount, 30000);
    retryCount++;
    log.warn('camera', `將在 ${Math.round(delay / 1000)}s 後重連相機（${reason}）`);
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void connect();
    }, delay);
  };

  const onTrackLost = (why: string) => {
    if (!running) return;
    log.warn('camera', `相機軌道中斷：${why}`);
    releaseStream();
    setState({ state: 'error', message: '相機中斷，重新連線中…' });
    scheduleRetry(why);
  };

  async function acquire(): Promise<MediaStream> {
    const c = opts.getConfig();
    const md = navigator.mediaDevices;
    if (!md?.getUserMedia) {
      const e = new Error('navigator.mediaDevices 不存在（非 HTTPS？）');
      e.name = 'SecurityError';
      throw e;
    }
    try {
      return await md.getUserMedia({
        video: {
          facingMode: 'user',
          width: { ideal: c.width },
          height: { ideal: c.height },
          frameRate: { ideal: 15, max: 30 }
        },
        audio: false
      });
    } catch (err) {
      if ((err as { name?: string })?.name === 'OverconstrainedError') {
        log.warn('camera', '相機不支援指定解析度/幀率，改用預設約束重試');
        return md.getUserMedia({ video: true, audio: false });
      }
      throw err;
    }
  }

  async function connect(): Promise<boolean> {
    if (!running) return false;
    setState({ state: 'starting' });
    try {
      releaseStream();
      const s = await acquire();
      if (!running) {
        for (const t of s.getTracks()) t.stop();
        return false;
      }
      stream = s;
      const track = s.getVideoTracks()[0];
      trackLabel = track?.label || undefined;
      if (track) {
        track.onended = () => onTrackLost('ended');
        track.onmute = () => log.warn('camera', '相機軌道 muted（可能被系統暫停）');
        track.onunmute = () => log.info('camera', '相機軌道 unmuted');
      }
      video.srcObject = s;
      if (preview) preview.srcObject = s;
      await video.play().catch((e) => {
        throw Object.assign(new Error(String(e?.message ?? e)), { name: 'AbortError' });
      });
      void preview?.play().catch(() => undefined);
      // 等第一個畫面尺寸
      const t0 = Date.now();
      while (running && (video.videoWidth === 0 || video.readyState < 2) && Date.now() - t0 < 5000) {
        await new Promise((r) => setTimeout(r, 40));
      }
      if (!running) return false;
      if (video.videoWidth === 0) throw Object.assign(new Error('相機沒有送出畫面'), { name: 'NotReadableError' });
      retryCount = 0;
      log.info('camera', '相機就緒', { label: trackLabel, w: video.videoWidth, h: video.videoHeight });
      setState({ state: 'ready' });
      return true;
    } catch (err) {
      const message = describeCameraError(err);
      log.error('camera', message, { name: (err as { name?: string })?.name, detail: String((err as Error)?.message ?? err) });
      releaseStream();
      setState({ state: 'error', message });
      scheduleRetry((err as { name?: string })?.name ?? 'error');
      return false;
    }
  }

  const retryNow = (why: string) => {
    if (!running) return;
    if (cur.state === 'ready' && stream && stream.getVideoTracks().some((t) => t.readyState === 'live')) return;
    log.info('camera', `立即重連相機（${why}）`);
    clearRetry();
    retryCount = 0;
    void connect();
  };

  return {
    kind: 'camera',
    element: video,
    get state() {
      return cur;
    },
    start() {
      if (starting) return starting;
      if (running) return Promise.resolve(cur.state === 'ready');
      running = true;
      if (!video.isConnected) document.body.appendChild(video);
      const onVis = () => {
        if (document.visibilityState !== 'visible') return;
        const live = stream?.getVideoTracks().some((t) => t.readyState === 'live');
        if (!live) retryNow('回到前景');
        else {
          void video.play().catch(() => undefined);
          void preview?.play().catch(() => undefined);
        }
      };
      document.addEventListener('visibilitychange', onVis);
      cleanups.push(() => document.removeEventListener('visibilitychange', onVis));
      // 看門狗：串流「看起來正常」但實際沒有畫面（軌道被系統靜音、被其他 App 搶走、視訊停格）→ 黑畫面卻顯示綠色正常。
      // 每 2 秒檢查影格是否前進；停滯超過 5 秒先試著重新播放，超過 10 秒視為相機失效：標成錯誤並重連（備援手動打卡的提示也會跟著出現）。
      let lastT = -1;
      let stalledSince = 0;
      const wd = setInterval(() => {
        if (!running || cur.state !== 'ready' || !stream || document.visibilityState !== 'visible') {
          stalledSince = 0;
          return;
        }
        const track = stream.getVideoTracks()[0];
        const dead = !track || track.readyState !== 'live' || track.muted;
        const t = video.currentTime;
        const frozen = t === lastT || video.readyState < 2 || video.videoWidth === 0;
        lastT = t;
        if (!dead && !frozen) {
          stalledSince = 0;
          return;
        }
        const now = performance.now();
        if (!stalledSince) stalledSince = now;
        const dur = now - stalledSince;
        if (dur > 5000 && dur <= 10000) {
          void video.play().catch(() => undefined);
          void preview?.play().catch(() => undefined);
        } else if (dur > 10000) {
          stalledSince = 0;
          log.error('camera', '相機沒有畫面（影格停滯 / 軌道靜音），判定相機失效並重連', { dead, muted: track?.muted, readyState: video.readyState });
          onTrackLost('相機沒有畫面');
        }
      }, 2000);
      cleanups.push(() => clearInterval(wd));
      const onDev = () => retryNow('devicechange');
      try {
        navigator.mediaDevices?.addEventListener?.('devicechange', onDev);
        cleanups.push(() => navigator.mediaDevices?.removeEventListener?.('devicechange', onDev));
      } catch {
        /* ignore */
      }
      starting = connect().finally(() => {
        starting = null;
      });
      return starting;
    },
    stop() {
      running = false;
      clearRetry();
      for (const c of cleanups.splice(0)) c();
      releaseStream();
      video.remove();
      setState({ state: 'idle' });
    },
    ready: () => cur.state === 'ready' && video.readyState >= 2 && video.videoWidth > 0,
    width: () => video.videoWidth,
    height: () => video.videoHeight,
    label: () => trackLabel,
    getPreview() {
      if (!preview) {
        preview = document.createElement('video');
        preview.setAttribute('playsinline', '');
        preview.muted = true;
        preview.playsInline = true;
        preview.autoplay = true;
        preview.style.objectFit = 'cover';
        applyMirror(opts.getConfig().mirror);
        if (stream) {
          preview.srcObject = stream;
          void preview.play().catch(() => undefined);
        }
      }
      return preview;
    },
    setMirror: applyMirror,
    onState(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    }
  };
}
