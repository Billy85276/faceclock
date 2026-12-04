# 人臉辨識與「正臉＋睜眼＋凝視」防誤觸閘門（recognition 模組）

> 設計重點：免觸控＋眼球凝視防誤觸、光線/效能未知所以參數可調、合成鏡頭供無相機測試。
> 程式：`src/recognition/*`　測試台：`dev/recognition-harness.html`　測試：`tests/unit/recognition-*.test.ts`

## 1. 一張圖看懂流程

```
相機(getUserMedia 前鏡頭) 或 合成鏡頭(?mockCam=1)
   │  隱藏 <video>，每 1/detectFps 秒取一幀（推論忙碌就丟幀，不排隊）→ 畫到 ≤640px 的工作 canvas
   ▼
human.detect（face detector + mesh 468 點 + iris；description 關閉）
   ▼
每張臉算指標：臉大小% │ yaw/pitch/roll(度) │ EAR(左,右) │ gazeOffset │（最大臉）eyeContrast
   ▼
閘門狀態機 GateMachine（純邏輯、時間可注入）
   no-face → far → (多人同框=far) → not-frontal → eyes-closed → not-gazing
                                  └──── 三條件連續成立 ≥ gazeHoldMs（容忍 1 次 ≤ graceMs 的眨眼）→ holding
   ▼ trigger（只一次）
同一幀再跑一次 human.detect(description 開) → 1024 維向量
   ▼
Matcher：每位員工取多筆向量最高 cosine → 最佳分 ≥ matchThreshold 且 領先第二名 ≥ matchMargin ？
   ├─ 是 → RecognitionEvent{ source:'face', employeeId, score }  ，moduleState=success 1.2 秒
   └─ 否 → RecognitionEvent{ employeeId:null, score, bestCandidateId }（未登錄；unknownCooldownMs 內不重複發）
   ▼
gate = locked：臉「消失或太遠」連續 ≥ rearmAbsentMs 才重新武裝（站著不動不會連續觸發）
```

- **路過 / 側臉 / 低頭整理貨物 / 兩人同框 / 戴墨鏡 / 閉眼 = 靜默忽略**（gate 停在對應的失敗狀態，不跑 description、不發事件）。
- `description`（faceres，最重的模型）**只在閘門通過後跑一次**，一般幀完全不跑。
- `setPunchEnabled(false)`（後台開啟時）：閘門與 telemetry 照常運作（調參/建檔要用），觸發後照樣做比對並更新 `lastScore`，只是**不發事件**。**預設是 true**。

## 2. 檔案地圖

| 檔案 | 內容 |
| --- | --- |
| `index.ts` | 入口 `createRecognitionService({ settings, db, log })` |
| `service.ts` | RecognitionService 實作：推論迴圈、配速、telemetry、事件、建檔、生命週期 |
| `engine.ts` | human 封裝：載入模型（backend 後備鏈）、偵測、description |
| `camera.ts` | 真實相機：約束、自動重連（退避）、繁中錯誤訊息、預覽元素 |
| `mock-camera.ts` | 合成鏡頭（canvas + 場景圖 + 微抖動/雜訊）、`MockCameraControl` |
| `metrics.ts` | **純函式**：臉框、姿態、EAR、視線偏移 |
| `eye-visibility.ts` | 眼睛區域亮度對比（偵測眼睛被遮住） |
| `gate.ts` | **純類別** `GateMachine`：閘門狀態機 |
| `matcher.ts` | **純類別** `Matcher`：1:N 比對 |
| `enroll.ts` | 建檔品質檢查（純函式）＋縮圖 |
| `scripts/copy-models.mjs` | 把需要的模型複製到 `public/models/`（`npm run models`） |

## 3. 指標定義（座標、單位、公式、實測）

所有地標用 `face.meshRaw`（正規化 0..1）乘上畫面寬高換成**像素**再算（4:3 畫面不會把圓壓成橢圓）。

### 3.1 臉大小 `faceSizePct`
網格 468 點的外接框**高度 ÷ 畫面高度 × 100**（不用 detector 的框：它放大 1.4 倍且被正方形化）。路過/太遠 → 小於 `minFaceSizePct` → `far`。
多臉比較用外接框**面積**。

### 3.2 姿態 yaw / pitch / roll（度）
取 human 的 `face.rotation.angle`，**單位是弧度**（已用原始碼與實測確認：內部測試側臉照片 `yaw=-0.487 rad`→`-27.9°`），乘 `180/π`。
- 正 yaw ＝ 鼻子朝影像左邊（臉轉向觀看者的左邊）。
- 注意 human 的角度**偏保守（低估真實角度，約 0.6 倍）**：實測肉眼約 45° 的側臉只量到 28°。所以 `maxYawDeg` 是「human 角度」，請用 telemetry 現場校準，不要當作真實角度。
- 實測正面直視：|yaw| < 5°、|pitch| < 10°；稍微轉頭的棚拍照 9–24°。

### 3.3 EAR（Eye Aspect Ratio）
標準 6 點：`EAR = (|p2−p6| + |p3−p5|) / (2·|p1−p4|)`。

| 眼睛（影像上） | p1（外角） | p4（內角） | p2 / p3（上眼瞼） | p6 / p5（下眼瞼，與 p2/p3 同側配對） |
| --- | --- | --- | --- | --- |
| 左 | 33 | 133 | 160 / 158 | 144 / 153 |
| 右 | 263 | 362 | 385 / 387 | 380 / 373 |

- 實測（棚拍原圖，臉高 ≥ 600px）：睜眼 **0.28–0.45**、皺眉瞇眼 0.24；用力閉眼 **0.08–0.13**；單眼閉（wink）一隻 0.16。
  **但解析度低時差距會縮小**：同一張用力閉眼的照片縮到 640×480 畫面（臉高約 240px，接近實機）後，兩眼 EAR 約一眼 0.1、一眼 0.2–0.35 抖動。所以：
  - **EAR 取最近 3 幀平均**（`EarSmoother`，臉消失重置；telemetry 的 `earL/earR` 是平滑後的值）：單幀抖動被抹平（該照片的單幀通過率 11% → 1%），而一次眨眼（1 幀 0.08、其餘 0.32）平均後仍 ≥ 0.24，等於免費的眨眼容忍。
  - 判定逐眼進行（見下），單眼過低就不通過。
