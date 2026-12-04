import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Logger, PowerMode } from '../../src/contracts';
import { createPowerController, type PowerView, type PowerViewState } from '../../src/power/controller';
import { createMemorySettings } from '../../src/ui/kiosk/memory-settings';

const noopLog: Logger = { debug() {}, info() {}, warn() {}, error() {}, telemetry() {} };

interface Harness {
  ctrl: ReturnType<typeof createPowerController>;
  views: Array<{ mode: PowerMode; dimOpacity: number; showClock: boolean }>;
  shifts: Array<[number, number]>;
  modes: PowerMode[];
  settings: ReturnType<typeof createMemorySettings>;
  wake: { calls: boolean[]; disposed: boolean };
}

function make(patchPower: Record<string, unknown> = {}, rngSeq?: number[]): Harness {
  const settings = createMemorySettings({ power: patchPower } as never);
  const views: Harness['views'] = [];
  const shifts: Harness['shifts'] = [];
  const modes: PowerMode[] = [];
  const wake = { calls: [] as boolean[], disposed: false };
  const view: PowerView = {
    apply: (s) => void views.push({ ...s }),
    dispose: () => void 0
  };
  let ri = 0;
  const ctrl = createPowerController({
    settings,
    log: noopLog,
    view,
    setPixelShift: (dx, dy) => void shifts.push([dx, dy]),
    wakeLock: { sync: (w) => void wake.calls.push(w), dispose: () => void (wake.disposed = true) },
    rng: rngSeq ? () => rngSeq[ri++ % rngSeq.length]! : Math.random
  });
  ctrl.onMode((m) => modes.push(m));
  return { ctrl, views, shifts, modes, settings, wake };
}

const MIN = 60_000;
const local = (h: number, m = 0, s = 0): Date => new Date(2026, 11, 3, h, m, s);

describe('PowerController：閒置調暗', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(local(12, 0, 0));
  });
  afterEach(() => vi.useRealTimers());

  it('閒置 idleDimMin 分鐘 → dim；遮罩不透明度 = 1 − 亮度%', () => {
    const h = make({ idleDimMin: 3, dimBrightnessPct: 20, sleepScheduleEnabled: false });
    h.ctrl.start();
    expect(h.ctrl.mode).toBe('active');
    vi.advanceTimersByTime(3 * MIN - 1000);
    expect(h.ctrl.mode).toBe('active');
    vi.advanceTimersByTime(1500);
    expect(h.ctrl.mode).toBe('dim');
    expect(h.modes).toEqual(['dim']);
    const last = h.views[h.views.length - 1]!;
    expect(last.mode).toBe('dim');
    expect(last.dimOpacity).toBeCloseTo(0.8, 5);
  });

  it('活動（touch / presence / punch）重置閒置計時，dim → active 立即喚醒', () => {
    const h = make({ idleDimMin: 3, sleepScheduleEnabled: false });
    h.ctrl.start();
    vi.advanceTimersByTime(2 * MIN + 50_000);
    h.ctrl.notifyActivity('presence');
    vi.advanceTimersByTime(2 * MIN + 50_000); // 距上次活動只有 2:50，不應 dim
    expect(h.ctrl.mode).toBe('active');
    vi.advanceTimersByTime(20_000);
    expect(h.ctrl.mode).toBe('dim');
    h.ctrl.notifyActivity('touch');
    expect(h.ctrl.mode).toBe('active');
    expect(h.modes).toEqual(['dim', 'active']);
    // 再閒置 3 分鐘又會 dim
    vi.advanceTimersByTime(3 * MIN + 100);
    expect(h.ctrl.mode).toBe('dim');
  });

  it('dimEnabled=false → 不會 dim', () => {
    const h = make({ dimEnabled: false, sleepScheduleEnabled: false });
    h.ctrl.start();
    vi.advanceTimersByTime(60 * MIN);
    expect(h.ctrl.mode).toBe('active');
  });

  it('設定變更即時生效（亮度%）', () => {
    const h = make({ idleDimMin: 1, dimBrightnessPct: 20, sleepScheduleEnabled: false });
    h.ctrl.start();
    vi.advanceTimersByTime(MIN + 500);
    expect(h.ctrl.mode).toBe('dim');
    h.settings.set({ power: { dimBrightnessPct: 10 } });
    expect(h.views[h.views.length - 1]!.dimOpacity).toBeCloseTo(0.9, 5);
  });
});

