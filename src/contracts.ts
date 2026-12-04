/**
 * FaceClock 共用契約（所有模組以此為準）
 *
 * 規則：
 *  - 只能「新增」欄位，不可改名／刪除既有欄位（其他模組正依賴它們）。
 *  - 新增欄位請同步在 src/config/defaults.ts 補預設值。
 *  - 本檔只放型別，不放執行期程式碼（執行期共用函式請放 src/core/*）。
 */

export type Unsub = () => void;

export type DeepPartial<T> = {
  [K in keyof T]?: T[K] extends (infer U)[] ? U[] : T[K] extends object ? DeepPartial<T[K]> : T[K];
};

/* ════════════════════════ 領域模型 ════════════════════════ */

/** 辨識來源。目前只有 face；finger 為日後預留（UI 右下角已保留圖示）。 */
export type RecognitionSource = 'face' | 'finger' | 'manual';
export type PunchType = 'in' | 'out';

export interface Employee {
  /** 本機 UUID（crypto.randomUUID） */
  id: string;
  /** 原名，例：王阿明 / Samantha 示範 */
  name: string;
  /** 代稱，例：阿明。空字串或 undefined 代表沒有代稱 */
  alias?: string;
  /** false = 停用（不參與比對、不出現在名單預設視圖） */
  active: boolean;
  /** 1..N 筆人臉特徵向量（@vladmandic/human faceres，通常 1024 維；長度以 embeddingDim 為準） */
  embeddings: number[][];
  embeddingModel: string;
  /** 建檔時的小縮圖 (jpeg dataURL, ≤ 96px)，僅供後台辨識是誰；匯出預設不含 */
  thumb?: string;
  createdAt: number;
  updatedAt: number;
}

export interface PunchRecord {
  /** UUID */
  id: string;
  employeeId: string;
  /** 打卡當下的原名快照（員工之後改名/刪除，紀錄仍可讀） */
  employeeName: string;
  employeeAlias?: string;
  type: PunchType;
  /** epoch ms（打卡當下） */
  ts: number;
  source: RecognitionSource;
  /** 比對相似度 0..1（手動模擬為 1） */
  score: number;
  deviceId: string;
  /** 是否由後台「模擬打卡」產生 */
  simulated?: boolean;
}

/** 辨識來源（face / finger）送出的統一事件 */
export interface RecognitionEvent {
  source: RecognitionSource;
  ts: number;
  /** null = 通過「正臉＋睜眼＋凝視」閘門，但比對不到任何員工（未登錄） */
  employeeId: string | null;
  /** 與最佳候選的相似度 0..1 */
  score: number;
  /** 未登錄時最接近的候選（僅供除錯/telemetry） */
  bestCandidateId?: string;
}

export type PunchOutcome =
  | { kind: 'punched'; record: PunchRecord; employee: Employee }
  | { kind: 'cooldown'; employee: Employee; lastPunch: PunchRecord; remainingMs: number; totalMs: number }
  | { kind: 'unknown'; score: number };

/* ════════════════════════ 設定 (Settings) ════════════════════════ */

export type ModuleState = 'standby' | 'sensing' | 'success' | 'error' | 'uninstalled';

export interface LayoutItem {
  id: string;
  label: string;
  type: 'time' | 'date' | 'icon' | 'text' | 'badge' | 'confirmTime';
  visible: boolean;
  /** 中心點座標，視窗寬/高的百分比 (0–100) */
  x: number;
  y: number;
  /** 相對基準尺寸的倍率（基準單位 --u 由 kiosk 樣式定義） */
  scale: number;
  text?: string;
  variant?: 'in' | 'out' | 'cooldown' | 'unknown';
  state?: ModuleState;
}

export interface Settings {
  version: 1;
  theme: 'light' | 'dark';

