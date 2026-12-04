/**
 * 裝置 ID：localStorage 持久，格式 "dev-xxxx"。
 * 網址帶 `?device=名稱` 可覆寫並記住（儀表板的手機預覽就是用 ?device=preview）。
 */

const KEY = 'sc.deviceId';
let cached: string | null = null;

function clean(v: string): string {
  return v.trim().replace(/[^\p{L}\p{N}._-]/gu, '_').slice(0, 32);
}

function readStore(): string | null {
  try {
    return localStorage.getItem(KEY);
  } catch {
    return null;
  }
}

function writeStore(v: string) {
  try {
    localStorage.setItem(KEY, v);
  } catch {
    /* 隱私模式 / 儲存空間被擋：本次頁面存活期間仍使用記憶體快取 */
  }
}

function randomId(): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let s = '';
  try {
    const buf = new Uint8Array(4);
    crypto.getRandomValues(buf);
    for (const b of buf) s += alphabet[b % alphabet.length];
  } catch {
    for (let i = 0; i < 4; i++) s += alphabet[Math.floor(Math.random() * alphabet.length)];
  }
  return `dev-${s}`;
}

export function getDeviceId(): string {
  if (cached) return cached;
  try {
    const q = new URLSearchParams(location.search).get('device');
    if (q) {
      const c = clean(q);
      if (c) {
        writeStore(c);
        return (cached = c);
      }
    }
  } catch {
    /* 非瀏覽器環境 */
  }
  const stored = readStore();
  if (stored) {
    const c = clean(stored);
    if (c) return (cached = c);
  }
  const id = randomId();
  writeStore(id);
  return (cached = id);
}

/** 測試用：清除記憶體快取 */
export function __resetDeviceIdCache() {
  cached = null;
}
