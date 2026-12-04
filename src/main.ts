import './styles/base.css';
import './styles/kiosk.css';
import type {
  AppContext,
  ConfirmViewModel,
  PunchOutcome,
  PunchService,
  RecognitionEvent,
  RecognitionTelemetry
} from './contracts';
import { getDeviceId } from './core/device-id';
import { initLogging } from './core/logger';
import { createSettingsStore } from './config/settings-store';
import { openRepository } from './core/db';
import { createPunchService } from './core/punch-service';
import { createSpeech, formatVoiceText } from './core/speech';
import { pickDisplayName } from './core/display-name';
import { createEventBus } from './core/event-bus';
import { createKioskUI } from './ui/kiosk';
import { createPowerManager } from './power';
import { createRecognitionService } from './recognition';
import { createAdminController } from './ui/admin/admin-shell';
import { setupPwa } from './pwa';
import { installAdminTapGesture } from './ui/admin-tap';
import { createLayoutEditor } from './ui/edit';
import { createDetectMode } from './ui/detect';
import { createCameraFeedback } from './ui/camfeed';
import { installFaceIconGesture } from './ui/camfeed/gesture';
import { showArmCountdown } from './ui/startarm';
import { installManualPunch } from './ui/fallback/manual-punch';
import { installLockedHint } from './ui/startarm/locked-hint';

const VERSION = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : 'dev';

function showFatal(message: string, detail?: string) {
  const el = document.createElement('div');
  el.setAttribute('role', 'alert');
  el.style.cssText =
    'position:fixed;inset:0;z-index:99999;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:12px;padding:24px;text-align:center;background:#fff3f2;color:#8a1c14;font:600 18px/1.5 "Noto Sans TC","Microsoft JhengHei",system-ui,sans-serif';
  el.innerHTML = '';
  const t = document.createElement('div');
  t.textContent = message;
  const d = document.createElement('div');
  d.style.cssText = 'font:400 13px/1.4 ui-monospace,Consolas,monospace;opacity:.75;max-width:80vw;word-break:break-all';
  d.textContent = detail ?? '';
  const b = document.createElement('button');
  b.textContent = '重新載入';
  b.style.cssText = 'min-height:44px;padding:0 24px;border-radius:12px;border:0;background:#8a1c14;color:#fff;font:700 16px system-ui;cursor:pointer';
  b.onclick = () => location.reload();
  el.append(t, d, b);
  document.body.append(el);
}

