/**
 * 方向感知的版面（純函式，無 DOM，可用 vitest 測試）。
 *
 * 版面有兩組：
 *   橫向 = Settings.idle / Settings.confirm（視窗寬 ≥ 高）
 *   直向 = Settings.idleP / Settings.confirmP（視窗寬 < 高；選填，沒有時回退成橫向版面）
 * kiosk 渲染、版面編輯模式、後台「版面微調」都用這裡的函式選組，避免各自判斷而不一致。
 */
import type { LayoutItem, Settings } from '../../contracts';
import { DEFAULT_SETTINGS } from '../../config/defaults';

export type Orient = 'landscape' | 'portrait';
export type LayoutScopeName = 'idle' | 'confirm';
export type LayoutGroupKey = 'idle' | 'confirm' | 'idleP' | 'confirmP';

export const ORIENT_LABEL: Record<Orient, string> = { landscape: '橫向', portrait: '直向' };

/** 視窗寬 < 高 → 直向；其餘（含正方形、尺寸未知）→ 橫向 */
export function orientationFor(w: number, h: number): Orient {
  return w > 0 && h > 0 && w < h ? 'portrait' : 'landscape';
}

/** 目前視窗的方向（kiosk 為 position:fixed 滿版，視窗尺寸即舞台尺寸） */
export function currentOrientation(): Orient {
  if (typeof window === 'undefined') return 'landscape';
  return orientationFor(window.innerWidth, window.innerHeight);
}

/** 某畫面在某方向使用的 Settings 鍵 */
export function layoutKey(scope: LayoutScopeName, orient: Orient): LayoutGroupKey {
  if (orient === 'portrait') return scope === 'idle' ? 'idleP' : 'confirmP';
  return scope;
}

/** 取得「實際生效」的版面組：直向且有直向版面 → 直向；否則回退橫向 */
export function pickIdle(s: Pick<Settings, 'idle' | 'idleP'>, orient: Orient): Settings['idle'] {
  return orient === 'portrait' && s.idleP ? s.idleP : s.idle;
}
export function pickConfirm(s: Pick<Settings, 'confirm' | 'confirmP'>, orient: Orient): Settings['confirm'] {
  return orient === 'portrait' && s.confirmP ? s.confirmP : s.confirm;
}

/** 實際生效的版面「鍵」（直向版面缺漏時回退成橫向的鍵）。編輯器據此決定要寫入哪一組 */
export function effectiveKey(s: Pick<Settings, 'idleP' | 'confirmP'>, scope: LayoutScopeName, orient: Orient): LayoutGroupKey {
  if (orient === 'portrait') {
    if (scope === 'idle' && s.idleP) return 'idleP';
    if (scope === 'confirm' && s.confirmP) return 'confirmP';
  }
  return scope;
}

type Group = Record<string, LayoutItem>;

/** 內建預設的版面組（直向預設不存在時回退橫向預設） */
export function defaultGroup(key: LayoutGroupKey): Group {
  const d = DEFAULT_SETTINGS;
  const g = key === 'idleP' ? (d.idleP ?? d.idle) : key === 'confirmP' ? (d.confirmP ?? d.confirm) : d[key];
  return g as unknown as Group;
}

interface Geom {
  x: number;
  y: number;
  scale: number;
  visible: boolean;
}

/** 某方向「全部還原」用的 patch：只含該方向的 idle+confirm 版面（座標 / 大小 / 顯示），不動其他設定 */
export function resetPatchFor(orient: Orient): Record<string, Record<string, Geom>> {
  const out: Record<string, Record<string, Geom>> = {};
  for (const scope of ['idle', 'confirm'] as const) {
    const key = layoutKey(scope, orient);
    const grp = defaultGroup(key);
    const o: Record<string, Geom> = {};
    for (const id of Object.keys(grp)) {
      const it = grp[id]!;
      o[id] = { x: it.x, y: it.y, scale: it.scale, visible: it.visible };
    }
    out[key] = o;
  }
  return out;
}
