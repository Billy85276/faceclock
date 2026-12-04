import type { Settings } from '../../contracts';

/**
 * 時間 / 日期格式（純函式；kiosk 與後台共用）。
 * 一律使用「裝置本地時區」的時間（Date 的 local getter）。
 */

const ZHOU = ['週日', '週一', '週二', '週三', '週四', '週五', '週六'] as const;
const XINGQI = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'] as const;

const p2 = (n: number): string => (n < 10 ? '0' + n : String(n));

export interface FormattedTime {
  /** 例："09:41"（24 小時制）或 "9:41 PM"（12 小時制） */
  main: string;
  /** 例："07"（兩位數，不含冒號） */
  seconds: string;
  /** 補充欄位（UI 用）：不含 AM/PM 的「時:分」，例 "9:41" / "09:41" */
  hm: string;
  /** 補充欄位（UI 用）：12 小時制為 'AM' | 'PM'，24 小時制為空字串 */
  period: '' | 'AM' | 'PM';
}

/**
 * @param cfg.hourPad 小時是否補零：true →「06:05」；false →「6:05」。
 *   省略（undefined）＝舊行為：24 小時制補零、12 小時制不補零（向下相容）。
 *   明確給 true/false 時，24 與 12 小時制都遵守（12 小時制 true →「09:05 PM」）。
 */
export function formatTime(ts: number, cfg: Pick<Settings['timeConfig'], 'hour12'> & { hourPad?: boolean }): FormattedTime {
  const d = new Date(ts);
  const h = d.getHours();
  const m = d.getMinutes();
  const seconds = p2(d.getSeconds());
  if (cfg.hour12) {
    const period: 'AM' | 'PM' = h >= 12 ? 'PM' : 'AM';
    const h12 = h % 12 === 0 ? 12 : h % 12;
    const pad = cfg.hourPad === true;
    const hm = `${pad ? p2(h12) : h12}:${p2(m)}`;
    return { main: `${hm} ${period}`, seconds, hm, period };
  }
  const pad = cfg.hourPad !== false;
  const hm = `${pad ? p2(h) : h}:${p2(m)}`;
  return { main: hm, seconds, hm, period: '' };
}

export function formatDate(ts: number, cfg: Settings['dateConfig']): string {
  const d = new Date(ts);
  const sep = cfg.separator;
  const md = `${p2(d.getMonth() + 1)}${sep}${p2(d.getDate())}`;
  const ymd = cfg.showYear ? `${d.getFullYear()}${sep}${md}` : md;
  const dow = d.getDay();
  switch (cfg.weekdayStyle) {
    case 'zhou_zh':
      return `${ymd} ${ZHOU[dow]}`;
    case 'xingqi_zh':
      return `${ymd} ${XINGQI[dow]}`;
    default:
      return ymd;
  }
}