- 日常打卡閘門的睜眼判定為左右眼**各自**檢查（`checkEyes`，`src/recognition/eye-check.ts`）：任一眼 EAR < `earMin` 即不通過（偏低為「瞇眼」、< `earMin×0.7` 為「閉眼」）；另外兩眼差距 |L−R| 超過 `gateEyeAsymmetryMax`（預設 0.12）視為單眼閉合。**不是**取兩眼平均。
- 單眼皮、瞇眼的人 EAR 會比較低（約 0.22–0.28），預設 `earMin=0.20` 還有餘裕；仍不夠就調低到 0.17–0.18。

### 3.4 視線偏移 `gazeOffset`（0 = 正視鏡頭，越大越偏）
虹膜中心：影像左眼 = 點 **473**、影像右眼 = 點 **468**（human 的命名是受試者左右且與 33/263 配對方向相反，已用疊圖確認）。

對每隻眼：
1. 在「眼軸座標」量虹膜相對兩眼角中點的位移（以眼軸 u=左角→右角 為水平、v 為垂直；**自動消除 roll**），除以**眼半寬** → `h`（影像右為正）、`v`（影像下為正）。
2. 扣掉正視時的系統性偏差：`h' = |h − b|`，影像左眼 `b=−0.15`、右眼 `b=+0.15`（人眼的內眼角落在淚阜上，眼角中點比眼珠中心更靠鼻側，所以正視時虹膜相對眼角中點會偏向外側）；`v' = |v − (−0.1)|`。
3. **頭部姿態補償**（頭轉了但眼睛仍看鏡頭＝OK）：眼睛仍看鏡頭而頭轉 yaw 時，虹膜相對眼角中點會位移約 `0.73·sin(yaw)` 眼半寬（眼球半徑 ≈ 12mm、眼寬 ≈ 30mm）。保守取 `0.5·sin(yaw)`（pitch 同理，方向相反）。**取「補償前」與「補償後」兩者較小的偏差**（`min(|x|,|x−comp|)`）——補償方向若估錯，結果只是等於不補償，不會更寬鬆也不會更嚴格。
4. `gazeOffset = hypot( mean(h'左, h'右), 0.6 × mean(v'左, v'右) )`。垂直只佔 0.6 權重（眼瞼遮蔽使垂直虹膜較不可靠，且使用者常看螢幕而非鏡頭）。

**為什麼用「兩眼絕對偏差的平均」而不是「兩眼向量平均」**：實測 iris 模型在極端側視時會有一眼飄到錯的位置（內部測試照片：一眼 +0.33、一眼 −0.42，方向相反）。向量平均會互相抵銷而漏判（≈−0.05 看起來像正視），絕對值平均能抓到（0.5）。
**為什麼沒有採用 `face.rotation.gaze`**：它只用「較近的那隻眼」且只算單眼；實測在同一批照片上對「看旁邊」與「正視」的區分力不如兩眼平均。

實測（17 張照片，數位受試者（含陌生人照片）；640–1024px）：

| 情境 | gazeOffset |
| --- | --- |
| 正視鏡頭（受試者多張、陌生人、CGI） | **0.01 – 0.14** |
| 頭正但眼睛看旁邊 | **0.41 – 0.51** |
| 轉頭 28°（眼睛看鏡頭） | 0.34 – 0.43（同時 yaw 超標，本來就會被擋） |
| 用力閉眼（虹膜無意義） | 0.25 – 0.43（EAR 先擋） |
| 眼睛蓋黑條（虹膜被腦補） | 0.22 – 0.27 ← **接近預設 0.30，所以另有 eyeContrast 把關** |

預設 `gazeMaxOffset=0.30`：正視實測上限 0.14 的 2 倍多，對「眼睛看旁邊」(≥0.4) 仍有餘裕。

### 3.5 眼睛對比 `eyeContrast`（偵測眼睛被遮住）
FaceMesh 在眼睛被墨鏡/黑色遮罩/手擋住時仍會「腦補」出一組看起來合理的眼瞼與虹膜，**EAR 與 gaze 都可能合格**（實測雙眼蓋黑條：EAR 0.23–0.28、gaze 0.22–0.27，原本整個閘門都會通過）。
解法：量兩眼區域（兩眼角＋上下眼瞼的外接框，左右放大 12%、上下至少 3px）的**亮度標準差**，取較小的一隻。真實睜開的眼睛有鞏膜（白）＋虹膜（深）＋睫毛，標準差大；被遮住是一片均勻的暗色。
- 睜眼實測 **> 20**；蓋黑條 **< 5**。門檻 `eyeMinContrast`（預設 **3**；睜眼的實測值依鏡頭與光線而異，手機前鏡頭可能只有 4–7）。低於 → 視為 `eyes-closed`（建檔時回 `low-quality`，提示「看不到眼睛：請拿下墨鏡或遮擋物」）。
- 只量「最大那張臉」，每幀讀兩小塊像素（約 1000 個像素），成本可忽略。
- 太暗/逆光導致眼睛區域也變成一片暗 → 一直不觸發時，可把 `eyeMinContrast` 調低（例如 2–3），或改善光線。

### 3.6 「眼睛亂飄、歪頭，三個還是綠勾」調查

**結論：不是程式 fail-open，是「門檻偏寬」＋「狀態語意誤導」＋「UI 沒標數值」。**

證據：
- 程式路徑：角度 NaN → `isFrontal` false；`gazeOffset` 為 NaN / Infinity / 9.99（虹膜缺資料、網格 < 478 點）→ `isGazing` false；EAR NaN → `isEyesOpen` false；沒有姿態 / 沒有網格 → `computeFaceMetrics` 回 null、整張臉被丟掉。locked 期間三條件旗標**逐幀重算**（沒有沿用上一幀）。全部有單元測試（`tests/unit/recognition-judgement.test.ts`）。
  唯一的刻意容錯：`eyeContrast` 量不到（undefined）視為通過；UI 現在會寫「眼睛對比 未量測」。
- 實機 log（約 1700 個有臉的取樣）：視線偏移會真的升高（83 筆 > 0.3、最高 0.98，此時 `gazing=false`）；正視時 p50=0.06、p90=0.22。
  `frontal=true` 的取樣最大 |roll|=24.9°、|yaw|=18°、|pitch|=24°，剛好貼著預設門檻（roll ±25°、yaw ±18°、pitch ±24°）——「稍微歪頭還是綠」就是 ±25° 的門檻本身；human 量到的角度又只有真實角度的約 0.6 倍。
