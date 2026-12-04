# 安全性說明

## 這個專案的安全邊界

FaceClock 是**本機、單機**的打卡機應用。它沒有帳號系統、沒有伺服器、也沒有對外的 API。下列事項請在部署前理解：

- **後台 PIN 只防誤觸**。PIN 以明文存在瀏覽器的 localStorage，比對是前端字串相等，沒有錯誤次數限制。能實際操作這台裝置的人可以讀出或繞過 PIN。它不是安全邊界。
- **沒有活體偵測**。辨識只看影像中是否有與登錄資料相符的臉，照片或影片可能騙過它。
- **臉部資料是生物特徵個資**。人臉向量與縮圖存在瀏覽器的 IndexedDB。員工匯出的 JSON 含人臉向量，請像保管其他個資一樣保管。
- **網路**：程式不會主動連到任何伺服器。它只會載入你自己部署網址上的程式與模型檔。
- **網址參數**：`?mockCam=1`、`?nogate=1`、`?debug=1` 在正式建置中仍可使用。`mockCam` 以合成場景取代真實鏡頭，`nogate` 略過「點擊開始」，`debug` 載入除錯面板。這些不是安全邊界：能操作這台裝置的人本來就能使用它們。

## 部署建議

- 只在受信任的 HTTPS 網址上使用。使用自簽憑證時，瀏覽器會禁止離線快取，也會顯示不安全警告。
- 開發伺服器（`npm run dev`、`npm run serve`）預設只綁定 `127.0.0.1`。要讓區網內的手機連入，需明確設定 `FACECLOCK_HOST=true`。請勿把開發伺服器暴露到公開網路。
- 公開網路上不要開放 5173 埠，Windows 防火牆規則應限制為「區域網路」。
- 不要把匯出的 CSV、員工 JSON、瀏覽器備份檔放到會被同步或分享的資料夾。
- 不要把任何 `.env` 或憑證檔（`*.pem`、`*.key`）提交到版本控制；`.gitignore` 已排除這些檔案。

## 內容安全政策（CSP）

`index.html` 內含 `Content-Security-Policy` meta 標籤，`public/_headers` 也提供相同的標頭給支援自訂標頭的靜態網站空間（例如 Cloudflare Workers Static Assets）。它限制程式只能載入同源資源，並禁止 `eval`（WebAssembly 所需的 `wasm-unsafe-eval` 例外除外）。`style-src` 保留 `'unsafe-inline'`，因為部分介面以內嵌樣式產生；這只允許注入樣式，不允許執行腳本（`script-src` 沒有 `unsafe-inline`）。

## 回報安全問題

若你發現安全問題，請透過本專案 GitHub 頁面的 **Security → Report a vulnerability**（私下回報，需專案已啟用此功能）通知作者，不要公開張貼在 Issues。
