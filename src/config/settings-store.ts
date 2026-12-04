/**
 * 設定存取（localStorage）。
 *
 * 重點行為：
 *  - 讀出後與 DEFAULT_SETTINGS「深度合併」並「消毒」（數值夾範圍、列舉不合法 → 回預設、HH:mm 驗證）；
 *    不認得的欄位原樣保留（向前相容，不丟資料）。
 *  - JSON 損毀不得崩潰：退回預設值，並把原始字串備份到 `<key>.corrupt`，原因記在 `loadIssues`。
 *  - set(patch) 深度合併（陣列整個取代），訂閱者以 microtask 合併通知；寫入 200ms debounce，
 *    `pagehide` / `visibilitychange(hidden)` 時立即 flush。
 *  - importJSON 驗證失敗回 { ok:false, error } 且完全不改動現有設定。
 *  - exportJSON 預設遮蔽 admin.pin；exportJSONFull 才含機密。
 *
 * get() 回傳的物件視為「唯讀快照」：每次 set/replace 都會產生新物件，請勿直接修改它。
 */
import type { DeepPartial, SettingsStore, Settings, Unsub } from '../contracts';
import { DEFAULT_SETTINGS, cloneDefaults } from './defaults';

export const SETTINGS_STORAGE_KEY = 'faceclock.settings.v1';

/* ═════════════════════════ 小工具 ═════════════════════════ */

type PlainObject = Record<string, unknown>;