  /* —— 以下區段為外觀基準設定 —— */
  timeConfig: {
    hour12: boolean;
    secondsScale: number;
    /** 小時是否補零：true=「06:05」；false=「6:05」（24 小時制個位數呈現）。預設 true */
    hourPad?: boolean;
  };
  dateConfig: { separator: '/' | '-' | '.'; weekdayStyle: 'zhou_zh' | 'xingqi_zh' | 'none'; showYear: boolean };
  iconConfig: { errorBadgeScale: number };
  nameConfig: { font: 'sans' | 'serif' | 'rounded'; autoFit: boolean };
  confirmBg: { style: 'edge-aura' | 'solid' | 'none'; intensity: number };
  progressBar: {
    position: 'bottom' | 'top';
    thickness: number;
    opacity: number;
    glow: number;
    glowSoftness: number;
    glowOpacity: number;
    /** 確認畫面顯示秒數（3–15），同時是倒數進度條時長 */
    duration: number;
    /**
     * 倒數進度條的走法。'fill' = 由左往右逐漸填滿（預設）；'drain-ltr' = 滿格開始、由左往右逐漸消退；
     * 'drain-rtl' = 滿格開始、由右往左逐漸消退（舊版行為）
     */
    direction?: 'fill' | 'drain-ltr' | 'drain-rtl';
  };
  idle: {
    time: LayoutItem;
    date: LayoutItem;
    fpIcon: LayoutItem;
    faceIcon: LayoutItem;
  };
  confirm: {
    confirmTitle: LayoutItem;
    confirmName: LayoutItem;
    confirmBadge: LayoutItem;
    confirmTime: LayoutItem;
    confirmDate: LayoutItem;
  };
  /**
   * 直向（視窗寬 < 高）專用版面，結構與 idle / confirm 相同。選填：沒有時回退成橫向版面（idle / confirm）。
   * 預設值（DEFAULT_SETTINGS）提供為手機直向設計的版面，所以舊設定升級時會自動帶入。
   */
  idleP?: Settings['idle'];
  confirmP?: Settings['confirm'];

  /* —— 行為（負責：domain / kiosk） —— */
  behavior: {
    /** 優先顯示代稱 / 一律顯示原名 */
    aliasMode: 'alias' | 'name';
    /** 防重複打卡冷卻秒數（15 / 30 / 60，允許自訂 5–300） */
    cooldownSec: number;
    /** 每日換日小時：此時間之前的打卡仍視為前一天（用於判斷「今天第一筆 = 上班」），預設 4 */
    dayStartHour: number;
    voice: boolean;
    voiceLang: string;
    /** 語音文字模板，{name} {type} 會被取代；type = 上班 / 下班 */
    voiceTemplate: string;
    badgeText: { in: string; out: string; cooldown: string; unknown: string };
  };

  /* —— 辨識（負責：recognition） —— */
  recognition: {
    /** AI 偵測頻率（幀/秒，1–30）。沒有人臉時的基準；有人臉時若開啟 boostOnFace 會盡可能快。推論比 1/fps 慢時自動背靠背（降頻） */
    detectFps: number;
    /** 休眠／調暗時降頻（0.5–30），仍要能偵測到人臉靠近喚醒 */
    idleDetectFps: number;
    /**
     * [recognition 新增，選填] 辨識迴圈「忙碌時間占比」上限（10–100，預設 100）。
     * 例如 80＝每幀處理完會休息，使平均占用不超過 80%（避免把 CPU/GPU 吃滿而發燙）；100＝不限制。
     * 套用在所有頻率（含 boostOnFace 全速）。
     */
    maxLoadPct?: number;
    /**
     * [recognition 新增，選填] 畫面中有人臉（閘門非 no-face 且非 locked）時，自動以「盡可能快（受 maxLoadPct 限制）」
     * 運行，沒有人臉時回到 detectFps / idleDetectFps。預設 true。
     */
    boostOnFace?: boolean;
    /** 相似度門檻 0..1（越高越嚴格）。現場光線差時可微調 */
    matchThreshold: number;
    /** 最佳候選需領先第二名至少這麼多，否則視為不確定（避免兩人長得像時誤認） */
    matchMargin: number;
    /** 臉框高度占畫面高度的最小百分比（太遠＝路過，忽略） */
    minFaceSizePct: number;
    maxYawDeg: number;
    maxPitchDeg: number;
    maxRollDeg: number;
    /** 睜眼門檻（EAR，Eye Aspect Ratio） */
    earMin: number;
    /** 左右眼 EAR 差距上限（超過視為單眼閉合/瞇眼）；預設 0.08，範圍 0.02–0.3 */
    eyeAsymmetryMax?: number;
    /**
     * [眼睛檢測 新增，選填] 「日常刷臉打卡閘門」的左右眼 EAR 差距上限（|L−R| 超過視為單眼閉合/眨單眼）；
     * 未設定用 0.12（實機統計睜眼時 |L−R| p99≈0.14，0.08 會擋掉約 17% 的睜眼幀）。範圍 0.02–0.3。
     * 建檔流程仍用 eyeAsymmetryMax（較嚴）。左右各自 EAR < earMin 也一律不通過。
     */
    gateEyeAsymmetryMax?: number;
    /** 視線偏移上限（0 = 正視鏡頭；越小越嚴格），定義見 recognition 模組註解 */
    gazeMaxOffset: number;
    /**
     * [recognition 新增，選填] 兩眼區域亮度標準差下限（0..255）；低於視為眼睛被遮住（墨鏡/黑條），不觸發。
     * 太暗/逆光導致一直不觸發時可調低；預設 6。
     */
    eyeMinContrast?: number;
    /**
     * [recognition 新增，選填] 已觸發（locked）且畫面中仍有臉時，每隔這麼多毫秒檢查一次「是不是換人了」
     * （A 打完卡還站著、B 貼上來接替）。預設 1500；0 = 關閉。慢裝置會自動拉長。
     */
    identityRecheckMs?: number;
    /** 三條件須「連續」成立的毫秒數（spec: 200–400，預設 300） */
    gazeHoldMs: number;
    /** 保持期間允許的瞬間漏幀/眨眼容忍毫秒數 */
    graceMs: number;
    /** 觸發一次後，需「臉離開」至少這麼久才重新武裝（防同一人站著一直觸發） */
    rearmAbsentMs: number;
    /** 未登錄的人連續觸發之間的最小間隔（避免紅畫面一直閃） */
    unknownCooldownMs: number;
    /** 'webgpu' 為 [recognition 新增]（實驗性；不在 auto 順序內，只能手動指定，效能檢測會實測） */
    backend: 'auto' | 'webgl' | 'wasm' | 'cpu' | 'webgpu';
    /** 'camera' = 前鏡頭；'mock' = 合成鏡頭（等同 ?mockCam=1） */
    cameraSource: 'camera' | 'mock';
    camera: { width: number; height: number; mirror: boolean };
  };

