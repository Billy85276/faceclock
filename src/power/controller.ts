import type { Logger, PowerManager, PowerMode, Settings, SettingsStore, Unsub } from '../contracts';
import { resolveCurve } from './transitions';
import {
  TEMP_WAKE_MS,
  clamp,
  computeMode,
  dimOverlayOpacity,
  isInSleepWindow,
  minutesOfDay,
  nextModeChangeAt,
  nextPixelShift,
  parseHHmm,
  pixelShiftLimit,
  type ModeInput,
  type Shift
} from './logic';

/** 控制器要驅動的畫面（DOM 實作見 overlay.ts；測試可用假件） */
export interface PowerViewState {
  mode: PowerMode;
  dimOpacity: number;
  showClock: boolean;
  /** 待機時鐘縮放倍率（Settings.power.sleepClockScale） */
  clockScale?: number;
  /** 進入/離開待機的轉場方案（Settings.power.transition） */
  transition?: Settings['power']['transition'];
  /** 轉場時長 ms（Settings.power.transitionMs） */
  transitionMs?: number;
  /** 待機時鐘是否顯示秒數（Settings.power.sleepShowSeconds） */
  showSeconds?: boolean;
  /** 秒數縮放比例（連動 Settings.timeConfig.secondsScale） */
  secondsScale?: number;
  /** 轉場曲線：進入 / 離開（CSS cubic-bezier 字串；空 = 用 CSS 內建預設） */
  curveIn?: string;
  curveOut?: string;
}

export interface PowerView {
  apply(state: PowerViewState): void;
  dispose(): void;
}

export interface PowerControllerDeps {
  settings: SettingsStore;
  log: Logger;
  view: PowerView;
  /** 像素微移輸出（KioskUI.setPixelShift） */
  setPixelShift: (dx: number, dy: number) => void;
  /** WakeLock 同步（想要=true 時取得/重取；false 釋放） */
  wakeLock?: { sync(want: boolean): void; dispose(): void };
  /** 可注入時鐘 / 亂數（預設 Date.now / Math.random） */
  now?: () => number;
  rng?: () => number;
}

/** 排程檢查週期 */
const SCHEDULE_CHECK_MS = 30_000;