- 真實照片管線（真實 human 模型）：「頭正、眼睛看旁邊」的照片視線偏移 **0.42**（> 0.30 → ✗）；把視線上限設 **1.5** 後同一張照片被放行並進入「穩定維持中」＝使用者「眼睛亂飄還是綠」的成因。內部測試照片（未附於本專案）中的歪頭 40°、側臉 yaw −30°、眼睛被遮住（眼睛對比 0）都被正確擋下。
- 注意：「看旁邊」的偏移只有約 0.4–0.5，所以**視線上限 > 0.4 就會開始放行**。舊的建議範圍「0.25–0.5」本身偏鬆，已改為 **0.2–0.35**。垂直方向（往上/下看）的偏移因 `verticalWeight=0.6` 與眼瞼遮蔽，靈敏度比水平低（虹膜垂直位移 0.9 半寬 → offset 0.60 可擋，但只位移 0.4 半寬 → 剛好 0.30＝門檻）；現在 telemetry 附上 `gazeH` / `gazeV`，UI 顯示「左右 x・上下 y」可以看出是橫向還是縱向在飄。

UI 改進：
- 門檻太寬警示（`assessLimits`）：視線 > 0.4 偏寬、≥ 0.7「幾乎等於不檢查」；yaw > 25 / pitch > 28 / roll > 30 偏寬、≥ 35 / 40 / 40 不檢查；EAR < 0.14 偏低、< 0.10 不檢查。顯示在三條件面板最上方。
- 「已鎖定」改名「已打卡・等待離開」，色調改中性藍灰（只有「穩定維持中」是綠）。
- **狀態流程**（調參頁與檢測模式的三條件面板最上方）：① 未偵測到人臉 → ② 偵測到人臉（列出缺哪幾項＋數值與門檻）→ ③ 穩定維持中（「N / 300 毫秒 · 取樣 a / 3」進度條）→ ④ 比對中 → ⑤ 已打卡・等待離開（冷卻，三條件成立也不會再打卡）。目前階段高亮、其餘灰。
- 三條件之外加「距離」前置列（臉太小 / 多人同框 → 閘門停在 far），避免三個綠勾卻不計時。
- 時間滿了但取樣數不足（`minHoldSamples=3`）時進度條寫「已滿 300 毫秒，再等 N 個取樣」；眨眼容忍中（`graceActive`）時寫「容忍中」，不會出現「燈號 ✗ 卻裝沒事」。
- telemetry 超過 3 秒（推論慢時依 `inferenceMs×4+1s` 放大）沒更新 → 視為「資料中斷」，三燈全灰，不再顯示凍結前最後一幀的綠勾。

## 4. 閘門狀態機（`gate.ts`）

只考慮**最大的那張臉**；它的面積必須 ≥ 第二大的 `1.3` 倍，否則視為多人同框（`state='far'`、telemetry `multiFace=true`）。

| GateState | 條件（依序判斷，先成立者） |
| --- | --- |
| `no-face` | 畫面中沒有臉 |
| `far` | 最大臉高 < `minFaceSizePct`；或多人同框 |
| `not-frontal` | `|yaw|>maxYawDeg` 或 `|pitch|>maxPitchDeg` 或 `|roll|>maxRollDeg`（邊界值含等號算通過） |
| `eyes-closed` | 任一眼 EAR < `earMin`（逐眼檢查），或兩眼差 > `gateEyeAsymmetryMax`（單眼閉合），或 `eyeContrast < eyeMinContrast` |
| `not-gazing` | `gazeOffset > gazeMaxOffset`（虹膜不可用＝Infinity，也不算） |
| `holding` | 以上都通過；累計 `holdMs`（連續成立毫秒數） |
| `matching` | `holdMs ≥ gazeHoldMs` **且**成立的取樣數 ≥ 3（`minHoldSamples`）的那一幀（`trigger=true`，只一次）；呼叫端去跑 description + 比對 |
| `locked` | 已觸發，等臉離開 |

細節：
- **保持容忍（`graceMs`）**：累計途中某幀不成立，若距「最後一次成立的幀」≤ `graceMs`，視為眨眼/漏幀，**不歸零、狀態維持 holding**。**每一段累計只容忍一次**（一次眨眼）：之後再失敗就歸零——避免眼睛半閉、網格抖動造成「成立/不成立」交替而被一路撐到 300ms 誤觸發（實測用力閉眼的照片單幀 EAR 會跳到 0.34）。
  `graceMs` 必須**大於一個取樣間隔**（`1000/detectFps`，6fps≈167ms）才有效果，預設 200。
- **至少 3 個成立取樣（`minHoldSamples`，預設 3，不在設定檔）**：時間（`gazeHoldMs`）之外再要求取樣數。6fps 時 300ms 本來就是 3 幀；慢裝置（相鄰幀間隔 ≥ 300ms）則需要連續 3 個成立的幀，避免只憑兩個偶然成立的幀就觸發（實測用力閉眼的照片，網格會抖動，單幀 EAR 偶爾跳到 0.35）。被容忍的眨眼那一幀不算取樣。
- **取樣中斷（`staleGapMs`，預設 `max(1000, 2.5×平均推論時間)`）**：相鄰兩次取樣間隔超過此值（分頁被凍結、裝置卡頓），累計歸零，不會憑空觸發。
- **rearm**：觸發後 `locked`；最大臉「消失」或「太遠（< minFaceSizePct）」連續 ≥ `rearmAbsentMs` 才重新武裝。只是轉頭/低頭/閉眼（臉還在近處）**不算離開**。離開途中臉又回到近處，計時歸零。
- 慢裝置：推論 > 幀預算時迴圈自動背靠背執行（等同降頻，會寫 `warn` log）；只要相鄰兩幀都成立且間隔 ≥ `gazeHoldMs` 就會觸發（實測 SwiftShader 約 0.5–1 fps 仍可用）。

## 4.1 locked 期間偵測換人（前一人還站著、下一人貼上來）

**問題**：`locked` 要「無臉或太遠」連續 ≥ `rearmAbsentMs` 才重新武裝。真實門口前一人打完卡仍站著，下一人從旁邊貼上來接替（畫面一直有臉、沒有空窗）→ 下一人永遠打不了卡。

**作法**（`service.ts` 的 `recheckIdentity` + `matcher.ts` 的 `checkIdentityChange`）：
- 觸發當下保存「那個人」的向量當參考（**未登錄者也有**，不限於員工）。
- gate 處於 `locked` 且最大臉夠大（≥ `minFaceSizePct`）時，每隔 `identityRecheckMs`（預設 **1500**，0=關閉）在同一幀的最大臉上跑一次 description，與參考向量算 cosine。
- 相似度 **< 換人門檻** → 視為換人 → `gate.reset()` 立刻重新武裝，新的臉走**正常閘門流程**（正臉＋睜眼＋凝視保持 ≥ `gazeHoldMs` 才觸發、再比對），**不是直接觸發**。
- 同一個人站著（不論表情/姿態略變、換照片）高於門檻 → 維持 `locked`，不會重複觸發。
- 效能：只在 `locked` ＋ 有臉時跑；迴圈本來就是序列的（推論忙碌時不會走到這裡，不排隊）；實際間隔 = `max(identityRecheckMs, 3×平均推論時間)`，慢裝置自動拉長；每次多一次 faceres（GPU 約 100–300ms）。
- telemetry / log：每次檢查寫一筆 `recheck:true, sim, thr, changed, descMs`；換人另有一筆 info log。