  /* —— 電源 / 防烙印（負責：power） —— */
  power: {
    dimEnabled: boolean;
    /** 無人/無觸控閒置幾分鐘後套用調暗遮罩 */
    idleDimMin: number;
    /** 調暗後的螢幕亮度百分比（10–30 建議） */
    dimBrightnessPct: number;
    sleepScheduleEnabled: boolean;
    /** "HH:mm"，可跨午夜（22:00 → 07:00） */
    sleepStart: string;
    sleepEnd: string;
    /** 休眠時是否保留微弱時鐘（false = 全黑） */
    sleepShowClock: boolean;
    /** 待機（休眠/調暗）時畫面正中間時鐘的縮放倍率（1 = 舊版大小）。預設 2.2 */
    sleepClockScale?: number;
    /** 待機時鐘是否也顯示秒數（大小連動 timeConfig.secondsScale）。需 sleepShowClock 開啟才有作用。預設 false */
    sleepShowSeconds?: boolean;
    /** 進入/離開待機的轉場動畫。預設 'zoom' */
    transition?: 'zoom' | 'pulse' | 'iris' | 'blur' | 'none';
    /** 轉場時長（ms，300–1500）。預設 700 */
    transitionMs?: number;
    /** 轉場曲線（速度變化）：soft 柔順 / ease 緩入緩出 / out 快進慢收 / spring 彈性 / linear 等速 / custom 自訂貝茲曲線。預設 'soft' */
    transitionCurve?: 'soft' | 'ease' | 'out' | 'spring' | 'linear' | 'custom';
    /** 自訂貝茲曲線的兩個控制點（x1,y1,x2,y2；x 0–1、y −1–2）。transitionCurve = 'custom' 時使用 */
    curveX1?: number;
    curveY1?: number;
    curveX2?: number;
    curveY2?: number;
    pixelShiftEnabled: boolean;
    /** 像素微移間隔（分鐘，5–10） */
    pixelShiftIntervalMin: number;
    /** 微移幅度（px，2–4） */
    pixelShiftPx: number;
    wakeLock: boolean;
  };

  admin: {
    /** 空字串 = 不需 PIN。長按時間 2 秒（預設）進入後台 */
    pin: string;
    longPressMs: number;
  };
}

/* ════════════════════════ 服務介面 ════════════════════════ */

export interface SettingsStore {
  get(): Settings;
  /** 深度合併；回傳合併後設定 */
  set(patch: DeepPartial<Settings>): Settings;
  replace(next: Settings): void;
  reset(): void;
  subscribe(cb: (s: Settings) => void): Unsub;
  exportJSON(): string;
  importJSON(json: string): { ok: true } | { ok: false; error: string };
}

