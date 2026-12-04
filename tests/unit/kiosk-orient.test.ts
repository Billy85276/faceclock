import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS } from '../../src/config/defaults';
import { createSettingsStore, sanitizeSettings } from '../../src/config/settings-store';
import type { Settings } from '../../src/contracts';
import { shouldShowFsButton, type FsButtonEnv } from '../../src/ui/kiosk/fullscreen';
import { defaultGroup, effectiveKey, layoutKey, orientationFor, pickConfirm, pickIdle, resetPatchFor } from '../../src/ui/kiosk/orient';
import { snapshotToPatch, takeSnapshot } from '../../src/ui/edit/logic';

const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

function memStorage(initial: Record<string, string> = {}): Storage {
  const m = new Map(Object.entries(initial));
  return {
    get length() {
      return m.size;
    },
    clear: () => m.clear(),
    getItem: (k) => m.get(k) ?? null,
    key: (i) => [...m.keys()][i] ?? null,
    removeItem: (k) => void m.delete(k),
    setItem: (k, v) => void m.set(k, String(v))
  } as Storage;
}

describe('orientationFor', () => {
  it('寬 < 高 → 直向；其餘 → 橫向', () => {
    expect(orientationFor(384, 726)).toBe('portrait');
    expect(orientationFor(360, 640)).toBe('portrait');
    expect(orientationFor(412, 915)).toBe('portrait');
    expect(orientationFor(915, 412)).toBe('landscape');
    expect(orientationFor(500, 500)).toBe('landscape');
  });
  it('尺寸未知（0 / 負數）→ 橫向', () => {
    expect(orientationFor(0, 0)).toBe('landscape');
    expect(orientationFor(-1, 800)).toBe('landscape');
  });
});

describe('版面選組', () => {
  it('layoutKey：橫向用 idle / confirm，直向用 idleP / confirmP', () => {
    expect(layoutKey('idle', 'landscape')).toBe('idle');
    expect(layoutKey('confirm', 'landscape')).toBe('confirm');
    expect(layoutKey('idle', 'portrait')).toBe('idleP');
    expect(layoutKey('confirm', 'portrait')).toBe('confirmP');
  });
  it('pickIdle / pickConfirm：直向有直向版面就用；沒有則回退橫向', () => {
    const s = clone(DEFAULT_SETTINGS);
    expect(pickIdle(s, 'landscape')).toBe(s.idle);
    expect(pickIdle(s, 'portrait')).toBe(s.idleP);
    expect(pickConfirm(s, 'portrait')).toBe(s.confirmP);
    const old = { idle: s.idle, confirm: s.confirm } as Pick<Settings, 'idle' | 'confirm' | 'idleP' | 'confirmP'>;
    expect(pickIdle(old, 'portrait')).toBe(old.idle); // 沒有直向欄位 → 回退橫向
    expect(pickConfirm(old, 'portrait')).toBe(old.confirm);
  });
  it('effectiveKey：與 pick 一致（編輯器據此決定寫入哪一組）', () => {
    const s = clone(DEFAULT_SETTINGS);
    expect(effectiveKey(s, 'idle', 'portrait')).toBe('idleP');
    expect(effectiveKey(s, 'confirm', 'portrait')).toBe('confirmP');
    expect(effectiveKey(s, 'idle', 'landscape')).toBe('idle');
    expect(effectiveKey({}, 'idle', 'portrait')).toBe('idle');
  });
});