**門檻**：`identityChangeThreshold = min(matchThreshold − 0.15, 0.55)`（預設 matchThreshold 0.70 → **0.55**）。依據：
| | cosine |
| --- | --- |
| 同一人持續站著（不同照片、不同表情；建檔同人各張間） | 0.62 – 0.94（極端表情的逐對最低 0.60） |
| 換人（某員工的畫面 → 另一位員工、陌生人） | 0.42 – 0.50 為主；29 人異人配對中位數 0.45、99 百分位 0.63 |

門檻刻意低於 matchThreshold：寧可晚一點發現換人（下一輪 1.5 秒再檢查，不同幀的向量會抖動），也不要把「同一人換個表情」誤判成換人而重複觸發（雖然重複打卡還有 PunchService 冷卻擋著）。換人偵測太慢／偶爾沒偵測到（兩人長得像）→ 縮短 `identityRecheckMs`（下一輪會用另一幀再檢查）；常有「站著不動卻又被觸發一次」→ 降低 `matchThreshold`（換人門檻跟著降到 matchThreshold−0.15）或調長 `identityRecheckMs`。門檻上限固定 0.55，所以 matchThreshold 調高並不會讓換人更敏感。

## 5. 比對（`matcher.ts`）

- 相似度 = 兩個 faceres 描述向量（1024 維）L2 正規化後的 **cosine**，夾在 0..1（`RecognitionEvent.score` 即此值）。
- 每位員工取其**多筆向量的最高分**；最佳員工分 ≥ `matchThreshold` **且** 領先第二名員工 ≥ `matchMargin` 才命中；只有一位員工時不需要 margin。否則 `employeeId:null`。
- 只有 `active` 員工參與；維度與查詢不同的向量（換過模型的舊資料）略過。
- 員工異動：`db.onChange('employees')`（debounce 300ms）與 `reloadGallery()` 都會重載記憶體比對庫。
- **未登錄冷卻**：未登錄事件發出後 `unknownCooldownMs` 內，其他未登錄觸發**不發事件**（gate 仍照常 locked）。已登錄員工的重複打卡由 PunchService 的 `cooldownSec` 處理。

### 為什麼用 cosine 而不是 human 內建的 `match.similarity`
`human.match.similarity` 是「歐氏距離 ×25 再線性壓到 0.2–0.8」，向量長度（實測 10.7–13.0）會影響結果，小於 0.2 的距離全部夾成 0。實測 29 個人（847 組異人配對）＋數位多表情受試者（56 組同人配對）：

| 指標 | AUC（越接近 1 越能分開同人/異人） | 異人 99 百分位 / 最大 |
| --- | --- | --- |
| cosine（採用） | 0.912 | 0.63 / 0.70 |
| human.similarity | 0.89 | 0.58 / 0.75 |
| 平均中心化 cosine | 0.978 | — |

「平均中心化」雖更好，但需要一個「全人口平均向量」常數（本專案樣本太少、且會隨模型版本變動），故不採用；若日後換 insightface/mobilefacenet 向量再重新評估。

### 預設門檻 `matchThreshold` / `matchMargin` 的依據
同一條管線（640×480 合成畫面、每人 3 張建檔）量到的**比對分數**（見 §9 e2e 輸出）：

| | 分數（cosine） |
| --- | --- |
| 本人（建檔以外的另一張照片，best-of-3） | **0.78 – 0.94**（部分受試者建檔含同一張照片的變體，偏樂觀） |
| 冒充者 / 陌生人（對每位員工 best-of-3） | **0.43 – 0.61**（最高：某員工的照片對另一位員工的建檔 0.607；陌生人 0.43–0.49） |
| 29 人 847 組異人配對（較低解析度，偏悲觀） | 中位數 0.45、99 百分位 0.63、最大 0.70 |

→ 預設 **`matchThreshold = 0.70`**、**`matchMargin = 0.06`**。
- 方向上偏「保守」：認錯人（把某人的卡打到別人身上）比認不出來（顯示未登錄、再看一次）嚴重得多。
- 兩位員工長得像時，最大的保護是 `matchMargin`（best 與 second 差距不夠 → 不認）。
- **測試圖是棚拍高畫質；手機前鏡頭的光線/畫質不同，本人分數通常會低一些** → 現場請用 telemetry 的 `score` 實測再微調（見 §7）。

## 6. 參數總表（`Settings.recognition`，皆可在後台調整）

| 參數 | 預設 | 單位 / 範圍 | 說明 |
| --- | --- | --- | --- |
| `detectFps` | 6 | 幀/秒（1–10） | AI 偵測頻率。**勿滿幀**。推論比 1/fps 慢時自動背靠背（降頻） |
| `idleDetectFps` | 2 | 幀/秒 | 調暗/休眠（`setDetectMode('idle')`）時的偵測頻率，仍可偵測臉靠近 |
| `matchThreshold` | 0.70 | cosine 0.1–0.99 | 越高越嚴格 |
| `matchMargin` | 0.06 | 0–0.5 | 最佳員工需領先第二名員工至少這麼多 |
| `minFaceSizePct` | 22 | 臉高占畫面高 %（5–90） | 太遠＝路過。640×480 約 105px；約 1 公尺 |
| `maxYawDeg` / `maxPitchDeg` | 18 / 24 | human 角度（3–60） | 轉頭 / 低頭容許量 |
| `maxRollDeg` | 25 | 度 | 歪頭容許量 |
| `earMin` | 0.20 | EAR（0.02–0.5） | 睜眼門檻（睜眼約 0.28–0.45、閉眼 < 0.17） |
| `eyeMinContrast` | 3 | 亮度標準差 0–255 | 眼睛區域對比下限（眼睛被遮住 < 5；睜眼的值依鏡頭與光線而異）。**選填欄位，未設用 3** |
| `gazeMaxOffset` | 0.30 | 眼半寬（0.05–1.5） | 視線偏移上限；0=正視。正視實測 ≤0.14、看旁邊 ≥0.4 |
| `gazeHoldMs` | 300 | 毫秒（100–1000） | 三條件連續成立多久才觸發（建議 200–400） |
| `graceMs` | 200 | 毫秒（0–500） | 容忍一次眨眼/漏幀；需 > 一個取樣間隔 |
| `rearmAbsentMs` | 1500 | 毫秒（300–10000） | 觸發後臉離開多久才重新武裝 |
| `identityRecheckMs` | 1500 | 毫秒（0=關閉）；選填 | locked 期間每隔多久檢查「是不是換人」（見 §4.1） |
| `unknownCooldownMs` | 6000 | 毫秒（1000–60000） | 未登錄事件之間的最小間隔 |
| `backend` | auto | auto/webgl/webgpu/wasm/cpu | `webgpu` 為實驗性，只能手動指定，不在 `auto` 順序內；見 §8 |
| `cameraSource` | camera | camera / mock | mock 等同網址 `?mockCam=1` |
| `camera.width/height` | 640×480 | px | getUserMedia ideal；推論工作畫布長邊上限也是這個值 |
| `camera.mirror` | true | — | 只影響預覽鏡像（CSS）；`getLastFaceBox()` 回傳的是**顯示座標**（已鏡像） |

