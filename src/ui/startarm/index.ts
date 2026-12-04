/**
 * 啟動保護：按下「點擊開始」之前，辨識不得打卡；按下後右下角的臉部辨識圖示出現圓圈倒數 2 秒，
 * 倒數完才啟用打卡（避免按下開始當下面前剛好有人 / 手勢造成誤觸發）。
 */
export const ARM_COUNTDOWN_MS = 2000;

export function showArmCountdown(ms = ARM_COUNTDOWN_MS): Promise<void> {
  return new Promise((resolve) => {
    const icon = document.querySelector<HTMLElement>('[data-layout-id="faceIcon"]');
    if (!icon || icon.hidden) {
      setTimeout(resolve, ms);
      return;
    }
    const NS = 'http://www.w3.org/2000/svg';
    const wrap = document.createElement('div');
    wrap.setAttribute('aria-hidden', 'true');
    wrap.style.cssText = 'position:absolute;inset:-14%;pointer-events:none;z-index:3;';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '0 0 100 100');
    svg.style.cssText = 'width:100%;height:100%;transform:rotate(-90deg);overflow:visible';
    const mk = (stroke: string, opacity: string) => {
      const c = document.createElementNS(NS, 'circle');
      c.setAttribute('cx', '50');
      c.setAttribute('cy', '50');
      c.setAttribute('r', '46');
      c.setAttribute('fill', 'none');
      c.setAttribute('stroke', stroke);
      c.setAttribute('stroke-width', '5');
      c.setAttribute('stroke-linecap', 'round');
      c.setAttribute('opacity', opacity);
      return c;
    };
    const track = mk('#9aa4b2', '0.35');
    const arc = mk('#1e90ff', '1');
    const C = 2 * Math.PI * 46;
    arc.setAttribute('stroke-dasharray', String(C));
    arc.setAttribute('stroke-dashoffset', String(C));
    svg.append(track, arc);
    wrap.append(svg);
    icon.append(wrap);
    const t0 = performance.now();
    const step = (): void => {
      const p = Math.min(1, (performance.now() - t0) / ms);
      arc.setAttribute('stroke-dashoffset', String(C * (1 - p)));
      if (p < 1) requestAnimationFrame(step);
      else {
        wrap.remove();
        resolve();
      }
    };
    requestAnimationFrame(step);
  });
}
