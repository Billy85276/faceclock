/**
 * 首頁「鏡頭反饋」手勢：長按右下角的人臉（鏡頭）圖示 ≥ 500ms 開啟；開啟後點按任一處關閉（面板自己處理）。
 * 用 document 層的 pointer 事件 + 圖示的版面矩形判斷，不依賴圖示本身是否接收指標事件（常駐畫面圖示預設不攔截觸控）。
 * 只在辨識執行中（runState === 'running'）且沒有後台 / 版面編輯 / 檢測模式時才作用。
 */
import type { CameraFeedback } from './index';

export interface FaceIconGestureDeps {
  feedback: CameraFeedback;
  /** 目前是否允許開啟（辨識執行中、無後台等） */
  enabled: () => boolean;
  holdMs?: number;
  onTrigger?: () => void;
}

export function installFaceIconGesture(deps: FaceIconGestureDeps): () => void {
  const holdMs = deps.holdMs ?? 500;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let sx = 0;
  let sy = 0;

  const hit = (x: number, y: number): boolean => {
    const el = document.querySelector<HTMLElement>('[data-layout-id="faceIcon"]');
    if (!el || el.hidden) return false;
    const r = el.getBoundingClientRect();
    const pad = 10; // 手指比圖示大：放寬命中範圍
    return x >= r.left - pad && x <= r.right + pad && y >= r.top - pad && y <= r.bottom + pad;
  };
  const cancel = (): void => {
    clearTimeout(timer);
    timer = undefined;
  };
  const down = (e: PointerEvent): void => {
    cancel();
    if (deps.feedback.isOpen() || !deps.enabled() || !hit(e.clientX, e.clientY)) return;
    sx = e.clientX;
    sy = e.clientY;
    timer = setTimeout(() => {
      timer = undefined;
      if (deps.enabled() && !deps.feedback.isOpen()) {
        deps.onTrigger?.();
        deps.feedback.open();
      }
    }, holdMs);
  };
  const move = (e: PointerEvent): void => {
    if (timer !== undefined && Math.hypot(e.clientX - sx, e.clientY - sy) > 14) cancel();
  };
  document.addEventListener('pointerdown', down, true);
  document.addEventListener('pointermove', move, true);
  document.addEventListener('pointerup', cancel, true);
  document.addEventListener('pointercancel', cancel, true);
  return () => {
    cancel();
    document.removeEventListener('pointerdown', down, true);
    document.removeEventListener('pointermove', move, true);
    document.removeEventListener('pointerup', cancel, true);
    document.removeEventListener('pointercancel', cancel, true);
  };
}
