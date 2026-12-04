/**
 * 「員工」「打卡紀錄」分頁共用的純邏輯（無 DOM、無副作用，可直接用 vitest 測）。
 * UI 檔案（employees.ts / employees-enroll.ts / records.ts）只負責畫面與事件，判斷都放這裡。
 */
import type { DbDump, Employee, EnrollFailReason, RecognitionTelemetry } from '../../../contracts';

/* ───────────────────────── 常數 ───────────────────────── */

/** 員工人數上限（本機建檔，留點餘裕） */
export const MAX_EMPLOYEES = 30;
/** 每位員工最多保留幾筆人臉向量 */
export const MAX_EMBEDDINGS = 8;
/** 新建檔 / 重新建檔需要的照片張數 */
export const ENROLL_SHOTS = 3;
/** 相鄰兩次拍攝的最小間隔（ms） */
export const MIN_SHOT_GAP_MS = 600;
/** 自動拍攝：條件需「連續」成立多久（ms） */
export const AUTO_HOLD_MS = 600;
/** 自動拍攝：保持期間允許的瞬間漏幀（ms），避免偵測抖動一次就從頭計時 */
export const AUTO_GRACE_MS = 300;
/** 自動拍攝：每次拍完後的冷卻（ms），讓受測者有時間換姿勢 */
export const AUTO_COOLDOWN_MS = 1600;
export const NAME_MAX = 20;
export const ALIAS_MAX = 8;
export const EMBEDDING_MODEL = 'human-faceres';

/** 三張照片各自的拍攝指示（第 1 張正面、第 2 張稍微抬頭/低頭、第 3 張換表情或稍微轉頭） */
export const SHOT_PLAN: Array<{ title: string; tip: string }> = [
  { title: '正面', tip: '正面看著鏡頭，表情自然' },
  { title: '抬頭／低頭', tip: '稍微抬頭或低頭一點點' },
  { title: '換表情／轉頭', tip: '換個自然表情，或稍微轉一點頭' }
];

/* ───────────────────────── 文字 ───────────────────────── */

/** 以「字」（Unicode code point）計算長度，emoji / 罕見字不會被算成兩個 */
export function charLen(s: string): number {
  return Array.from(s).length;
}

