import type { Logger } from './contracts';

/**
 * 註冊 Service Worker（離線快取：App 本體 + AI 模型）。
 * 注意：Chrome 對「自簽憑證」的網站會拒絕註冊 Service Worker（即使使用者按了「繼續前往」）。
 * 這種情況下打卡機仍可正常使用，只是斷網後重開機需要連得到開發機/伺服器；
 * 診斷頁會顯示白話說明。真正離線需「受信任的 HTTPS」（見 docs/DEPLOY.md）。
 */
export async function setupPwa(log: Logger): Promise<void> {
  if (!('serviceWorker' in navigator)) {
    log.info('pwa', 'serviceWorker 不支援');
    return;
  }
  try {
    const { registerSW } = await import('virtual:pwa-register');
    registerSW({
      immediate: true,
      onRegisteredSW(url, reg) {
        log.info('pwa', 'service worker 已註冊', { url, scope: reg?.scope });
        // 打卡機會長時間不重新整理：每 30 分鐘主動檢查一次有沒有新版（有新版會自動套用並重新載入，不必人工更新）
        if (reg) setInterval(() => void reg.update().catch(() => undefined), 30 * 60_000);
      },
      onRegisterError(err) {
        log.warn('pwa', 'service worker 註冊失敗（自簽憑證時屬正常，不影響打卡）', String(err));
      },
      onOfflineReady() {
        log.info('pwa', '離線快取就緒（App 與模型已可離線啟動）');
      }
    });
  } catch (e) {
    log.warn('pwa', 'PWA 初始化失敗', String(e));
  }
}
