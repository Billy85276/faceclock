import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SETTINGS } from '../../src/config/defaults';
import { SETTINGS_STORAGE_KEY, createMemoryStorage, createSettingsStore, sanitizeSettings } from '../../src/config/settings-store';
import type { Settings } from '../../src/contracts';

const KEY = SETTINGS_STORAGE_KEY;

function storageWith(obj: unknown): Storage {
  const s = createMemoryStorage();
  s.setItem(KEY, typeof obj === 'string' ? obj : JSON.stringify(obj));
  return s;
}
function open(storage: Storage, extra: Record<string, unknown> = {}) {
  return createSettingsStore({ storage, win: null, doc: null, onIssue: () => undefined, ...extra });
}

describe('settings-store：載入 / 合併 / 消毒', () => {
  it('沒有儲存內容 → 完整預設值（且是獨立副本）', () => {
    const store = open(createMemoryStorage());
    expect(store.get()).toEqual(DEFAULT_SETTINGS);
    expect(store.get()).not.toBe(DEFAULT_SETTINGS);
    expect(store.get().behavior).not.toBe(DEFAULT_SETTINGS.behavior);
    expect(store.loadIssues).toHaveLength(0);
  });

  it('預設語音播報關閉（behavior.voice=false），progressBar.direction 預設 fill', () => {
    const s = open(createMemoryStorage()).get();
    expect(s.behavior.voice).toBe(false);
    expect(s.progressBar.direction).toBe('fill');
    expect(s.power.sleepShowSeconds).toBe(false);
    expect(s.power.transitionCurve).toBe('soft');
    expect([s.power.curveX1, s.power.curveY1, s.power.curveX2, s.power.curveY2]).toEqual([0.4, 0, 0.2, 1]);
  });

  it('預設 localStorage key 為 faceclock.settings.v1', () => {
    expect(SETTINGS_STORAGE_KEY).toBe('faceclock.settings.v1');
  });

  it('部分儲存內容與預設深度合併，其餘欄位維持預設', () => {
    const store = open(storageWith({ behavior: { cooldownSec: 60 }, progressBar: { duration: 8 } }));
    const s = store.get();
    expect(s.behavior.cooldownSec).toBe(60);
    expect(s.behavior.dayStartHour).toBe(DEFAULT_SETTINGS.behavior.dayStartHour);
    expect(s.behavior.badgeText).toEqual(DEFAULT_SETTINGS.behavior.badgeText);
    expect(s.progressBar.duration).toBe(8);
    expect(s.progressBar.thickness).toBe(DEFAULT_SETTINGS.progressBar.thickness);
    expect(s.idle.time).toEqual(DEFAULT_SETTINGS.idle.time);
  });

  it('數值夾在合理範圍：duration 3–15、cooldownSec 5–300、gazeHoldMs 100–1000、detectFps 1–30', () => {
    const hi = open(storageWith({ progressBar: { duration: 99 }, behavior: { cooldownSec: 9999 }, recognition: { gazeHoldMs: 99999, detectFps: 60 } })).get();
    expect(hi.progressBar.duration).toBe(15);
    expect(hi.behavior.cooldownSec).toBe(300);
    expect(hi.recognition.gazeHoldMs).toBe(1000);
    expect(hi.recognition.detectFps).toBe(30);
    const lo = open(storageWith({ progressBar: { duration: 0 }, behavior: { cooldownSec: 1 }, recognition: { gazeHoldMs: 5, detectFps: 0 } })).get();
    expect(lo.progressBar.duration).toBe(3);
    expect(lo.behavior.cooldownSec).toBe(5);
    expect(lo.recognition.gazeHoldMs).toBe(100);
    expect(lo.recognition.detectFps).toBe(1);
  });

  it('百分比夾 0–100（含版面座標）', () => {
    const s = open(
      storageWith({
        confirmBg: { intensity: 150 },
        progressBar: { opacity: -20, glowOpacity: 101 },
        power: { dimBrightnessPct: 500 },
        idle: { time: { x: 140, y: -5 } }
      })
    ).get();
    expect(s.confirmBg.intensity).toBe(100);
    expect(s.progressBar.opacity).toBe(0);
    expect(s.progressBar.glowOpacity).toBe(100);
    expect(s.power.dimBrightnessPct).toBe(100);
    expect(s.idle.time.x).toBe(100);
    expect(s.idle.time.y).toBe(0);
  });

  it('dayStartHour 取整數並夾 0–12', () => {
    expect(open(storageWith({ behavior: { dayStartHour: 3.6 } })).get().behavior.dayStartHour).toBe(4);
    expect(open(storageWith({ behavior: { dayStartHour: 30 } })).get().behavior.dayStartHour).toBe(12);
    expect(open(storageWith({ behavior: { dayStartHour: -3 } })).get().behavior.dayStartHour).toBe(0);
  });

  it('列舉值不合法 → 回預設', () => {
    const s = open(
      storageWith({
        theme: 'neon',
        dateConfig: { separator: '|', weekdayStyle: 'bogus' },
        behavior: { aliasMode: 'both' },
        power: { transition: 'bogus' },
        recognition: { backend: 'gpu' },
        confirmBg: { style: 'rainbow' }
      })
    ).get();
    expect(s.theme).toBe('light');
    expect(s.dateConfig.separator).toBe('/');
    expect(s.dateConfig.weekdayStyle).toBe('zhou_zh');
    expect(s.behavior.aliasMode).toBe('alias');
    expect(s.power.transition).toBe(DEFAULT_SETTINGS.power.transition);
    expect(s.recognition.backend).toBe('auto');
    expect(s.confirmBg.style).toBe('edge-aura');
  });

  it('HH:mm 時間字串驗證與正規化', () => {
    const s = open(storageWith({ power: { sleepStart: '7:05', sleepEnd: '25:00' } })).get();
    expect(s.power.sleepStart).toBe('07:05'); // 補零
    expect(s.power.sleepEnd).toBe(DEFAULT_SETTINGS.power.sleepEnd); // 不合法 → 預設
    expect(open(storageWith({ power: { sleepStart: '22:61' } })).get().power.sleepStart).toBe('22:00');
    expect(open(storageWith({ power: { sleepStart: 2200 } })).get().power.sleepStart).toBe('22:00');
    expect(open(storageWith({ power: { sleepStart: '23:59', sleepEnd: '00:00' } })).get().power).toMatchObject({ sleepStart: '23:59', sleepEnd: '00:00' });
  });

  it('型別錯誤 → 回預設；數字字串可接受；區段不是物件 → 整段預設', () => {
    const s = open(storageWith({ behavior: { voice: 'yes', cooldownSec: '45', voiceLang: 123 }, power: 'broken', recognition: { detectFps: 'abc' } })).get();
    expect(s.behavior.voice).toBe(false); // 型別錯 → 回預設（預設已改為 false）
    expect(s.behavior.cooldownSec).toBe(45);
    expect(s.behavior.voiceLang).toBe('zh-TW');
    expect(s.power).toEqual(DEFAULT_SETTINGS.power);
    expect(s.recognition.detectFps).toBe(DEFAULT_SETTINGS.recognition.detectFps);
  });

  it('NaN / Infinity 不會進入設定', () => {
    const s = sanitizeSettings({ behavior: { cooldownSec: null }, recognition: { detectFps: 'Infinity' } }).value;
    expect(s.behavior.cooldownSec).toBe(30);
    expect(s.recognition.detectFps).toBe(DEFAULT_SETTINGS.recognition.detectFps);
  });

  it('LayoutItem 的可選欄位（variant / state）也會驗證，不合法就丟棄', () => {
    const s = open(storageWith({ confirm: { confirmBadge: { variant: 'weird', scale: 99 } }, idle: { fpIcon: { state: 'sensing' }, faceIcon: { state: 'nonsense' } } })).get();
    expect(s.confirm.confirmBadge.variant).toBe('in'); // 預設有 variant → 回預設
    expect(s.confirm.confirmBadge.scale).toBe(10);
    expect(s.idle.fpIcon.state).toBe('sensing');
    expect(s.idle.faceIcon.state).toBe('standby');
    const t = open(storageWith({ idle: { time: { state: 'nonsense', variant: 'bad' } } })).get();
    expect('state' in t.idle.time).toBe(false); // 預設沒有 → 丟棄
    expect('variant' in t.idle.time).toBe(false);
  });

  it('未知欄位保留（含巢狀與陣列），且不會污染原型', () => {
    const raw = '{"futureFlag":true,"behavior":{"extra":{"a":[1,2]}},"__proto__":{"polluted":true},"constructor":{"x":1}}';
    const s = open(storageWith(raw)).get() as unknown as Record<string, unknown>;
    expect(s.futureFlag).toBe(true);
    expect((s.behavior as Record<string, unknown>).extra).toEqual({ a: [1, 2] });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(s, '__proto__')).toBe(false);
  });

  it('version 永遠是 1', () => {
    expect(open(storageWith({ version: 9 })).get().version).toBe(1);
  });

  it('JSON 損毀 → 不崩潰、回預設、記錄原因並備份原文', () => {
    const storage = storageWith('{"behavior": {oops');
    const issues: string[] = [];
    const store = createSettingsStore({ storage, win: null, doc: null, onIssue: (m) => issues.push(m) });
    expect(store.get()).toEqual(DEFAULT_SETTINGS);
    expect(store.loadIssues.length).toBeGreaterThan(0);
    expect(issues.length).toBeGreaterThan(0);
    expect(storage.getItem(`${KEY}.corrupt`)).toBe('{"behavior": {oops');
  });

  it('JSON 合法但不是物件（陣列 / 數字 / null）→ 回預設', () => {
    for (const raw of ['[]', '42', 'null', '"str"']) {
      const store = open(storageWith(raw));
      expect(store.get()).toEqual(DEFAULT_SETTINGS);
      expect(store.loadIssues.length).toBeGreaterThan(0);
    }
  });

  it('getItem 丟例外（被封鎖的儲存空間）也不崩潰', () => {
    const storage = createMemoryStorage();
    storage.getItem = () => {
      throw new Error('SecurityError');
    };
    const store = open(storage);
    expect(store.get()).toEqual(DEFAULT_SETTINGS);
    expect(store.loadIssues[0]).toContain('SecurityError');
  });
});

