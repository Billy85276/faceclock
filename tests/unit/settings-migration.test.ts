import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS } from '../../src/config/defaults';
import { SETTINGS_STORAGE_KEY, createMemoryStorage, createSettingsStore, migrateLegacySettings } from '../../src/config/settings-store';

function open(obj: unknown) {
  const storage = createMemoryStorage();
  storage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(obj));
  const issues: string[] = [];
  const store = createSettingsStore({ storage, win: null, doc: null, onIssue: (m) => issues.push(m), debounceMs: 5 });
  return { store, storage, issues };
}

describe('舊設定遷移（localStorage 內仍是舊預設值 → 換成新預設）', () => {
  it('圖示仍在曾短暫採用的右上角預設（y=10.4）→ 換成新預設（右下角 y=89.6）', () => {
    const { store } = open({
      idle: {
        faceIcon: { id: 'faceIcon', x: 93.1, y: 10.4, scale: 0.7 },
        fpIcon: { id: 'fpIcon', x: 82.8, y: 10.4, scale: 0.7 }
      }
    });
    const s = store.get();
    expect(DEFAULT_SETTINGS.idle.faceIcon.y).toBe(89.6);
    expect(DEFAULT_SETTINGS.idle.fpIcon.y).toBe(89.6);
    expect(s.idle.faceIcon.x).toBe(93.1);
    expect(s.idle.faceIcon.y).toBe(89.6);
    expect(s.idle.fpIcon.x).toBe(82.8);
    expect(s.idle.fpIcon.y).toBe(89.6);
    expect(s.idle.faceIcon.scale).toBe(0.7);
  });

  it('圖示新預設（右下角）本來就是 y=89.6：不會被誤遷移，也不產生遷移記錄', () => {
    const { store, issues } = open({ idle: { faceIcon: { x: 93.1, y: 89.6 }, fpIcon: { x: 82.8, y: 89.6 } } });
    expect(store.get().idle.faceIcon).toMatchObject({ x: 93.1, y: 89.6 });
    expect(store.get().idle.fpIcon).toMatchObject({ x: 82.8, y: 89.6 });
    expect(issues.filter((m) => m.includes('設定遷移') && m.includes('Icon'))).toHaveLength(0);
  });

  it('使用者自訂過的圖示座標不動（只有 x 或只有 y 吻合也不算舊預設）', () => {
    const { store } = open({
      idle: {
        faceIcon: { x: 50, y: 10.4 }, // y 是右上舊預設但 x 自訂
        fpIcon: { x: 82.8, y: 20 } // x 是舊預設但 y 自訂
      }
    });
    const s = store.get();
    expect(s.idle.faceIcon).toMatchObject({ x: 50, y: 10.4 });
    expect(s.idle.fpIcon).toMatchObject({ x: 82.8, y: 20 });
  });

  it('recognition.eyeMinContrast === 6 → 3；maxPitchDeg === 18 → 24；其他值不動', () => {
    const a = open({ recognition: { eyeMinContrast: 6, maxPitchDeg: 18 } }).store.get();
    expect(a.recognition.eyeMinContrast).toBe(3);
    expect(a.recognition.maxPitchDeg).toBe(24);
    const b = open({ recognition: { eyeMinContrast: 8, maxPitchDeg: 20 } }).store.get();
    expect(b.recognition.eyeMinContrast).toBe(8);
    expect(b.recognition.maxPitchDeg).toBe(20);
    const c = open({ recognition: { eyeMinContrast: 4.5, maxPitchDeg: 30 } }).store.get();
    expect(c.recognition.eyeMinContrast).toBe(4.5);
    expect(c.recognition.maxPitchDeg).toBe(30);
  });

  it('缺少的新欄位補預設（hourPad、sleepClockScale、transition、transitionMs）', () => {
    const { store } = open({ timeConfig: { hour12: true, secondsScale: 0.5 }, power: { dimEnabled: false } });
    const s = store.get();
    expect(s.timeConfig.hourPad).toBe(true);
    expect(s.timeConfig.hour12).toBe(true);
    expect(s.power.sleepClockScale).toBe(2.2);
    expect(s.power.transition).toBe('zoom');
    expect(s.power.transitionMs).toBe(700);
    expect(s.power.dimEnabled).toBe(false);
  });

  it('新欄位消毒：倍率/時長夾範圍、不合法的轉場 → zoom、hourPad 型別錯 → 預設', () => {
    const s = open({ power: { sleepClockScale: 99, transitionMs: 10, transition: 'spin' }, timeConfig: { hourPad: 'yes' } }).store.get();
    expect(s.power.sleepClockScale).toBe(6);
    expect(s.power.transitionMs).toBe(300);
    expect(s.power.transition).toBe('zoom');
    expect(s.timeConfig.hourPad).toBe(true);
    const ok = open({ power: { sleepClockScale: 0.1, transitionMs: 5000, transition: 'iris' }, timeConfig: { hourPad: false } }).store.get();
    expect(ok.power.sleepClockScale).toBe(0.5);
    expect(ok.power.transitionMs).toBe(1500);
    expect(ok.power.transition).toBe('iris');
    expect(ok.timeConfig.hourPad).toBe(false);
  });

  it('遷移後會寫回 storage（之後啟動不必再遷移），且記錄遷移說明', () => {
    const { store, storage, issues } = open({ idle: { faceIcon: { x: 93.1, y: 10.4 } } });
    store.flush();
    const saved = JSON.parse(storage.getItem(SETTINGS_STORAGE_KEY)!);
    expect(saved.idle.faceIcon.y).toBe(89.6);
    expect(issues.some((m) => m.includes('設定遷移') && m.includes('faceIcon'))).toBe(true);
  });

  it('沒有舊值可遷移時不產生遷移記錄、不改動使用者值', () => {
    const { store, issues } = open({ idle: { faceIcon: { x: 70, y: 30 } }, recognition: { eyeMinContrast: 3 } });
    expect(issues.filter((m) => m.includes('設定遷移'))).toHaveLength(0);
    expect(store.get().idle.faceIcon).toMatchObject({ x: 70, y: 30 });
  });

  it('migrateLegacySettings：只改仍等於舊預設者並回報說明；容忍缺漏結構', () => {
    const raw: Record<string, unknown> = { idle: { faceIcon: { x: 93.1, y: 10.4 }, fpIcon: { x: 1, y: 2 } }, recognition: { eyeMinContrast: 6 } };
    const done = migrateLegacySettings(raw);
    expect(done).toHaveLength(2);
    expect((raw.idle as Record<string, Record<string, number>>).faceIcon!.y).toBe(89.6);
    expect((raw.idle as Record<string, Record<string, number>>).fpIcon!.x).toBe(1);
    expect(migrateLegacySettings({})).toEqual([]);
    expect(migrateLegacySettings({ idle: 5, recognition: null })).toEqual([]);
  });

  it('importJSON 匯入舊版匯出檔也會遷移', () => {
    const store = createSettingsStore({ storage: createMemoryStorage(), win: null, doc: null, onIssue: () => undefined });
    const r = store.importJSON(JSON.stringify({ version: 1, idle: { faceIcon: { x: 93.1, y: 10.4 } }, recognition: { maxPitchDeg: 18 }, power: { transition: 'flip' } }));
    expect(r.ok).toBe(true);
    expect(store.get().idle.faceIcon.y).toBe(89.6);
    expect(store.get().power.transition).toBe('zoom');
    expect(store.get().recognition.maxPitchDeg).toBe(24);
  });
});