describe('PowerController：休眠排程（跨午夜）', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('21:59 active → 22:00 後（≤30 秒內）進入 sleep', () => {
    vi.setSystemTime(local(21, 59, 0));
    const h = make({ sleepScheduleEnabled: true, sleepStart: '22:00', sleepEnd: '07:00', idleDimMin: 60 });
    h.ctrl.start();
    expect(h.ctrl.mode).toBe('active');
    vi.advanceTimersByTime(31_000);
    expect(h.ctrl.mode).toBe('active'); // 21:59:31
    vi.advanceTimersByTime(30_000); // 22:00:01 之後的 30 秒檢查
    expect(h.ctrl.mode).toBe('sleep');
    expect(h.views[h.views.length - 1]!.showClock).toBe(true);
  });

  it('開機時已在休眠時段（跨午夜 03:00）→ 直接 sleep', () => {
    vi.setSystemTime(local(3, 0, 0));
    const h = make({ sleepScheduleEnabled: true, sleepStart: '22:00', sleepEnd: '07:00' });
    h.ctrl.start();
    expect(h.ctrl.mode).toBe('sleep');
  });

  it('presence 喚醒 sleep → 暫時 active；~20 秒無活動後回到 sleep；持續活動則延長', () => {
    vi.setSystemTime(local(23, 30, 0));
    const h = make({ sleepScheduleEnabled: true, sleepStart: '22:00', sleepEnd: '07:00' });
    h.ctrl.start();
    expect(h.ctrl.mode).toBe('sleep');
    h.ctrl.notifyActivity('presence');
    expect(h.ctrl.mode).toBe('active');
    vi.advanceTimersByTime(15_000);
    expect(h.ctrl.mode).toBe('active');
    h.ctrl.notifyActivity('touch'); // 延長
    vi.advanceTimersByTime(15_000);
    expect(h.ctrl.mode).toBe('active'); // 距上次活動 15 秒
    vi.advanceTimersByTime(6_000);
    expect(h.ctrl.mode).toBe('sleep');
    expect(h.modes).toEqual(['sleep', 'active', 'sleep']); // 第一個 sleep 是 start() 時已在休眠時段
  });

  it('離開休眠時段（07:00）→ active（視為活動），之後閒置才 dim', () => {
    vi.setSystemTime(local(6, 59, 0));
    const h = make({ sleepScheduleEnabled: true, sleepStart: '22:00', sleepEnd: '07:00', idleDimMin: 3 });
    h.ctrl.start();
    expect(h.ctrl.mode).toBe('sleep');
    vi.advanceTimersByTime(MIN + 30_000); // 07:00:30 → 檢查
    expect(h.ctrl.mode).toBe('active');
    vi.advanceTimersByTime(2 * MIN);
    expect(h.ctrl.mode).toBe('active');
    vi.advanceTimersByTime(MIN);
    expect(h.ctrl.mode).toBe('dim');
  });

  it('sleepScheduleEnabled=false → 整夜都不 sleep', () => {
    vi.setSystemTime(local(2, 0, 0));
    const h = make({ sleepScheduleEnabled: false, dimEnabled: false });
    h.ctrl.start();
    vi.advanceTimersByTime(10 * MIN);
    expect(h.ctrl.mode).toBe('active');
  });

  it('sleepShowClock=false → 視圖要求全黑（showClock false）', () => {
    vi.setSystemTime(local(2, 0, 0));
    const h = make({ sleepScheduleEnabled: true, sleepShowClock: false });
    h.ctrl.start();
    expect(h.views[h.views.length - 1]).toMatchObject({ mode: 'sleep', showClock: false });
  });
});