describe('直向預設值', () => {
  it('預設包含直向版面，且元件 id 與橫向一一對應', () => {
    expect(Object.keys(DEFAULT_SETTINGS.idleP!)).toEqual(Object.keys(DEFAULT_SETTINGS.idle));
    expect(Object.keys(DEFAULT_SETTINGS.confirmP!)).toEqual(Object.keys(DEFAULT_SETTINGS.confirm));
    for (const g of ['idleP', 'confirmP'] as const) {
      for (const [id, it] of Object.entries(DEFAULT_SETTINGS[g]!)) {
        expect(it.id).toBe(id);
        expect(it.x).toBeGreaterThanOrEqual(0);
        expect(it.x).toBeLessThanOrEqual(100);
        expect(it.y).toBeGreaterThanOrEqual(0);
        expect(it.y).toBeLessThanOrEqual(100);
      }
    }
  });
  it('直向：時間 / 日期 / 徽章 / 名字 / 打卡時間 / 日期都置中（x=50）', () => {
    const i = DEFAULT_SETTINGS.idleP!;
    const c = DEFAULT_SETTINGS.confirmP!;
    for (const it of [i.time, i.date, c.confirmName, c.confirmBadge, c.confirmTime, c.confirmDate]) expect(it.x).toBe(50);
  });
  it('直向：由上而下的次序 徽章 < 名字 < 打卡時間 < 日期；時間 < 日期', () => {
    const c = DEFAULT_SETTINGS.confirmP!;
    expect(c.confirmBadge.y).toBeLessThan(c.confirmName.y);
    expect(c.confirmName.y).toBeLessThan(c.confirmTime.y);
    expect(c.confirmTime.y).toBeLessThan(c.confirmDate.y);
    expect(DEFAULT_SETTINGS.idleP!.time.y).toBeLessThan(DEFAULT_SETTINGS.idleP!.date.y);
  });
  it('直向：模組圖示在右下角（右半、下半）', () => {
    const i = DEFAULT_SETTINGS.idleP!;
    expect(i.faceIcon.x).toBeGreaterThan(75);
    expect(i.fpIcon.x).toBeGreaterThan(50);
    expect(i.faceIcon.y).toBeGreaterThan(85);
  });
  it('橫向預設沒變（spec v4.0 基準）', () => {
    expect(DEFAULT_SETTINGS.idle.time).toMatchObject({ x: 50, y: 42.3, scale: 2.15 });
    expect(DEFAULT_SETTINGS.confirm.confirmName).toMatchObject({ x: 70.3, y: 50.6, scale: 2.5 });
    expect(DEFAULT_SETTINGS.confirm.confirmBadge).toMatchObject({ x: 21.6, y: 23.7, scale: 2.07 });
  });
});

describe('設定升級（舊設定沒有直向欄位）', () => {
  it('sanitize：舊設定自動補上直向預設，橫向自訂值原封不動', () => {
    const old = clone(DEFAULT_SETTINGS) as unknown as Record<string, unknown>;
    delete old.idleP;
    delete old.confirmP;
    (old.idle as { time: { x: number } }).time.x = 33.3;
    const { value } = sanitizeSettings(old);
    expect(value.idle.time.x).toBe(33.3);
    expect(value.idleP).toEqual(DEFAULT_SETTINGS.idleP);
    expect(value.confirmP).toEqual(DEFAULT_SETTINGS.confirmP);
  });
  it('createSettingsStore：載入舊設定後直向版面 = 新預設、橫向 = 使用者自訂', () => {
    const old = clone(DEFAULT_SETTINGS) as unknown as Record<string, unknown>;
    delete old.idleP;
    delete old.confirmP;
    (old.confirm as { confirmName: { scale: number } }).confirmName.scale = 3.3;
    const store = createSettingsStore({ storage: memStorage({ 'faceclock.settings': JSON.stringify(old) }), key: 'faceclock.settings' });
    const s = store.get();
    expect(s.confirm.confirmName.scale).toBe(3.3);
    expect(s.confirmP).toEqual(DEFAULT_SETTINGS.confirmP);
  });
  it('直向欄位也套用範圍夾制（x 0–100）', () => {
    const { value } = sanitizeSettings({ idleP: { time: { x: 250, y: -3, scale: 99 } } });
    expect(value.idleP!.time.x).toBe(100);
    expect(value.idleP!.time.y).toBe(0);
    expect(value.idleP!.time.scale).toBe(10);
  });
  it('只改直向不動橫向（set patch）', () => {
    const store = createSettingsStore({ storage: memStorage() });
    const before = clone(store.get().idle);
    store.set({ idleP: { time: { x: 40 } } } as never); // DeepPartial 不展開選填的物件欄位，測試以 never 轉型
    expect(store.get().idleP!.time.x).toBe(40);
    expect(store.get().idle).toEqual(before);
  });
});

