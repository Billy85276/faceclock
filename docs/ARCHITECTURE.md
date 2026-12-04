# FaceClock 架構

> 共用型別契約：`src/contracts.ts`。預設設定：`src/config/defaults.ts`。資料（員工、人臉向量、打卡紀錄）只存在本機，沒有任何同步或上傳功能。

## 1. 技術選型

| 項目 | 選擇 | 理由 |
| --- | --- | --- |
| 框架 | Vite + Vanilla TypeScript（無 UI 框架） | 零依賴、打包最輕、手機載入快 |
| AI 人臉 | `@vladmandic/human` 3.x（BlazeFace 偵測 + FaceMesh 468 點 + Iris + FaceRes 描述向量） | 同一套件同時提供 1:N 比對、頭部姿態、虹膜/眼部；模型本機載入，不靠 CDN |
| 儲存 | IndexedDB（`idb`）員工與打卡紀錄；localStorage 存設定 | 全部在本機 |
| 離線 | `vite-plugin-pwa`（Workbox 預快取，含模型檔） | 離線可啟動 |
| 測試 | Vitest（純邏輯）+ playwright-core（E2E，系統 Chrome） | |

## 2. 目錄

```
index.html                    kiosk 入口
vite.config.ts                Vite / PWA 設定（預設只綁 127.0.0.1，FACECLOCK_HOST 可覆寫）
dev/                          開發測試台（harness、沙盒）— 僅 dev 用，不進 build
src/main.ts                   啟動與接線
src/contracts.ts              共用型別
src/config/defaults.ts        預設設定
src/config/settings-store.ts  設定存取、消毒、遷移、匯入匯出
src/core/db.ts                IndexedDB Repository
src/core/punch-service.ts     冷卻 / 上下班切換 / 寫入本機
src/core/export.ts            CSV / JSON 匯出
src/core/display-name.ts      代稱/原名選擇、時間日期格式化（kiosk 與 admin 共用）
src/core/logger.ts            Logger 實作（console 攔截 + 記憶體 ring buffer）
src/core/speech.ts            Web Speech zh-TW
src/core/device-id.ts         裝置 ID
src/recognition/*             human 封裝、相機、MockCamera、閘門狀態機、建檔
src/ui/kiosk/*                常駐畫面、確認畫面、圖示、佈局渲染器
src/power/*                   調暗/休眠排程/像素微移/WakeLock
src/styles/*                  樣式
src/ui/admin/admin-shell.ts   後台外殼：分頁註冊/切換/關閉
src/ui/admin/tabs/*           employees, records, settings, tuning, diagnostics, tools 等分頁
tests/unit/*                  vitest 單元測試
tests/e2e/*                   Playwright E2E（需自行啟動 dev server）
public/models/*               human 模型（僅複製需要的）
public/icons/*                PWA 圖示
docs/*                        文件
```

## 3. 開發原則

1. TypeScript strict。型別檢查：`npx tsc --noEmit`；單元測試：`npx vitest run`。
2. 所有使用者可見文字用**繁體中文（zh-TW）**。介面極簡，避免冗餘文字。
3. 不引用任何外部 CDN / 外部字型 / 外部圖片。字型用系統字型堆疊。
4. 不使用 `eval` / `new Function`，不新增遠端執行任意程式碼的後門。
5. 隱私：員工人臉向量只留在本機 IndexedDB；log 內**不得**寫入向量、縮圖 dataURL、PIN。
6. 目標裝置是效能未知的舊 Android：避免每幀配置大物件、避免每秒重繪整片 DOM、避免 layout thrash。
7. 瀏覽器自動化：`tests/helpers/browser.mjs`（用系統 Chrome，headless，已開 SwiftShader/假相機）；截圖放 `tests/e2e/out/`（已被 .gitignore）。
8. `window.__faceclock`（供 E2E 使用）只在 `import.meta.env.DEV` 為 true 時掛上，正式建置不暴露。

## 4. 辨識流程

