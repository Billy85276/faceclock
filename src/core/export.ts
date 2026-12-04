/**
 * 匯出：CSV / JSON。
 *  - punchesToCsv 回傳「不含 BOM」的 UTF-8 字串（下載時由 downloadText 加 BOM，Excel 才不會亂碼）。
 *  - RFC 4180：欄位以逗號分隔、列以 CRLF 分隔；含 , " CR LF 的儲存格以雙引號包住，內部雙引號重複一次。
 *  - CSV 公式注入防護（OWASP）：儲存格以 = + - @ Tab CR 開頭 → 前綴單引號 '，避免被 Excel / Sheets 當成公式執行。
 */
import type { PunchRecord } from '../contracts';
import { formatLocalDateTime, pad2 } from './display-name';

export const CSV_HEADERS = ['打卡時間', '員工', '代稱', '類型', '來源', '相似度', '紀錄ID', '裝置', '是否模擬'] as const;

const FORMULA_PREFIX = /^[=+\-@\t\r]/;

/** 防止公式注入並依 RFC 4180 跳脫單一儲存格 */
export function csvCell(value: string): string {
  let s = value;
  if (FORMULA_PREFIX.test(s)) s = `'${s}`;
  if (/[",\r\n]/.test(s)) s = `"${s.replace(/"/g, '""')}"`;
  return s;
}

function typeLabel(t: PunchRecord['type']): string {
  return t === 'in' ? '上班' : t === 'out' ? '下班' : String(t);
}

function sourceLabel(s: PunchRecord['source']): string {
  return s === 'face' ? '人臉' : s === 'finger' ? '指紋' : s === 'manual' ? '手動' : String(s);
}

export function punchesToCsv(records: PunchRecord[]): string {
  const lines: string[] = [CSV_HEADERS.map(csvCell).join(',')];
  for (const r of records) {
    const cells = [
      formatLocalDateTime(r.ts),
      r.employeeName ?? '',
      r.employeeAlias ?? '',
      typeLabel(r.type),
      sourceLabel(r.source),
      Number.isFinite(r.score) ? r.score.toFixed(3) : '',
      r.id,
      r.deviceId ?? '',
      r.simulated ? '是' : '否'
    ];
    lines.push(cells.map((c) => csvCell(String(c))).join(','));
  }
  return `${lines.join('\r\n')}\r\n`;
}

/** 完整紀錄（陣列、2 空白縮排）；可直接作為備援資料 */
export function punchesToJson(records: PunchRecord[]): string {
  return JSON.stringify(records, null, 2);
}

/** `faceclock-<prefix>-20261203-101500.csv`（本地時間） */
export function exportFilename(prefix: string, ext: 'csv' | 'json', now: number = Date.now()): string {
  const d = new Date(now);
  const stamp = `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
  const safe =
    String(prefix ?? '')
      .trim()
      .replace(/[\\/:*?"<>|\s]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'export';
  return `faceclock-${safe}-${stamp}.${ext}`;
}