describe('版面還原（橫向 / 直向各自獨立）', () => {
  it('resetPatchFor(portrait) 只含直向兩組；landscape 只含橫向兩組', () => {
    expect(Object.keys(resetPatchFor('portrait')).sort()).toEqual(['confirmP', 'idleP']);
    expect(Object.keys(resetPatchFor('landscape')).sort()).toEqual(['confirm', 'idle']);
  });
  it('套用直向還原：直向回預設、橫向自訂值保留', () => {
    const store = createSettingsStore({ storage: memStorage() });
    store.set({ idle: { time: { x: 10 } }, idleP: { time: { x: 20 }, date: { y: 80 } } } as never);
    store.set(resetPatchFor('portrait') as never);
    expect(store.get().idleP).toEqual(DEFAULT_SETTINGS.idleP);
    expect(store.get().idle.time.x).toBe(10);
  });
  it('defaultGroup 取得對應預設', () => {
    expect(defaultGroup('idle').time!.x).toBe(50);
    expect(defaultGroup('idleP').date!.y).toBe(DEFAULT_SETTINGS.idleP!.date.y);
    expect(defaultGroup('confirmP').confirmName!.scale).toBe(DEFAULT_SETTINGS.confirmP!.confirmName.scale);
  });
});

describe('版面快照含直向', () => {
  it('takeSnapshot / snapshotToPatch 往返（四組）', () => {
    const s = clone(DEFAULT_SETTINGS);
    const snap = takeSnapshot(s);
    expect(Object.keys(snap.idleP!)).toEqual(['time', 'date', 'fpIcon', 'faceIcon']);
    expect(Object.keys(snap.confirmP!)).toEqual(['confirmTitle', 'confirmName', 'confirmBadge', 'confirmTime', 'confirmDate']);
    const patch = snapshotToPatch(snap) as unknown as Record<string, unknown>;
    expect(Object.keys(patch).sort()).toEqual(['confirm', 'confirmP', 'idle', 'idleP']);
  });
  it('舊資料沒有直向欄位 → 快照只含橫向', () => {
    const s = clone(DEFAULT_SETTINGS);
    delete s.idleP;
    delete s.confirmP;
    const snap = takeSnapshot(s);
    expect(snap.idleP).toBeUndefined();
    expect(Object.keys(snapshotToPatch(snap) as object).sort()).toEqual(['confirm', 'idle']);
  });
});

describe('全螢幕按鈕顯示條件', () => {
  const base: FsButtonEnv = { supported: true, isFullscreen: false, confirmVisible: false, powerMode: 'active', sleepTransition: false, gateVisible: false };
  it('支援且非全螢幕、常駐畫面 → 顯示', () => {
    expect(shouldShowFsButton(base)).toBe(true);
    expect(shouldShowFsButton({ ...base, powerMode: undefined })).toBe(true);
  });
  it('已全螢幕 → 隱藏', () => {
    expect(shouldShowFsButton({ ...base, isFullscreen: true })).toBe(false);
  });
  it('不支援（iOS）→ 隱藏', () => {
    expect(shouldShowFsButton({ ...base, supported: false })).toBe(false);
  });
  it('確認畫面顯示中 → 隱藏', () => {
    expect(shouldShowFsButton({ ...base, confirmVisible: true })).toBe(false);
  });
  it('調暗 / 休眠 / 休眠轉場中 → 隱藏', () => {
    expect(shouldShowFsButton({ ...base, powerMode: 'dim' })).toBe(false);
    expect(shouldShowFsButton({ ...base, powerMode: 'sleep' })).toBe(false);
    expect(shouldShowFsButton({ ...base, sleepTransition: true })).toBe(false);
  });
  it('「點擊開始」啟動閘顯示中 → 隱藏', () => {
    expect(shouldShowFsButton({ ...base, gateVisible: true })).toBe(false);
  });
});
