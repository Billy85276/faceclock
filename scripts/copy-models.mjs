// 把「辨識真正會載入的」human 模型從 node_modules 複製到 public/models/。
// 用法： npm run models   （或 node scripts/copy-models.mjs [--wasm]）
//
// 為什麼只複製這四個：
//   human 在 face 啟用、body/hand/object/segmentation/gesture 關閉，且 emotion/antispoof/liveness/gear 關閉時，
//   只會載入 blazeface(偵測) / facemesh(468 點) / iris(虹膜) / faceres(描述向量) 的 .json + .bin。
//   其餘模型（約 20MB+）一律不複製，避免 PWA Service Worker 預快取過大。
//   models.json 只在 human 打包時被內嵌（用來顯示模型大小），執行期不會去 fetch，所以不需要複製。
//
// --wasm : 若 node_modules 內有 @tensorflow/tfjs-backend-wasm（本專案預設沒有），把 *.wasm 複製到 public/models/wasm/，
//          讓 webgl 失敗時可離線退到 wasm 後端。沒有就印出提示並略過（不會連網下載）。
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const nm = join(root, 'node_modules');
const srcDir = join(nm, '@vladmandic', 'human', 'models');
const dstDir = join(root, 'public', 'models');

/** 必要模型（不含副檔名）。順序無關。 */
export const REQUIRED_MODELS = ['blazeface', 'facemesh', 'iris', 'faceres'];

function fmt(n) {
  return n > 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(2)} MB` : `${(n / 1024).toFixed(1)} KB`;
}

if (!existsSync(srcDir)) {
  console.error(`[models] 找不到來源資料夾：${srcDir}\n         請先執行 npm install 安裝依賴（需要 @vladmandic/human）。`);
  process.exit(1);
}
mkdirSync(dstDir, { recursive: true });

// 清掉 public/models 內「不需要」的舊檔（只動 .json/.bin；保留 wasm 子資料夾與其他東西）
const keep = new Set(REQUIRED_MODELS.flatMap((m) => [`${m}.json`, `${m}.bin`]));
for (const f of readdirSync(dstDir)) {
  const p = join(dstDir, f);
  if (statSync(p).isFile() && /\.(json|bin)$/.test(f) && !keep.has(f)) {
    rmSync(p);
    console.log(`[models] 移除多餘檔案 ${f}`);
  }
}

let total = 0;
for (const m of REQUIRED_MODELS) {
  const jsonPath = join(srcDir, `${m}.json`);
  if (!existsSync(jsonPath)) {
    console.error(`[models] 缺少 ${m}.json`);
    process.exit(1);
  }
  // 依 weightsManifest 找出實際需要的 .bin（不要硬寫檔名）
  const manifest = JSON.parse(readFileSync(jsonPath, 'utf8'));
  const bins = new Set();
  for (const group of manifest.weightsManifest ?? []) for (const p of group.paths ?? []) bins.add(p);
  for (const f of [`${m}.json`, ...bins]) {
    const from = join(srcDir, f);
    if (!existsSync(from)) {
      console.error(`[models] 缺少 ${f}`);
      process.exit(1);
    }
    copyFileSync(from, join(dstDir, f));
    const size = statSync(from).size;
    total += size;
    console.log(`[models] ${f.padEnd(16)} ${fmt(size)}`);
  }
}
console.log(`[models] 合計 ${fmt(total)} → ${dstDir}`);

if (process.argv.includes('--wasm')) {
  const wasmSrc = join(nm, '@tensorflow', 'tfjs-backend-wasm', 'dist');
  const wasmDst = join(dstDir, 'wasm');
  if (!existsSync(wasmSrc)) {
    console.warn(
      '[models] --wasm：node_modules 內沒有 @tensorflow/tfjs-backend-wasm，略過。\n' +
        '         （webgl 失敗時 human 會直接退到 cpu，速度慢很多；若要離線 wasm 後備，請自行安裝\n' +
        '          @tensorflow/tfjs-backend-wasm@4.22.0 後再執行 npm run models -- --wasm）'
    );
  } else {
    mkdirSync(wasmDst, { recursive: true });
    let wt = 0;
    for (const f of readdirSync(wasmSrc)) {
      if (!f.endsWith('.wasm')) continue;
      copyFileSync(join(wasmSrc, f), join(wasmDst, f));
      wt += statSync(join(wasmSrc, f)).size;
    }
    console.log(`[models] wasm 後端 ${fmt(wt)} → ${wasmDst}`);
  }
}