function isPlainObject(v: unknown): v is PlainObject {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/** 防原型污染：這些鍵一律丟棄 */
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function deepClone<T>(v: T): T {
  if (Array.isArray(v)) return v.map((x) => deepClone(x)) as unknown as T;
  if (isPlainObject(v)) {
    const out: PlainObject = {};
    for (const k of Object.keys(v)) {
      if (FORBIDDEN_KEYS.has(k)) continue;
      out[k] = deepClone(v[k]);
    }
    return out as T;
  }
  return v;
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/* ═════════════════════════ 消毒規則 ═════════════════════════ */

type Verdict = { ok: true; value: unknown; clamped?: boolean } | { ok: false; reason: string };
type Rule = (v: unknown) => Verdict;

const ok = (value: unknown, clamped?: boolean): Verdict => ({ ok: true, value, clamped });
const bad = (reason: string): Verdict => ({ ok: false, reason });

/** 數值夾在 [min,max]；接受可解析的數字字串；NaN/Infinity/其他型別 → 不合法 */
function num(min: number, max: number, opts: { int?: boolean } = {}): Rule {
  return (v) => {
    let n: number;
    if (typeof v === 'number') n = v;
    else if (typeof v === 'string' && v.trim() !== '') n = Number(v);
    else return bad('需為數字');
    if (!Number.isFinite(n)) return bad('需為有限數字');
    if (opts.int) n = Math.round(n);
    const c = Math.min(max, Math.max(min, n));
    return ok(c, c !== n);
  };
}

function enumOf<T extends string>(values: readonly T[]): Rule {
  const set = new Set<string>(values);
  return (v) => (typeof v === 'string' && set.has(v) ? ok(v) : bad(`需為 ${values.join(' / ')} 其中之一`));
}

const boolRule: Rule = (v) => (typeof v === 'boolean' ? ok(v) : bad('需為 true / false'));

function strRule(opts: { max?: number; allowEmpty?: boolean; trim?: boolean } = {}): Rule {
  const max = opts.max ?? 500;
  return (v) => {
    if (typeof v !== 'string') return bad('需為文字');
    const s = opts.trim === false ? v : v.trim();
    if (!opts.allowEmpty && s === '') return bad('不可為空白');
    if (s.length > max) return ok(s.slice(0, max), true);
    return ok(s);
  };
}

const HHMM = /^([01]?\d|2[0-3]):([0-5]\d)$/;
const hhmmRule: Rule = (v) => {
  if (typeof v !== 'string') return bad('需為 HH:mm');
  const m = HHMM.exec(v.trim());
  if (!m) return bad('時間需為 HH:mm（00:00–23:59）');
  return ok(`${m[1].padStart(2, '0')}:${m[2]}`);
};

const langRule: Rule = (v) => {
  if (typeof v !== 'string') return bad('需為語言代碼');
  const s = v.trim().replace(/_/g, '-');
  return /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(s) ? ok(s) : bad('語言代碼格式不正確（例：zh-TW）');
};

const MODULE_STATES = ['standby', 'sensing', 'success', 'error', 'uninstalled'] as const;
const VARIANTS = ['in', 'out', 'cooldown', 'unknown'] as const;
const LAYOUT_TYPES = ['time', 'date', 'icon', 'text', 'badge', 'confirmTime'] as const;

/** 以完整路徑為鍵的規則（路徑相對 Settings 根） */
const RULES: Record<string, Rule> = {
  version: () => ok(1),
  theme: enumOf(['light', 'dark']),

  'timeConfig.hour12': boolRule,
  'timeConfig.hourPad': boolRule,
  'timeConfig.secondsScale': num(0.2, 1),
  'dateConfig.separator': enumOf(['/', '-', '.']),
  'dateConfig.weekdayStyle': enumOf(['zhou_zh', 'xingqi_zh', 'none']),
  'dateConfig.showYear': boolRule,
  'iconConfig.errorBadgeScale': num(1, 4),
  'nameConfig.font': enumOf(['sans', 'serif', 'rounded']),
  'nameConfig.autoFit': boolRule,
  'confirmBg.style': enumOf(['edge-aura', 'solid', 'none']),
  'confirmBg.intensity': num(0, 100),
  'progressBar.position': enumOf(['bottom', 'top']),
  'progressBar.thickness': num(1, 40),
  'progressBar.opacity': num(0, 100),
  'progressBar.glow': num(0, 60),
  'progressBar.glowSoftness': num(0, 100),
  'progressBar.glowOpacity': num(0, 100),
  'progressBar.duration': num(3, 15),
  'progressBar.direction': enumOf(['fill', 'drain-ltr', 'drain-rtl']),

  'behavior.aliasMode': enumOf(['alias', 'name']),
  'behavior.cooldownSec': num(5, 300),
  'behavior.dayStartHour': num(0, 12, { int: true }),
  'behavior.voice': boolRule,
  'behavior.voiceLang': langRule,
  'behavior.voiceTemplate': strRule({ max: 200, trim: false }),
  'behavior.badgeText.in': strRule({ max: 12 }),
  'behavior.badgeText.out': strRule({ max: 12 }),
  'behavior.badgeText.cooldown': strRule({ max: 12 }),
  'behavior.badgeText.unknown': strRule({ max: 12 }),

  'recognition.detectFps': num(1, 30),
  'recognition.idleDetectFps': num(0.5, 30),
  'recognition.maxLoadPct': num(10, 100, { int: true }),
  'recognition.boostOnFace': boolRule,
  'recognition.matchThreshold': num(0.1, 0.99),
  'recognition.matchMargin': num(0, 0.5),
  'recognition.minFaceSizePct': num(5, 90),
  'recognition.maxYawDeg': num(3, 60),
  'recognition.maxPitchDeg': num(3, 60),
  'recognition.maxRollDeg': num(3, 60),
  'recognition.earMin': num(0.02, 0.5),
  'recognition.eyeAsymmetryMax': num(0.02, 0.3),
  'recognition.gateEyeAsymmetryMax': num(0.02, 0.3),
  'recognition.gazeMaxOffset': num(0.05, 1.5),
  'recognition.gazeHoldMs': num(100, 1000),
  'recognition.graceMs': num(0, 500),
  'recognition.rearmAbsentMs': num(300, 10000),
  'recognition.unknownCooldownMs': num(1000, 60000),
  'recognition.backend': enumOf(['auto', 'webgl', 'wasm', 'cpu', 'webgpu']),
  'recognition.cameraSource': enumOf(['camera', 'mock']),
  'recognition.camera.width': num(160, 3840, { int: true }),
  'recognition.camera.height': num(120, 2160, { int: true }),
  'recognition.camera.mirror': boolRule,

  'power.dimEnabled': boolRule,
  'power.idleDimMin': num(1, 240),
  'power.dimBrightnessPct': num(5, 100),
  'power.sleepScheduleEnabled': boolRule,
  'power.sleepStart': hhmmRule,
  'power.sleepEnd': hhmmRule,
  'power.sleepShowClock': boolRule,
  'power.sleepClockScale': num(0.5, 6),
  'power.sleepShowSeconds': boolRule,
  'power.transition': enumOf(['zoom', 'pulse', 'iris', 'blur', 'none']),
  'power.transitionMs': num(300, 1500, { int: true }),
  'power.transitionCurve': enumOf(['soft', 'ease', 'out', 'spring', 'linear', 'custom']),
  'power.curveX1': num(0, 1),
  'power.curveY1': num(-1, 2),
  'power.curveX2': num(0, 1),
  'power.curveY2': num(-1, 2),
  'power.pixelShiftEnabled': boolRule,
  'power.pixelShiftIntervalMin': num(1, 60),
  'power.pixelShiftPx': num(0, 10),
  'power.wakeLock': boolRule,

  'admin.pin': strRule({ max: 32, allowEmpty: true }),
  'admin.longPressMs': num(500, 10000)
};

/** idle.* / confirm.*（含直向 idleP.* / confirmP.*）版面元件的規則（以欄位名為鍵） */
const LAYOUT_FIELD_RULES: Record<string, Rule> = {
  id: strRule({ max: 60 }),
  label: strRule({ max: 60, allowEmpty: true }),
  type: enumOf(LAYOUT_TYPES),
  visible: boolRule,
  x: num(0, 100),
  y: num(0, 100),
  scale: num(0.1, 10),
  text: strRule({ max: 120, allowEmpty: true, trim: false }),
  variant: enumOf(VARIANTS),
  state: enumOf(MODULE_STATES)
};
const LAYOUT_PATH = /^(?:idle|confirm)P?\.[^.]+\.([^.]+)$/;

function ruleFor(path: string, def: unknown): Rule | null {
  const exact = RULES[path];
  if (exact) return exact;
  const m = LAYOUT_PATH.exec(path);
  if (m && LAYOUT_FIELD_RULES[m[1]]) return LAYOUT_FIELD_RULES[m[1]];
  // 沒有明確規則時，至少保證型別與預設一致
  if (typeof def === 'number') return num(-Infinity, Infinity);
  if (typeof def === 'boolean') return boolRule;
  if (typeof def === 'string') return strRule({ allowEmpty: true, trim: false });
  return null;
}

/* ═════════════════════════ 消毒（walk） ═════════════════════════ */

interface WalkCtx {
  /** 型別錯誤 / 列舉不合法等（import 時視為驗證失敗） */
  errors: string[];
  /** 僅供記錄：數值被夾住、文字被截斷 */
  notes: string[];
}

function walk(def: unknown, raw: unknown, path: string, ctx: WalkCtx): unknown {
  if (isPlainObject(def)) {
    let src: PlainObject = {};
    if (raw !== undefined) {
      if (isPlainObject(raw)) src = raw;
      else ctx.errors.push(`${path || '(root)'}：需為物件`);
    }
    const out: PlainObject = {};
    for (const k of Object.keys(def)) {
      out[k] = walk(def[k], src[k], path ? `${path}.${k}` : k, ctx);
    }
    // 未知欄位：保留（若恰好有規則，例如 LayoutItem 的可選欄位，則驗證；不合法就丟棄）
    for (const k of Object.keys(src)) {
      if (k in def || FORBIDDEN_KEYS.has(k)) continue;
      const p = path ? `${path}.${k}` : k;
      const rule = ruleFor(p, undefined);
      if (rule) {
        const v = rule(src[k]);
        if (v.ok) out[k] = v.value;
        else ctx.errors.push(`${p}：${v.reason}`);
      } else {
        out[k] = deepClone(src[k]);
      }
    }
    return out;
  }

  // 葉節點
  if (raw === undefined) return deepClone(def);
  const rule = ruleFor(path, def);
  if (!rule) {
    // 無規則且非原始型別（例如陣列）：型別相同才採用
    if (Array.isArray(def) === Array.isArray(raw) && typeof def === typeof raw) return deepClone(raw);
    ctx.errors.push(`${path}：型別不符`);
    return deepClone(def);
  }
  const v = rule(raw);
  if (v.ok) {
    if (v.clamped) ctx.notes.push(`${path}：超出允許範圍，已調整為 ${String(v.value)}`);
    return v.value;
  }
  ctx.errors.push(`${path}：${v.reason}`);
  return deepClone(def);
}

/** 把任意輸入消毒為完整且合法的 Settings */
export function sanitizeSettings(raw: unknown): { value: Settings; errors: string[]; notes: string[] } {
  const ctx: WalkCtx = { errors: [], notes: [] };
  const value = walk(DEFAULT_SETTINGS, raw === undefined ? {} : raw, '', ctx) as Settings;
  return { value, errors: ctx.errors, notes: ctx.notes };
}

/* ═════════════════════════ 舊設定遷移 ═════════════════════════ */

/**
 * 把「仍等於舊版預設值」的欄位換成新預設（使用者自訂過的值一律不動）。直接修改傳入的物件，回傳遷移說明。
 *  - idle.faceIcon / idle.fpIcon：座標仍是曾短暫採用的右上角預設（y=10.4）→ 現行預設（右下角 y=89.6）
 *  - power.transition 為已移除的 rise / flip / curtain → zoom
 *  - recognition.eyeMinContrast === 6 → 3（實機眼區對比中位數僅 4.5–6.6）
 *  - recognition.maxPitchDeg === 18 → 24（手機偏低/偏高放置時正臉 pitch 常達 -12～-14）
 *  缺少的新欄位（timeConfig.hourPad、power.sleepClockScale / transition / transitionMs…）
 *  不在這裡處理：sanitizeSettings 的深度合併會自動補上預設值。
 */
export function migrateLegacySettings(raw: PlainObject): string[] {
  const done: string[] = [];
  const near = (a: unknown, b: number): boolean => typeof a === 'number' && Math.abs(a - b) < 0.05;
  const sub = (o: unknown, k: string): PlainObject | null => (isPlainObject(o) && isPlainObject(o[k]) ? (o[k] as PlainObject) : null);

  // 圖示舊預設在右上角（y=10.4），現在預設在右下角 → 仍在舊預設位置的換成新預設
  const icons: Array<[string, number, number]> = [
    ['faceIcon', 93.1, 10.4],
    ['fpIcon', 82.8, 10.4]
  ];
  for (const [id, ox, oy] of icons) {
    const it = sub(sub(raw, 'idle'), id);
    if (!it) continue;
    const def = DEFAULT_SETTINGS.idle[id as 'faceIcon' | 'fpIcon'];
    if (near(it.x, ox) && near(it.y, oy)) {
      it.x = def.x;
      it.y = def.y;
      done.push(`idle.${id} 座標 (${ox}, ${oy}) → (${def.x}, ${def.y})`);
    }
  }
  const rec = sub(raw, 'recognition');
  if (rec) {
    if (rec.eyeMinContrast === 6) {
      rec.eyeMinContrast = DEFAULT_SETTINGS.recognition.eyeMinContrast ?? 3;
      done.push(`recognition.eyeMinContrast 6 → ${rec.eyeMinContrast}`);
    }
    if (rec.maxPitchDeg === 18) {
      rec.maxPitchDeg = DEFAULT_SETTINGS.recognition.maxPitchDeg;
      done.push(`recognition.maxPitchDeg 18 → ${rec.maxPitchDeg}`);
    }
  }
  // 進後台長按時間：舊預設 3000 → 2000（自訂過的值不動）
  const adm = sub(raw, 'admin');
  if (adm && adm.longPressMs === 3000) {
    adm.longPressMs = 2000;
    done.push('admin.longPressMs 3000 → 2000');
  }
  // 已移除的待機轉場（上浮下沉 / 3D 翻轉 / 簾幕）→ 縮放
  const pw = sub(raw, 'power');
  if (pw && typeof pw.transition === 'string' && ['rise', 'flip', 'curtain'].includes(pw.transition)) {
    done.push(`power.transition ${pw.transition}（已移除）→ zoom`);
    pw.transition = 'zoom';
  }
  return done;
}

/* ═════════════════════════ 合併 ═════════════════════════ */

/** 深度合併 patch 到 base（回傳新物件）。陣列整個取代；patch 中的 undefined 略過。 */
export function mergeSettings(base: unknown, patch: unknown): unknown {
  if (!isPlainObject(patch)) return deepClone(patch);
  const b: PlainObject = isPlainObject(base) ? base : {};
  const out: PlainObject = {};
  for (const k of Object.keys(b)) {
    if (FORBIDDEN_KEYS.has(k)) continue;
    out[k] = deepClone(b[k]);
  }
  for (const k of Object.keys(patch)) {
    if (FORBIDDEN_KEYS.has(k)) continue;
    const pv = patch[k];
    if (pv === undefined) continue;
    out[k] = isPlainObject(pv) && isPlainObject(b[k]) ? mergeSettings(b[k], pv) : deepClone(pv);
  }
  return out;
}

/* ═════════════════════════ Store ═════════════════════════ */

interface EventTargetLike {
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}
interface DocumentLike extends EventTargetLike {
  visibilityState?: string;
}

export interface SettingsStoreOptions {
  storage?: Storage;
  key?: string;
  /** 寫入 debounce（毫秒），預設 200 */
  debounceMs?: number;
  /** 測試注入：預設取 globalThis.window / document */
  win?: EventTargetLike | null;
  doc?: DocumentLike | null;
  /** 記錄用（預設 console.warn）。logger 尚未建立時可事後讀 loadIssues。 */
  onIssue?: (msg: string) => void;
}

export interface SettingsStoreExt extends SettingsStore {
  /** 立即把未寫入的變更寫進 storage */
  flush(): void;
  /** 取消 timer 與全域事件監聽（測試 / HMR 用） */
  dispose(): void;
  /** 含 admin.pin 的完整匯出（僅供本機備份用，勿外流） */
  exportJSONFull(): string;
  /** 載入時發現的問題（損毀、被調整的欄位…），供 main 在 logger 就緒後記錄 */
  readonly loadIssues: readonly string[];
}

function resolveStorage(): Storage {
  try {
    const ls = (globalThis as { localStorage?: Storage }).localStorage;
    if (ls) {
      // 某些環境（隱私模式 / 被封鎖）存取時才會丟例外
      const probe = '__faceclock_probe__';
      ls.setItem(probe, '1');
      ls.removeItem(probe);
      return ls;
    }
  } catch {
    /* 落到記憶體後備 */
  }
  return createMemoryStorage();
}

/** 記憶體版 Storage（localStorage 不可用時的後備；測試也可直接使用） */
export function createMemoryStorage(): Storage {
  const m = new Map<string, string>();
  return {
    get length() {
      return m.size;
    },
    clear: () => m.clear(),
    getItem: (k: string) => (m.has(k) ? (m.get(k) as string) : null),
    key: (i: number) => Array.from(m.keys())[i] ?? null,
    removeItem: (k: string) => void m.delete(k),
    setItem: (k: string, v: string) => void m.set(k, String(v))
  } as Storage;
}

export function createSettingsStore(opts: SettingsStoreOptions = {}): SettingsStoreExt {
  const storage = opts.storage ?? resolveStorage();
  const key = opts.key ?? SETTINGS_STORAGE_KEY;
  const debounceMs = opts.debounceMs ?? 200;
  const issues: string[] = [];
  const note = (msg: string) => {
    issues.push(msg);
    try {
      (opts.onIssue ?? ((m: string) => console.warn('[settings]', m)))(msg);
    } catch {
      /* 記錄失敗不影響主流程 */
    }
  };

  /* —— 載入 —— */
  let migrated = false;
  function load(): Settings {
    let raw: string | null = null;
    try {
      raw = storage.getItem(key);
    } catch (e) {
      note(`讀取設定失敗，使用預設值：${errMsg(e)}`);
      return cloneDefaults();
    }
    // 退回預設值的路徑（全新安裝 / 設定損毀）：預設語音本來就是關，標記為已遷移，之後使用者自己打開的語音不會被改回
    const markVoiceMigrated = () => {
      try {
        storage.setItem(`${key}.mig-voice-off`, '1');
        // 全新安裝 / 設定損毀：預設 maxLoadPct 已是 60，標記為已遷移，之後使用者自己調回 100 不會被改掉
        storage.setItem(`${key}.mig-load-60`, '1');
      } catch {
        /* ignore */
      }
    };
    if (raw === null || raw === undefined) {
      markVoiceMigrated();
      return cloneDefaults();
    }
    const backup = () => {
      try {
        storage.setItem(`${key}.corrupt`, raw as string);
      } catch {
        /* ignore */
      }
    };
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (e) {
      note(`設定 JSON 損毀，已退回預設值（原文備份於 ${key}.corrupt）：${errMsg(e)}`);
      backup();
      markVoiceMigrated();
      return cloneDefaults();
    }
    if (!isPlainObject(parsed)) {
      note('設定內容不是 JSON 物件，已退回預設值');
      backup();
      markVoiceMigrated();
      return cloneDefaults();
    }
    for (const m of migrateLegacySettings(parsed)) {
      migrated = true;
      note(`設定遷移：${m}`);
    }
    // 一次性遷移（只做一次，之後使用者自己再打開語音就不會被改回）：語音播報預設改為關閉
    try {
      const flagKey = `${key}.mig-voice-off`;
      if (storage.getItem(flagKey) === null) {
        const beh = isPlainObject(parsed.behavior) ? (parsed.behavior as PlainObject) : null;
        if (beh && beh.voice === true) {
          beh.voice = false;
          migrated = true;
          note('設定遷移：behavior.voice true → false（預設改為不開語音播報，可到後台重新開啟）');
        }
        storage.setItem(flagKey, '1');
      }
    } catch {
      /* 儲存空間不可用就略過這項一次性遷移 */
    }
    // 一次性遷移（只做一次）：recognition.maxLoadPct 舊預設 100 → 新預設 60（降低發燙；使用者之後自己調回 100 不會被改）
    try {
      const flagKey = `${key}.mig-load-60`;
      if (storage.getItem(flagKey) === null) {
        const rec = isPlainObject(parsed.recognition) ? (parsed.recognition as PlainObject) : null;
        if (rec && rec.maxLoadPct === 100) {
          rec.maxLoadPct = DEFAULT_SETTINGS.recognition.maxLoadPct ?? 60;
          migrated = true;
          note('設定遷移：recognition.maxLoadPct 100 → 60（新預設，降低發燙；可到後台調回 100）');
        }
        storage.setItem(flagKey, '1');
      }
    } catch {
      /* 儲存空間不可用就略過這項一次性遷移 */
    }
    const res = sanitizeSettings(parsed);
    for (const m of res.errors) note(`設定欄位不合法，已改回預設：${m}`);
    for (const m of res.notes) note(`設定欄位已調整：${m}`);
    return res.value;
  }

  let current: Settings = load();
  let lastSerialized = JSON.stringify(current);

  /* —— 訂閱（microtask 合併） —— */
  const subs = new Set<(s: Settings) => void>();
  let notifyQueued = false;
  function queueNotify(): void {
    if (notifyQueued) return;
    notifyQueued = true;
    queueMicrotask(() => {
      notifyQueued = false;
      const snapshot = current;
      for (const cb of [...subs]) {
        try {
          cb(snapshot);
        } catch (e) {
          console.error('[settings] subscriber error', e);
        }
      }
    });
  }

  /* —— 寫入（debounce + flush） —— */
  let dirty = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  function flush(): void {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (!dirty) return;
    dirty = false;
    try {
      storage.setItem(key, lastSerialized);
    } catch (e) {
      dirty = true; // 下次再試
      note(`寫入設定失敗（儲存空間已滿或被封鎖？）：${errMsg(e)}`);
    }
  }

  function schedulePersist(): void {
    dirty = true;
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      flush();
    }, debounceMs);
  }

  // 載入時有遷移舊預設 → 排程寫回，之後不必每次啟動都重新遷移
  if (migrated) schedulePersist();

  function commit(next: Settings): boolean {
    const serialized = JSON.stringify(next);
    if (serialized === lastSerialized) return false;
    current = next;
    lastSerialized = serialized;
    schedulePersist();
    queueNotify();
    return true;
  }

  /* —— pagehide / visibilitychange 立即 flush —— */
  const g = globalThis as { window?: EventTargetLike; document?: DocumentLike };
  const win = opts.win === undefined ? g.window : opts.win;
  const doc = opts.doc === undefined ? g.document : opts.doc;
  const onPageHide = () => flush();
  const onVisibility = () => {
    if (!doc || doc.visibilityState === undefined || doc.visibilityState === 'hidden') flush();
  };
  if (win && typeof win.addEventListener === 'function') win.addEventListener('pagehide', onPageHide);
  if (doc && typeof doc.addEventListener === 'function') doc.addEventListener('visibilitychange', onVisibility);

  /* —— 公開 API —— */
  function exportWith(maskSecrets: boolean): string {
    const out = deepClone(current) as Settings;
    if (maskSecrets) {
      out.admin.pin = '';
    }
    return JSON.stringify(out, null, 2);
  }

  const store: SettingsStoreExt = {
    get: () => current,

    set(patch: DeepPartial<Settings>): Settings {
      const merged = mergeSettings(current, patch);
      commit(sanitizeSettings(merged).value);
      return current;
    },

    replace(next: Settings): void {
      commit(sanitizeSettings(next).value);
    },

    reset(): void {
      commit(cloneDefaults());
    },

    subscribe(cb: (s: Settings) => void): Unsub {
      subs.add(cb);
      return () => {
        subs.delete(cb);
      };
    },

    exportJSON: () => exportWith(true),
    exportJSONFull: () => exportWith(false),

    importJSON(json: string): { ok: true } | { ok: false; error: string } {
      let parsed: unknown;
      try {
        parsed = JSON.parse(json);
      } catch (e) {
        return { ok: false, error: `JSON 格式錯誤：${errMsg(e)}` };
      }
      if (!isPlainObject(parsed)) return { ok: false, error: '設定檔必須是 JSON 物件' };
      if (parsed.version !== undefined && parsed.version !== 1) {
        return { ok: false, error: `不支援的設定版本：${String(parsed.version)}（本程式只認得 version 1）` };
      }
      // 遮蔽匯出的機密欄位是空字串：匯入時視為「不變更」，避免匯入設定檔把 PIN 洗掉
      const patch = deepClone(parsed) as PlainObject;
      migrateLegacySettings(patch); // 匯入舊版匯出檔時，仍等於舊預設的欄位一併換成新預設
      if (isPlainObject(patch.admin) && patch.admin.pin === '') delete patch.admin.pin;
      const res = sanitizeSettings(mergeSettings(current, patch));
      if (res.errors.length > 0) {
        const head = res.errors.slice(0, 3).join('；');
        const more = res.errors.length > 3 ? `（另有 ${res.errors.length - 3} 項）` : '';
        return { ok: false, error: `設定檔驗證失敗：${head}${more}` };
      }
      commit(res.value);
      return { ok: true };
    },

    flush,

    dispose(): void {
      flush();
      if (win && typeof win.removeEventListener === 'function') win.removeEventListener('pagehide', onPageHide);
      if (doc && typeof doc.removeEventListener === 'function') doc.removeEventListener('visibilitychange', onVisibility);
      subs.clear();
    },

    get loadIssues(): readonly string[] {
      return issues;
    }
  };
  return store;
}
