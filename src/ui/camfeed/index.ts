/**
 * 首頁「鏡頭反饋」：長按右下角人臉圖示開啟，讓使用者看見「頭有沒有進入鏡頭、有沒有被辨識到」。
 *
 * 設計重點（休眠機制直接同步既有機制，不另寫一套）：
 *  - 電源：power.onMode 進入 dim / sleep 立刻關閉並釋放預覽（與辨識的 idle 降頻同一個來源）。
 *  - 不額外增加偵測頻率：只讀 recognition.onTelemetry（既有）；臉部網格用既有的 setMeshCapture/getLastMesh，
 *    開啟時打開、關閉時（只在是我們打開的情況下）關掉；繪圖 rAF 上限 15fps。
 *  - 無人臉超過 30 秒、總顯示上限 120 秒、頁面 hidden → 自動關閉（原因寫 log）。
 *  - 關閉時：還原預覽元素、移除監聽、清空 canvas、取消 rAF。
 * 本模組不碰 kiosk；整合方式見 docs 或 src/ui/camfeed/README 區塊（回報中的整合點）。
 */
import type { Logger, PowerManager, RecognitionService, RecognitionTelemetry, SettingsStore, Unsub } from '../../contracts';
import { createFaceOverlay, type FaceOverlay } from '../overlay/face-overlay';
import { CLOSE_REASON_TEXT, MAX_DRAW_FPS, closeReason, decideStatus, type CloseReason } from './logic';
import './camfeed.css';

export interface CameraFeedbackDeps {
  recognition: RecognitionService;
  power: PowerManager;
  settings: SettingsStore;
  host: HTMLElement;
  log: Logger;
}
export interface CameraFeedback {
  open(): void;
  close(): void;
  isOpen(): boolean;
  toggle(): void;
  dispose(): void;
}

/** 長按放開後瀏覽器仍會補一個 click；開啟後這段時間內的點擊視為同一次手勢，不關閉 */
const IGNORE_CLICK_MS = 450;
const DRAW_INTERVAL_MS = 1000 / MAX_DRAW_FPS;

interface Session {
  root: HTMLElement;
  box: HTMLElement;
  status: HTMLElement;
  hint: HTMLElement;
  ovCanvas: HTMLCanvasElement;
  overlay: FaceOverlay;
  openedAt: number;
  lastFaceAt: number;
  tm: RecognitionTelemetry | null;
  tmAt: number;
  unsubs: Unsub[];
  raf: number;
  lastDraw: number;
  pv: HTMLVideoElement | HTMLCanvasElement | null;
  pvParent: ParentNode | null;
  pvNext: ChildNode | null;
  pvStyle: string | null;
  meshOn: boolean;
  aspect: number;
  lastKey: string;
  onPause: () => void;
}