```
相機/MockCamera → (detectFps 降頻) human.detect(face+mesh+iris，不含 description)
   → 計算：臉框大小%、yaw/pitch/roll、EAR(左右眼)、視線偏移
   → 閘門狀態機：正臉 ∧ 睜眼 ∧ 凝視 連續成立 ≥ gazeHoldMs（允許 graceMs 內瞬間漏幀）
   → 通過後才跑 description(1024 維向量) → 1:N 比對（threshold + margin）
   → 發出 RecognitionEvent{source:'face', employeeId|null, score}
   → 進入 locked：臉離開 ≥ rearmAbsentMs 才重新武裝（站著不動不會連續觸發）
```

打卡流程：`RecognitionEvent → PunchService.handleRecognition → PunchOutcome → (main 接線) KioskUI.showConfirm + Speech.speak + PowerManager.notifyActivity`，紀錄只寫入本機 IndexedDB。

## 5. UI 版面基準

- 版面座標：`LayoutItem.x/y` 為**中心點**（視窗寬高 %），`scale` 乘上基準單位 `--u`。
- `--u` 的定義：使預設的常駐畫面與確認畫面（3 字名、4 字名、`Alexander`、`Samantha 示範`）在 20:9、19.5:9、16:9 橫版下都不溢出。
- 確認畫面名字若超過可用寬度（`confirmName` 往右到視窗右邊界留白）→ 自動等比縮小字體。
- 冷卻倒數：`font-variant-numeric: tabular-nums`；每秒只改數字節點 `textContent` 與進度條 `transform: scaleX()`，不得重建 DOM。

## 6. 模組公開簽名

```ts
// src/core/device-id.ts
export function getDeviceId(): string;                       // localStorage 持久，格式 "dev-xxxx"；?device=名稱 可覆寫並記住
// src/core/logger.ts
export function initLogging(deviceId: string): { log: Logger };   // 只有 console 與記憶體 ring buffer，不送到任何地方
export function getRingBuffer(): Array<{ ts: number; level: string; tag: string; msg: string }>;   // 最近 300 筆（診斷頁用）

// src/ui/kiosk/index.ts
export function createKioskUI(deps: { settings: SettingsStore; log: Logger }): KioskUI;
// src/ui/kiosk/format.ts  （時間/日期格式，admin 也會用）
export function formatTime(ts: number, cfg: Settings['timeConfig']): { main: string; seconds: string }; // main="09:41"(或 "9:41 PM"), seconds="07"
export function formatDate(ts: number, cfg: Settings['dateConfig']): string;                            // "2026/12/03 週四"
// src/power/index.ts
export function createPowerManager(deps: { settings: SettingsStore; kiosk: KioskUI; log: Logger }): PowerManager;

// src/config/settings-store.ts
export function createSettingsStore(opts?: { storage?: Storage; key?: string }): SettingsStore;
// src/core/db.ts
export function openRepository(opts: { deviceId: string; name?: string }): Promise<Repository>;
// src/core/punch-service.ts
export function createPunchService(deps: { db: Repository; settings: SettingsStore; log: Logger; deviceId: string }): PunchService;
// src/core/speech.ts
export function createSpeech(deps: { settings: SettingsStore; log: Logger }): Speech;
// src/core/display-name.ts
export function pickDisplayName(e: { name: string; alias?: string }, mode: 'alias' | 'name'): string;
// src/core/export.ts
export function punchesToCsv(records: PunchRecord[]): string;       // UTF-8 字串（不含 BOM；downloadText 會處理 BOM）
export function punchesToJson(records: PunchRecord[]): string;
export function exportFilename(prefix: string, ext: 'csv' | 'json', now?: number): string; // faceclock-<prefix>-20261203-101500.csv

// src/recognition/index.ts
export function createRecognitionService(deps: { settings: SettingsStore; db: Repository; log: Logger }): RecognitionService;
```

**辨識事件單一入口**：`main.ts` 把 `recognition.onEvent` 轉成 `bus.emit('recognition:event')`，再由唯一的處理器呼叫 `punch.handleRecognition`。後台「測試工具」可直接 `ctx.bus.emit('recognition:event', {...})` 走完整流程（含確認畫面、語音）。

**Kiosk 圖示規則**：指紋圖示在 `state === 'uninstalled'` 時**隱藏**（設計上允許；避免常駐一個紅色驚嘆號被誤認為壞掉）；網址帶 `?showFp=1` 才顯示成「未安裝」紅底＋右上大驚嘆號（無斜線）供視覺驗收。人臉圖示 `error` 時顯示紅底＋右上大驚嘆號。
