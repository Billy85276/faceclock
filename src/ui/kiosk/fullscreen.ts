/**
 * 全螢幕輔助（kiosk「重新進入全螢幕」按鈕用）。
 *
 * 一開始點「點擊開始」會進全螢幕，但使用者操作（下拉通知列、返回鍵、切換 App…）可能退出，
 * 而 requestFullscreen 必須在使用者手勢內呼叫，所以需要一顆常駐的小按鈕讓人「再按一下」回到全螢幕。
 * 這裡是純判斷 + 瀏覽器 API 的薄包裝（含 webkit 前綴），不碰 DOM 建立；按鈕本體在 kiosk/index.ts。
 */

/** 全螢幕按鈕的顯示條件（所有條件都要成立才顯示） */
export interface FsButtonEnv {
  /** 瀏覽器支援 requestFullscreen（iPhone Safari 不支援 → 隱藏） */
  supported: boolean;
  /** 目前已是全螢幕（Fullscreen API 或 PWA display-mode: fullscreen） */
  isFullscreen: boolean;
  /** 確認畫面顯示中 */
  confirmVisible: boolean;
  /** 電源模式：dim（調暗）/ sleep（休眠）時不顯示 */
  powerMode: string | null | undefined;
  /** 待機轉場進行中（kiosk 根元素有 data-sb） */
  sleepTransition: boolean;
  /** 「點擊開始」啟動閘還在 */
  gateVisible: boolean;
}

export function shouldShowFsButton(e: FsButtonEnv): boolean {
  if (!e.supported || e.isFullscreen) return false;
  if (e.confirmVisible || e.gateVisible || e.sleepTransition) return false;
  if (e.powerMode === 'dim' || e.powerMode === 'sleep') return false;
  return true;
}

type FsDoc = Document & {
  webkitFullscreenElement?: Element | null;
  webkitFullscreenEnabled?: boolean;
  webkitExitFullscreen?: () => void;
};
type FsEl = HTMLElement & { webkitRequestFullscreen?: () => void };

/** 瀏覽器是否支援「由網頁要求全螢幕」 */
export function fsSupported(doc: Document = document): boolean {
  const d = doc as FsDoc;
  const el = doc.documentElement as FsEl;
  const hasApi = typeof el.requestFullscreen === 'function' || typeof el.webkitRequestFullscreen === 'function';
  if (!hasApi) return false;
  // fullscreenEnabled 明確為 false（被政策禁用，例如 iframe 無 allow=fullscreen）→ 不支援
  if (d.fullscreenEnabled === false) return false;
  if (d.fullscreenEnabled === undefined && d.webkitFullscreenEnabled === false) return false;
  return true;
}

/** 目前是否全螢幕：Fullscreen API 的元素，或 PWA 以 display-mode: fullscreen 開啟 */
export function fsActive(doc: Document = document): boolean {
  const d = doc as FsDoc;
  if (d.fullscreenElement || d.webkitFullscreenElement) return true;
  try {
    return typeof matchMedia === 'function' && matchMedia('(display-mode: fullscreen)').matches;
  } catch {
    return false;
  }
}

/** 要求全螢幕（必須在使用者手勢的同步呼叫鏈內）。失敗時 reject（呼叫端自行記錄） */
export function requestFs(doc: Document = document): Promise<void> {
  const el = doc.documentElement as FsEl;
  try {
    if (typeof el.requestFullscreen === 'function') {
      return Promise.resolve(el.requestFullscreen({ navigationUI: 'hide' }));
    }
    if (typeof el.webkitRequestFullscreen === 'function') {
      el.webkitRequestFullscreen();
      return Promise.resolve();
    }
  } catch (e) {
    return Promise.reject(e);
  }
  return Promise.reject(new Error('不支援全螢幕'));
}

/** 全螢幕狀態改變的事件名稱（標準 + webkit 前綴） */
export const FS_CHANGE_EVENTS = ['fullscreenchange', 'webkitfullscreenchange'] as const;

/** 「退出全螢幕」圖示（四個向內的角） */
export function fullscreenExitIconSvg(): string {
  return (
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">' +
    '<path d="M9 4v4a1 1 0 0 1-1 1H4"/><path d="M20 9h-4a1 1 0 0 1-1-1V4"/><path d="M15 20v-4a1 1 0 0 1 1-1h4"/><path d="M4 15h4a1 1 0 0 1 1 1v4"/>' +
    '</svg>'
  );
}

/** 全螢幕按鈕的 SVG（四個向外的角；currentColor） */
export function fullscreenIconSvg(): string {
  return (
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">' +
    '<path d="M4 9V5a1 1 0 0 1 1-1h4"/>' +
    '<path d="M15 4h4a1 1 0 0 1 1 1v4"/>' +
    '<path d="M20 15v4a1 1 0 0 1-1 1h-4"/>' +
    '<path d="M9 20H5a1 1 0 0 1-1-1v-4"/>' +
    '</svg>'
  );
}