export interface Logger {
  debug(tag: string, msg: string, data?: unknown): void;
  info(tag: string, msg: string, data?: unknown): void;
  warn(tag: string, msg: string, data?: unknown): void;
  error(tag: string, msg: string, data?: unknown): void;
  /** 高頻遙測（FPS/角度/EAR/分數…），實作端必須自行節流 */
  telemetry(tag: string, data: Record<string, unknown>): void;
}

export interface PunchQuery {
  from?: number;
  to?: number;
  employeeId?: string;
  limit?: number;
  /** 預設 desc（新→舊） */
  order?: 'asc' | 'desc';
}

export interface DbDump {
  version: 1;
  exportedAt: number;
  deviceId: string;
  employees: Employee[];
  punches: PunchRecord[];
}

/** IndexedDB 倉儲（employees / punches / meta），資料只存本機 */
export interface Repository {
  listEmployees(opts?: { includeInactive?: boolean }): Promise<Employee[]>;
  getEmployee(id: string): Promise<Employee | undefined>;
  putEmployee(e: Employee): Promise<void>;
  deleteEmployee(id: string): Promise<void>;

  addPunch(r: PunchRecord): Promise<void>;
  updatePunch(id: string, patch: Partial<PunchRecord>): Promise<void>;
  getLastPunch(employeeId: string): Promise<PunchRecord | undefined>;
  listPunches(q?: PunchQuery): Promise<PunchRecord[]>;
  /** 打卡紀錄總筆數 */
  countPunches(): Promise<number>;
  clearPunches(): Promise<void>;
  clearAll(): Promise<void>;

  getMeta<T = unknown>(key: string): Promise<T | undefined>;
  setMeta(key: string, value: unknown): Promise<void>;

  exportAll(opts?: { includeThumbs?: boolean }): Promise<DbDump>;
  importAll(dump: DbDump, mode: 'merge' | 'replace'): Promise<{ employees: number; punches: number }>;

  /** 任何寫入後觸發（UI 重繪用，需節流由訂閱端處理） */
  onChange(cb: (kind: 'employees' | 'punches') => void): Unsub;
}

/* ———— 打卡服務 ———— */
export interface PunchService {
  /**
   * 處理一次辨識事件：
   *  - employeeId=null → unknown
   *  - 冷卻內 → cooldown（不寫入、不切換狀態）
   *  - 否則決定上/下班（切換）→ 寫入本機 IndexedDB → 回傳 punched。
   */
  handleRecognition(ev: RecognitionEvent): Promise<PunchOutcome>;
  /** 後台「模擬打卡」：不經辨識，其餘規則（含冷卻）相同，record.simulated=true */
  simulate(employeeId: string, opts?: { ignoreCooldown?: boolean; type?: PunchType }): Promise<PunchOutcome>;
  /**
   * 備援手動打卡（鏡頭壞了 / 連不上、指紋模組沒接時）：不經辨識，source='manual'，非模擬。
   * 類型一律「與上一筆相反」：上一筆是上班 → 下班；上一筆是下班（或還沒打過）→ 上班。冷卻規則照常。
   */
  manualPunch(employeeId: string): Promise<PunchOutcome>;
  /** 預測此刻該員工下一次打卡的類型（含換日規則），不寫入 */
  nextTypeFor(employeeId: string, now?: number): Promise<PunchType>;
}

/* ———— 語音 ———— */
export interface Speech {
  readonly available: boolean;
  speak(text: string): void;
  cancel(): void;
  /** 需在使用者手勢內呼叫一次以解鎖（kiosk 的「點擊開始」） */
  unlock(): void;
}

/* ———— 辨識 ———— */
export type GateState =
  | 'no-face' // 畫面無人臉
  | 'far' // 有臉但太遠/太小（路過）
  | 'not-frontal' // 側臉/低頭
  | 'eyes-closed'
  | 'not-gazing' // 正臉睜眼但眼球沒看鏡頭
  | 'holding' // 三條件成立，累計保持時間中
  | 'matching' // 保持夠久，正在做 1:N 比對
  | 'locked'; // 已觸發，需等臉離開才重新武裝