describe('已移除的待機轉場 rise / flip / curtain → zoom', () => {
  it('載入時：三種舊值都遷移成 zoom 並記錄；其餘合法值（pulse / iris / blur / none）保持不動', () => {
    for (const gone of ['rise', 'flip', 'curtain']) {
      const { store, issues } = open({ power: { transition: gone } });
      expect(store.get().power.transition, gone).toBe('zoom');
      expect(issues.some((m) => m.includes('設定遷移') && m.includes(gone)), gone).toBe(true);
    }
    for (const keep of ['zoom', 'pulse', 'iris', 'blur', 'none']) {
      const { store, issues } = open({ power: { transition: keep } });
      expect(store.get().power.transition, keep).toBe(keep);
      expect(issues.filter((m) => m.includes('設定遷移') && m.includes('power.transition')), keep).toHaveLength(0);
    }
  });

  it('migrateLegacySettings 直接改物件並回報；其他欄位不受影響', () => {
    const raw: Record<string, unknown> = { power: { transition: 'curtain', transitionMs: 900 } };
    const done = migrateLegacySettings(raw);
    expect(done).toHaveLength(1);
    expect(done[0]).toContain('curtain');
    expect(raw.power).toEqual({ transition: 'zoom', transitionMs: 900 });
  });

  it('migrateLegacySettings 忽略非字串 / 缺漏的 power.transition', () => {
    expect(migrateLegacySettings({ power: { transition: 5 } })).toEqual([]);
    expect(migrateLegacySettings({ power: null })).toEqual([]);
    expect(migrateLegacySettings({ power: {} })).toEqual([]);
  });

  it('遷移後寫回 storage，下次載入不必再遷移', () => {
    const { store, storage } = open({ power: { transition: 'rise' } });
    store.flush();
    expect(JSON.parse(storage.getItem(SETTINGS_STORAGE_KEY)!).power.transition).toBe('zoom');
  });

  it('settings.set 也只接受 zoom/pulse/iris/blur/none：舊值被拒絕，退回預設', () => {
    const store = createSettingsStore({ storage: createMemoryStorage(), win: null, doc: null, onIssue: () => undefined });
    store.set({ power: { transition: 'pulse' } });
    expect(store.get().power.transition).toBe('pulse');
    store.set({ power: { transition: 'flip' as never } });
    expect(store.get().power.transition).toBe('zoom');
  });
});