describe('settings-store：其他消毒與選項', () => {
  it('未提供 storage 時使用 globalThis.localStorage 或記憶體後備（Node 沒有 localStorage → 記憶體），仍可正常 set/get', () => {
    const store = createSettingsStore({ win: null, doc: null, onIssue: () => undefined });
    store.set({ theme: 'dark' });
    expect(store.get().theme).toBe('dark');
    store.dispose();
  });

  it('可自訂 localStorage key', () => {
    vi.useFakeTimers();
    try {
      const storage = createMemoryStorage();
      const store = open(storage, { key: 'my.custom.key' });
      store.set({ theme: 'dark' });
      store.flush();
      expect(storage.getItem(KEY)).toBeNull();
      expect(JSON.parse(storage.getItem('my.custom.key') as string).theme).toBe('dark');
    } finally {
      vi.useRealTimers();
    }
  });

  it('過長的徽章文字被截斷並記錄；空白徽章文字 / 空語音模板回預設', () => {
    const store = open(storageWith({ behavior: { badgeText: { in: '上班上班上班上班上班上班上班上班', out: '   ' }, voiceTemplate: '' } }));
    const b = store.get().behavior;
    expect(b.badgeText.in).toHaveLength(12);
    expect(b.badgeText.out).toBe(DEFAULT_SETTINGS.behavior.badgeText.out);
    expect(b.voiceTemplate).toBe(DEFAULT_SETTINGS.behavior.voiceTemplate);
    expect(store.loadIssues.some((m) => m.includes('badgeText.in'))).toBe(true);
  });

  it('語言代碼：zh_TW 正規化為 zh-TW；亂碼回預設', () => {
    expect(open(storageWith({ behavior: { voiceLang: 'zh_TW' } })).get().behavior.voiceLang).toBe('zh-TW');
    expect(open(storageWith({ behavior: { voiceLang: 'en-US' } })).get().behavior.voiceLang).toBe('en-US');
    expect(open(storageWith({ behavior: { voiceLang: '!!!' } })).get().behavior.voiceLang).toBe('zh-TW');
  });

  it('createMemoryStorage 實作完整的 Storage 介面', () => {
    const m = createMemoryStorage();
    m.setItem('a', '1');
    m.setItem('b', '2');
    expect(m.length).toBe(2);
    expect(m.getItem('a')).toBe('1');
    expect(m.getItem('zz')).toBeNull();
    expect(m.key(0)).toBe('a');
    expect(m.key(5)).toBeNull();
    m.removeItem('a');
    expect(m.length).toBe(1);
    m.clear();
    expect(m.length).toBe(0);
  });
});