describe('PowerController：forceMode / onMode / stop', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(local(12, 0, 0));
  });
  afterEach(() => vi.useRealTimers());

  it('forceMode 固定模式，活動不能改變；null 回到自動', () => {
    const h = make({ sleepScheduleEnabled: false, idleDimMin: 3 });
    h.ctrl.start();
    h.ctrl.forceMode('sleep');
    expect(h.ctrl.mode).toBe('sleep');
    h.ctrl.notifyActivity('touch');
    expect(h.ctrl.mode).toBe('sleep');
    vi.advanceTimersByTime(10 * MIN);
    expect(h.ctrl.mode).toBe('sleep');
    h.ctrl.forceMode('dim');
    expect(h.ctrl.mode).toBe('dim');
    h.ctrl.forceMode(null);
    expect(h.ctrl.mode).toBe('active');
    expect(h.modes).toEqual(['sleep', 'dim', 'active']);
  });

  it('onMode 可取消訂閱', () => {
    const h = make({ sleepScheduleEnabled: false });
    const calls: PowerMode[] = [];
    const un = h.ctrl.onMode((m) => calls.push(m));
    h.ctrl.start();
    h.ctrl.forceMode('dim');
    un();
    h.ctrl.forceMode('sleep');
    expect(calls).toEqual(['dim']);
  });

  it('stop 後清除所有計時器、位移歸零、釋放 WakeLock', () => {
    const h = make({ sleepScheduleEnabled: false, pixelShiftIntervalMin: 5 }, [0.9]);
    h.ctrl.start();
    vi.advanceTimersByTime(5 * MIN);
    expect(h.shifts.length).toBe(1);
    h.ctrl.stop();
    expect(h.shifts[h.shifts.length - 1]).toEqual([0, 0]);
    expect(h.wake.disposed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('PowerController：像素微移與 WakeLock', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(local(12, 0, 0));
  });
  afterEach(() => vi.useRealTimers());

  it('每 pixelShiftIntervalMin 分鐘移動 pixelShiftPx，累計不超出 ±3×px', () => {
    const h = make({ sleepScheduleEnabled: false, dimEnabled: false, pixelShiftIntervalMin: 5, pixelShiftPx: 3 }, [0.999]); // 永遠往 (+1,+1)
    h.ctrl.start();
    expect(h.shifts.length).toBe(0);
    vi.advanceTimersByTime(5 * MIN);
    expect(h.shifts).toEqual([[3, 3]]);
    vi.advanceTimersByTime(5 * MIN * 10);
    for (const [dx, dy] of h.shifts) {
      expect(Math.abs(dx)).toBeLessThanOrEqual(9);
      expect(Math.abs(dy)).toBeLessThanOrEqual(9);
    }
    expect(h.shifts.length).toBe(11);
    // 碰到邊界後會反向，不會停在上限
    expect(new Set(h.shifts.map((s) => s[0])).size).toBeGreaterThan(2);
  });

  it('pixelShiftEnabled=false → 不移動；關閉時位移歸零', () => {
    const h = make({ sleepScheduleEnabled: false, dimEnabled: false, pixelShiftEnabled: true, pixelShiftIntervalMin: 5 }, [0.999]);
    h.ctrl.start();
    vi.advanceTimersByTime(5 * MIN);
    expect(h.shifts.length).toBe(1);
    h.settings.set({ power: { pixelShiftEnabled: false } });
    expect(h.shifts[h.shifts.length - 1]).toEqual([0, 0]);
    const n = h.shifts.length;
    vi.advanceTimersByTime(30 * MIN);
    expect(h.shifts.length).toBe(n);
  });

  it('WakeLock 依設定同步', () => {
    const h = make({ wakeLock: true, sleepScheduleEnabled: false });
    h.ctrl.start();
    expect(h.wake.calls[0]).toBe(true);
    h.settings.set({ power: { wakeLock: false } });
    expect(h.wake.calls[h.wake.calls.length - 1]).toBe(false);
  });
});

