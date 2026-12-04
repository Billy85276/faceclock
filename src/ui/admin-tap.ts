/**
 * 隱藏手勢：快速連點畫面「左上角」區塊 5 下 → 進入後台。
 * （長按時間 2 秒也能進後台，兩種都可用。）
 * 規則：點擊位置在視窗左上 30%×40% 內（REGION_W／REGION_H）；相鄰兩下間隔 ≤ 1.2 秒；5 下總時間 ≤ 4 秒。
 * 回饋：每點一下左上角出現一圈很淡的漣漪；第 3 下起顯示「再點 N 下進入後台」提示。
 */
export interface AdminTapOptions {
  onTrigger: () => void;
  /** 目前是否允許觸發（例如後台/編輯模式已開啟時回傳 false） */
  enabled: () => boolean;
  taps?: number;
}

export function installAdminTapGesture(opts: AdminTapOptions): () => void {
  const need = opts.taps ?? 5;
  const REGION_W = 0.3; // 16:9 橫向時點擊區放大
  const REGION_H = 0.4;
  const GAP_MS = 1200;
  const TOTAL_MS = 4000;
  let times: number[] = [];
  let hint: HTMLDivElement | null = null;
  let hintTimer: ReturnType<typeof setTimeout> | undefined;

  const showHint = (left: number) => {
    if (!hint) {
      hint = document.createElement('div');
      hint.setAttribute('aria-hidden', 'true');
      hint.style.cssText =
        'position:fixed;left:calc(10px + env(safe-area-inset-left,0px));top:calc(10px + env(safe-area-inset-top,0px));z-index:8500;padding:8px 14px;border-radius:999px;' +
        'background:rgba(20,24,30,.78);color:#fff;font:600 14px/1.2 "Noto Sans TC","Microsoft JhengHei",system-ui,sans-serif;pointer-events:none;' +
        'opacity:0;transition:opacity .15s;font-variant-numeric:tabular-nums';
      document.body.append(hint);
    }
    hint.textContent = `再點 ${left} 下進入後台`;
    hint.style.opacity = '1';
    clearTimeout(hintTimer);
    hintTimer = setTimeout(() => hint && (hint.style.opacity = '0'), GAP_MS + 200);
  };

  const ripple = (x: number, y: number) => {
    const r = document.createElement('div');
    r.setAttribute('aria-hidden', 'true');
    r.style.cssText = `position:fixed;left:${x - 22}px;top:${y - 22}px;width:44px;height:44px;border-radius:50%;z-index:8400;pointer-events:none;border:2px solid rgba(120,130,150,.55);transform:scale(.4);opacity:.9;transition:transform .35s ease-out,opacity .35s ease-out`;
    document.body.append(r);
    requestAnimationFrame(() => {
      r.style.transform = 'scale(1.3)';
      r.style.opacity = '0';
    });
    setTimeout(() => r.remove(), 450);
  };

  const onDown = (e: PointerEvent) => {
    if (!opts.enabled()) return;
    const inRegion = e.clientX <= innerWidth * REGION_W && e.clientY <= innerHeight * REGION_H;
    if ((e.target as Element | null)?.closest?.('.sc-fs')) return; // 左上角的全螢幕按鈕自己有點按/長按功能，不算進後台連點
    if (!inRegion) {
      times = [];
      return;
    }
    const now = performance.now();
    if (times.length && now - times[times.length - 1] > GAP_MS) times = [];
    times.push(now);
    if (times.length > need) times.shift();
    ripple(e.clientX, e.clientY);
    if (times.length >= need && now - times[0] <= TOTAL_MS) {
      times = [];
      if (hint) hint.style.opacity = '0';
      opts.onTrigger();
      return;
    }
    if (times.length >= 3) showHint(need - times.length);
  };

  document.addEventListener('pointerdown', onDown, { capture: true, passive: true });
  return () => {
    document.removeEventListener('pointerdown', onDown, { capture: true } as EventListenerOptions);
    clearTimeout(hintTimer);
    hint?.remove();
  };
}