export function createPowerController(deps: PowerControllerDeps): PowerManager {
  const { settings, log, view } = deps;
  const nowFn = deps.now ?? Date.now;
  const rng = deps.rng ?? Math.random;

  let started = false;
  let mode: PowerMode = 'active';
  let forced: PowerMode | null = null;
  let lastActivity = nowFn();
  let tempWakeUntil = 0;
  let prevSleepWindow = false;
  let shift: Shift = { dx: 0, dy: 0 };
  let shiftKey = '';
  let evalTimer: ReturnType<typeof setTimeout> | undefined;
  let checkTimer: ReturnType<typeof setInterval> | undefined;
  let shiftTimer: ReturnType<typeof setInterval> | undefined;
  let previewTimer: ReturnType<typeof setTimeout> | undefined;
  let unsubSettings: Unsub | undefined;
  const listeners = new Set<(m: PowerMode) => void>();

  function inSleepWindow(p: Settings['power'], now: number): boolean {
    if (!p.sleepScheduleEnabled) return false;
    return isInSleepWindow(minutesOfDay(now), parseHHmm(p.sleepStart, 22 * 60), parseHHmm(p.sleepEnd, 7 * 60));
  }

  function modeInput(now: number): ModeInput {
    const p = settings.get().power;
    return {
      nowMs: now,
      lastActivityMs: lastActivity,
      tempWakeUntilMs: tempWakeUntil,
      inSleepWindow: inSleepWindow(p, now),
      dimEnabled: p.dimEnabled,
      idleDimMin: p.idleDimMin
    };
  }

  function renderView(): void {
    const p = settings.get().power;
    const curve = resolveCurve(p);
    view.apply({
      mode,
      dimOpacity: dimOverlayOpacity(p.dimBrightnessPct),
      showClock: p.sleepShowClock,
      clockScale: p.sleepClockScale,
      transition: p.transition,
      transitionMs: p.transitionMs,
      showSeconds: !!p.sleepShowSeconds,
      secondsScale: settings.get().timeConfig.secondsScale,
      curveIn: curve.inCss,
      curveOut: curve.outCss
    });
  }

  function setMode(next: PowerMode, why: string): void {
    if (next === mode) return;
    const prev = mode;
    mode = next;
    log.info('power', `mode ${prev} → ${next}`, { why, forced: forced !== null });
    renderView();
    for (const cb of [...listeners]) {
      try {
        cb(next);
      } catch (e) {
        log.error('power', 'onMode 回呼錯誤', String(e));
      }
    }
  }

  function rearm(input: ModeInput): void {
    clearTimeout(evalTimer);
    evalTimer = undefined;
    if (!started || forced !== null) return;
    const at = nextModeChangeAt(mode, input);
    if (at !== undefined) evalTimer = setTimeout(evaluate, Math.max(50, at - input.nowMs + 20));
  }

  function evaluate(): void {
    if (!started) return;
    const now = nowFn();
    let input = modeInput(now);
    // 離開休眠時段視為一次活動：先以全亮度顯示，閒置 idleDimMin 後才再調暗
    if (prevSleepWindow && !input.inSleepWindow) {
      lastActivity = now;
      tempWakeUntil = 0;
      input = { ...input, lastActivityMs: now, tempWakeUntilMs: 0 };
    }
    prevSleepWindow = input.inSleepWindow;
    if (forced !== null) {
      setMode(forced, 'forced');
      return;
    }
    setMode(computeMode(input), input.inSleepWindow ? 'schedule' : 'idle-check');
    rearm(input);
  }

  function notifyActivity(kind: 'presence' | 'touch' | 'punch'): void {
    const now = nowFn();
    lastActivity = now;
    if (!started) return;
    if (forced !== null) return;
    const p = settings.get().power;
    if (inSleepWindow(p, now)) tempWakeUntil = now + TEMP_WAKE_MS;
    if (mode === 'active' && tempWakeUntil <= now) {
      // 平常「活動中」：不需重排（原計時器到期會發現 lastActivity 已更新而延後）
      return;
    }
    evaluate();
    if (mode === 'active') log.debug('power', `wake by ${kind}`);
  }

  /* —— 像素微移 —— */

  function shiftSettingsKey(p: Settings['power']): string {
    return `${p.pixelShiftEnabled ? 1 : 0}|${p.pixelShiftIntervalMin}|${p.pixelShiftPx}`;
  }

  function resetShift(): void {
    if (shift.dx !== 0 || shift.dy !== 0) {
      shift = { dx: 0, dy: 0 };
      deps.setPixelShift(0, 0);
    }
  }

  function doShift(): void {
    const p = settings.get().power;
    if (!p.pixelShiftEnabled) return;
    const px = clamp(p.pixelShiftPx, 1, 8);
    shift = nextPixelShift(shift, px, pixelShiftLimit(px), rng);
    deps.setPixelShift(shift.dx, shift.dy);
    log.debug('power', 'pixel shift', { dx: shift.dx, dy: shift.dy });
  }

  function syncShiftTimer(): void {
    const p = settings.get().power;
    const key = shiftSettingsKey(p);
    if (key === shiftKey && (shiftTimer !== undefined || !p.pixelShiftEnabled)) return;
    shiftKey = key;
    clearInterval(shiftTimer);
    shiftTimer = undefined;
    resetShift();
    if (!p.pixelShiftEnabled) return;
    // 規格 5–10 分鐘；下限 3 秒只為了讓測試/遠端除錯能設得更小
    const ms = clamp(p.pixelShiftIntervalMin, 0.05, 60) * 60_000;
    shiftTimer = setInterval(doShift, ms);
  }

  function onSettings(): void {
    if (!started) return;
    deps.wakeLock?.sync(settings.get().power.wakeLock);
    syncShiftTimer();
    renderView();
    evaluate();
  }

  return {
    start(): void {
      if (started) return;
      started = true;
      lastActivity = nowFn();
      tempWakeUntil = 0;
      prevSleepWindow = false;
      mode = 'active';
      unsubSettings = settings.subscribe(onSettings);
      checkTimer = setInterval(evaluate, SCHEDULE_CHECK_MS);
      deps.wakeLock?.sync(settings.get().power.wakeLock);
      syncShiftTimer();
      renderView();
      evaluate();
      log.info('power', 'started', { mode });
    },

    stop(): void {
      if (!started) return;
      started = false;
      clearTimeout(evalTimer);
      clearTimeout(previewTimer);
      previewTimer = undefined;
      clearInterval(checkTimer);
      clearInterval(shiftTimer);
      evalTimer = checkTimer = shiftTimer = undefined;
      shiftKey = '';
      unsubSettings?.();
      unsubSettings = undefined;
      resetShift();
      deps.wakeLock?.dispose();
      mode = 'active';
      view.dispose();
      log.info('power', 'stopped');
    },

    get mode(): PowerMode {
      return mode;
    },

    notifyActivity,

    onMode(cb: (m: PowerMode) => void): Unsub {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },

    previewPixelShift(amplify = 10, durationMs = 4000): { dx: number; dy: number } {
      const p = settings.get().power;
      const px = clamp(p.pixelShiftPx, 1, 8);
      const a = clamp(amplify, 1, 20);
      // 示範：往右下偏（和實際微移同一條 CSS 位移路徑），放大 a 倍；結束後回到「真正」的微移位置
      const demo = { dx: Math.round(px * a), dy: Math.round(px * a) };
      deps.setPixelShift(demo.dx, demo.dy);
      clearTimeout(previewTimer);
      previewTimer = setTimeout(() => {
        previewTimer = undefined;
        deps.setPixelShift(shift.dx, shift.dy);
      }, clamp(durationMs, 500, 20_000));
      return demo;
    },

    forceMode(m: PowerMode | null): void {
      forced = m;
      log.info('power', m ? `forceMode ${m}` : 'forceMode off');
      if (!started) return;
      if (m === null) {
        lastActivity = nowFn();
        evaluate();
      } else {
        clearTimeout(evalTimer);
        setMode(m, 'forced');
      }
    }
  };
}