describe('一次性語音遷移（behavior.voice 預設改為 false）', () => {
  const FLAG = `${SETTINGS_STORAGE_KEY}.mig-voice-off`;
  const reopen = (storage: Storage, extra: Record<string, unknown> = {}) => {
    const issues: string[] = [];
    const store = createSettingsStore({ storage, win: null, doc: null, onIssue: (m) => issues.push(m), debounceMs: 5, ...extra });
    return { store, issues };
  };

  it('舊設定 voice:true 且沒有旗標 → 載入後變 false、寫入旗標、記錄遷移說明', () => {
    const { store, storage, issues } = open({ behavior: { voice: true, cooldownSec: 45 } });
    expect(storage.getItem(FLAG)).toBe('1');
    expect(store.get().behavior.voice).toBe(false);
    expect(store.get().behavior.cooldownSec).toBe(45); // 其他欄位不受影響
    expect(issues.some((m) => m.includes('設定遷移') && m.includes('behavior.voice'))).toBe(true);
    store.flush();
    expect(JSON.parse(storage.getItem(SETTINGS_STORAGE_KEY)!).behavior.voice).toBe(false); // 遷移結果有寫回
  });

  it('第二次載入：使用者再打開 voice:true 並存檔 → 不會被改回 false', () => {
    const first = open({ behavior: { voice: true } });
    expect(first.store.get().behavior.voice).toBe(false);
    first.store.set({ behavior: { voice: true } }); // 使用者到後台重新開啟
    first.store.flush();
    expect(JSON.parse(first.storage.getItem(SETTINGS_STORAGE_KEY)!).behavior.voice).toBe(true);

    const second = reopen(first.storage);
    expect(second.store.get().behavior.voice).toBe(true);
    expect(second.issues.filter((m) => m.includes('behavior.voice'))).toHaveLength(0);
    // 第三次也一樣
    expect(reopen(first.storage).store.get().behavior.voice).toBe(true);
  });

  it('全新安裝：載入就寫入旗標；使用者之後打開語音，重載仍是 true', () => {
    const storage = createMemoryStorage();
    const a = reopen(storage);
    expect(a.store.get().behavior.voice).toBe(false);
    expect(storage.getItem(FLAG)).toBe('1');
    expect(storage.getItem(SETTINGS_STORAGE_KEY)).toBeNull(); // 還沒存過設定
    a.store.set({ behavior: { voice: true } });
    a.store.flush();
    const b = reopen(storage);
    expect(b.store.get().behavior.voice).toBe(true);
  });

  it('舊設定 voice:false（或沒有 behavior）→ 維持 false，但仍寫入旗標', () => {
    const a = open({ behavior: { voice: false } });
    expect(a.store.get().behavior.voice).toBe(false);
    expect(a.storage.getItem(FLAG)).toBe('1');
    const b = open({ theme: 'dark' });
    expect(b.store.get().behavior.voice).toBe(false);
    expect(b.storage.getItem(FLAG)).toBe('1');
  });

  it('旗標已存在時，即使儲存的 voice 是 true 也不動', () => {
    const storage = createMemoryStorage();
    storage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify({ behavior: { voice: true } }));
    storage.setItem(FLAG, '1');
    const { store, issues } = reopen(storage);
    expect(store.get().behavior.voice).toBe(true);
    expect(issues.filter((m) => m.includes('behavior.voice'))).toHaveLength(0);
  });

  it('旗標鍵跟著自訂 key：`<key>.mig-voice-off`', () => {
    const storage = createMemoryStorage();
    storage.setItem('my.key', JSON.stringify({ behavior: { voice: true } }));
    const { store } = reopen(storage, { key: 'my.key' });
    expect(store.get().behavior.voice).toBe(false);
    expect(storage.getItem('my.key.mig-voice-off')).toBe('1');
    expect(storage.getItem(FLAG)).toBeNull();
  });

  it('importJSON 匯入 voice:true 不受一次性遷移影響（使用者主動匯入就是要開）', () => {
    const storage = createMemoryStorage();
    const { store } = reopen(storage);
    expect(store.importJSON(JSON.stringify({ behavior: { voice: true } }))).toEqual({ ok: true });
    expect(store.get().behavior.voice).toBe(true);
  });

  it('儲存空間寫入旗標失敗（例如被封鎖）→ 不崩潰', () => {
    const storage = createMemoryStorage();
    storage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify({ behavior: { voice: true } }));
    storage.setItem = () => {
      throw new Error('QuotaExceededError');
    };
    expect(() => reopen(storage)).not.toThrow();
  });
});