describe('settings-store：set / replace / reset / subscribe / 寫入', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('set 深度合併：只動指定欄位，兄弟欄位不變，並回傳合併後設定', () => {
    const store = open(createMemoryStorage());
    const r = store.set({ behavior: { cooldownSec: 15 }, confirm: { confirmName: { scale: 3 } } });
    expect(r.behavior.cooldownSec).toBe(15);
    expect(r.behavior.badgeText).toEqual(DEFAULT_SETTINGS.behavior.badgeText);
    expect(r.confirm.confirmName.scale).toBe(3);
    expect(r.confirm.confirmName.x).toBe(DEFAULT_SETTINGS.confirm.confirmName.x);
    expect(store.get()).toBe(r);
  });

  it('set 會消毒：超出範圍的值被夾住', () => {
    const store = open(createMemoryStorage());
    expect(store.set({ behavior: { cooldownSec: 9999 } }).behavior.cooldownSec).toBe(300);
    expect(store.set({ progressBar: { duration: 1 } }).progressBar.duration).toBe(3);
  });

  it('陣列整個取代（不是逐項合併）', () => {
    const store = open(createMemoryStorage());
    store.set({ extra: { list: [1, 2, 3], keep: 1 } } as never);
    store.set({ extra: { list: [9] } } as never);
    const extra = (store.get() as unknown as { extra: { list: number[]; keep: number } }).extra;
    expect(extra.list).toEqual([9]);
    expect(extra.keep).toBe(1);
  });

  it('patch 中的 undefined 被忽略；set 不會改到傳入物件', () => {
    const store = open(createMemoryStorage());
    const patch = { behavior: { cooldownSec: undefined, voice: false } };
    store.set(patch);
    expect(store.get().behavior.cooldownSec).toBe(30);
    expect(store.get().behavior.voice).toBe(false);
    expect(patch.behavior).toEqual({ cooldownSec: undefined, voice: false });
  });

  it('訂閱者以 microtask 合併：同一個 tick 內多次 set 只通知一次，且拿到最終值', async () => {
    const store = open(createMemoryStorage());
    const cb = vi.fn();
    store.subscribe(cb);
    store.set({ behavior: { cooldownSec: 10 } });
    store.set({ behavior: { cooldownSec: 20 } });
    store.set({ theme: 'dark' });
    expect(cb).not.toHaveBeenCalled(); // 還沒到 microtask
    await Promise.resolve();
    expect(cb).toHaveBeenCalledTimes(1);
    const arg = cb.mock.calls[0][0] as Settings;
    expect(arg.behavior.cooldownSec).toBe(20);
    expect(arg.theme).toBe('dark');
    store.set({ theme: 'light' });
    await Promise.resolve();
    expect(cb).toHaveBeenCalledTimes(2);
  });

  it('沒有實質變更 → 不通知、不寫入', async () => {
    const storage = createMemoryStorage();
    const spy = vi.spyOn(storage, 'setItem');
    const store = open(storage);
    spy.mockClear(); // 全新安裝載入時會寫一次「語音遷移旗標」，與本測試無關
    const cb = vi.fn();
    store.subscribe(cb);
    store.set({ behavior: { cooldownSec: 30 } }); // 與預設相同
    store.reset();
    await Promise.resolve();
    vi.advanceTimersByTime(1000);
    expect(cb).not.toHaveBeenCalled();
    expect(spy).not.toHaveBeenCalled();
  });

  it('取消訂閱後不再收到通知；訂閱者丟例外不影響其他訂閱者', async () => {
    const store = open(createMemoryStorage());
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const bad = vi.fn(() => {
      throw new Error('boom');
    });
    const good = vi.fn();
    const unsubGood = store.subscribe(good);
    store.subscribe(bad);
    store.set({ theme: 'dark' });
    await Promise.resolve();
    expect(bad).toHaveBeenCalledTimes(1);
    expect(good).toHaveBeenCalledTimes(1);
    unsubGood();
    store.set({ theme: 'light' });
    await Promise.resolve();
    expect(good).toHaveBeenCalledTimes(1);
    err.mockRestore();
  });

  it('寫入 200ms debounce：期間多次 set 只寫一次，內容為最終值', () => {
    const storage = createMemoryStorage();
    const spy = vi.spyOn(storage, 'setItem');
    const store = open(storage);
    spy.mockClear(); // 排除載入時寫入的語音遷移旗標
    store.set({ behavior: { cooldownSec: 10 } });
    vi.advanceTimersByTime(100);
    store.set({ behavior: { cooldownSec: 20 } });
    vi.advanceTimersByTime(199);
    expect(spy).not.toHaveBeenCalled();
    expect(storage.getItem(KEY)).toBeNull();
    vi.advanceTimersByTime(1);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(JSON.parse(storage.getItem(KEY) as string).behavior.cooldownSec).toBe(20);
  });

  it('flush() 立即寫入；之後不再重複寫', () => {
    const storage = createMemoryStorage();
    const spy = vi.spyOn(storage, 'setItem');
    const store = open(storage);
    spy.mockClear(); // 排除載入時寫入的語音遷移旗標
    store.set({ theme: 'dark' });
    store.flush();
    expect(spy).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1000);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('pagehide 立即 flush', () => {
    const storage = createMemoryStorage();
    const win = new EventTarget();
    const store = open(storage, { win });
    store.set({ theme: 'dark' });
    expect(storage.getItem(KEY)).toBeNull();
    win.dispatchEvent(new Event('pagehide'));
    expect(JSON.parse(storage.getItem(KEY) as string).theme).toBe('dark');
    store.dispose();
  });

  it('visibilitychange：hidden 時 flush，visible 時不 flush；dispose 後移除監聽', () => {
    const storage = createMemoryStorage();
    const doc = Object.assign(new EventTarget(), { visibilityState: 'visible' });
    const store = open(storage, { doc });
    store.set({ theme: 'dark' });
    doc.dispatchEvent(new Event('visibilitychange'));
    expect(storage.getItem(KEY)).toBeNull();
    doc.visibilityState = 'hidden';
    doc.dispatchEvent(new Event('visibilitychange'));
    expect(storage.getItem(KEY)).not.toBeNull();

    store.dispose();
    store.set({ theme: 'light' });
    doc.dispatchEvent(new Event('visibilitychange'));
    // dispose 內 flush 過一次；之後的變更不會因事件而被寫入
    expect(JSON.parse(storage.getItem(KEY) as string).theme).toBe('dark');
  });

  it('寫入失敗（例如容量已滿）不崩潰，並記錄；下次仍會重試', () => {
    const storage = createMemoryStorage();
    let fail = true;
    const real = storage.setItem.bind(storage);
    storage.setItem = (k: string, v: string) => {
      if (fail) throw new Error('QuotaExceededError');
      real(k, v);
    };
    const store = open(storage);
    store.set({ theme: 'dark' });
    expect(() => vi.advanceTimersByTime(300)).not.toThrow();
    expect(store.loadIssues.some((m) => m.includes('QuotaExceededError'))).toBe(true);
    fail = false;
    store.flush();
    expect(JSON.parse(storage.getItem(KEY) as string).theme).toBe('dark');
  });

  it('寫入後重新建立 store 能讀回（往返）', () => {
    const storage = createMemoryStorage();
    const a = open(storage);
    a.set({ behavior: { cooldownSec: 45, aliasMode: 'name' }, power: { sleepStart: '23:30' } });
    a.flush();
    const b = open(storage);
    expect(b.get().behavior.cooldownSec).toBe(45);
    expect(b.get().behavior.aliasMode).toBe('name');
    expect(b.get().power.sleepStart).toBe('23:30');
  });

  it('replace 會消毒並取代；reset 回預設', () => {
    const store = open(createMemoryStorage());
    const next = JSON.parse(JSON.stringify(DEFAULT_SETTINGS)) as Settings;
    next.behavior.cooldownSec = 9999;
    next.theme = 'dark';
    store.replace(next);
    expect(store.get().behavior.cooldownSec).toBe(300);
    expect(store.get().theme).toBe('dark');
    store.reset();
    expect(store.get()).toEqual(DEFAULT_SETTINGS);
  });
});

