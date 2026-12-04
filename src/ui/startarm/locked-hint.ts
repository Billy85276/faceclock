/**
 * 已打卡鎖定回饋：打卡後閘門會鎖定，要「離開鏡頭一下」才會重新感應。若人還站在鏡頭前，
 * 畫面完全沒反應會讓人以為壞了（其實是已打卡的保護）。這裡在「鎖定中且臉還在」超過 1 秒時，
 * 於畫面下方顯示一條提示，臉離開或解除鎖定就淡出。
 */
import type { RecognitionService } from '../../contracts';

export function installLockedHint(recognition: RecognitionService, host: HTMLElement): () => void {
  const el = document.createElement('div');
  el.setAttribute('role', 'status');
  el.className = 'sc-locked-hint';
  el.style.cssText =
    'position:fixed;left:50%;bottom:calc(14vmin + env(safe-area-inset-bottom,0px));transform:translateX(-50%);z-index:50;max-width:88vw;padding:10px 18px;border-radius:999px;' +
    'background:rgba(214,120,20,.94);color:#fff;font:700 16px/1.3 "Noto Sans TC","Microsoft JhengHei",system-ui,sans-serif;text-align:center;' +
    'box-shadow:0 4px 16px rgba(0,0,0,.3);opacity:0;pointer-events:none;transition:opacity .25s;';
  el.textContent = '已打卡・請先離開鏡頭一下再重新感應';
  host.appendChild(el);
  let since = 0;
  const off = recognition.onTelemetry((t) => {
    const locked = t.gateState === 'locked' && t.faceCount > 0;
    const now = performance.now();
    if (!locked) since = 0;
    else if (since === 0) since = now;
    const show = locked && now - since > 1000;
    el.style.opacity = show ? '1' : '0';
  });
  return () => {
    off();
    el.remove();
  };
}