export interface RecognitionTelemetry {
  ts: number;
  fps: number;
  inferenceMs: number;
  faceCount: number;
  /** 臉框高度占畫面高度 % */
  faceSizePct: number;
  yawDeg: number;
  pitchDeg: number;
  rollDeg: number;
  earL: number;
  earR: number;
  /** 視線偏移（0 = 正視鏡頭） */
  gazeOffset: number;
  frontal: boolean;
  eyesOpen: boolean;
  gazing: boolean;
  gateState: GateState;
  /** 三條件連續成立已累積毫秒數 */
  holdMs: number;
  lastScore?: number;
  lastCandidateId?: string;
  backend: string;
  /** [recognition 新增] 多人同框導致不觸發（此時 gateState 為 'far'） */
  multiFace?: boolean;
  /** [recognition 新增] 兩眼 EAR 平均 */
  ear?: number;
  /** [recognition 新增] 兩眼區域亮度標準差（較小者，0..255）；眼睛被遮住時接近 0。只量最大那張臉 */
  eyeContrast?: number;
  /** [recognition 新增，選填] 迴圈配速狀態（見 recognition/pacing.ts）：目前幀率由誰決定 */
  pace?: PaceInfo;
  /** 視線偏移的水平 / 垂直分量（兩眼平均、已扣偏差與姿態補償；單位＝眼睛半寬；無法判斷為 9.99）。UI 用來指出是橫向還是縱向沒對準 */
  gazeH?: number;
  gazeV?: number;
  /** 目前是否正處於「被容忍的一次中斷」（眨眼/漏幀）：gateState 仍為 holding，但這一幀有條件不成立 */
  graceActive?: boolean;
  /** 保持累計中「成立」的取樣數 / 觸發所需最少取樣數（minHoldSamples）。時間滿了但取樣數不足時仍會停在 holding */
  holdSamples?: number;
  needSamples?: number;
  /** [眼睛檢測 新增，選填] 左右眼 EAR 差 |L−R| */
  eyeAsym?: number;
  /** [眼睛檢測 新增，選填] 眼睛判定結果：哪一眼不合格 + 原因（ok 時為 undefined） */
  eyeFail?: { left: boolean; right: boolean; reason: 'closed' | 'squint' | 'asymmetry' | 'unknown' };
}

/** [recognition 新增] 推論迴圈的配速資訊（telemetry.pace） */
export interface PaceInfo {
  /** 目前的目標幀率（boosted 時為 0 = 不限，只受 maxLoadPct / 推論速度限制） */
  targetFps: number;
  /** 是否正處於「有人臉 → 全速」 */
  boosted: boolean;
  /** 每幀平均忙碌毫秒（取幀＋推論＋閘門，不含休息；EMA） */
  busyMs: number;
  /** 實際幀率主要受誰限制：setting=偵測頻率設定、inference=推論速度（背靠背）、load=最大佔用比例 */
  limit: 'setting' | 'inference' | 'load';
  /** 目前套用的最大佔用比例（10–100） */
  maxLoadPct: number;
}

/* ———— 效能檢測（[recognition 新增]；後台「效能檢測」分頁使用） ———— */
export type BenchBackend = 'webgl' | 'webgpu' | 'wasm' | 'cpu';

export interface BenchmarkProgress {
  phase: 'prepare' | 'load' | 'warmup' | 'measure' | 'restore' | 'done';
  /** 目前測試的後端（prepare / restore / done 可能沒有） */
  backend?: BenchBackend;
  /** 第幾個後端（1 起算）/ 總共幾個 */
  index: number;
  total: number;
  /** measure 階段：已量幾幀 / 預計幾幀 */
  frame?: number;
  frames?: number;
  message: string;
}

export interface BenchmarkOptions {
  /** 要測的後端（預設：webgl / webgpu / wasm / cpu；不可用者會標示「不支援（原因）」） */
  backends?: BenchBackend[];
  /** 正式量測幀數（預設 24） */
  frames?: number;
  /** 暖機幀數（預設 3；不計入統計） */
  warmupFrames?: number;
  /** 單一後端最多花多少毫秒量測（預設 25000；慢裝置會提早結束並標示 truncated） */
  maxMsPerBackend?: number;
  onProgress?: (p: BenchmarkProgress) => void;
}

export interface BackendBenchResult {
  backend: BenchBackend;
  supported: boolean;
  /** supported=false 時的原因（zh-TW） */
  reason?: string;
  /** 載入模型＋首次暖機（編譯 shader）耗時 ms */
  loadMs?: number;
  /** 實際量到的幀數（可能少於要求：超過 maxMsPerBackend 或被取消） */
  frames: number;
  avgMs?: number;
  medianMs?: number;
  p95Ms?: number;
  minMs?: number;
  maxMs?: number;
  /** 1000 / avgMs */
  fps?: number;
  /** 量測畫面中偵測到的臉數（0 代表沒有臉，數字不具代表性） */
  faces?: number;
  /** 因時間上限或取消而提早結束 */
  truncated?: boolean;
  /** 是否為檢測前正在使用的後端 */
  current?: boolean;
}

