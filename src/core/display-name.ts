/**
 * 顯示名稱與時間字串的共用小工具（kiosk 與 admin 共用，純函式、無副作用）。
 */

/**
 * 依「優先顯示代稱 / 一律顯示原名」挑要顯示的名字。
 *  - mode === 'alias' 且代稱非空白 → 代稱
 *  - 其餘 → 原名
 *  - 一律去除前後空白（含全形空白 U+3000）
 */
export function pickDisplayName(e: { name: string; alias?: string }, mode: 'alias' | 'name'): string {
  if (mode === 'alias') {
    const alias = (e.alias ?? '').trim();
    if (alias) return alias;
  }
  return (e.name ?? '').trim();
}

export function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

/** 本地時區的 `YYYY/MM/DD HH:mm:ss`（withSeconds=false 時為 `YYYY/MM/DD HH:mm`） */
export function formatLocalDateTime(ts: number, withSeconds = true): string {
  const d = new Date(ts);
  const date = `${d.getFullYear()}/${pad2(d.getMonth() + 1)}/${pad2(d.getDate())}`;
  const time = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  return withSeconds ? `${date} ${time}:${pad2(d.getSeconds())}` : `${date} ${time}`;
}
