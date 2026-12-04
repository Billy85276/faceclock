/**
 * 左右眼獨立判斷（純函式，無 DOM）。
 *
 * 規則：
 *  1. 任一眼 EAR < 門檻 → 該眼視為「瞇眼 / 閉眼」，不通過。
 *  2. 兩眼 EAR 差距 |L-R| > asymmetryMax → 視為單眼閉合（較小的那眼不合格），不通過。
 * 回傳哪一眼不合格，供 UI 把該眼標成橘紅色。
 */
export interface EyeCheckOptions {
  /** EAR 門檻（呼叫端請傳 recognition.earMin） */
  earThreshold?: number;
  /** 左右眼 EAR 最大差距（recognition.eyeAsymmetryMax，預設 0.08） */
  asymmetryMax?: number;
}

export type EyeFailReason = 'closed' | 'squint' | 'asymmetry' | 'unknown';

export interface EyeCheckResult {
  ok: boolean;
  /** 左眼 / 右眼是否合格（'bad' 會標橘紅） */
  left: 'ok' | 'bad';
  right: 'ok' | 'bad';
  reason?: EyeFailReason;
  /** 給使用者看的短提示 */
  hint?: string;
}

export const DEFAULT_EAR_THRESHOLD = 0.22;
export const DEFAULT_EYE_ASYMMETRY_MAX = 0.08;
/**
 * 日常打卡閘門的預設左右眼差距上限（recognition.gateEyeAsymmetryMax）。
 * 實機 log（約 1700 幀「正臉＋雙眼睜開」的平滑後 EAR）：|L−R| p50 0.044 / p90 0.095 / p99 0.140，
 * 以 0.08 當上限會擋掉約 17% 的睜眼幀（兩眼本來就不完全對稱，臉略偏時透視也會讓一眼變小），
 * 以 0.12 只擋約 2.5%，同時仍能擋掉明顯的單眼閉合（單眼閉合時差距通常 ≥ 0.15）。建檔流程仍用較嚴的 eyeAsymmetryMax（預設 0.08）。
 */
export const DEFAULT_GATE_EYE_ASYMMETRY_MAX = 0.12;

/** 把 checkEyes 的結果轉成診斷文字（含數值）。通過時回傳空字串。 */
/**
 * 守則式判定列：每條規則都附數值與門檻，並標明哪一眼。
 *   左眼 EAR 0.31 ≥ 0.20 ✓ ｜ 右眼 EAR 0.15 < 0.20 ✗ ｜ 兩眼差 0.15 > 0.12 ✗
 */
export function eyeRuleLine(earL: number, earR: number, opts: EyeCheckOptions = {}): string {
  const th = opts.earThreshold ?? DEFAULT_EAR_THRESHOLD;
  const asym = opts.asymmetryMax ?? DEFAULT_EYE_ASYMMETRY_MAX;
  const f = (v: number): string => (Number.isFinite(v) ? v.toFixed(2) : '—');
  const rule = (name: string, v: number): string => `${name} EAR ${f(v)} ${v >= th ? '≥' : '<'} ${th.toFixed(2)} ${v >= th ? '✓' : '✗'}`;
  const d = Math.abs(earL - earR);
  return `${rule('左眼', earL)} ｜ ${rule('右眼', earR)} ｜ 兩眼差 ${f(d)} ${d <= asym ? '≤' : '>'} ${asym.toFixed(2)} ${d <= asym ? '✓' : '✗'}`;
}

/** 診斷文字：哪一眼閉起／瞇起，加上守則式數值列。通過時回傳空字串。 */
export function describeEyeFailure(earL: number, earR: number, res: EyeCheckResult, opts: EyeCheckOptions = {}): string {
  if (res.ok) return '';
  if (res.reason === 'unknown') return '看不清楚眼睛（EAR 無法計算），請正對鏡頭';
  const what = res.left === 'bad' && res.right === 'bad' ? '雙眼' : res.left === 'bad' ? '左眼' : '右眼';
  const head = res.reason === 'asymmetry' ? `${what}閉起（單眼閉合：兩眼開合差過大）` : `${what}${res.reason === 'squint' ? '瞇起' : '閉起'}`;
  return `${head}：${eyeRuleLine(earL, earR, opts)}`;
}
/** 低於「門檻 × 此比例」視為完全閉眼（其餘為瞇眼） */
const CLOSED_RATIO = 0.7;

export function checkEyes(earL: number, earR: number, opts: EyeCheckOptions = {}): EyeCheckResult {
  const th = opts.earThreshold ?? DEFAULT_EAR_THRESHOLD;
  const asym = opts.asymmetryMax ?? DEFAULT_EYE_ASYMMETRY_MAX;
  if (!Number.isFinite(earL) || !Number.isFinite(earR)) {
    return { ok: false, left: 'bad', right: 'bad', reason: 'unknown', hint: '看不清楚眼睛，請正對鏡頭' };
  }
  let left: 'ok' | 'bad' = earL < th ? 'bad' : 'ok';
  let right: 'ok' | 'bad' = earR < th ? 'bad' : 'ok';
  if (left === 'bad' || right === 'bad') {
    const worst = Math.min(earL, earR);
    const closed = worst < th * CLOSED_RATIO;
    const both = left === 'bad' && right === 'bad';
    const side = both ? '雙眼' : left === 'bad' ? '左眼' : '右眼';
    return { ok: false, left, right, reason: closed ? 'closed' : 'squint', hint: closed ? `請睜開${side}` : `${side}有點瞇，請睜大一點` };
  }
  if (Math.abs(earL - earR) > asym) {
    // 較小的那眼是閉合/瞇的那一眼
    if (earL < earR) left = 'bad';
    else right = 'bad';
    return { ok: false, left, right, reason: 'asymmetry', hint: `${left === 'bad' ? '左眼' : '右眼'}沒有睜開，請兩眼同時睜大` };
  }
  return { ok: true, left, right };
}
