import '../styles/power.css';
import type { PowerMode } from '../contracts';
import { computeUnit } from '../ui/kiosk/layout';
import type { PowerView, PowerViewState } from './controller';
import {
  TRANSITION_SETTLE_MS,
  clampClockScale,
  clampTransitionMs,
  dimFadeMs,
  fitClockFontPx,
  resolveTransition,
  sleepClockWidthRatio,
  type TransitionId
} from './transitions';

/**
 * 調暗 / 休眠覆蓋層（DOM 實作）。
 *  - dim：黑色遮罩，不透明度 = 1 − 亮度%；淡入淡出時長隨轉場時長縮放（none = 瞬間）
 *  - sleep：「待機轉場」狀態機（見下）＋ 近乎全黑的覆蓋層，showClock 時中央留一個很暗的時鐘
 *    （每分鐘更新；位置隨像素微移的 --px/--py；字級 = u × 1.15 × sleepClockScale，且保證不超出視窗）
 *
 * 待機轉場狀態機（只動 kiosk 根元素的 data-sb / data-tx / --tx-ms，其餘全由 CSS transition 完成）：
 *   clean ──(進入)──▶ pre ─(強制 reflow)─▶ in ──(T+緩衝)──▶ on
 *     ▲                                    │ ▲                │
 *     │                                    ▼ │                ▼
 *     └──────(T+緩衝：移除全部屬性)──────── out ◀──(離開)──────┘
 * 任何時刻可反向：in ⇄ out 只是切換屬性，CSS transition 會從「目前畫面值」接續，不會跳格或殘影。
 * 轉場結束（clean）時所有轉場用的屬性與自訂屬性都被移除，內容層的 transform / filter / clip-path 回到 none。
 */

type Phase = 'clean' | 'entering' | 'on' | 'leaving';

/** 待機時鐘要顯示的內容：main = 「時:分」（12 小時制含 AM/PM）、seconds = 兩位數秒（不含冒號） */
export interface SleepClockText {
  /** 「時:分」（不含 AM/PM） */
  hm: string;
  seconds: string;
  /** 12 小時制的 'AM' | 'PM'；24 小時制為空字串 */
  period: string;
}