export interface BenchmarkReport {
  startedAt: number;
  durationMs: number;
  /** 量測用畫面：camera=真實相機畫面（含人臉）、sample=內建測試人臉 */
  input: 'camera' | 'sample';
  inputNote?: string;
  inputSize?: string;
  /** 檢測前使用的後端 */
  current: string;
  cancelled: boolean;
  results: BackendBenchResult[];
  /** 檢測完成後是否「不需要重新載入模型」就還原（false = 開過暫時實例，已重新載入模型並回到原本後端；兩者結果都是已還原） */
  restored: boolean;
  /** 檢測結束後實際使用的後端（正常 = current；原後端重新載入失敗時才會不同） */
  backendAfter?: string;
}

export type RecognitionRunState = 'stopped' | 'loading' | 'running' | 'error';

export type EnrollFailReason =
  | 'no-face'
  | 'multi-face'
  | 'not-frontal'
  | 'too-small'
  | 'eyes-closed'
  | 'low-quality'
  | 'not-running';

export interface EnrollmentCapture {
  ok: boolean;
  reason?: EnrollFailReason;
  /** 人類可讀的提示（zh-TW） */
  hint?: string;
  embedding?: number[];
  /** 96px 縮圖 jpeg dataURL */
  thumb?: string;
  quality?: { yawDeg: number; pitchDeg: number; faceSizePct: number; ear: number; score: number };
}

/** 合成鏡頭控制（?mockCam=1）。實機不存在，測試用。 */
export interface MockCameraControl {
  /** 可用場景 id（內建 'empty'；其餘由使用者自備的場景清單決定） */
  scenes(): string[];
  setScene(id: string): Promise<void>;
  currentScene(): string;
}

export interface RecognitionService {
  readonly runState: RecognitionRunState;
  readonly errorMessage?: string;
  start(): Promise<void>;
  stop(): void;
  /** 是否把通過閘門的事件送給打卡流程。後台開啟時設 false（仍持續 telemetry 供調參/建檔） */
  setPunchEnabled(enabled: boolean): void;
  /** 重新載入員工特徵到記憶體比對庫（員工異動後呼叫；可選：由 Repository.onChange 自動觸發） */
  reloadGallery(): Promise<void>;
  /** 'active' 以 detectFps 偵測；'idle'（調暗/休眠時）降頻到 idleDetectFps，但仍要能偵測臉靠近以喚醒 */
  setDetectMode(mode: 'active' | 'idle'): void;
  /**
   * [recognition 新增，選填] 效能檢測：暫停辨識打卡 → 逐一量測各運算後端的推論時間 → 還原原本後端與辨識狀態。
   * 檢測期間不會發出任何 RecognitionEvent、不會關閉相機；完成/取消/例外後一定還原。同時只能跑一個。
   */
  runBenchmark?(opts?: BenchmarkOptions): Promise<BenchmarkReport>;
  /** [recognition 新增，選填] 取消進行中的效能檢測（沒有在跑則不做事） */
  cancelBenchmark?(): void;
  /** [recognition 新增，選填] 是否正在效能檢測 */
  isBenchmarking?(): boolean;

  onEvent(cb: (ev: RecognitionEvent) => void): Unsub;
  onTelemetry(cb: (t: RecognitionTelemetry) => void): Unsub;
  onRunState(cb: (s: RecognitionRunState, message?: string) => void): Unsub;
  /** 右下角人臉圖示狀態：standby 淡綠 / sensing 藍脈衝 / success 鮮綠發光 / error 紅色驚嘆號 */
  onModuleState(cb: (s: ModuleState) => void): Unsub;
  readonly moduleState: ModuleState;