describe('settings-store：匯入 / 匯出', () => {
  it('exportJSON 預設不含 admin.pin（遮蔽成空字串）；exportJSONFull 含', () => {
    const store = open(createMemoryStorage());
    store.set({ admin: { pin: '1234' } });
    const masked = store.exportJSON();
    expect(masked).not.toContain('1234');
    const parsed = JSON.parse(masked) as Settings;
    expect(parsed.admin.pin).toBe('');
    const full = JSON.parse(store.exportJSONFull()) as Settings;
    expect(full.admin.pin).toBe('1234');
    // 匯出不影響目前設定
    expect(store.get().admin.pin).toBe('1234');
  });

  it('importJSON：合法設定成功套用；遮蔽後的匯出再匯入不會洗掉 PIN', () => {
    const a = open(createMemoryStorage());
    a.set({ behavior: { cooldownSec: 60, aliasMode: 'name' }, admin: { pin: '9999' } });
    const exported = a.exportJSON();

    const b = open(createMemoryStorage());
    b.set({ admin: { pin: '0000' } });
    expect(b.importJSON(exported)).toEqual({ ok: true });
    expect(b.get().behavior.cooldownSec).toBe(60);
    expect(b.get().behavior.aliasMode).toBe('name');
    expect(b.get().admin.pin).toBe('0000'); // 匯入檔的空字串 = 不變更
  });

  it('importJSON：部分設定視為 patch，其他維持現狀；超出範圍會夾住', () => {
    const store = open(createMemoryStorage());
    store.set({ theme: 'dark' });
    expect(store.importJSON(JSON.stringify({ behavior: { cooldownSec: 9999 } }))).toEqual({ ok: true });
    expect(store.get().behavior.cooldownSec).toBe(300);
    expect(store.get().theme).toBe('dark');
  });

  it('importJSON 失敗一律回 { ok:false, error } 且不改動現有設定', () => {
    const store = open(createMemoryStorage());
    store.set({ behavior: { cooldownSec: 45 } });
    const before = store.get();
    const beforeJson = JSON.stringify(before);
    const cases: string[] = [
      '{not json',
      '[]',
      '42',
      'null',
      JSON.stringify({ version: 2 }),
      JSON.stringify({ behavior: 'oops' }),
      JSON.stringify({ behavior: { cooldownSec: 'abc' } }),
      JSON.stringify({ theme: 'neon' }),
      JSON.stringify({ power: { sleepStart: '99:99' } })
    ];
    for (const json of cases) {
      const r = store.importJSON(json);
      expect(r.ok, json).toBe(false);
      if (!r.ok) expect(r.error.length).toBeGreaterThan(0);
      expect(store.get(), json).toBe(before);
      expect(JSON.stringify(store.get()), json).toBe(beforeJson);
    }
  });
});