export function createPowerOverlay(host: HTMLElement, getClock: () => SleepClockText): PowerView {
  let wrap: HTMLElement | null = null;
  let dim: HTMLElement;
  let sleep: HTMLElement;
  let clockEl: HTMLElement;
  let clockText: Text;
  let clockSecText: Text;
  let clockPeriodText: Text;
  let lastMain = '';
  let measure: HTMLElement;
  let clockTimer: ReturnType<typeof setTimeout> | undefined;
  let curDim = 0;

  // 轉場狀態機
  let phase: Phase = 'clean';
  let sbWant = false;
  let curTx: TransitionId = 'zoom';
  let sbTimer: ReturnType<typeof setTimeout> | undefined;
  let popTimer: ReturnType<typeof setTimeout> | undefined;
  let popFlip = false;
  let boundRoot: HTMLElement | null = null;
  let prevMode: PowerMode = 'active';
  let lastShowClock = true;

  // 時鐘字級
  let clockScale = 2.2;
  let showSeconds = false;
  let secScale = 0.5;
  let curveIn = '';
  let curveOut = '';
  const widthCache = new Map<string, number>();
  let resizeBound = false;

  function ensure(): void {
    if (wrap && wrap.parentNode === host) return;
    wrap?.remove();
    wrap = document.createElement('div');
    wrap.className = 'sc-power';
    wrap.setAttribute('aria-hidden', 'true');
    dim = document.createElement('div');
    dim.className = 'sc-dim';
    sleep = document.createElement('div');
    sleep.className = 'sc-sleep';
    clockEl = document.createElement('div');
    clockEl.className = 'sc-sleep-clock';
    const inner = document.createElement('div');
    inner.className = 'sc-sleep-clock-in';
    clockText = document.createTextNode('');
    inner.appendChild(clockText);
    const secEl = document.createElement('span');
    secEl.className = 'sc-sleep-sec';
    clockSecText = document.createTextNode('');
    secEl.appendChild(clockSecText);
    inner.appendChild(secEl);
    const perEl = document.createElement('span');
    perEl.className = 'sc-sleep-period';
    clockPeriodText = document.createTextNode('');
    perEl.appendChild(clockPeriodText);
    inner.appendChild(perEl);
    clockEl.appendChild(inner);
    sleep.appendChild(clockEl);
    measure = document.createElement('span');
    measure.className = 'sc-sleep-measure';
    wrap.append(dim, sleep, measure);
    host.appendChild(wrap);
    curDim = 0;
    widthCache.clear();
    if (!resizeBound && typeof window !== 'undefined') {
      window.addEventListener('resize', onResize);
      resizeBound = true;
    }
  }

  function kioskRoot(): HTMLElement | null {
    return host.closest<HTMLElement>('.sc-kiosk');
  }

  /* ───────────── 調暗遮罩 ───────────── */

  function setDim(target: number, tx: TransitionId, ms: number, fromSleep = false): void {
    const darken = target > curDim;
    let dur = dimFadeMs(tx, ms, darken ? 'darken' : 'wake');
    if (fromSleep && tx !== 'none') dur = ms; // 休眠 → 調暗：與休眠覆蓋層的淡出同步
    dim.style.transitionDuration = `${dur}ms`;
    dim.style.opacity = String(target);
    curDim = target;
  }

  /** 休眠完成後才撤掉調暗遮罩（避免 dim → sleep 途中畫面先變亮再變暗） */
  function releaseDim(): void {
    if (curDim !== 0 && dim) setDim(0, 'none', 0);
  }

  /* ───────────── 待機時鐘（文字 / 字級） ───────────── */

  function textRatio(text: string): number {
    const hit = widthCache.get(text);
    if (hit !== undefined) return hit;
    measure.textContent = text;
    const w = measure.getBoundingClientRect().width / 100;
    if (widthCache.size > 40) widthCache.clear();
    widthCache.set(text, w);
    return w;
  }

  function layoutClock(): void {
    if (!wrap || !clockEl) return;
    const W = host.clientWidth || (typeof innerWidth === 'number' ? innerWidth : 0);
    const H = host.clientHeight || (typeof innerHeight === 'number' ? innerHeight : 0);
    const ratio = sleepClockWidthRatio(textRatio(lastMain || clockText.data), textRatio(':88'), secScale, showSeconds);
    const px = fitClockFontPx(computeUnit(W, H), clockScale, ratio, W, H);
    const v = `${px}px`;
    if (clockEl.style.fontSize !== v) clockEl.style.fontSize = v;
  }

  function onResize(): void {
    layoutClock();
  }

  function updateClock(): void {
    if (!clockText) return;
    const t = getClock();
    if (clockText.data !== t.hm) clockText.data = t.hm;
    if (clockSecText.data !== t.seconds) clockSecText.data = t.seconds;
    const per = t.period ? ` ${t.period}` : '';
    if (clockPeriodText.data !== per) clockPeriodText.data = per;
    lastMain = t.period ? `${t.hm} ${t.period}` : t.hm;
    sleep.classList.toggle('has-seconds', showSeconds);
    clockEl.style.setProperty('--sleep-sec', String(secScale));
    layoutClock();
  }

  function scheduleClock(): void {
    clearTimeout(clockTimer);
    updateClock();
    // 沒顯示秒數：對齊整分鐘再更新（休眠時鐘每分鐘才動一次，省電）；顯示秒數：對齊整秒
    const step = showSeconds ? 1000 : 60_000;
    clockTimer = setTimeout(scheduleClock, step - (Date.now() % step) + (showSeconds ? 8 : 100));
  }

  function stopClock(): void {
    clearTimeout(clockTimer);
    clockTimer = undefined;
  }

  /** 時鐘在「休眠中」或「正在離開休眠（轉場進行中）」都要保持顯示，轉場結束才撤掉 */
  function syncClock(): void {
    if (!sleep) return;
    const on = lastShowClock && (sbWant || phase === 'leaving');
    sleep.classList.toggle('has-clock', on);
    if (on) {
      if (clockTimer === undefined || sbWant) scheduleClock();
    } else {
      stopClock();
      layoutClock();
    }
  }

  /* ───────────── 待機轉場狀態機 ───────────── */

  const TX_ELS = '.sc-idle, .sc-confirm, .sc-sleep, .sc-sleep-clock-in';

  /** 取消仍在跑的轉場動畫（頁面在背景、計時器先到時，避免殘留半途的值）；不碰進度條等其他動畫 */
  function cancelTxAnimations(r: HTMLElement): void {
    if (typeof r.getAnimations !== 'function') return;
    for (const a of r.getAnimations({ subtree: true })) {
      const target = (a.effect as KeyframeEffect | null)?.target;
      if (!(target instanceof Element) || !target.matches(TX_ELS)) continue;
      const name = (a as CSSAnimation).animationName ?? '';
      const prop = (a as CSSTransition).transitionProperty ?? '';
      if (/^sc-wake-/.test(name) || ['transform', 'opacity', 'filter', 'clip-path'].includes(prop)) a.cancel();
    }
  }

  function clearTx(): void {
    const r = boundRoot;
    if (r) {
      delete r.dataset.sb;
      delete r.dataset.tx;
      r.style.removeProperty('--tx-ms');
      r.style.removeProperty('--e-in');
      r.style.removeProperty('--e-out');
      cancelTxAnimations(r);
    }
    phase = 'clean';
  }

  /** 把使用者選的轉場曲線寫成 --e-in / --e-out（沒選 = 不設，吃 CSS 內建的柔順曲線） */
  function applyCurve(r: HTMLElement): void {
    if (curveIn) r.style.setProperty('--e-in', curveIn);
    else r.style.removeProperty('--e-in');
    if (curveOut) r.style.setProperty('--e-out', curveOut);
    else r.style.removeProperty('--e-out');
  }

  function startTransition(entering: boolean, tx: TransitionId, ms: number): void {
    clearTimeout(sbTimer);
    sbTimer = undefined;
    const r = boundRoot;
    if (!r) {
      // 尚未 mount：沒有可動畫的畫面，直接記錄終態
      phase = entering ? 'on' : 'clean';
      return;
    }
    if (entering) {
      if (phase === 'clean') {
        curTx = tx;
        r.dataset.tx = tx;
        r.style.setProperty('--tx-ms', `${ms}ms`);
        applyCurve(r);
        if (tx === 'none') {
          r.dataset.sb = 'on';
          phase = 'on';
          releaseDim();
          return;
        }
        r.dataset.sb = 'pre'; // 明確的起始樣式（clip-path 等不能從 none 內插）
        void r.offsetWidth; // 強制 style flush，讓 pre → in 成為真正的轉場
      } else if (curTx === 'none') {
        phase = 'on';
        releaseDim();
        return;
      } else {
        r.style.setProperty('--tx-ms', `${ms}ms`);
        applyCurve(r);
      }
      r.dataset.sb = 'in';
      phase = 'entering';
      sbTimer = setTimeout(() => {
        sbTimer = undefined;
        if (phase !== 'entering') return;
        r.dataset.sb = 'on';
        phase = 'on';
        if (sbWant) releaseDim();
      }, ms + TRANSITION_SETTLE_MS);
    } else {
      if (phase === 'clean') return;
      if (curTx === 'none') {
        clearTx();
        syncClock();
        return;
      }
      r.style.setProperty('--tx-ms', `${ms}ms`);
      applyCurve(r);
      r.dataset.sb = 'out';
      phase = 'leaving';
      sbTimer = setTimeout(() => {
        sbTimer = undefined;
        if (phase !== 'leaving') return;
        clearTx();
        syncClock();
      }, ms + TRANSITION_SETTLE_MS);
    }
  }

  /** 調暗 → 活動：內容層做一次輕微的「由小放大」彈入（與遮罩淡出同時） */
  function popIn(ms: number): void {
    const r = boundRoot;
    if (!r) return;
    clearTimeout(popTimer);
    r.style.setProperty('--tx-ms', `${ms}ms`);
    applyCurve(r);
    popFlip = !popFlip;
    r.dataset.pop = popFlip ? 'a' : 'b';
    popTimer = setTimeout(() => {
      popTimer = undefined;
      if (!r) return;
      delete r.dataset.pop;
      if (phase === 'clean') {
        r.style.removeProperty('--tx-ms');
        r.style.removeProperty('--e-in');
        r.style.removeProperty('--e-out');
      }
    }, Math.round(ms * 0.6) + TRANSITION_SETTLE_MS);
  }

  return {
    apply(st: PowerViewState): void {
      const { mode, dimOpacity, showClock } = st;
      ensure();
      const root = kioskRoot();
      if (root !== boundRoot) {
        // kiosk 重新 mount：舊根已被移除，狀態機從乾淨重來
        clearTimeout(sbTimer);
        clearTimeout(popTimer);
        sbTimer = popTimer = undefined;
        boundRoot = root;
        phase = 'clean';
        sbWant = false;
      }
      const tx = resolveTransition(st.transition);
      const ms = clampTransitionMs(st.transitionMs);
      clockScale = clampClockScale(st.clockScale);
      const wantSec = !!st.showSeconds;
      const secChanged = wantSec !== showSeconds || (st.secondsScale ?? 0.5) !== secScale;
      showSeconds = wantSec;
      secScale = st.secondsScale ?? 0.5;
      curveIn = st.curveIn ?? '';
      curveOut = st.curveOut ?? '';
      if (secChanged && lastShowClock && (sbWant || phase === 'leaving')) stopClock(); // 秒數開關/比例變了：重排計時器（syncClock 會重新排程）

      const wantSleep = mode === 'sleep';
      if (wantSleep !== sbWant) {
        sbWant = wantSleep;
        startTransition(wantSleep, tx, ms);
      }
      if (mode === 'dim') {
        if (dimOpacity !== curDim) setDim(dimOpacity, tx, ms, prevMode === 'sleep');
      } else if (mode === 'sleep') {
        // 休眠：調暗遮罩維持到休眠轉場完成（或沒有轉場）才撤掉
        if (phase === 'on' || phase === 'clean') releaseDim();
      } else if (curDim !== 0) {
        setDim(0, tx, ms);
      }
      if (prevMode === 'dim' && mode === 'active' && tx !== 'none' && phase === 'clean') popIn(ms);
      prevMode = mode;

      lastShowClock = showClock;
      syncClock();
      wrap!.dataset.mode = mode;
    },
    dispose(): void {
      stopClock();
      clearTimeout(sbTimer);
      clearTimeout(popTimer);
      sbTimer = popTimer = undefined;
      clearTx();
      if (boundRoot) delete boundRoot.dataset.pop;
      boundRoot = null;
      sbWant = false;
      prevMode = 'active';
      if (resizeBound && typeof window !== 'undefined') {
        window.removeEventListener('resize', onResize);
        resizeBound = false;
      }
      wrap?.remove();
      wrap = null;
    }
  };
}