建檔（`captureEnrollment`）另有較嚴的固定規則：恰好一張臉（第二大臉面積 < 最大臉 15%）、臉高 ≥ `max(minFaceSizePct, 28)`、yaw/pitch ≤ 閘門上限 ×1.3、roll ×1.2、**最近 3 幀（2.5 秒內）都睜眼**（閉眼時網格會抖，單幀 EAR 偶爾跳到 0.35，不能只看一幀）、看得到眼睛（`eyeContrast`）、偵測信心 ≥ 0.6；**不要求凝視**。失敗回傳 `reason` + 繁中 `hint`（「請靠近一點」「請正對鏡頭，不要轉頭或低頭」「請睜開眼睛」「畫面中有多張臉，請只留一個人」…）。

## 7. 現場怎麼調（對照表）

先打開後台「調參」頁（或 `dev/recognition-harness.html`）看即時 telemetry：你站在鏡頭前時 `faceSizePct / yaw / pitch / EAR / gaze / score` 各是多少，再決定怎麼調。

| 現象 | 先看 telemetry | 調哪個 | 方向 |
| --- | --- | --- | --- |
| **太容易誤觸**（路過/整理貨物也打卡） | `gate` 是否很快進 holding | `minFaceSizePct` | ↑（例如 22→28，需站更近） |
| | | `gazeHoldMs` | ↑（300→400） |
| | | `gazeMaxOffset` / `maxYawDeg` / `maxPitchDeg` | ↓（0.30→0.22；18→14；24→18） |
| | | `rearmAbsentMs` | ↑（同一人轉身又回頭就再觸發時） |
| **太難觸發**（站在前面看很久才打卡） | 看哪個旗標常是 ✗：`frontal` / `eyesOpen` / `gazing` / `faceSizePct` | 對應門檻放寬：`maxYawDeg`↑ / `maxPitchDeg`↑（鏡頭位置高低造成人常常低頭看）/ `earMin`↓（單眼皮 0.17）/ `gazeMaxOffset`↑（0.35）/ `minFaceSizePct`↓ | |
| | `gate` 一直在 `holding`↔其他跳動 | `graceMs` ↑（200→260）/ `detectFps` ↑（6→8） | |
| | `gate=eyes-closed` 但眼睛明明開著且 EAR 正常 | `eyeMinContrast` ↓（3→2）；並改善光線（眼窩太暗） | |
| **認錯人**（被打成別人） | `score` 與 `margin`（best−second） | `matchThreshold` | ↑（0.70→0.75） |
| | | `matchMargin` | ↑（0.06→0.10） |
| | | 重新建檔（正面、光線足、各 3 張不同表情/角度） | |
| **認不出來**（本人一直「未登錄」） | 本人的 `score`（telemetry `lastScore`） | `matchThreshold` | ↓（0.70→0.65，不要低於 0.60；先看異人最高分） |
| | | 重新建檔：在**現場同樣的光線與距離**拍 3 張 | |
| **逆光 / 太暗** | `inferenceMs` 正常但 `faceCount` 常為 0、或 EAR/gaze 亂跳 | 改善光線最有效（鏡頭前加補光、避免背對窗戶） | |
| | | `eyeMinContrast` ↓、`earMin` ↓、`gazeMaxOffset` ↑ 放寬；`matchThreshold` ↓ 0.05 | |
| **畫面卡、fps 很低** | `fps` / `inferenceMs`（`warn` log：「平均推論 xxxms 超過 …自動降頻」） | `camera.width/height` ↓（480×360）、`detectFps` ↓（4）；確認 `backend`=webgl | |
| **紅畫面（未登錄）一直閃** | 同一個陌生人連續觸發 | `unknownCooldownMs` ↑（6000→15000） | |

## 8. Backend、效能、降頻

**選擇邏輯**（`engine.ts`）：`backend:'auto'` → 依序嘗試 `webgl` → `wasm`（只有 `public/models/wasm/` 內有 `tfjs-backend-wasm.wasm` 才列入）→ `cpu`。指定 `webgl/wasm/cpu` 則先試指定的、失敗再依上述順序往後退。每個後備都用**新的 Human 實例**重試並實際暖機一次（編譯 shader、確認真的能推論），失敗就記 log（`recognition: backend xxx 失敗，換下一個`）換下一個。實際使用的 backend 寫在 `diagnostics().backend` 與每筆 telemetry。連續 5 次推論例外 → 自動重新載入模型（同樣走後備鏈）。

- 模型一律本機載入（`<BASE_URL>models/`），不連外部 CDN；不使用 human 的 IndexedDB 模型快取（Service Worker 已預快取）。實測載入過程只請求 `blazeface/facemesh/iris/faceres` 的 `.json` + `.bin`（外部請求 0 個、沒有請求 `models.json`），外加每次啟動 1 個 `HEAD models/wasm/tfjs-backend-wasm.wasm`（探測有沒有 wasm 後備，沒有就 404，無害）。
- 實際載入：blazeface(0.5MB) + facemesh(1.4MB) + iris(2.5MB) + faceres(6.7MB) ≈ **11.4MB**（`npm run models`）。`models.json` 只在 human 打包時內嵌，執行期不會 fetch，所以不複製。
- **目前沒有 wasm 後備**：`@tensorflow/tfjs-backend-wasm` 沒有安裝，webgl 失敗時會直接退到 `cpu`（很慢，約每幀數秒）。要加：自行 `npm i -D @tensorflow/tfjs-backend-wasm@4.22.0`，再 `npm run models -- --wasm`（把 `*.wasm` 複製到 `public/models/wasm/`），PWA 的 `globPatterns` 已含 `wasm`。不需要 COOP/COEP（單執行緒 SIMD 即可）。
- 配速：每幀處理完才取下一幀（**丟幀不排隊**）；至少讓出 8–60ms 給 UI；平均推論 > 幀預算（`1000/detectFps`）時寫一筆 `warn` 並實質降頻，恢復後寫 `info`。
- 手機上的 description 只在觸發時跑一次（再多一次完整偵測 + faceres，GPU 約 100–300ms、SwiftShader 約 1.5s）。