  /** 取目前畫面一張可用臉的特徵（建檔用）。失敗回傳 reason + hint。 */
  captureEnrollment(): Promise<EnrollmentCapture>;
  /** 供後台預覽的視訊元素（可 appendChild 到後台；沒有則 null）。回傳的是同一個元素，不可 stop 它。 */
  getPreviewElement(): HTMLVideoElement | HTMLCanvasElement | null;
  /** 最近一次推論的臉框（0..1 正規化），供預覽疊圖 */
  getLastFaceBox(): { x: number; y: number; w: number; h: number } | null;
  /** 最近一次推論的臉部網格（檢測模式的 3D 臉部掃描用）；無臉回傳 null。必須是輕量取用（不得複製大陣列到每幀）。 */
  getLastMesh(): FaceMeshSnapshot | null;
  /** 臉部三角網格索引（每 3 個一組；來自 human.faceTriangulation），載入模型後才有 */
  getMeshTriangles(): ArrayLike<number> | null;
  /**
   * 開關「臉部網格擷取」。關閉時（預設）getLastMesh() 回傳 null 且推論迴圈零額外成本；
   * 檢測模式開啟時才打開。多個使用者請自行成對開關（目前只有檢測模式使用）。
   */
  setMeshCapture?(enabled: boolean): void;
  /** 目前是否把通過閘門的事件送給打卡流程（檢測模式要記住開啟前的值、關閉時還原） */
  getPunchEnabled?(): boolean;
  /**
   * 每處理完一幀就通知一次（僅 setMeshCapture(true) 時）：有臉傳「顯示座標」快照，無臉傳 null。
   * 傳入的快照與 getLastMesh() 是同一個可重用物件，請在回呼內讀完、不要持有。
   */
  onMesh?(cb: (m: FaceMeshSnapshot | null) => void): Unsub;
  /**
   * 每次「閘門通過並完成 1:N 比對」就通知一次（不論 setPunchEnabled 是否為 true、不論未登錄冷卻），
   * 供檢測模式在「僅檢測（不打卡）」時也能顯示 OK / 未登錄回饋。
   */
  onMatchResult?(cb: (r: MatchResultInfo) => void): Unsub;
  readonly mock: MockCameraControl | null;
  /** 目前載入的模型資訊（診斷頁用） */
  diagnostics(): {
    backend: string;
    modelsLoaded: boolean;
    cameraLabel?: string;
    resolution?: string;
    humanVersion?: string;
    /** [recognition 新增] 以下皆為選填的診斷補充 */
    cameraSource?: 'camera' | 'mock';
    fps?: number;
    inferenceMs?: number;
    /** 目前記憶體比對庫的員工數 / 向量數 */
    galleryEmployees?: number;
    galleryVectors?: number;
    /** tfjs 目前 tensor 數（偵測記憶體洩漏用） */
    tensors?: number;
  };
}

/* ———— Kiosk UI ———— */
export type ConfirmVariant = 'in' | 'out' | 'cooldown' | 'unknown';

export interface ConfirmViewModel {
  variant: ConfirmVariant;
  /** 已套用「代稱/原名」偏好後要顯示的名字；unknown 時為空字串 */
  name: string;
  /** 徽章文字（上班/下班/已打卡/未登錄；來自 Settings.behavior.badgeText） */
  badgeText: string;
  /** 打卡時間 epoch ms（cooldown 時為「上一筆打卡」時間） */
  ts: number;
  /** 畫面顯示總時長 ms（通常 = progressBar.duration * 1000）。<= 0 表示「常駐不自動消失」（版面編輯預覽用，需 hideConfirm） */
  durationMs: number;
  /** 僅 variant === 'cooldown'：剩餘冷卻與總冷卻（用於倒數數字，只可局部更新節點） */
  cooldown?: { remainingMs: number; totalMs: number };
}

export interface KioskUI {
  mount(root: HTMLElement): void;
  unmount(): void;
  /** 顯示確認畫面；若已在顯示中則「取代」內容並重啟倒數，期滿自動淡出回常駐畫面 */
  showConfirm(vm: ConfirmViewModel): void;
  hideConfirm(): void;
  isConfirmVisible(): boolean;
  setModuleState(which: 'face' | 'finger', state: ModuleState): void;
  /** 長按時間 N 秒（Settings.admin.longPressMs）觸發 */
  onAdminGesture(cb: () => void): Unsub;
  /** 任何觸控/點擊（電源模組據以喚醒） */
  onTouch(cb: () => void): Unsub;
  /** 「點擊開始」覆蓋層：解鎖全螢幕/語音/WakeLock，回傳使用者點擊的 promise */
  showStartGate(opts: { message?: string }): Promise<void>;
  /** 供 power 模組設定像素微移（只移動常駐畫面的時間/日期元件） */
  setPixelShift(dx: number, dy: number): void;
  /** 供 power 模組：非活動畫面（調暗遮罩/休眠）掛載點 */
  readonly overlayHost: HTMLElement;
}

export type PowerMode = 'active' | 'dim' | 'sleep';
export interface PowerManager {
  start(): void;
  stop(): void;
  readonly mode: PowerMode;
  /** presence = 偵測到人臉靠近；touch = 觸控；punch = 剛打卡 */
  notifyActivity(kind: 'presence' | 'touch' | 'punch'): void;
  onMode(cb: (m: PowerMode) => void): Unsub;
  /** 測試用：強制模式（null = 回到自動） */
  forceMode(m: PowerMode | null): void;
  /**
   * 後台「測試像素微移」用：把時間/日期放大 amplify 倍位移一段時間（預設 10 倍、4 秒）示範方向與感覺，
   * 結束後回到實際的微移位置。回傳實際示範位移 px，方便 UI 說明。
   */
  previewPixelShift?(amplify?: number, durationMs?: number): { dx: number; dy: number };
}