describe('PowerController：previewPixelShift（後台「預覽微移」）', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(local(12, 0, 0));
  });
  afterEach(() => vi.useRealTimers());

  it('呼叫 setPixelShift(放大後位移) 並回傳該位移；預設 amplify=10、durationMs=4000', () => {
    const h = make({ sleepScheduleEnabled: false, dimEnabled: false, pixelShiftEnabled: false, pixelShiftPx: 3 });
    h.ctrl.start();
    const r = h.ctrl.previewPixelShift!();
    expect(r).toEqual({ dx: 30, dy: 30 });
    expect(h.shifts).toEqual([[30, 30]]);
    vi.advanceTimersByTime(3999);
    expect(h.shifts).toEqual([[30, 30]]); // 還沒到期
    vi.advanceTimersByTime(1);
    expect(h.shifts).toEqual([
      [30, 30],
      [0, 0] // 到期還原成「真正」的位移（目前為 0）
    ]);
  });

  it('到期還原成實際 shift（而不是 0）：先累積微移到 (3,3) 再預覽', () => {
    const h = make({ sleepScheduleEnabled: false, dimEnabled: false, pixelShiftEnabled: true, pixelShiftIntervalMin: 5, pixelShiftPx: 3 }, [0.999]);
    h.ctrl.start();
    vi.advanceTimersByTime(5 * MIN);
    expect(h.shifts).toEqual([[3, 3]]);
    expect(h.ctrl.previewPixelShift!(10, 4000)).toEqual({ dx: 30, dy: 30 });
    expect(h.shifts[h.shifts.length - 1]).toEqual([30, 30]);
    vi.advanceTimersByTime(4000);
    expect(h.shifts[h.shifts.length - 1]).toEqual([3, 3]);
    expect(h.shifts).toEqual([[3, 3], [30, 30], [3, 3]]);
  });

  it('自訂 amplify / durationMs；位移 = round(pixelShiftPx × amplify)', () => {
    const h = make({ sleepScheduleEnabled: false, dimEnabled: false, pixelShiftEnabled: false, pixelShiftPx: 2 });
    h.ctrl.start();
    expect(h.ctrl.previewPixelShift!(5, 1000)).toEqual({ dx: 10, dy: 10 });
    vi.advanceTimersByTime(999);
    expect(h.shifts).toEqual([[10, 10]]);
    vi.advanceTimersByTime(1);
    expect(h.shifts).toEqual([[10, 10], [0, 0]]);
  });

  it('極端參數被夾住：amplify 1–20、durationMs 500–20000', () => {
    const h = make({ sleepScheduleEnabled: false, dimEnabled: false, pixelShiftEnabled: false, pixelShiftPx: 3 });
    h.ctrl.start();
    expect(h.ctrl.previewPixelShift!(999, 1)).toEqual({ dx: 60, dy: 60 }); // 20 × 3
    vi.advanceTimersByTime(499);
    expect(h.shifts).toEqual([[60, 60]]);
    vi.advanceTimersByTime(1); // 夾到 500ms
    expect(h.shifts).toEqual([[60, 60], [0, 0]]);
    expect(h.ctrl.previewPixelShift!(0, 999_999)).toEqual({ dx: 3, dy: 3 }); // amplify 夾到 1
    vi.advanceTimersByTime(19_999);
    expect(h.shifts.length).toBe(3);
    vi.advanceTimersByTime(1); // 夾到 20000ms
    expect(h.shifts.length).toBe(4);
  });

  it('連按兩次：計時器重置，只還原一次', () => {
    const h = make({ sleepScheduleEnabled: false, dimEnabled: false, pixelShiftEnabled: false, pixelShiftPx: 3 });
    h.ctrl.start();
    h.ctrl.previewPixelShift!(10, 4000);
    vi.advanceTimersByTime(3000);
    h.ctrl.previewPixelShift!(10, 4000);
    vi.advanceTimersByTime(3000); // 第一次的計時器若沒清掉，這裡已經還原了
    expect(h.shifts).toEqual([[30, 30], [30, 30]]);
    vi.advanceTimersByTime(1000);
    expect(h.shifts).toEqual([[30, 30], [30, 30], [0, 0]]);
    vi.advanceTimersByTime(60_000);
    expect(h.shifts.length).toBe(3);
  });

  it('stop() 會清掉預覽計時器：之後不會再多還原一次', () => {
    const h = make({ sleepScheduleEnabled: false, dimEnabled: false, pixelShiftEnabled: false, pixelShiftPx: 3 });
    h.ctrl.start();
    h.ctrl.previewPixelShift!(10, 4000);
    expect(h.shifts).toEqual([[30, 30]]);
    h.ctrl.stop();
    const n = h.shifts.length;
    vi.advanceTimersByTime(60_000);
    expect(h.shifts.length).toBe(n);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stop() 時實際 shift 非 0：只會歸零一次，不會被預覽計時器還原成舊位移', () => {
    const h = make({ sleepScheduleEnabled: false, dimEnabled: false, pixelShiftEnabled: true, pixelShiftIntervalMin: 5, pixelShiftPx: 3 }, [0.999]);
    h.ctrl.start();
    vi.advanceTimersByTime(5 * MIN); // shift = (3,3)
    h.ctrl.previewPixelShift!(10, 4000);
    h.ctrl.stop();
    expect(h.shifts).toEqual([[3, 3], [30, 30], [0, 0]]); // stop 的歸零
    vi.advanceTimersByTime(60_000);
    expect(h.shifts).toEqual([[3, 3], [30, 30], [0, 0]]); // 沒有多出 [3,3]
  });
});