實測（本機 Chrome + SwiftShader 軟體 WebGL，無 GPU；640×480、每幀 1–3 張臉）：模型載入＋暖機 4–16 秒（第一次較慢）；單幀推論 **0.35–1.0 秒（約 1–2 fps）**；從臉出現到發出事件約 3–4 秒（含 3 個成立取樣＋description 一次）。**真機 GPU 會快一個數量級**，但舊手機實際數字未知，請以 telemetry 的 `fps`/`inferenceMs` 為準。

## 9. 相機行為（`camera.ts`）

- 約束：`{ video: { facingMode:'user', width:{ideal}, height:{ideal}, frameRate:{ideal:15,max:30} }, audio:false }`（不支援時退回 `{video:true}`）。隱藏 `<video playsinline muted autoplay>`（放在 DOM 內、不是 display:none，避免部分瀏覽器暫停解碼）。
- 錯誤 → `runState:'error'` + 繁中 `errorMessage`、`moduleState:'error'`（人臉圖示紅色驚嘆號），並**在背景持續重試**（1s、2s、4s … 最長 30s；回到前景、`devicechange` 時立刻重試），使用者之後允許權限即自動恢復：
  - `NotAllowedError` → 「無法使用相機：請在瀏覽器網址列允許相機權限」
  - `NotFoundError` → 「找不到相機：請確認裝置有前鏡頭且未被停用」
  - `NotReadableError` → 「相機被其他程式占用或無法讀取：請關閉其他使用相機的 App 後重試」
  - 非 HTTPS → 「無法使用相機：需要 HTTPS（或 localhost）連線才能開啟相機」
- 軌道 `ended`（被系統/其他 App 搶走）→ error →自動重連；分頁進入背景時推論暫停（相機軌道常被系統中斷），回到前景自動續跑。
- `stop()`：停迴圈、釋放相機軌道、移除隱藏 video、取消所有訂閱與計時器；之後可再 `start()`；重複 `start()` 冪等。

## 10. 合成鏡頭與測試

### 合成鏡頭（Mock Camera）
- 啟用：`?mockCam=1` 或 `settings.recognition.cameraSource='mock'`；預設場景 `?mockScene=<id>`。
- `service.mock`（`MockCameraControl`）：`scenes()` / `setScene(id)` / `currentScene()`。內建場景 `empty`（純背景）；其餘由 `/__fixtures__/faces/manifest.json` 定義（本專案不附帶任何場景素材；自備素材請放在 `tests/fixtures/faces/`（已在 .gitignore），並自行提供該路徑的靜態服務。找不到清單時會自動退回 `empty` 場景，不會報錯。正式 build 不存在）。
- 畫面每幀加 ±1px 微抖動、±2% 亮度起伏、淡顆粒雜訊（15fps 重繪，貼近真實相機）；網址加 `?mockNoise=0` 可關閉。
- 本專案**不附帶**任何人臉測試照片，也沒有產生素材的腳本；預設只有內建的 `empty` 場景。

### 測試台 `dev/recognition-harness.html`
即時指標表、臉框疊圖、閘門累計條、Mock 場景按鈕、建檔（拍一張/存成員工，存在記憶體）、事件列表、診斷。網址參數：`mockCam=1`、`mockScene=`、`mockNoise=0`（合成鏡頭不加抖動/雜訊）、`autostart=0`、`punch=0`（預設啟用打卡事件）、`cfg={"recognition":{…}}`。**手機實機**：用主程式的 HTTPS 開發伺服器打開 `/dev/recognition-harness.html`（需允許相機）。`?tool=1` 是 make-fixtures 用的影像分析模式。

### 自動化測試
- 單元（vitest）：`npx vitest run tests/unit/recognition`。`gate`（全部狀態轉移、grace、一次容忍、lock/rearm、邊界值、路過、多臉、時間注入、眼睛被遮）、`metrics`（EAR 配對與旋轉/長寬比不變性、視線、姿態補償、單位換算、臉框）、`matcher`（門檻、margin、多向量取最高、停用員工、維度不符）、`eye-visibility`、建檔檢查。

## 11. Telemetry 與 log

`log.telemetry('face', {...})` 會產生下列欄位（目前 Logger 沒有輸出端，telemetry 只供後台「辨識調參」等畫面即時訂閱 `recognition.onTelemetry` 顯示，不會寫到檔案或送出）：


節流：**有臉時每秒最多 1 筆**＋**gate 狀態改變時 1 筆**＋**觸發/比對結果時 1 筆**；**無臉時每 5 秒 1 筆心跳**。**絕不寫入向量或縮圖**。

| 欄位 | 意義 |
| --- | --- |
| `fps` / `inf` | 實際處理幀率 / 平均單幀推論毫秒（EMA）。`inf` 遠大於 `1000/detectFps` 表示裝置跟不上（會自動降頻） |
| `faces` | 偵測到幾張臉 |
| `size` | 最大臉高占畫面高 %（對 `minFaceSizePct`） |
| `yaw` `pitch` `roll` | 度（human 角度，見 §3.2） |
| `earL` `earR` | 影像左/右眼 EAR（最近 3 幀平均，見 §3.3） |
| `contrast` | 兩眼區域亮度標準差（小者）；被遮住 < 5 |
| `gaze` | 視線偏移（0=正視）；虹膜不可用時 9.99 |
| `frontal` `eyes` `gazing` | 三個條件各自是否成立 |
| `gate` | `no-face / far / not-frontal / eyes-closed / not-gazing / holding / matching / locked` |
| `hold` | 三條件連續成立累計毫秒 |
| `multi` | 多人同框（此時 gate=`far`） |
| `score` `cand` | 最近一次比對的最佳分數 / 候選員工 id（前 36 字，無向量） |
| `backend` | 實際使用的 tfjs backend |
| 比對事件額外欄位 | `match: hit\|unknown`、`employeeId`、`second`（第二名分數）、`margin`、`reason`（ok / below-threshold / ambiguous / empty-gallery）、`descMs`（description 階段耗時）、`gallery`（比對庫員工數）、`emitted`（是否真的發出事件）、`suppressed`（被未登錄冷卻擋掉） |