/* ———— 應用程式內容（DI） ———— */
export interface AppContext {
  deviceId: string;
  settings: SettingsStore;
  log: Logger;
  db: Repository;
  punch: PunchService;
  speech: Speech;
  recognition: RecognitionService;
  kiosk: KioskUI;
  power: PowerManager;
  bus: EventBus;
  /** 開啟/關閉後台（由 main 提供，後台內的「關閉」按鈕呼叫） */
  admin: AdminController;
  /** 版面編輯模式：直接在畫面上拖曳/縮放元件（見 src/ui/edit） */
  layoutEditor: LayoutEditorController;
  /** 檢測模式：全螢幕顯示相機、3D 臉部網格與辨識狀態（見 src/ui/detect） */
  detect: DetectController;
}

export interface LayoutEditorController {
  /** scope：要編輯的畫面。'idle'=常駐畫面；'confirm'=確認畫面（會顯示一個不會自動消失的範例確認畫面） */
  open(scope?: 'idle' | 'confirm'): void;
  close(): void;
  isOpen(): boolean;
}

export interface DetectController {
  /** punchEnabled=false 表示「僅檢測，不打卡」。預設 true（照常打卡，OK 時有回饋） */
  open(opts?: { punchEnabled?: boolean }): void;
  close(): void;
  isOpen(): boolean;
}

/** 臉部網格快照（座標皆為「顯示座標」0..1，已含 camera.mirror 鏡像；z 為相對深度，約 -0.5..0.5，越小越靠近鏡頭） */
export interface FaceMeshSnapshot {
  ts: number;
  /** 長度 = 點數 × 3 的 [x,y,z,...]（468 點；若有虹膜則 478 點） */
  points: ArrayLike<number>;
  box: { x: number; y: number; w: number; h: number };
  irisL?: { x: number; y: number };
  irisR?: { x: number; y: number };
  yawDeg: number;
  pitchDeg: number;
  rollDeg: number;
  /** 來源畫面寬/高（x、y 皆為相對寬高的比例，畫成等比例圖形時需要） */
  frameAspect?: number;
}

/** 一次 1:N 比對的結果（見 RecognitionService.onMatchResult） */
export interface MatchResultInfo {
  ts: number;
  /** null = 未登錄（沒有達到門檻或領先差距不足） */
  employeeId: string | null;
  /** 與最佳候選的相似度 0..1 */
  score: number;
  bestCandidateId?: string;
  /** 是否真的發出了 RecognitionEvent（setPunchEnabled(false) 或未登錄冷卻內為 false） */
  emitted: boolean;
}

export interface AdminController {
  open(tabId?: string): void;
  close(): void;
  isOpen(): boolean;
  /** 暫時隱藏後台 ms 毫秒，讓人看到底下的 kiosk 畫面（預覽確認畫面/調暗/圖示狀態用），時間到自動還原 */
  peek(ms: number): void;
}

/** 輕量事件匯流排（見 src/core/event-bus.ts） */
export interface AppEvents {
  'punch:outcome': { outcome: PunchOutcome; ev?: RecognitionEvent };
  'confirm:shown': ConfirmViewModel;
  'settings:changed': Settings;
  'recognition:event': RecognitionEvent;
  'power:mode': PowerMode;
  'admin:opened': { tabId?: string };
  'admin:closed': Record<string, never>;
  /** 檢測模式開啟 / 關閉（關閉時 recognition 的 punch / mesh 設定已還原；主程式可據此重新開啟後台） */
  'detect:opened': { punchEnabled: boolean };
  'detect:closed': Record<string, never>;
}
export interface EventBus {
  on<K extends keyof AppEvents>(type: K, cb: (payload: AppEvents[K]) => void): Unsub;
  emit<K extends keyof AppEvents>(type: K, payload: AppEvents[K]): void;
}

/* ———— 後台分頁 ———— */
export interface AdminTab {
  id: string;
  title: string;
  /** 單一字元或簡短文字圖示 */
  icon?: string;
  /** 掛載到 container；回傳卸載函式（清 timer/訂閱）。切換分頁/關閉後台時呼叫 */
  mount(container: HTMLElement, ctx: AppContext): void | (() => void);
}
