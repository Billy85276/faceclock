/**
 * 鏡頭反饋的純邏輯（無 DOM、無計時器，方便單元測試）：
 *  - 狀態文字／色調／雙眼狀態的決策
 *  - 休眠（自動關閉）條件
 */
import type { PowerMode, RecognitionTelemetry } from '../../contracts';
import type { EyeState, OverlayTone } from '../overlay/face-overlay';

/** 無人臉超過這麼久自動關閉 */
export const NO_FACE_TIMEOUT_MS = Number.MAX_SAFE_INTEGER / 4; // 驗證畫面要保持顯示（只在待機/調暗/切到背景時才自動關）
/** 單次顯示總時間上限 */
export const MAX_OPEN_MS = Number.MAX_SAFE_INTEGER / 4; // 常駐：不依時間自動關閉（仍會在待機/調暗/切到背景時關閉）
/** 繪圖頻率上限（fps） */
export const MAX_DRAW_FPS = 15;
/** 臉太小 / 太大（臉框高度占畫面 %） */
export const FACE_TOO_FAR_PCT = 20;
export const FACE_TOO_CLOSE_PCT = 80;

export type FeedStatusKey = 'noface' | 'multi' | 'far' | 'close' | 'frontal' | 'eyes' | 'ok';
export interface FeedStatus {
  key: FeedStatusKey;
  text: string;
  tone: OverlayTone;
  leftEye: EyeState;
  rightEye: EyeState;
}

type Tm = Pick<RecognitionTelemetry, 'faceCount' | 'faceSizePct' | 'frontal' | 'eyesOpen' | 'gazing' | 'earL' | 'earR'> & { multiFace?: boolean };

/** 由 telemetry 決定白話狀態。t 為 null（尚無資料）視同沒有人臉。mirror：顯示是否鏡像（決定哪隻眼在螢幕左邊）。 */
export function decideStatus(t: Tm | null, mirror: boolean): FeedStatus {
  if (!t || t.faceCount <= 0) return { key: 'noface', text: '沒偵測到人臉', tone: 'warn', leftEye: 'unknown', rightEye: 'unknown' };
  const unk = { leftEye: 'unknown', rightEye: 'unknown' } as const;
  if (t.multiFace || t.faceCount > 1) return { key: 'multi', text: '請一次一位，其他人先退開', tone: 'warn', ...unk };
  if (t.faceSizePct < FACE_TOO_FAR_PCT) return { key: 'far', text: '請靠近一點', tone: 'warn', ...unk };
  if (t.faceSizePct > FACE_TOO_CLOSE_PCT) return { key: 'close', text: '請稍微退後一點', tone: 'warn', ...unk };
  if (!t.frontal) return { key: 'frontal', text: '請正對鏡頭', tone: 'warn', ...unk };
  if (!t.eyesOpen || !t.gazing) {
    let l: EyeState = 'bad';
    let r: EyeState = 'bad';
    if (!t.eyesOpen) {
      // 影像左眼 = earL；鏡像顯示時它在螢幕右邊
      const screenLeftEar = mirror ? t.earR : t.earL;
      const screenRightEar = mirror ? t.earL : t.earR;
      l = screenLeftEar <= screenRightEar ? 'bad' : 'ok';
      r = screenRightEar < screenLeftEar ? 'bad' : 'ok';
    }
    return { key: 'eyes', text: '眼睛請看鏡頭', tone: 'warn', leftEye: l, rightEye: r };
  }
  return { key: 'ok', text: 'OK 可以打卡', tone: 'locked', leftEye: 'ok', rightEye: 'ok' };
}

export type CloseReason = 'power-dim' | 'power-sleep' | 'no-face-timeout' | 'max-duration' | 'page-hidden';

export interface SleepInput {
  now: number;
  openedAt: number;
  /** 最後一次看到人臉的時間（開啟瞬間視為看到） */
  lastFaceAt: number;
  mode: PowerMode;
  hidden: boolean;
}

/** 休眠條件：回傳應關閉的原因，null＝繼續。順序＝優先度。 */
export function closeReason(s: SleepInput): CloseReason | null {
  if (s.mode === 'sleep') return 'power-sleep';
  if (s.mode === 'dim') return 'power-dim';
  if (s.hidden) return 'page-hidden';
  if (s.now - s.openedAt >= MAX_OPEN_MS) return 'max-duration';
  if (s.now - s.lastFaceAt >= NO_FACE_TIMEOUT_MS) return 'no-face-timeout';
  return null;
}

export const CLOSE_REASON_TEXT: Record<CloseReason, string> = {
  'power-dim': '螢幕進入調暗模式',
  'power-sleep': '螢幕進入休眠模式',
  'no-face-timeout': `超過 ${NO_FACE_TIMEOUT_MS / 1000} 秒沒偵測到人臉`,
  'max-duration': `顯示已達上限 ${MAX_OPEN_MS / 1000} 秒`,
  'page-hidden': '頁面被隱藏'
};
