/**
 * Logger 實作（只有 console 與記憶體 ring buffer，不會把日誌送到任何地方）。
 *
 * - `initLogging(deviceId)`：啟動時呼叫一次。安裝 console / window.onerror / unhandledrejection 攔截，
 *   讓診斷頁可以看到最近的訊息。
 * - `getRingBuffer()`：保存最近 300 筆（舊 → 新），診斷頁顯示用；只存在記憶體，重新整理即清空。
 * - `Logger.telemetry(tag, data)`：高頻遙測，沒有任何輸出端，直接丟棄（保留介面供呼叫端使用）。
 * - Logger 的 debug/info/warn/error 會印到 console（用原始 console，避免被攔截而重複），並進 ring buffer。
 */
import type { Logger } from '../contracts';
import { formatArgs, stringifySafe } from './safe-json';

type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface RingEntry {
  ts: number;
  level: string;
  tag: string;
  msg: string;
  /** 簡短 JSON（≤ 300 字），診斷頁可選擇性顯示 */
  data?: string;
}

const RING_MAX = 300;
let ring: RingEntry[] = [];

function pushRing(e: RingEntry) {
  ring.push(e);
  // 超過 400 才一次砍回 300，避免每筆都做陣列搬移
  if (ring.length > RING_MAX + 100) ring = ring.slice(ring.length - RING_MAX);
}

/** 最近 300 筆（舊 → 新）。回傳的是拷貝，可安全持有。 */
export function getRingBuffer(): Array<{ ts: number; level: string; tag: string; msg: string; data?: string }> {
  return (ring.length > RING_MAX ? ring.slice(ring.length - RING_MAX) : ring).slice();
}

/** 攔截前的原始 console 方法（Logger 自己輸出時使用，避免重複進 ring buffer） */
const rawConsole: Record<LogLevel, (...a: unknown[]) => void> = {
  debug: console.debug.bind(console),
  info: console.info.bind(console),
  warn: console.warn.bind(console),
  error: console.error.bind(console)
};

function createLogger(): Logger {
  function emit(level: LogLevel, tag: string, msg: string, data?: unknown) {
    try {
      const dataShort = data !== undefined ? stringifySafe(data, 300) : undefined;
      pushRing({ ts: Date.now(), level, tag, msg, data: dataShort });
      if (data === undefined) rawConsole[level](`[${tag}] ${msg}`);
      else rawConsole[level](`[${tag}] ${msg}`, data);
    } catch {
      /* log 本身絕不影響主程式 */
    }
  }

  return {
    debug: (tag, msg, data) => emit('debug', tag, msg, data),
    info: (tag, msg, data) => emit('info', tag, msg, data),
    warn: (tag, msg, data) => emit('warn', tag, msg, data),
    error: (tag, msg, data) => emit('error', tag, msg, data),
    telemetry() {
      /* 沒有輸出端：丟棄 */
    }
  };
}

interface Instance {
  deviceId: string;
  log: Logger;
  dispose: () => void;
}
let instance: Instance | null = null;

/** 安裝 console / error / unhandledrejection 攔截，回傳還原函式 */
function installHooks(): () => void {
  const levels: Array<[keyof Console, LogLevel]> = [
    ['debug', 'debug'],
    ['log', 'info'],
    ['info', 'info'],
    ['warn', 'warn'],
    ['error', 'error']
  ];
  const saved = new Map<keyof Console, unknown>();
  for (const [method, level] of levels) {
    const orig = console[method] as (...a: unknown[]) => void;
    saved.set(method, orig);
    (console as unknown as Record<string, unknown>)[method] = (...args: unknown[]) => {
      try {
        pushRing({ ts: Date.now(), level, tag: 'console', msg: formatArgs(args, 500) });
      } catch {
        /* ignore */
      }
      orig.apply(console, args);
    };
  }
  const onError = (ev: ErrorEvent) => {
    pushRing({ ts: Date.now(), level: 'error', tag: 'window', msg: `${ev.message} (${ev.filename}:${ev.lineno})` });
  };
  const onRejection = (ev: PromiseRejectionEvent) => {
    const r = ev.reason as unknown;
    pushRing({ ts: Date.now(), level: 'error', tag: 'promise', msg: r instanceof Error ? r.message : formatArgs([r]) });
  };
  const hasWin = typeof window !== 'undefined' && typeof window.addEventListener === 'function';
  if (hasWin) {
    window.addEventListener('error', onError);
    window.addEventListener('unhandledrejection', onRejection);
  }
  return () => {
    for (const [method, orig] of saved) (console as unknown as Record<string, unknown>)[method] = orig;
    if (hasWin) {
      window.removeEventListener('error', onError);
      window.removeEventListener('unhandledrejection', onRejection);
    }
  };
}

/** 啟動日誌（只做 console 攔截與記憶體緩衝；重複呼叫回傳同一個 Logger） */
export function initLogging(deviceId: string): { log: Logger } {
  if (instance) return { log: instance.log };
  const log = createLogger();
  instance = { deviceId, log, dispose: installHooks() };
  return { log };
}

/** 測試用：停掉目前的 logging 實例（攔截、緩衝），讓下一次 initLogging 重新開始 */
export function __disposeLogging() {
  instance?.dispose();
  instance = null;
  ring = [];
}

/** 取得目前的 Logger；尚未 initLogging 時回傳只印 console 的備援版 */
export function getLogger(): Logger {
  return instance ? instance.log : createLogger();
}
