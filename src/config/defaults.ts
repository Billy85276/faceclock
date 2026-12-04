import type { Settings } from '../contracts';

/**
 * 預設設定。
 * 前半（theme … confirm）為外觀基準預設，後台可調整。
 * 後半（behavior / recognition / power / admin）為實作期預設，皆可在後台調整。
 *
 * 新增欄位：請同步 src/contracts.ts。
 */
export const DEFAULT_SETTINGS: Settings = {
  version: 1,
  theme: 'light',

  /* ───── 外觀基準 ───── */
  timeConfig: { hour12: false, secondsScale: 0.5, hourPad: true },
  dateConfig: { separator: '/', weekdayStyle: 'zhou_zh', showYear: true },
  iconConfig: { errorBadgeScale: 2.4 },
  nameConfig: { font: 'sans', autoFit: true },
  confirmBg: { style: 'edge-aura', intensity: 55 },
  progressBar: {
    position: 'bottom',
    thickness: 6,
    opacity: 100,
    glow: 12,
    glowSoftness: 65,
    glowOpacity: 45,
    duration: 5,
    direction: 'fill'
  },
  idle: {
    time: { id: 'time', label: '時間', type: 'time', visible: true, x: 50, y: 42.3, scale: 2.15 },
    date: { id: 'date', label: '日期', type: 'date', visible: true, x: 35, y: 88.3, scale: 1.79 },
    // 模組狀態圖示預設放右下角（舊預設在右上角 y=10.4，見 settings-store 遷移）
    fpIcon: { id: 'fpIcon', label: '指紋圖示', type: 'icon', visible: true, x: 82.8, y: 89.6, scale: 0.7, state: 'standby' },
    faceIcon: { id: 'faceIcon', label: '人臉圖示', type: 'icon', visible: true, x: 93.1, y: 89.6, scale: 0.7, state: 'standby' }
  },
  confirm: {
    confirmTitle: { id: 'confirmTitle', label: '完成提示', type: 'text', visible: false, x: 50, y: 20, scale: 1, text: 'OK，你已完成打卡' },
    confirmName: { id: 'confirmName', label: '員工代稱', type: 'text', visible: true, x: 70.3, y: 50.6, scale: 2.5, text: '王阿明' },
    confirmBadge: { id: 'confirmBadge', label: '狀態徽章', type: 'badge', visible: true, x: 21.6, y: 23.7, scale: 2.07, text: '上班', variant: 'in' },
    confirmTime: { id: 'confirmTime', label: '打卡時間', type: 'confirmTime', visible: true, x: 21.6, y: 71.3, scale: 2.38 },
    confirmDate: { id: 'confirmDate', label: '打卡日期', type: 'date', visible: true, x: 23.7, y: 85.3, scale: 1.6 }
  },

  /*
   * 直向版面（視窗寬 < 高，手機直立）。橫向版面的百分比直接套到直向會「日期被切、元件散落兩側」，
   * 所以另備一組。基準單位 --u 在直向由寬度決定（u = 寬/22），故大小只跟「寬」連動、x 百分比在各種直向寬度下一致；
   * y 百分比以 384×726、360×640、412×915 實測不超出視窗、互不重疊。
   */
  idleP: {
    // 時間置中偏上；日期在時間正下方置中；兩個模組圖示並排在右下角（完整可見）
    time: { id: 'time', label: '時間', type: 'time', visible: true, x: 50, y: 37.5, scale: 2.45 },
    date: { id: 'date', label: '日期', type: 'date', visible: true, x: 50, y: 47.8, scale: 3.5 },
    fpIcon: { id: 'fpIcon', label: '指紋圖示', type: 'icon', visible: true, x: 66, y: 93, scale: 1.45, state: 'standby' },
    faceIcon: { id: 'faceIcon', label: '人臉圖示', type: 'icon', visible: true, x: 87, y: 93, scale: 1.45, state: 'standby' }
  },
  confirmP: {
    // 由上而下：徽章 → 名字（大、置中、自動縮放）→ 打卡時間 → 日期，整體垂直置中、左右對稱
    confirmTitle: { id: 'confirmTitle', label: '完成提示', type: 'text', visible: false, x: 50, y: 14, scale: 2.4, text: 'OK，你已完成打卡' },
    confirmName: { id: 'confirmName', label: '員工代稱', type: 'text', visible: true, x: 50, y: 46.5, scale: 3.4, text: '王阿明' },
    confirmBadge: { id: 'confirmBadge', label: '狀態徽章', type: 'badge', visible: true, x: 50, y: 27.5, scale: 3.1, text: '上班', variant: 'in' },
    confirmTime: { id: 'confirmTime', label: '打卡時間', type: 'confirmTime', visible: true, x: 50, y: 64.5, scale: 4.0 },
    confirmDate: { id: 'confirmDate', label: '打卡日期', type: 'date', visible: true, x: 50, y: 73.2, scale: 3.2 }
  },

  /* ───── 實作期預設 ───── */
  behavior: {
    aliasMode: 'alias',
    cooldownSec: 30,
    dayStartHour: 4,
    voice: false, // 預設不開語音播報（要用再到後台打開）
    voiceLang: 'zh-TW',
    voiceTemplate: '{name}，{type}',
    badgeText: { in: '上班', out: '下班', cooldown: '已打卡', unknown: '未登錄' }
  },

  recognition: {
    detectFps: 6,
    idleDetectFps: 2,
    // 辨識迴圈忙碌時間占比上限（%）：100＝不限制；60＝每幀處理完會休息使平均占用不超過 60%（避免裝置發燙；預設 60）
    maxLoadPct: 60,
    // 畫面中有人臉時自動「盡可能快」（受 maxLoadPct 限制），沒人臉回到 detectFps / idleDetectFps
    boostOnFace: true,
    // 相似度 = faceres 向量的 cosine（0..1）。依據與現場調整見 docs/RECOGNITION.md §參數
    matchThreshold: 0.7,
    matchMargin: 0.06,
    minFaceSizePct: 22,
    maxYawDeg: 18,
    maxPitchDeg: 24, // 實機 log：手機放得偏低/偏高時正臉 pitch 常達 -12～-14，原 18 太容易判成「非正臉」
    maxRollDeg: 25,
    // EAR（6 點）：睜眼實測 0.28–0.45、閉眼 0.08–0.17；0.20 對單眼皮/瞇眼者仍留有餘裕
    earMin: 0.2,
    // 左右眼 EAR 差距上限（單眼閉合判斷；建檔流程使用）
    eyeAsymmetryMax: 0.08,
    // 日常打卡閘門的左右眼 EAR 差距上限：實機睜眼時 |L-R| p99 約 0.14（0.08 會擋約 17% 的睜眼幀），故日常用 0.12
    gateEyeAsymmetryMax: 0.12,
    // 視線偏移（單位≈眼睛半寬）：正視實測 ≤ 0.15、眼睛看旁邊 ≥ 0.5
    gazeMaxOffset: 0.3,
    // 眼睛區域亮度標準差下限：睜眼實測 > 20、被墨鏡/黑條遮住 < 5
    eyeMinContrast: 3, // 實機 log：手機前鏡頭睜眼時眼區對比中位數僅 4.5～6.6，原 6 會把睜眼誤判成閉眼
    // locked 期間偵測換人的檢查間隔（毫秒）；0=關閉
    identityRecheckMs: 1500,
    gazeHoldMs: 300,
    // 需大於一個取樣間隔（1000/detectFps≈167ms）才能容忍一幀眨眼/漏幀
    graceMs: 200,
    rearmAbsentMs: 1500,
    unknownCooldownMs: 6000,
    backend: 'auto',
    cameraSource: 'camera',
    camera: { width: 640, height: 480, mirror: true }
  },

  power: {
    dimEnabled: true,
    idleDimMin: 3,
    dimBrightnessPct: 20,
    sleepScheduleEnabled: true,
    sleepStart: '22:00',
    sleepEnd: '07:00',
    sleepShowClock: true,
    sleepClockScale: 2.2,
    sleepShowSeconds: false,
    transition: 'zoom',
    transitionMs: 700,
    transitionCurve: 'soft',
    curveX1: 0.4,
    curveY1: 0,
    curveX2: 0.2,
    curveY2: 1,
    pixelShiftEnabled: true,
    pixelShiftIntervalMin: 7,
    pixelShiftPx: 3,
    wakeLock: true
  },

  admin: { pin: '', longPressMs: 2000 }
};

/** 深拷貝預設值（避免共用參考被意外改動） */
export function cloneDefaults(): Settings {
  return JSON.parse(JSON.stringify(DEFAULT_SETTINGS)) as Settings;
}
