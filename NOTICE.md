# 第三方聲明（NOTICE）

本專案使用下列第三方元件。使用或再散布時，請一併遵守其授權條款。

## 執行期相依

| 元件 | 用途 | 授權 | 備註 |
| --- | --- | --- | --- |
| @vladmandic/human 3.3.6 | 臉部偵測與特徵向量引擎 | MIT | 內含 TensorFlow.js 相關程式碼 |
| TensorFlow.js（經由 @vladmandic/human） | 機器學習執行環境 | Apache-2.0 | 版權與授權聲明保留在上游套件 |
| idb 8.x | IndexedDB 包裝 | ISC | |

## 模型權重（`public/models/`）

本專案的 repository **不包含**模型權重檔（`public/models/` 已列入 `.gitignore`）。執行 `npm run models` 時，會把 @vladmandic/human 套件內的模型檔複製到 `public/models/`，供本機建置使用。

| 模型 | 原始來源 | 授權狀態 |
| --- | --- | --- |
| blazeface（臉部偵測） | Google MediaPipe | 上游 wiki 僅註明「沿用原始來源授權」，未逐一列明條款 |
| facemesh（468 點臉部網格） | Google MediaPipe | 同上 |
| iris（虹膜） | Google MediaPipe | 同上 |
| faceres（臉部特徵向量） | HSE（HSE-FaceRec_tf） | 同上；原始授權條款未另行確認 |

**上述模型的授權狀態為「未確認，請使用者自行確認」。**本專案不提供、也不散布模型檔；自行建置或散布含模型檔的成品前，請先確認上述模型的使用與再散布條款。

## 建置與開發工具

Vite、vite-plugin-pwa、@vitejs/plugin-basic-ssl、TypeScript、Vitest、Playwright、fake-indexeddb、@types/node 等皆為開發期相依，授權資訊可在 `package-lock.json` 與各套件目錄查詢。

## 授權

本專案原始碼以 MIT 授權釋出，見 `LICENSE`。上述第三方元件與模型不在此授權範圍內，各依其原始條款。