## 12. 已知限制與實機注意事項

1. **裝置效能未知**：請第一件事看 telemetry 的 `fps` / `inf` / `backend`。若 backend 不是 `webgl`、或 `inf` > 400ms，先降 `camera.width/height` 與 `detectFps`。
2. **光線**：逆光（背對窗戶）會讓臉變剪影、眼睛區域對比不足；現場補光最有效。建檔要在**現場光線**下拍。
3. **iris 模型在極端側視/小臉時會飄**（一眼落在鞏膜上）。閘門以「兩眼絕對偏差平均」＋ yaw/pitch/roll 上限一起擋；若實際試用發現「看別處也打卡」，把 `gazeMaxOffset` 調到 0.22。
4. **解析度**：臉在畫面中太小（< 22% 高）時 iris 只有幾個像素，視線量測誤差變大。建議把手機放在使用者臉前 60–90cm。
5. **faceres 描述向量的辨識力有限**（AUC 約 0.91）。小規模（約 5–6 人）足夠，但兩位長得像的人請務必每人建 3 張不同角度/表情，並保留 `matchMargin`。
6. **戴口罩 / 墨鏡 / 帽沿壓得很低**：墨鏡會被 `eyeContrast` 擋（不觸發）；口罩會降低相似度（可能變成未登錄）。
7. 合成測試**不等於真人在門口的情況**（走動、表情、反光眼鏡、手機位置高低造成的俯仰）。實機測試時請特別觀察：(a) 戴眼鏡反光時 `eyes`/`gazing` 是否穩定；(b) 鏡頭位置較高時人是否容易 `pitch` 超標（可能要把 `maxPitchDeg` 調到 22）；(c) 短暫視線飄走（看手機）是否真的不觸發；(d) 旁人快速並排走過時是否誤認。
8. 人臉向量只存在本機 IndexedDB；log / telemetry 不含向量與縮圖；`getPreviewElement()` 是相機預覽，不會被錄影或上傳。

## 13. 整合注意事項

- 需先執行 `npm run models`，把 `public/models/` 填入 4 組模型；要 wasm 後備須安裝 `@tensorflow/tfjs-backend-wasm@4.22.0`（見 §9）。
- 後台調參頁：可訂閱 `recognition.onTelemetry`（約 5Hz），並用 `getPreviewElement()` + `getLastFaceBox()`（顯示座標，已含鏡像）疊圖；`eyeMinContrast`、`ear`、`eyeContrast`、`multiFace` 是新增的選填欄位。

## 14. 檢測模式：鏡頭畫面 ＋ 3D 臉部掃描 ＋ 辨識階段

> 程式：`src/ui/detect/*`（覆蓋層）、`src/ui/admin/tabs/detect.ts`（後台分頁）、`src/recognition/detect-stage.ts`（階段推導）、`src/recognition/mesh-snapshot.ts`（網格轉換）
> 測試台：`dev/detect-harness.html`　測試：`tests/unit/detect-*.test.ts`、`tests/unit/mesh-snapshot.test.ts`

### 14.1 主程式接線
```ts
const detect = createDetectMode({ settings, recognition, db, bus, log });   // ctx.detect
detect.open({ punchEnabled: true });   // 預設照常打卡；false = 僅檢測（不打卡）
bus.on('detect:closed', () => admin.open('detect'));  // 檢測關閉後接回後台（主程式自行決定；此時 punch / mesh 設定已還原）
```
- 後台「檢測模式」分頁的兩顆按鈕呼叫 `ctx.admin.close()` 再 `ctx.detect.open({punchEnabled})`。**主程式的 admin.close 必須同步把 `setPunchEnabled(true)` 還原**（本來就是這樣），檢測模式才會把「開啟前的值」記成 true；檢測關閉時還原成該值。
- 覆蓋層 `z-index: 9100`（高於 kiosk 與後台 9000、低於對話框 9500 / toast 9600）。後台開啟時也可疊在上面。
- 建議（選配）：`bus.on('detect:opened', () => power.notifyActivity('touch'))` 讓畫面保持喚醒；檢測模式本身以 `bus 'power:mode'` 顯示「待機中」。
- 關閉方式：左上角「✕ 關閉」、Esc、長按相機畫面 1.2 秒、`detect.close()`。關閉會取消所有訂閱 / timer / rAF、歸還預覽元素、`setMeshCapture(false)`、`setPunchEnabled(開啟前的值)`，並送出 `detect:closed`。

### 14.2 RecognitionService 新增的選填方法
| 方法 | 說明 |
| --- | --- |
| `setMeshCapture(enabled)` | 開關網格擷取。**預設關閉＝推論迴圈零額外成本**（不轉換、不配置）。檢測模式開啟時才打開 |
| `getLastMesh()` | 最近一幀最大臉的 `FaceMeshSnapshot`（顯示座標，見下）；capture 關閉 / 無臉 / 超過 `max(1 秒, 3×平均推論時間)` 沒更新 → `null`。**回傳的是同一個可重用物件與 `Float32Array`**，請在同一個 tick 內讀完 |
| `getMeshTriangles()` | `human.faceTriangulation`（2640 個索引 = 880 個三角形，468 點）；模型載入後才有 |
| `onMesh(cb)` | 每處理完一幀通知一次（僅 capture 開啟時；有臉傳快照、無臉傳 `null`）。檢測畫面據此「有新網格才排一次 rAF」，不空轉 |
| `onMatchResult(cb)` | 每次「閘門通過並完成 1:N 比對」就通知（`employeeId` / `score` / `emitted`），**不受 `setPunchEnabled(false)` 與未登錄冷卻影響**，供「僅檢測」顯示 OK / 未登錄回饋 |
| `getPunchEnabled()` | 目前是否送出打卡事件（檢測模式要記住開啟前的值） |