async function boot() {
  const params = new URLSearchParams(location.search);
  const deviceId = getDeviceId();
  const { log } = initLogging(deviceId);
  log.info('boot', `FaceClock ${VERSION} 啟動`, {
    secure: isSecureContext,
    ua: navigator.userAgent,
    viewport: `${innerWidth}x${innerHeight}@${devicePixelRatio}`,
    query: location.search
  });

  document.addEventListener('contextmenu', (e) => e.preventDefault());

  const settings = createSettingsStore();
  const bus = createEventBus();
  settings.subscribe((s) => bus.emit('settings:changed', s));

  const db = await openRepository({ deviceId });

  const speech = createSpeech({ settings, log });

  /* 打卡服務：包一層，讓 handleRecognition / simulate 都走同一條「結果 → 確認畫面」管線 */
  const rawPunch = createPunchService({ db, settings, log, deviceId });
  const punch: PunchService = {
    async handleRecognition(ev) {
      const outcome = await rawPunch.handleRecognition(ev);
      bus.emit('punch:outcome', { outcome, ev });
      return outcome;
    },
    async simulate(employeeId, opts) {
      const outcome = await rawPunch.simulate(employeeId, opts);
      bus.emit('punch:outcome', { outcome });
      return outcome;
    },
    async manualPunch(employeeId) {
      const outcome = await rawPunch.manualPunch(employeeId);
      bus.emit('punch:outcome', { outcome });
      return outcome;
    },
    nextTypeFor: (id, now) => rawPunch.nextTypeFor(id, now)
  };

  const kiosk = createKioskUI({ settings, log });
  const power = createPowerManager({ settings, kiosk, log });
  const recognition = createRecognitionService({ settings, db, log });

  const ctxRef: { current?: AppContext } = {};
  const admin = createAdminController(() => ctxRef.current!);
  /* ───── 版面編輯模式：編輯中暫停打卡；結束後回到後台「版面編輯」分頁 ───── */
  const editor = createLayoutEditor({
    settings,
    kiosk,
    log,
    onActivity: () => power.notifyActivity('touch'),
    onClosed: () => {
      recognition.setPunchEnabled(true);
      admin.open('layout');
    }
  });
  const layoutEditor: AppContext['layoutEditor'] = {
    open: (scope) => {
      recognition.setPunchEnabled(false);
      power.notifyActivity('touch');
      editor.open(scope);
    },
    close: () => editor.close(),
    isOpen: () => editor.isOpen()
  };

  /* ───── 檢測模式：關閉後若是從後台進來的，回到後台「檢測模式」分頁 ───── */
  const detectImpl = createDetectMode({ settings, recognition, db, bus, log });
  let lastAdminClosedAt = 0;
  let detectFromAdmin = false;
  bus.on('admin:closed', () => (lastAdminClosedAt = Date.now()));
  const detect: AppContext['detect'] = {
    open: (opts) => {
      detectFromAdmin = admin.isOpen() || Date.now() - lastAdminClosedAt < 800;
      power.notifyActivity('touch');
      detectImpl.open(opts);
    },
    close: () => detectImpl.close(),
    isOpen: () => detectImpl.isOpen()
  };
  bus.on('detect:closed', () => {
    if (detectFromAdmin) {
      detectFromAdmin = false;
      admin.open('detect');
    }
  });
  bus.on('detect:opened', () => power.notifyActivity('touch'));
  const ctx: AppContext = { deviceId, settings, log, db, punch, speech, recognition, kiosk, power, bus, admin, layoutEditor, detect };
  ctxRef.current = ctx;

  const root = document.getElementById('app');
  if (!root) throw new Error('#app 不存在');
  kiosk.mount(root);
  kiosk.setModuleState('finger', 'uninstalled'); // 目前沒有指紋模組（預設隱藏圖示）
  kiosk.setModuleState('face', 'standby');

  /* ───── 辨識事件 → 打卡（單一入口） ───── */
  recognition.onEvent((ev) => bus.emit('recognition:event', ev));
  bus.on('recognition:event', async (ev: RecognitionEvent) => {
    log.info('pipeline', '辨識事件', { source: ev.source, employeeId: ev.employeeId, score: Number(ev.score.toFixed(3)) });
    try {
      await punch.handleRecognition(ev);
    } catch (e) {
      log.error('pipeline', '打卡處理失敗', String(e));
    }
  });

  /* ───── 打卡結果 → 確認畫面 / 語音 / 喚醒 ───── */
  function toViewModel(outcome: PunchOutcome): ConfirmViewModel {
    const s = settings.get();
    const durationMs = s.progressBar.duration * 1000;
    const mode = s.behavior.aliasMode;
    switch (outcome.kind) {
      case 'punched':
        return {
          variant: outcome.record.type,
          name: pickDisplayName(outcome.employee, mode),
          badgeText: s.behavior.badgeText[outcome.record.type],
          ts: outcome.record.ts,
          durationMs
        };
      case 'cooldown':
        return {
          variant: 'cooldown',
          name: pickDisplayName(outcome.employee, mode),
          badgeText: s.behavior.badgeText.cooldown,
          ts: outcome.lastPunch.ts,
          durationMs,
          cooldown: { remainingMs: outcome.remainingMs, totalMs: outcome.totalMs }
        };
      default:
        return { variant: 'unknown', name: '', badgeText: s.behavior.badgeText.unknown, ts: Date.now(), durationMs };
    }
  }

  let successTimer: ReturnType<typeof setTimeout> | undefined;
  bus.on('punch:outcome', ({ outcome }) => {
    const vm = toViewModel(outcome);
    kiosk.showConfirm(vm);
    bus.emit('confirm:shown', vm);
    power.notifyActivity('punch');
    log.info('pipeline', '打卡結果', { kind: outcome.kind, variant: vm.variant, name: vm.name });
    if (outcome.kind === 'punched') {
      speech.speak(formatVoiceText(settings.get().behavior.voiceTemplate, vm.name, vm.badgeText));
      // 人臉圖示：辨識成功發光（recognition 也會自己設定；這裡保證即使由模擬觸發也看得到）
      kiosk.setModuleState('face', 'success');
      clearTimeout(successTimer);
      successTimer = setTimeout(() => kiosk.setModuleState('face', recognition.moduleState), 1200);
    }
  });

  recognition.onModuleState((s) => kiosk.setModuleState('face', s));

  /* ───── 臉靠近 → 喚醒；電源模式 → 辨識降頻 ───── */
  let lastPresence = 0;
  let lastTelemetry: RecognitionTelemetry | undefined;
  recognition.onTelemetry((t) => {
    lastTelemetry = t;
    if (t.faceCount > 0 && Date.now() - lastPresence > 1500) {
      lastPresence = Date.now();
      power.notifyActivity('presence');
    }
  });
  power.onMode((m) => {
    recognition.setDetectMode(m === 'active' ? 'active' : 'idle');
    bus.emit('power:mode', m);
  });
  kiosk.onTouch(() => power.notifyActivity('touch'));
  kiosk.onAdminGesture(() => admin.open());
  // 快速連點左上角 5 下也能進後台（編輯/檢測模式開啟時不觸發）
  installAdminTapGesture({
    enabled: () => !admin.isOpen() && !ctxRef.current?.layoutEditor.isOpen() && !ctxRef.current?.detect.isOpen(),
    onTrigger: () => {
      log.info('admin', '左上角連點 5 下 → 進入後台');
      admin.open();
    }
  });
  bus.on('admin:opened', () => power.notifyActivity('touch'));

  /* ───── 首頁鏡頭反饋：長按右下角鏡頭圖示開啟（休眠/調暗時自動關閉，沿用電源模式與辨識 telemetry，不另開偵測） ───── */
  const camfeed = createCameraFeedback({ recognition, power, settings, host: root, log });
  installFaceIconGesture({
    feedback: camfeed,
    enabled: () =>
      (recognition.runState === 'running' || recognition.runState === 'loading') &&
      power.mode === 'active' &&
      !admin.isOpen() &&
      !ctxRef.current?.layoutEditor.isOpen() &&
      !ctxRef.current?.detect.isOpen(),
    onTrigger: () => power.notifyActivity('touch')
  });

  /* ───── ?debug=1 除錯面板（動態載入，正式使用零成本）：左右眼 EAR / 門檻 / 姿態 / 閘門狀態即時顯示＋門檻微調 ───── */
  if (params.get('debug') === '1') {
    void import('./ui/debug/debug-panel')
      .then((m) => m.createDebugPanel({ settings, recognition }))
      .catch((e) => log.error('boot', '除錯面板載入失敗', String(e)));
  }

  /* ───── 啟動各服務 ───── */
  power.start();
  // 啟動保護：按下「點擊開始」前辨識不得打卡；按下後圖示倒數 2 秒才啟用（見 ui/startarm）。
  // 後台/編輯模式關閉時會呼叫 setPunchEnabled(true)，這裡包一層：尚未啟用前一律壓成 false。
  let startArmed = true;
  const rawSetPunch = recognition.setPunchEnabled.bind(recognition);
  recognition.setPunchEnabled = (v: boolean) => rawSetPunch(v && startArmed);
  installLockedHint(recognition, document.body);
  // 備援手動打卡：鏡頭壞了 / 連不上、指紋模組沒接時，點右下角圖示開啟
  installManualPunch({
    recognition,
    punch,
    db,
    settings,
    log,
    enabled: () => !admin.isOpen() && !ctxRef.current?.layoutEditor.isOpen() && !ctxRef.current?.detect.isOpen()
  });
  void recognition.start().catch((e) => log.error('boot', '辨識啟動失敗', String(e)));
  void setupPwa(log);

  /* 「點擊開始」：全螢幕/語音/WakeLock 需要使用者手勢。已是獨立 App（standalone/fullscreen）或測試模式則略過。 */
  const standalone = matchMedia('(display-mode: fullscreen)').matches || matchMedia('(display-mode: standalone)').matches;
  const skipGate = params.has('mockCam') || params.has('nogate') || (standalone && !params.has('gate'));
  if (!skipGate) {
    startArmed = false;
    rawSetPunch(false);
    void kiosk.showStartGate({ message: '點擊開始' }).then(async () => {
      speech.unlock();
      power.notifyActivity('touch');
      log.info('boot', '使用者已點擊開始，倒數 2 秒後啟用打卡');
      await showArmCountdown();
      startArmed = true;
      recognition.setPunchEnabled(true);
      log.info('boot', '倒數完成，打卡已啟用');
    });
  }

  const editParam = params.get('edit');
  if (editParam) layoutEditor.open(editParam === 'confirm' ? 'confirm' : 'idle');
  if (params.has('detect')) detect.open({ punchEnabled: params.get('detect') !== 'only' });
  const adminParam = params.get('admin');
  if (adminParam !== null) admin.open(adminParam || undefined);

  function status(): Record<string, unknown> {
    return {
      version: VERSION,
      theme: settings.get().theme,
      power: power.mode,
      run: recognition.runState,
      module: recognition.moduleState,
      admin: admin.isOpen(),
      confirm: kiosk.isConfirmVisible(),
      face: lastTelemetry
        ? { fps: lastTelemetry.fps, inf: lastTelemetry.inferenceMs, gate: lastTelemetry.gateState, backend: lastTelemetry.backend }
        : null,
      viewport: `${innerWidth}x${innerHeight}`,
      mock: recognition.mock ? recognition.mock.currentScene() : null,
      ua: navigator.userAgent
    };
  }

  // 供開發 / 自動化測試使用：只在 dev 模式掛上，正式建置不暴露內部物件
  if (import.meta.env.DEV) {
    (window as unknown as Record<string, unknown>).__faceclock = { ctx, version: VERSION, status };
  }
  log.info('boot', '啟動完成');
}

boot().catch((e) => {
  console.error('[boot] 啟動失敗', e);
  showFatal('啟動失敗：請重新載入。若持續發生，請檢查瀏覽器是否允許儲存資料（IndexedDB）。', String((e as Error)?.stack || e));
});