export function createCameraFeedback(deps: CameraFeedbackDeps): CameraFeedback {
  const { recognition, power, settings, host, log } = deps;
  let s: Session | null = null;

  function mirror(): boolean {
    try {
      return !!settings.get().recognition.camera.mirror;
    } catch {
      return false;
    }
  }

  function attachPreview(se: Session) {
    const el = recognition.getPreviewElement();
    if (!el || el === se.pv) return;
    detachPreview(se);
    se.pv = el;
    se.pvParent = el.parentNode;
    se.pvNext = el.nextSibling;
    se.pvStyle = el.getAttribute('style');
    el.classList.add('sc-cf-pv');
    se.box.insertBefore(el, se.box.firstChild);
    el.style.transform = mirror() ? 'scaleX(-1)' : '';
    // video 被搬動會被瀏覽器暫停：主動 play 並監聽 pause 接回
    if (el instanceof HTMLVideoElement) {
      el.addEventListener('pause', se.onPause);
      void el.play().catch(() => undefined);
    }
    const no = se.box.querySelector('.sc-cf-nocam') as HTMLElement | null;
    if (no) no.hidden = true;
  }

  function detachPreview(se: Session) {
    const el = se.pv;
    if (!el) return;
    se.pv = null;
    el.removeEventListener('pause', se.onPause);
    el.classList.remove('sc-cf-pv');
    const tf = el.style.transform; // 保留目前鏡像
    if (se.pvStyle === null) el.removeAttribute('style');
    else el.setAttribute('style', se.pvStyle);
    el.style.transform = tf;
    if (se.pvParent && (se.pvParent as Node).isConnected) (se.pvParent as Node).insertBefore(el, se.pvNext && se.pvNext.parentNode === se.pvParent ? se.pvNext : null);
    else el.remove();
    if (el instanceof HTMLVideoElement && el.paused) void el.play().catch(() => undefined);
    se.pvParent = se.pvNext = null;
  }

  function currentAspect(se: Session): number {
    const el = se.pv;
    if (el instanceof HTMLVideoElement && el.videoWidth > 0) return el.videoWidth / el.videoHeight;
    if (el instanceof HTMLCanvasElement && el.height > 0) return el.width / el.height;
    return 4 / 3;
  }

  function tick(now: number) {
    const se = s;
    if (!se) return;
    se.raf = requestAnimationFrame(tick);
    if (now - se.lastDraw < DRAW_INTERVAL_MS) return;
    se.lastDraw = now;

    // 休眠條件（power 另由 onMode 即時處理；這裡補無臉逾時／上限／hidden）
    const t = Date.now();
    const why = closeReason({ now: t, openedAt: se.openedAt, lastFaceAt: se.lastFaceAt, mode: power.mode, hidden: document.hidden });
    if (why) {
      closeFor(why);
      return;
    }
    if (!se.pv) attachPreview(se);

    // 外框比例跟著視訊
    const asp = currentAspect(se);
    if (Math.abs(asp - se.aspect) > 0.01) {
      se.aspect = asp;
      se.box.style.aspectRatio = String(asp);
      se.box.style.setProperty('--cf-asp', String(asp));
    }
    // 自動縮放：依「可用區域」（面板剩餘空間）與視訊比例，算出剛好放得下的大小（直向/橫向、任何螢幕都不溢出）
    const stageEl = se.box.parentElement;
    if (stageEl) {
      const sw = stageEl.clientWidth;
      const sh = stageEl.clientHeight;
      if (sw > 0 && sh > 0) {
        const bw = Math.floor(Math.min(sw, sh * se.aspect));
        const bh = Math.floor(bw / se.aspect);
        if (se.box.style.width !== `${bw}px` || se.box.style.height !== `${bh}px`) {
          se.box.style.setProperty('width', `${bw}px`, 'important');
          se.box.style.setProperty('height', `${bh}px`, 'important');
        }
      }
    }
    const w = se.box.clientWidth;
    const h = se.box.clientHeight;
    if (w > 0 && h > 0) se.overlay.resize(w, h);

    const m = mirror();
    const st = decideStatus(se.tm && t - se.tmAt < 1500 ? se.tm : null, m); // 超過 1.5 秒沒新 telemetry 視同無臉
    if (st.key !== 'noface') se.lastFaceAt = t;
    if (st.key !== se.lastKey) {
      se.lastKey = st.key;
      se.status.textContent = st.text;
      se.status.hidden = st.key === 'ok'; // 一切正常時不顯示任何狀態文字（不要「OK 可以打卡」），只在有問題時提示
      se.status.dataset.tone = st.tone;
    }
    const mesh = st.key === 'noface' ? null : recognition.getLastMesh();
    se.overlay.draw(mesh, { tone: st.tone, leftEye: st.leftEye, rightEye: st.rightEye, mirror: false, guide: true });
    const left = Math.max(0, Math.ceil((120_000 - (t - se.openedAt)) / 1000));
    void left;
    se.hint.textContent = ''; // 常駐顯示：不再顯示倒數
  }

  /** 內嵌：主畫面（時間/日期）縮小讓出一塊區域給鏡頭，不再被浮動視窗蓋住（直向：上方時間、下方鏡頭；橫向：左邊時間、右邊鏡頭） */
  function setEmbedded(on: boolean) {
    const k = document.querySelector<HTMLElement>('.sc-kiosk');
    if (on) {
      k?.setAttribute('data-cf', '1');
      document.documentElement.setAttribute('data-cf', '1');
    } else {
      k?.removeAttribute('data-cf');
      document.documentElement.removeAttribute('data-cf');
    }
  }

  function closeFor(reason: CloseReason | 'manual' | 'dispose') {
    if (!s) return;
    const se = s;
    s = null;
    cancelAnimationFrame(se.raf);
    for (const u of se.unsubs) {
      try {
        u();
      } catch {
        /* 忽略 */
      }
    }
    se.unsubs.length = 0;
    document.removeEventListener('visibilitychange', onVis);
    detachPreview(se);
    if (se.meshOn) recognition.setMeshCapture?.(false);
    se.overlay.clear();
    se.overlay.dispose();
    se.root.remove();
    setEmbedded(false);
    log.info('camfeed', reason === 'manual' || reason === 'dispose' ? `鏡頭反饋關閉（${reason === 'manual' ? '使用者點按' : '元件釋放'}）` : `鏡頭反饋自動關閉：${CLOSE_REASON_TEXT[reason]}`);
  }

  function onVis() {
    if (document.hidden && s) closeFor('page-hidden');
  }

  function open() {
    if (s) return;
    if (power.mode !== 'active') {
      log.debug('camfeed', `電源模式 ${power.mode}，不開啟鏡頭反饋`);
      return;
    }
    const root = document.createElement('div');
    root.className = 'sc-cf-root';
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-label', '鏡頭反饋');
    root.innerHTML =
      '<div class="sc-cf-panel"><div class="sc-cf-stage"><div class="sc-cf-box"><div class="sc-cf-nocam">鏡頭尚未就緒…</div>' +
      '<canvas class="sc-cf-ov"></canvas><div class="sc-cf-scan"></div></div></div>' +
      '<div class="sc-cf-bar"><div class="sc-cf-status" data-tone="warn" aria-live="polite">沒偵測到人臉</div><div class="sc-cf-hint"></div></div></div>';
    const box = root.querySelector('.sc-cf-box') as HTMLElement;
    const ovCanvas = root.querySelector('.sc-cf-ov') as HTMLCanvasElement;
    const now = Date.now();
    const se: Session = {
      root,
      box,
      status: root.querySelector('.sc-cf-status') as HTMLElement,
      hint: root.querySelector('.sc-cf-hint') as HTMLElement,
      ovCanvas,
      overlay: createFaceOverlay(ovCanvas),
      openedAt: now,
      lastFaceAt: now,
      tm: null,
      tmAt: 0,
      unsubs: [],
      raf: 0,
      lastDraw: 0,
      pv: null,
      pvParent: null,
      pvNext: null,
      pvStyle: null,
      meshOn: false,
      aspect: 4 / 3,
      lastKey: 'noface',
      onPause: () => {
        const el = se.pv;
        if (el instanceof HTMLVideoElement && el.paused) void el.play().catch(() => undefined);
      }
    };
    s = se;
    // 長按開啟後手指常常還按著：放開時瀏覽器會補一個 click，會立刻把面板關掉（看起來像「彈出一下就消失」）。
    // 只有「在面板上重新按下」的那一次點按才算關閉。
    let armed = false;
    root.addEventListener('pointerdown', () => {
      armed = Date.now() - se.openedAt >= IGNORE_CLICK_MS;
    });
    root.addEventListener('click', () => {
      if (!armed) return;
      armed = false;
      closeFor('manual');
    });
    host.appendChild(root);
    setEmbedded(true);
    attachPreview(se);
    if (recognition.setMeshCapture) {
      recognition.setMeshCapture(true);
      se.meshOn = true;
    }
    se.unsubs.push(recognition.onTelemetry((t) => {
        se.tm = t;
        se.tmAt = Date.now();
      }));
    se.unsubs.push(
      power.onMode((m) => {
        if (m === 'dim') closeFor('power-dim');
        else if (m === 'sleep') closeFor('power-sleep');
      })
    );
    document.addEventListener('visibilitychange', onVis);
    requestAnimationFrame(() => root.classList.add('on'));
    se.raf = requestAnimationFrame(tick);
    log.info('camfeed', '鏡頭反饋開啟');
  }

  return {
    open,
    close: () => closeFor('manual'),
    isOpen: () => s !== null,
    toggle() {
      if (s) closeFor('manual');
      else open();
    },
    dispose: () => closeFor('dispose')
  };
}