### 14.3 網格座標（`FaceMeshSnapshot`）
human 3.3.6 的 `face.meshRaw`：478 點（468 臉 + 10 虹膜）`[x, y, z]`；x/y = 來源畫面寬/高的比例（不鏡像），**z = 網格模型像素 ÷ 192（以臉部裁切框為單位）**，負值較靠近鏡頭（鼻尖 < 兩頰；實測鼻尖約 -0.08、兩頰約 +0.17）。轉換（`mesh-snapshot.ts`）：
- `x' = mirror ? 1 - x : x`（與 `getLastFaceBox()` 同規則）；`y` 不變；`z' = z × zScale`，`zScale = max(臉框寬×W, 臉框高×H) × 1.5 ÷ W`，使 z 與 x 同為「畫面寬的比例」，3D 才不會變形（實測：正臉鼻尖到兩頰深度 ≈ 0.78 臉寬、轉 30° 時兩頰深度差與外觀縮窄量一致）。
- `box` = 網格外接框（顯示座標）；`irisL/irisR` = 顯示座標下左 / 右虹膜；`yawDeg/pitchDeg/rollDeg` = 與 telemetry 相同的 human 角度；`frameAspect` = 畫面寬 ÷ 高。
- 緩衝重用（`Float32Array(478×3)`）；迴圈 478 點，實測轉換不到 0.1ms。

### 14.4 階段（`deriveDetectStage`，純函式、完整單元測試）
| 階段 | 標題 | 條件（優先序：辨識狀態 → 剛出爐的比對結果 → 待機 → 閘門狀態） |
| --- | --- | --- |
| `standby` | 待機中 | 電源模式 dim/sleep 且畫面沒人 |
| `ready` | 偵測到動靜 · 待命 | 已喚醒，`no-face` |
| `scanning` | 掃描中 | `far`（太遠 / 剛進入畫面；多人同框有專屬提示） |
| `unaligned` | 已掃描到人臉 · 未對齊 | `not-frontal`（提示指出左右轉頭 / 低頭抬頭 / 歪頭哪個超標） |
| `eyes` | 眼睛未對準 | `eyes-closed`（請睜開眼睛）/ `not-gazing`（請看著鏡頭） |
| `holding` | 保持中 | `holding`：附 `holdMs / holdTargetMs / holdProgress`、`holdRunning=true` |
| `matching` | 比對中 | `matching` |
| `ok` | OK | 剛命中員工（1.5 秒內，除非新一輪 holding）：附姓名（優先代稱）與相似度 |
| `unknown` | 未登錄 | 剛通過閘門但比對不到：附最接近分數 |
| `locked` | 已完成 | `locked`（等臉離開重新武裝） |
| `loading` / `error` | | 模型載入中 / 辨識無法運作（相機錯誤訊息直接當提示） |

**「尚未開始計時」vs「計時中」**：`unaligned` / `eyes`（以及更前面的階段）時保持倒數尚未開始（`holdRunning=false`，環形圈為虛線＋「尚未計時」）；進入 `holding` 才開始計時（環形圈依 `holdMs/gazeHoldMs` 前進；`holdMs=0` 的第一幀也算計時中）。

### 14.5 檢測畫面
- **鏡頭層**：預覽元素當底（cover；若 cover 會裁掉 > 28% 畫面（例如直式手機＋橫向畫面）自動改 contain，確保網格與畫面對得上）；疊 canvas：臉框四角括號（色調隨階段）、依 z 深度分 4 桶明暗的 3D 網格線框＋稀疏點雲、虹膜十字準星＋視線小箭頭、頭部姿態三軸（由網格點直接量出的頭部座標系，與畫面幾何自洽）；掃描線是 CSS 動畫（不佔 JS）。
- **3D 臉部模型面板**：468 點以弱透視畫成線框＋點雲；淡色虛線 = 同一張臉「頭轉正」後的參考輪廓與朝向射線（目標：正臉），實線 = 目前實際朝向；轉頭 / 低頭 / 歪頭時兩者分開，旁邊顯示偏差角度（綠 = 在門檻內）。
- **狀態階梯**：8 階一律顯示，目前這階高亮＋脈衝，已通過的打勾；保持中那階有進度條與「計時中 N / 300 ms」。
- **數據條**：yaw/pitch/roll（綠區＝門檻）、左右眼 EAR、視線偏移、臉大小%、眼睛對比、最近分數；下方 FPS / 推論 ms / 後端 / 臉數 / 繪圖 ms / 最近比對候選。只改 `Text.data` 與 `style.left`，不重建 DOM。
- **OK 回饋**：邊緣綠色光暈脈衝＋大勾勾（SVG 描線動畫）＋姓名＋相似度，約 1.5 秒；未登錄為紅橘光暈＋「未登錄」＋最接近分數；「僅檢測」時卡片註明「辨識成功（僅檢測）」；照常打卡時隨後收到 `punch:outcome` 會補上「上班/下班打卡完成」。
- 控制晶片：「僅檢測·不打卡」（即時 `setPunchEnabled`）、「3D 面板」「網格」「數據」（偏好存 `localStorage['faceclock.detect.prefs']`）。
- 版面：寬 ≥ 高×1.08 為橫式（左相機 40% / 右面板），否則直式（上相機 46% / 下面板，可捲動）；亮暗主題皆可（相機區固定深色，面板跟隨 `data-theme`）。

### 14.6 效能（舊手機）
- 繪圖只在「新網格 / 新 telemetry / 尺寸變化」時排一次 `requestAnimationFrame`（合併多個來源），沒有獨立的 60fps 迴圈；掃描線與脈衝為 CSS 動畫。
- canvas 以 `min(devicePixelRatio, 2)` 縮放；邊分桶用重用的 `Uint8Array`，每桶一次 `stroke()`；暫存陣列全部重用。
- 實測（網格疊圖 + 3D 面板一次重繪，80 次）：桌機 Chrome 平均約 0.5ms（p95 約 1.2ms）；以 CDP 把 CPU 降速 6× 模擬舊手機：平均約 4.4ms（p95 約 10ms，偶發 GC 尖峰）。畫面下方的統計列也會即時顯示「繪圖 x.x ms」（EMA）。
- 網格擷取關閉（一般 kiosk 運作）時，`recognition` 迴圈完全不做轉換。

### 14.7 已知限制
- 3D 模型的立體感來自 FaceMesh 的 z（單眼影像推估的相對深度），側臉時鼻子 / 下巴的深度會有誤差；「目標：正臉」參考輪廓是用同一張臉的頭部座標系轉正，不是通用人臉模板。
- 臉大小 / 角度門檻與 telemetry 一致（human 角度偏保守，見 §3.2）；3D 面板上顯示的偏差角度也是 human 角度，不是幾何量測值。
- 直式窄螢幕 + 橫向相機畫面時用 contain（上下有黑邊）；相機本身是直式（例如 480×640）則滿版。
- 與後台「辨識調參」頁同時開啟時兩邊會搶同一個預覽元素；正常流程（開檢測前先關後台）不會發生。
