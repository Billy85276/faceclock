import type { KioskUI, Logger, PowerManager, PowerMode, SettingsStore, Unsub } from '../contracts';
import { formatTime } from '../ui/kiosk/format';
import { createPowerController } from './controller';
import { createPowerOverlay } from './overlay';
import { createWakeLock } from './wakelock';

export { isInSleepWindow, nextPixelShift, parseHHmm, computeMode, dimOverlayOpacity } from './logic';

/**
 * 電源管理：閒置調暗、非上班時段休眠、像素微移、WakeLock。
 * 觸控由 kiosk.onTouch 自動接上；presence / punch 由主程式呼叫 notifyActivity。
 */
export function createPowerManager(deps: { settings: SettingsStore; kiosk: KioskUI; log: Logger }): PowerManager {
  const { settings, kiosk, log } = deps;
  const view = createPowerOverlay(kiosk.overlayHost, () => {
    const t = formatTime(Date.now(), settings.get().timeConfig);
    return { hm: t.hm, seconds: t.seconds, period: t.period };
  });
  const wakeLock = createWakeLock(log);
  const ctrl = createPowerController({
    settings,
    log,
    view,
    wakeLock,
    setPixelShift: (dx, dy) => kiosk.setPixelShift(dx, dy)
  });
  let unTouch: Unsub | undefined;

  return {
    start(): void {
      unTouch?.();
      unTouch = kiosk.onTouch(() => ctrl.notifyActivity('touch'));
      ctrl.start();
    },
    stop(): void {
      unTouch?.();
      unTouch = undefined;
      ctrl.stop();
    },
    get mode(): PowerMode {
      return ctrl.mode;
    },
    notifyActivity: (k) => ctrl.notifyActivity(k),
    onMode: (cb) => ctrl.onMode(cb),
    forceMode: (m) => ctrl.forceMode(m),
    previewPixelShift: (a, d) => ctrl.previewPixelShift?.(a, d) ?? { dx: 0, dy: 0 }
  };
}
