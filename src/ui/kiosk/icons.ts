/**
 * 內嵌 SVG 圖示（無外部資源）。顏色全部走 currentColor，由 CSS 依狀態決定。
 * 動畫只用 transform / opacity（寫在 kiosk.css）。
 */

const SVG_ATTR = 'xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" fill="none" stroke="currentColor" stroke-width="4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"';

/** 人臉掃描框＋臉（四個圓角框角、兩眼、鼻、嘴） */
export function faceIconSvg(): string {
  return (
    `<svg ${SVG_ATTR}>` +
    '<path d="M9 22v-7a6 6 0 0 1 6-6h7"/>' +
    '<path d="M42 9h7a6 6 0 0 1 6 6v7"/>' +
    '<path d="M9 42v7a6 6 0 0 0 6 6h7"/>' +
    '<path d="M42 55h7a6 6 0 0 0 6-6v-7"/>' +
    '<path d="M24 26.5v3.5M40 26.5v3.5" stroke-width="4.4"/>' +
    '<path d="M32 27v9.5h-3"/>' +
    '<path d="M23.5 44.5c5.2 4.4 12.8 4.4 17 0"/>' +
    '</svg>'
  );
}

/** 未登錄用的大圖示：掃描框＋問號 */
export function unknownFaceSvg(): string {
  return (
    `<svg ${SVG_ATTR}>` +
    '<path d="M9 22v-7a6 6 0 0 1 6-6h7"/>' +
    '<path d="M42 9h7a6 6 0 0 1 6 6v7"/>' +
    '<path d="M9 42v7a6 6 0 0 0 6 6h7"/>' +
    '<path d="M42 55h7a6 6 0 0 0 6-6v-7"/>' +
    '<path d="M25.5 25.5c0-4.2 2.9-7 6.5-7s6.5 2.7 6.5 6.4c0 5.6-6.5 5.4-6.5 11"/>' +
    '<path d="M32 44.6v.3" stroke-width="5"/>' +
    '</svg>'
  );
}

/** 指紋（同心弧線） */
export function fingerIconSvg(): string {
  return (
    `<svg ${SVG_ATTR} stroke-width="3.6">` +
    '<path d="M12 27c2-9 9.5-15 20-15s18 6 20 15"/>' +
    '<path d="M17 34c0-9 6-16 15-16s15 7 15 16c0 6 1 11 3 16"/>' +
    '<path d="M23 52c1.4-5 2.4-10 2.4-16 0-4.2 2.9-8 6.6-8s6.6 3.8 6.6 8c0 7 1 12.5 3.2 18"/>' +
    '<path d="M32 36c0 6.6-.4 12-2.2 17.5"/>' +
    '<path d="M11.5 37c0 6 1 11 3 16"/>' +
    '</svg>'
  );
}

/** 右上角紅色圓形大驚嘆號徽章（不含斜線） */
export function errorBadgeSvg(): string {
  return (
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" aria-hidden="true" focusable="false">' +
    '<circle cx="12" cy="12" r="12" fill="#ec3b30"/>' +
    '<rect x="10.5" y="4.6" width="3" height="9.6" rx="1.5" fill="#fff"/>' +
    '<circle cx="12" cy="18.2" r="1.9" fill="#fff"/>' +
    '</svg>'
  );
}