describe('progressBar.direction', () => {
  it('三個合法值（fill / drain-ltr / drain-rtl）原樣通過', () => {
    for (const d of ['fill', 'drain-ltr', 'drain-rtl']) {
      expect(open({ progressBar: { direction: d } }).store.get().progressBar.direction, d).toBe(d);
    }
  });

  it('非法值 / 錯型別 → 退回預設 fill', () => {
    for (const bad of ['sideways', '', 'FILL', 5, null, true, {}]) {
      expect(open({ progressBar: { direction: bad } }).store.get().progressBar.direction, String(bad)).toBe('fill');
    }
  });

  it('沒存過 → 預設 fill；set 非法值被拒絕、合法值被接受', () => {
    expect(open({}).store.get().progressBar.direction).toBe('fill');
    const store = createSettingsStore({ storage: createMemoryStorage(), win: null, doc: null, onIssue: () => undefined });
    store.set({ progressBar: { direction: 'drain-rtl' } });
    expect(store.get().progressBar.direction).toBe('drain-rtl');
    store.set({ progressBar: { direction: 'nope' as never } });
    expect(store.get().progressBar.direction).toBe('fill');
  });

  it('importJSON：合法值套用；非法值整份匯入被拒（不改現有設定）', () => {
    const store = createSettingsStore({ storage: createMemoryStorage(), win: null, doc: null, onIssue: () => undefined });
    expect(store.importJSON(JSON.stringify({ progressBar: { direction: 'drain-ltr' } }))).toEqual({ ok: true });
    expect(store.get().progressBar.direction).toBe('drain-ltr');
    const r = store.importJSON(JSON.stringify({ progressBar: { direction: 'bad' } }));
    expect(r.ok).toBe(false);
    expect(store.get().progressBar.direction).toBe('drain-ltr');
  });
});

describe('power 新欄位消毒（sleepShowSeconds / transitionCurve / curveX1…Y2）', () => {
  it('預設值', () => {
    const p = open({}).store.get().power;
    expect(p.sleepShowSeconds).toBe(false);
    expect(p.transitionCurve).toBe('soft');
    expect([p.curveX1, p.curveY1, p.curveX2, p.curveY2]).toEqual([0.4, 0, 0.2, 1]);
  });

  it('transitionCurve 六個合法值通過；不合法 → soft', () => {
    for (const c of ['soft', 'ease', 'out', 'spring', 'linear', 'custom']) {
      expect(open({ power: { transitionCurve: c } }).store.get().power.transitionCurve, c).toBe(c);
    }
    expect(open({ power: { transitionCurve: 'bounce' } }).store.get().power.transitionCurve).toBe('soft');
  });

  it('控制點：x 夾 0–1、y 夾 −1–2', () => {
    const p = open({ power: { curveX1: 5, curveY1: -9, curveX2: -3, curveY2: 9 } }).store.get().power;
    expect([p.curveX1, p.curveY1, p.curveX2, p.curveY2]).toEqual([1, -1, 0, 2]);
    const q = open({ power: { curveX1: 0.7, curveY1: -0.5, curveX2: 0.1, curveY2: 1.8 } }).store.get().power;
    expect([q.curveX1, q.curveY1, q.curveX2, q.curveY2]).toEqual([0.7, -0.5, 0.1, 1.8]);
  });

  it('sleepShowSeconds 型別錯 → 預設 false；true 保留', () => {
    expect(open({ power: { sleepShowSeconds: 'yes' } }).store.get().power.sleepShowSeconds).toBe(false);
    expect(open({ power: { sleepShowSeconds: true } }).store.get().power.sleepShowSeconds).toBe(true);
  });
});
