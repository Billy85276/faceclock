import type { Logger } from '../contracts';

interface WakeLockSentinelLike extends EventTarget {
  release(): Promise<void>;
}
interface WakeLockApi {
  request(type: 'screen'): Promise<WakeLockSentinelLike>;
}

/**
 * Screen Wake Lock：保持螢幕不自動休眠。
 *  - 不支援（舊瀏覽器、非安全來源 http）時什麼都不做、不噴錯。
 *  - 分頁回到可見（visibilitychange）時自動重新取得（系統會在分頁隱藏時釋放）。
 */
export function createWakeLock(log: Logger): { sync(want: boolean): void; dispose(): void } {
  let want = false;
  let disposed = false;
  let busy = false;
  let sentinel: WakeLockSentinelLike | null = null;

  const api = (): WakeLockApi | undefined => {
    try {
      return (navigator as unknown as { wakeLock?: WakeLockApi }).wakeLock;
    } catch {
      return undefined;
    }
  };

  async function acquire(): Promise<void> {
    if (!want || disposed || sentinel || busy) return;
    const wl = api();
    if (!wl || typeof wl.request !== 'function') return;
    busy = true;
    try {
      const s = await wl.request('screen');
      if (!want || disposed) {
        void s.release().catch(() => undefined);
        return;
      }
      sentinel = s;
      s.addEventListener('release', () => {
        if (sentinel === s) sentinel = null;
      });
      log.debug('power', 'wakeLock acquired');
    } catch (e) {
      log.debug('power', 'wakeLock 取得失敗（可忽略）', String(e));
    } finally {
      busy = false;
    }
  }

  function release(): void {
    const s = sentinel;
    sentinel = null;
    if (s) void s.release().catch(() => undefined);
  }

  const onVisible = (): void => {
    try {
      if (document.visibilityState === 'visible' && want) void acquire();
    } catch {
      /* ignore */
    }
  };
  try {
    document.addEventListener('visibilitychange', onVisible);
  } catch {
    /* ignore */
  }

  return {
    sync(w: boolean): void {
      want = w;
      if (w) void acquire();
      else release();
    },
    dispose(): void {
      want = false;
      release();
      disposed = true;
      try {
        document.removeEventListener('visibilitychange', onVisible);
      } catch {
        /* ignore */
      }
    }
  };
}