describe('PowerController：renderView 傳給 view 的新欄位', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(local(12, 0, 0));
  });
  afterEach(() => vi.useRealTimers());

  const last = (h: Harness): PowerViewState => h.views[h.views.length - 1] as unknown as PowerViewState;

  it('預設：showSeconds=false、secondsScale 取 timeConfig、curveIn/Out 為 soft 的 CSS 字串', () => {
    const h = make({ sleepScheduleEnabled: false });
    h.ctrl.start();
    const v = last(h);
    expect(v.showSeconds).toBe(false);
    expect(v.secondsScale).toBe(h.settings.get().timeConfig.secondsScale);
    expect(v.curveIn).toBe('cubic-bezier(0.45, 0, 0.2, 1)');
    expect(v.curveOut).toBe('cubic-bezier(0.16, 0.84, 0.3, 1)');
  });

  it('設定改變即時反映：顯示秒數、秒數倍率、曲線（含 custom 夾範圍）', () => {
    const h = make({ sleepScheduleEnabled: false });
    h.ctrl.start();
    h.settings.set({ power: { sleepShowSeconds: true, transitionCurve: 'ease' }, timeConfig: { secondsScale: 0.7 } });
    let v = last(h);
    expect(v.showSeconds).toBe(true);
    expect(v.secondsScale).toBe(0.7);
    expect(v.curveIn).toBe('cubic-bezier(0.65, 0, 0.35, 1)');
    expect(v.curveOut).toBe('cubic-bezier(0.65, 0, 0.35, 1)');
    h.settings.set({ power: { transitionCurve: 'custom', curveX1: 9, curveY1: -9, curveX2: 0.5, curveY2: 1.5 } });
    v = last(h);
    expect(v.curveIn).toBe('cubic-bezier(1, -1, 0.5, 1.5)');
    expect(v.curveOut).toBe(v.curveIn);
  });
});
