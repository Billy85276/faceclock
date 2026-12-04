/**
 * 後台共用 SVG 圖示與分頁簡稱。
 * - 全部 inline SVG：24×24 viewBox、stroke=currentColor、2px 線寬、圓角線頭（風格一致，亮/暗主題皆跟著文字色走）。
 * - 以分頁 id 取圖示 / 簡稱；未知 id 用後備圖示與 title 前 4 字。AdminTab 型別沒有簡稱欄位，所以對照表放這裡。
 * - 圖示字串皆為本檔寫死的常數（無任何外部輸入），可安全用 innerHTML。
 */

const SVG_OPEN = '<svg class="sc-ico" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">';
const SVG_CLOSE = '</svg>';
const svg = (body: string) => SVG_OPEN + body + SVG_CLOSE;

/** 分頁圖示（key = AdminTab.id） */
const TAB_ICON_BODY: Record<string, string> = {
  /* 員工：兩個人 */
  employees: '<circle cx="9" cy="8" r="3.4"/><path d="M2.8 20c.4-3.6 3-6 6.2-6s5.8 2.4 6.2 6"/><circle cx="17" cy="9.2" r="2.6"/><path d="M16.6 14.2c2.7.1 4.4 2 4.8 4.8"/>',
  /* 打卡紀錄：歷史時鐘 */
  records: '<path d="M3.5 12a8.5 8.5 0 1 0 2.6-6.1L3.5 8.5"/><path d="M3.5 3.8v4.7H8.2"/><path d="M12 7.6V12l3 2"/>',
  /* 外觀與行為：滑桿 */
  settings: '<path d="M4 7h9M17 7h3M4 12h3M11 12h9M4 17h11M19 17h1"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="12" r="2"/><circle cx="17" cy="17" r="2"/>',
  /* 版面編輯：分割的版面 */
  layout: '<rect x="3" y="3" width="18" height="18" rx="2.5"/><path d="M3 9h18M10 9v12"/>',
  /* 辨識調參：準星 */
  tuning: '<circle cx="12" cy="12" r="6.5"/><circle cx="12" cy="12" r="1.6"/><path d="M12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3"/>',
  /* 檢測模式：臉部掃描框 */
  detect: '<path d="M4 8V6a2 2 0 0 1 2-2h2M16 4h2a2 2 0 0 1 2 2v2M20 16v2a2 2 0 0 1-2 2h-2M8 20H6a2 2 0 0 1-2-2v-2"/><path d="M9 10.2v.6M15 10.2v.6M9.6 15c1.4 1.1 3.4 1.1 4.8 0"/>',
  /* 連線檢測／診斷：脈搏線 */
  diagnostics: '<path d="M2.5 12.5h4l2.6-7 4.2 13 2.6-6H21.5"/>',
  /* 測試工具：扳手 */
  tools: '<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>',
  /* 效能檢測：儀表（半圓錶盤＋指針） */
  perf: '<path d="M4.2 18a9 9 0 1 1 15.6 0"/><path d="M12 15.2l3.6-5"/><circle cx="12" cy="15.4" r="1.3"/><path d="M12 6.6v1.4M6.4 9l1 .9M17.6 9l-1 .9"/>'
};

/** 後備圖示（未知分頁 id）：圓角方塊＋圓點 */
const FALLBACK_BODY = '<rect x="4" y="4" width="16" height="16" rx="4"/><circle cx="12" cy="12" r="1.8"/>';

/** 其他 UI 圖示（員工頁等使用） */
const UI_ICON_BODY: Record<string, string> = {
  /* 中性人像剪影（頭＋肩） */
  person: '<circle cx="12" cy="8.5" r="4"/><path d="M4.5 21c.5-4.4 3.5-7 7.5-7s7 2.6 7.5 7"/>',
  eye: '<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
  eyeOff: '<path d="M9.9 5.2A10 10 0 0 1 12 5c6.4 0 10 7 10 7a17 17 0 0 1-2.9 3.7M6.6 6.7A17 17 0 0 0 2 12s3.6 7 10 7a9.6 9.6 0 0 0 4.2-1"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/><path d="M3 3l18 18"/>',
  trash: '<path d="M4 7h16M10 11v6M14 11v6"/><path d="M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12"/><path d="M9 7V4.5A1.5 1.5 0 0 1 10.5 3h3A1.5 1.5 0 0 1 15 4.5V7"/>'
};

/** 分頁簡稱（窄螢幕圖示下方的小字，2～4 字） */
const TAB_SHORT: Record<string, string> = {
  employees: '員工',
  records: '紀錄',
  settings: '外觀',
  layout: '版面',
  tuning: '調參',
  detect: '檢測',
  diagnostics: '診斷',
  tools: '工具',
  perf: '效能'
};

/** 依分頁 id 取 SVG 字串（未知 id → 後備圖示） */
export function tabIconSvg(id: string): string {
  return svg(TAB_ICON_BODY[id] ?? FALLBACK_BODY);
}

/** 依分頁 id 取圖示元素（<span class="sc-ico-wrap">內含 <svg>） */
export function tabIconEl(id: string): HTMLElement {
  return wrap(tabIconSvg(id));
}

/** 其他 UI 圖示：'person' | 'eye' | 'eyeOff' | 'trash' */
export function uiIconEl(name: keyof typeof UI_ICON_BODY | string): HTMLElement {
  return wrap(svg(UI_ICON_BODY[name] ?? FALLBACK_BODY));
}

/** 分頁簡稱：先查對照表，未知 id 用 title 前 4 字（title 也沒有就用 id 前 4 字） */
export function tabShortLabel(id: string, title?: string): string {
  const known = TAB_SHORT[id];
  if (known) return known;
  const t = Array.from((title ?? '').trim()).slice(0, 4).join('');
  return t || Array.from(id).slice(0, 4).join('') || '•';
}

/** 供測試：已有專屬圖示的分頁 id */
export const KNOWN_TAB_ICON_IDS: readonly string[] = Object.keys(TAB_ICON_BODY);

function wrap(markup: string): HTMLElement {
  const el = document.createElement('span');
  el.className = 'sc-ico-wrap';
  el.setAttribute('aria-hidden', 'true');
  el.innerHTML = markup;
  return el;
}