/** 估算畫面顯示寬度，單位＝「一個中文字寬」。英文字母較窄。 */
export function visualWidth(s: string): number {
  let w = 0;
  for (const ch of Array.from(s)) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp <= 0x7f) {
      if (/\s/.test(ch)) w += 0.3;
      else if (/[A-Z0-9@#%&WM]/.test(ch)) w += 0.66;
      else if (/[ilIjt.,'!|:;]/.test(ch)) w += 0.3;
      else w += 0.56;
    } else {
      w += 1;
    }
  }
  return w;
}

/** 預設版面以 3 個中文字排版；超過會被 kiosk 自動等比縮小。回傳估計縮放比（0..1） */
export function shrinkInfo(display: string): { width: number; scale: number; shrinks: boolean } {
  const width = visualWidth(display);
  const scale = width <= 3.05 ? 1 : 3 / width;
  return { width, scale, shrinks: scale < 0.995 };
}

export interface NameCheck {
  ok: boolean;
  name: string;
  alias: string;
  /** 欄位錯誤（顯示在對應欄位下方） */
  errors: { name?: string; alias?: string };
}

export function checkEmployeeFields(raw: { name: string; alias?: string }): NameCheck {
  const name = raw.name.trim();
  const alias = (raw.alias ?? '').trim();
  const errors: NameCheck['errors'] = {};
  if (!name) errors.name = '請輸入原名';
  else if (charLen(name) > NAME_MAX) errors.name = `原名最多 ${NAME_MAX} 字（目前 ${charLen(name)} 字）`;
  if (charLen(alias) > ALIAS_MAX) errors.alias = `代稱最多 ${ALIAS_MAX} 字（目前 ${charLen(alias)} 字）`;
  return { ok: Object.keys(errors).length === 0, name, alias, errors };
}

/** 找出與目前輸入重名/重代稱的員工（僅提示，不阻擋） */
export function findDuplicates(
  list: Pick<Employee, 'id' | 'name' | 'alias'>[],
  name: string,
  alias: string,
  selfId?: string
): { sameName?: string; sameAlias?: string } {
  const n = name.trim().toLowerCase();
  const a = alias.trim().toLowerCase();
  const out: { sameName?: string; sameAlias?: string } = {};
  for (const e of list) {
    if (e.id === selfId) continue;
    if (n && e.name.trim().toLowerCase() === n) out.sameName = e.name;
    if (a && (e.alias ?? '').trim().toLowerCase() === a) out.sameAlias = e.alias ?? '';
  }
  return out;
}

/* ───────────────────────── 建檔即時引導 ───────────────────────── */

export const FAIL_HINTS: Record<EnrollFailReason, string> = {
  'no-face': '沒有看到臉，請正對鏡頭',
  'multi-face': '畫面中有多張臉，請只留一個人',
  'not-frontal': '請把臉轉正，面向鏡頭',
  'too-small': '臉太小了，請靠近一點',
  'eyes-closed': '請睜開眼睛',
  'low-quality': '畫面品質不佳，請改善光線後再拍',
  'not-running': '相機尚未啟動'
};

export interface Guidance {
  text: string;
  /** ok = 可以拍；warn = 需要調整；idle = 等待中 */
  tone: 'ok' | 'warn' | 'idle';
  /** 目前畫面是否符合「可拍攝」（供自動拍攝判斷） */
  ready: boolean;
}

/**
 * 依辨識遙測產生單一句引導文字。
 * 「可拍」＝單一人臉、夠大、睜眼、臉轉正。不要求視線看鏡頭（建檔第 2、3 張本來就要稍微變化姿勢）。
 */
export function enrollGuidance(t: RecognitionTelemetry | null | undefined, opts: { minFaceSizePct: number; nowMs: number; staleMs?: number }): Guidance {
  const stale = opts.staleMs ?? 2500;
  if (!t || opts.nowMs - t.ts > stale) return { text: '等待相機畫面…', tone: 'idle', ready: false };
  if (t.faceCount === 0 || t.gateState === 'no-face') return { text: '請正對鏡頭', tone: 'warn', ready: false };
  if (t.faceCount > 1) return { text: '畫面中請只留一個人', tone: 'warn', ready: false };
  if (t.faceSizePct < opts.minFaceSizePct || t.gateState === 'far') return { text: '請靠近一點', tone: 'warn', ready: false };
  if (!t.eyesOpen || t.gateState === 'eyes-closed') return { text: '請睜開眼睛', tone: 'warn', ready: false };
  if (!t.frontal || t.gateState === 'not-frontal') {
    return { text: Math.abs(t.pitchDeg) > Math.abs(t.yawDeg) ? '請把頭擺正，不要太仰或太低' : '請把臉轉正，面向鏡頭', tone: 'warn', ready: false };
  }
  return { text: '很好，請保持不動', tone: 'ok', ready: true };
}

/* ───────────────────────── 員工 JSON 匯出 / 匯入 ───────────────────────── */

/** 員工匯出檔：沿用 DbDump 外殼（version/exportedAt/deviceId），但 punches 永遠為空，避免與打卡紀錄混在一起 */
export function buildEmployeesExport(dump: DbDump, includeThumbs: boolean): DbDump {
  const employees = dump.employees.map((e) => {
    if (includeThumbs) return e;
    const { thumb: _thumb, ...rest } = e;
    return rest as Employee;
  });
  return { version: 1, exportedAt: dump.exportedAt, deviceId: dump.deviceId, employees, punches: [] };
}

export interface ParsedEmployees {
  employees: Employee[];
  /** 被略過（格式不合）的筆數 */
  invalid: number;
  /** 檔案內重複 id（後者覆蓋前者）的筆數 */
  duplicateIds: number;
  withThumb: number;
  /** 沒有任何人臉向量的員工數（匯入後不會被辨識） */
  noFace: number;
  /** 向量維度集合（正常只會有一種） */
  dims: number[];
}

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
/** 縮圖 dataURL 的容量上限（96px jpeg 約 3～6KB；超大視為異常，丟棄縮圖） */
const MAX_THUMB_CHARS = 120_000;

/** 解析並驗證員工 JSON（容許整份 DbDump、或直接一個員工陣列）。不合格的員工會被略過並計數。 */
export function parseEmployeesJson(text: string, now: number = Date.now()): { ok: true; value: ParsedEmployees } | { ok: false; error: string } {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return { ok: false, error: '這不是有效的 JSON 檔案' };
  }
  const list = Array.isArray(data) ? data : isObj(data) && Array.isArray(data.employees) ? data.employees : null;
  if (!list) return { ok: false, error: '找不到員工資料（檔案內需有 employees 陣列），這可能不是 FaceClock 匯出的員工檔' };

  const byId = new Map<string, Employee>();
  let invalid = 0;
  let duplicateIds = 0;
  for (const raw of list) {
    if (!isObj(raw)) {
      invalid++;
      continue;
    }
    const id = typeof raw.id === 'string' ? raw.id.trim() : '';
    const name = typeof raw.name === 'string' ? raw.name.trim() : '';
    if (!id || !name) {
      invalid++;
      continue;
    }
    let embeddings: number[][] = [];
    if (raw.embeddings !== undefined) {
      if (!Array.isArray(raw.embeddings) || !raw.embeddings.every((v) => Array.isArray(v) && v.length > 0 && v.every(isNum))) {
        invalid++;
        continue;
      }
      embeddings = raw.embeddings as number[][];
    }
    const createdAt = isNum(raw.createdAt) ? raw.createdAt : now;
    const e: Employee = {
      id,
      name,
      active: typeof raw.active === 'boolean' ? raw.active : true,
      embeddings,
      embeddingModel: typeof raw.embeddingModel === 'string' && raw.embeddingModel ? raw.embeddingModel : EMBEDDING_MODEL,
      createdAt,
      updatedAt: isNum(raw.updatedAt) ? raw.updatedAt : createdAt
    };
    if (typeof raw.alias === 'string' && raw.alias.trim()) e.alias = raw.alias.trim();
    if (typeof raw.thumb === 'string' && raw.thumb.startsWith('data:image/') && raw.thumb.length <= MAX_THUMB_CHARS) e.thumb = raw.thumb;
    if (byId.has(id)) duplicateIds++;
    byId.set(id, e);
  }
  const employees = [...byId.values()];
  if (employees.length === 0) {
    return { ok: false, error: invalid > 0 ? `檔案內的 ${invalid} 筆員工資料格式都不正確，無法匯入` : '檔案內沒有員工資料' };
  }
  const dims = new Set<number>();
  for (const e of employees) for (const v of e.embeddings) dims.add(v.length);
  return {
    ok: true,
    value: {
      employees,
      invalid,
      duplicateIds,
      withThumb: employees.filter((e) => e.thumb).length,
      noFace: employees.filter((e) => e.embeddings.length === 0).length,
      dims: [...dims].sort((a, b) => a - b)
    }
  };
}

export interface ImportPlan {
  mode: 'merge' | 'replace';
  /** 本機沒有 → 新增 */
  add: number;
  /** 本機已有且檔案較新 → 更新（db.importAll 只會覆蓋 updatedAt 較新的） */
  update: number;
  /** 本機已有且本機一樣新或更新 → 略過 */
  skip: number;
  /** replace 模式：本機有、檔案沒有 → 會被刪除 */
  remove: number;
  /** 套用後的員工總數（用來檢查上限） */
  total: number;
}

/** 預先計算匯入會造成的影響（規則需與 Repository.importAll 的 merge 一致：只覆蓋 updatedAt 較新者） */
export function planImport(local: Pick<Employee, 'id' | 'updatedAt'>[], incoming: Pick<Employee, 'id' | 'updatedAt'>[], mode: 'merge' | 'replace'): ImportPlan {
  const localMap = new Map(local.map((e) => [e.id, e]));
  let add = 0;
  let update = 0;
  let skip = 0;
  for (const e of incoming) {
    const cur = localMap.get(e.id);
    if (!cur) add++;
    else if (mode === 'replace' || e.updatedAt > cur.updatedAt) update++;
    else skip++;
  }
  const incomingIds = new Set(incoming.map((e) => e.id));
  const remove = mode === 'replace' ? local.filter((e) => !incomingIds.has(e.id)).length : 0;
  const total = mode === 'replace' ? incoming.length : local.length + add;
  return { mode, add, update, skip, remove, total };
}

/* ───────────────────────── 打卡紀錄篩選 ───────────────────────── */

export type DateRange = 'today' | '7d' | 'all';

/** 「今天」以換日小時（behavior.dayStartHour）起算：凌晨 4 點前仍算前一天，與打卡上/下班判斷一致 */
export function businessDayStart(now: number, dayStartHour: number): number {
  const d = new Date(now);
  d.setHours(dayStartHour, 0, 0, 0);
  if (d.getTime() > now) d.setDate(d.getDate() - 1);
  return d.getTime();
}

export function rangeFrom(range: DateRange, now: number, dayStartHour: number): number | undefined {
  if (range === 'all') return undefined;
  const start = businessDayStart(now, dayStartHour);
  if (range === 'today') return start;
  const d = new Date(start);
  d.setDate(d.getDate() - 6);
  return d.getTime();
}

const pad = (n: number) => (n < 10 ? `0${n}` : String(n));

/** 清單用的精簡時間：同年顯示 `MM/DD HH:mm:ss`，跨年才帶年份 */
export function fmtShortDateTime(ts: number, now: number = Date.now()): string {
  const d = new Date(ts);
  const md = `${pad(d.getMonth() + 1)}/${pad(d.getDate())}`;
  const hms = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  return d.getFullYear() === new Date(now).getFullYear() ? `${md} ${hms}` : `${d.getFullYear()}/${md} ${hms}`;
}

export function fmtScore(score: number): string {
  if (!Number.isFinite(score)) return '—';
  return `${(score * 100).toFixed(1)}%`;
}
