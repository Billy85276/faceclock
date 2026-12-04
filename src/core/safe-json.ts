/**
 * 安全序列化：把任意值轉成可 JSON 化的結構（循環參考、BigInt、DOM、錯誤物件、超大字串都能處理）。
 * 另外做隱私把關（隱私原則）：特徵向量、縮圖 dataURL、Token、PIN 一律遮蔽。
 * 絕不丟例外。
 */

const REDACT_KEYS = /^(embeddings?|descriptors?|token|pin|password|passwd|secret|authorization|thumb|thumbnail)$/i;
const MAX_DEPTH = 4;
const MAX_ITEMS = 50;
const MAX_STRING = 500;

function clipString(s: string): string {
  if (s.startsWith('data:') && s.length > 100) return `[dataURL ${s.length}B]`;
  return s.length > MAX_STRING ? `${s.slice(0, MAX_STRING)}…(+${s.length - MAX_STRING})` : s;
}

function ctorName(v: object): string {
  try {
    return (v as { constructor?: { name?: string } }).constructor?.name || 'Object';
  } catch {
    return 'Object';
  }
}

function walk(v: unknown, depth: number, ancestors: object[], key?: string): unknown {
  if (key !== undefined && REDACT_KEYS.test(key)) return '[redacted]';
  switch (typeof v) {
    case 'string':
      return clipString(v);
    case 'number':
      return Number.isFinite(v) ? v : String(v);
    case 'boolean':
      return v;
    case 'undefined':
      return undefined;
    case 'bigint':
      return `${v.toString()}n`;
    case 'symbol':
      return v.toString();
    case 'function':
      return `[Function ${(v as { name?: string }).name || 'anonymous'}]`;
  }
  if (v === null) return null;
  const o = v as object;
  if (ancestors.includes(o)) return '[Circular]';

  if (o instanceof Error) {
    return { name: o.name, message: clipString(o.message), stack: (o.stack ?? '').slice(0, 1500) };
  }
  if (o instanceof Date) return Number.isNaN(o.getTime()) ? 'Invalid Date' : o.toISOString();
  if (ArrayBuffer.isView(o)) return `[${ctorName(o)}(${(o as { length?: number }).length ?? o.byteLength})]`;
  if (o instanceof ArrayBuffer) return `[ArrayBuffer(${o.byteLength})]`;
  if (typeof Node !== 'undefined' && o instanceof Node) return `[${ctorName(o)}]`;
  if (typeof Event !== 'undefined' && o instanceof Event) return `[${ctorName(o)} ${o.type}]`;
  if (typeof Window !== 'undefined' && o instanceof Window) return '[Window]';
  if (o instanceof Map) return `[Map(${o.size})]`;
  if (o instanceof Set) return `[Set(${o.size})]`;
  if (typeof Promise !== 'undefined' && o instanceof Promise) return '[Promise]';

  if (Array.isArray(o)) {
    if (depth >= MAX_DEPTH) return `[Array(${o.length})]`;
    ancestors.push(o);
    const out: unknown[] = [];
    const n = Math.min(o.length, MAX_ITEMS);
    for (let i = 0; i < n; i++) out.push(walk(o[i], depth + 1, ancestors) ?? null);
    if (o.length > n) out.push(`…(+${o.length - n})`);
    ancestors.pop();
    return out;
  }

  if (depth >= MAX_DEPTH) return `[${ctorName(o)}]`;
  ancestors.push(o);
  const out: Record<string, unknown> = {};
  let count = 0;
  try {
    for (const k of Object.keys(o)) {
      if (count++ >= MAX_ITEMS) {
        out['…'] = `+${Object.keys(o).length - MAX_ITEMS} keys`;
        break;
      }
      let val: unknown;
      try {
        val = (o as Record<string, unknown>)[k];
      } catch {
        val = '[getter threw]';
      }
      const w = walk(val, depth + 1, ancestors, k);
      if (w !== undefined) out[k] = w;
    }
  } catch {
    /* 無法列舉就回傳目前累積的部分 */
  }
  ancestors.pop();
  return out;
}

/** 轉成可 JSON 化的結構。永不丟例外。 */
export function toJsonSafe(value: unknown): unknown {
  try {
    return walk(value, 0, []);
  } catch {
    return '[unserializable]';
  }
}

/**
 * 序列化成 JSON 字串，上限 maxBytes（預設 4KB）。
 * 超過時回傳 `{"_truncated":true,"len":N,"head":"..."}`。value 為 undefined 時回傳 undefined。
 */
export function stringifySafe(value: unknown, maxBytes = 4096): string | undefined {
  try {
    const s = JSON.stringify(toJsonSafe(value));
    if (s === undefined) return undefined;
    if (s.length <= maxBytes) return s;
    // head 裡的引號 / 反斜線經過再次跳脫會變長，所以逐步縮短直到整體 ≤ maxBytes
    let budget = Math.max(0, maxBytes - 60);
    let out = '';
    for (let i = 0; i < 12; i++) {
      out = JSON.stringify({ _truncated: true, len: s.length, head: s.slice(0, budget) });
      if (out.length <= maxBytes || budget === 0) break;
      budget = Math.floor(budget * 0.85);
    }
    return out;
  } catch {
    return '"[unserializable]"';
  }
}

/** console 參數串成單行文字（Error 取 stack） */
export function formatArgs(args: unknown[], maxLen = 2000): string {
  const parts: string[] = [];
  for (const a of args) {
    try {
      if (typeof a === 'string') parts.push(a);
      else if (a instanceof Error) parts.push(a.stack || `${a.name}: ${a.message}`);
      else if (typeof a === 'object' && a !== null) parts.push(stringifySafe(a, 1000) ?? String(a));
      else parts.push(String(a));
    } catch {
      parts.push('[unprintable]');
    }
  }
  const s = parts.join(' ');
  return s.length > maxLen ? `${s.slice(0, maxLen)}…(+${s.length - maxLen})` : s;
}
