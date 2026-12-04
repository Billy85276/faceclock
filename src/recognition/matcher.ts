/**
 * 1:N 人臉比對（純邏輯，無 DOM / human 相依）。
 *
 * 相似度 = 兩個 faceres 描述向量（1024 維）的 cosine 相似度，夾在 0..1。
 *   為什麼不用 human 內建的 match.similarity：它是「歐氏距離 ×25 再線性壓到 0.2–0.8」，向量長度不同會影響結果、
 *   且小於 0.2 的距離全被夾成 0。實測 29 個人、847 組異人配對＋56 組同人配對：cosine AUC 0.912 > human.similarity 0.89，
 *   且異人 99 百分位 0.63（human.similarity 為 0.58 但分布與同人重疊更多）。詳見 docs/RECOGNITION.md。
 *
 * 規則：
 *   每位員工取其多筆向量的「最高分」→ 最佳員工分數 ≥ threshold 且 領先第二名員工 ≥ margin 才算命中，
 *   否則 employeeId=null（未登錄）。只有 active 員工參與；向量維度與查詢不同者略過（換模型後的舊資料）。
 */
import type { Employee } from '../contracts';

export interface MatchParams {
  threshold: number;
  margin: number;
}

export type MatchReason = 'ok' | 'empty-gallery' | 'below-threshold' | 'ambiguous';

export interface MatchResult {
  /** 命中的員工 id；null = 未登錄 */
  employeeId: string | null;
  /** 與最佳候選員工的相似度 0..1（無候選為 0） */
  score: number;
  /** 最佳候選員工 id（即使低於門檻也會給，供 telemetry / 除錯） */
  bestCandidateId?: string;
  /** 第二名員工的分數（只有一位員工時為 0） */
  secondScore: number;
  /** score - secondScore */
  margin: number;
  reason: MatchReason;
}

interface Entry {
  employeeId: string;
  vectors: Float32Array[];
}

export function l2normalize(v: ArrayLike<number>): Float32Array {
  const out = new Float32Array(v.length);
  let s = 0;
  for (let i = 0; i < v.length; i++) s += v[i] * v[i];
  const n = Math.sqrt(s);
  if (n < 1e-9) return out;
  for (let i = 0; i < v.length; i++) out[i] = v[i] / n;
  return out;
}

export function cosine(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let d = 0;
  for (let i = 0; i < a.length; i++) d += a[i] * b[i];
  return d;
}

/**
 * 換人判斷用的門檻：比 matchThreshold 明顯低，只在「很確定不是同一個人」時才判成換人。
 * = min(matchThreshold − 0.15, 0.55)。依據（見 docs/RECOGNITION.md §換人偵測）：
 *   同一個人持續站著、表情/姿態略變（含不同照片）cosine ≈ 0.62–0.94；
 *   不同人（本人 vs 陌生人 / 另一位員工）≈ 0.42–0.50 為主，99 百分位 0.63。
 */
export function identityChangeThreshold(matchThreshold: number): number {
  return Math.min(matchThreshold - 0.15, 0.55);
}

export interface IdentityCheck {
  /** 與「觸發本次 locked 的那個人」的 cosine（未夾範圍） */
  similarity: number;
  /** 低於換人門檻 → 視為換人 */
  changed: boolean;
  threshold: number;
}

/** 純函式：locked 期間，用觸發當下的向量當參考，判斷目前這張臉是不是換了人。維度不同視為無法判斷（不換）。 */
export function checkIdentityChange(ref: ArrayLike<number>, current: ArrayLike<number>, matchThreshold: number): IdentityCheck {
  const threshold = identityChangeThreshold(matchThreshold);
  if (!ref.length || ref.length !== current.length) return { similarity: 1, changed: false, threshold };
  const similarity = cosine(l2normalize(ref), l2normalize(current));
  return { similarity, changed: similarity < threshold, threshold };
}

export class Matcher {
  private entries: Entry[] = [];

  /** 載入員工特徵（只收 active 且有向量者）。回傳參與比對的員工數。 */
  load(employees: Employee[]): number {
    const next: Entry[] = [];
    for (const e of employees) {
      if (!e.active || !e.embeddings?.length) continue;
      const vectors = e.embeddings.filter((v) => Array.isArray(v) && v.length > 0).map((v) => l2normalize(v));
      if (vectors.length) next.push({ employeeId: e.id, vectors });
    }
    this.entries = next;
    return next.length;
  }

  get size(): number {
    return this.entries.length;
  }

  /** 參與比對的向量總數（診斷用） */
  get vectorCount(): number {
    return this.entries.reduce((s, e) => s + e.vectors.length, 0);
  }

  match(query: ArrayLike<number>, params: MatchParams): MatchResult {
    if (!this.entries.length) {
      return { employeeId: null, score: 0, secondScore: 0, margin: 0, reason: 'empty-gallery' };
    }
    const q = l2normalize(query);
    let best = -1;
    let bestId: string | undefined;
    let second = -1;
    for (const entry of this.entries) {
      let s = -1;
      for (const v of entry.vectors) {
        const c = cosine(q, v);
        if (c > s) s = c;
      }
      if (s > best) {
        second = best;
        best = s;
        bestId = entry.employeeId;
      } else if (s > second) {
        second = s;
      }
    }
    const score = clamp01(best);
    const secondScore = second < 0 ? 0 : clamp01(second);
    const margin = score - secondScore;
    if (score < params.threshold) {
      return { employeeId: null, score, bestCandidateId: bestId, secondScore, margin, reason: 'below-threshold' };
    }
    // 只有一位員工時沒有「第二名」，不需 margin
    if (this.entries.length > 1 && margin < params.margin) {
      return { employeeId: null, score, bestCandidateId: bestId, secondScore, margin, reason: 'ambiguous' };
    }
    return { employeeId: bestId ?? null, score, bestCandidateId: bestId, secondScore, margin, reason: 'ok' };
  }
}

function clamp01(x: number): number {
  return x < 0 ? 0 : x > 1 ? 1 : x;
}
