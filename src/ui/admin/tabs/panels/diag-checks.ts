/**
 * 連線檢測的 12 個檢查項目。每項回傳 { level, reason, advice? }：
 *   ok = 通過、warn = 警告、fail = 失敗、info = 資訊（不影響整體結論）。
 * 單項自行 try/catch；外層（diagnostics.ts）另有 5 秒逾時，任一項失敗不影響其他項。
 */
import type { AppContext, RecognitionTelemetry } from '../../../../contracts';

export type Level = 'ok' | 'warn' | 'fail' | 'info';

export interface CheckResult {
  level: Level;
  /** 一句白話原因 */
  reason: string;
  /** 建議處置 */
  advice?: string;
  /** 可選動作按鈕（例如請求持久化儲存） */
  action?: { label: string; run: () => Promise<string | void> };
}

export interface DiagEnv {
  ctx: AppContext;
  signal: AbortSignal;
}

export interface CheckDef {
  id: string;
  title: string;
  run(env: DiagEnv): Promise<CheckResult>;
}

const ok = (reason: string, advice?: string): CheckResult => ({ level: 'ok', reason, advice });
const warn = (reason: string, advice?: string): CheckResult => ({ level: 'warn', reason, advice });
const fail = (reason: string, advice?: string): CheckResult => ({ level: 'fail', reason, advice });
const info = (reason: string, advice?: string): CheckResult => ({ level: 'info', reason, advice });

const errMsg = (e: unknown): string => (e instanceof Error ? e.message || e.name : String(e));
const fmtBytes = (n: number): string => (n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(1)} GB` : n >= 1024 ** 2 ? `${(n / 1024 ** 2).toFixed(0)} MB` : `${Math.round(n / 1024)} KB`);

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((res) => {
    if (signal.aborted) return res();
    const t = setTimeout(res, ms);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(t);
        res();
      },
      { once: true }
    );
  });
}

/* ───────── IndexedDB 實測（獨立測試 DB，不碰正式資料） ───────── */
async function idbRoundTrip(): Promise<{ ms: number }> {
  const name = `faceclock-diag-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const t0 = performance.now();
  let db: IDBDatabase | null = null;
  try {
    db = await new Promise<IDBDatabase>((res, rej) => {
      const r = indexedDB.open(name, 1);
      r.onupgradeneeded = () => r.result.createObjectStore('t', { keyPath: 'id' });
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error ?? new Error('open 失敗'));
      r.onblocked = () => rej(new Error('open 被封鎖'));
    });
    const d = db;
    const run = <T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> =>
      new Promise((res, rej) => {
        const tx = d.transaction('t', mode);
        const req = fn(tx.objectStore('t'));
        tx.oncomplete = () => res(req.result);
        tx.onerror = () => rej(tx.error ?? new Error('交易失敗'));
        tx.onabort = () => rej(tx.error ?? new Error('交易中止'));
      });
    const payload = { id: 'probe', ts: Date.now(), text: '診斷用暫存資料' };
    await run('readwrite', (s) => s.put(payload));
    const got = await run<typeof payload | undefined>('readonly', (s) => s.get('probe') as IDBRequest<typeof payload | undefined>);
    if (!got || got.ts !== payload.ts) throw new Error('讀回的資料與寫入不一致');
    await run('readwrite', (s) => s.delete('probe'));
    const after = await run<unknown>('readonly', (s) => s.get('probe'));
    if (after !== undefined) throw new Error('刪除後仍讀得到資料');
    return { ms: Math.round(performance.now() - t0) };
  } finally {
    try {
      db?.close();
      indexedDB.deleteDatabase(name);
    } catch {
      /* 清理失敗不影響結果 */
    }
  }
}

/* ───────── 語音 voices（可能要等 voiceschanged） ───────── */
async function loadVoices(signal: AbortSignal): Promise<SpeechSynthesisVoice[]> {
  const synth = window.speechSynthesis;
  let v = synth.getVoices();
  if (v.length) return v;
  await new Promise<void>((res) => {
    const done = () => {
      synth.removeEventListener?.('voiceschanged', done);
      res();
    };
    synth.addEventListener?.('voiceschanged', done);
    void sleep(1500, signal).then(done);
  });
  v = synth.getVoices();
  return v;
}

interface BatteryLike {
  level: number;
  charging: boolean;
}

export const CHECKS: CheckDef[] = [
  /* ① 安全環境 */
  {
    id: 'secure',
    title: '安全環境（https）',
    async run() {
      const proto = location.protocol;
      const host = location.hostname;
      if (!window.isSecureContext) {
        return fail(`目前是不安全的連線（${proto}//${host}），相機與離線快取都無法使用。`, '請改用 https:// 開啟（開發機啟動後會顯示內網 https 網址與 QR Code）。');
      }
      if (proto === 'https:') return ok('已使用 https 安全連線，相機與離線快取可用。');
      return ok(`${host} 是本機位址，視同安全環境（正式部署仍需 https）。`);
    }
  },
  /* ② 相機 */
  {
    id: 'camera',
    title: '相機',
    async run({ ctx }) {
      const rec = ctx.recognition;
      const d = rec.diagnostics();
      if (rec.mock) return info(`目前使用合成鏡頭（Mock Camera，測試用），不是真實相機。場景：${rec.mock.currentScene() || '—'}。`, '實機部署請把「相機來源」改為 camera。');
      switch (rec.runState) {
        case 'running':
          return ok(`相機運作中：${d.cameraLabel || '前鏡頭'}${d.resolution ? `，${d.resolution}` : ''}。`);
        case 'loading':
          return warn('相機或模型仍在載入中。', '稍候幾秒再按「重新檢測」。');
        case 'stopped':
          return warn('辨識尚未啟動（相機沒有在運作）。', '關閉後台回到主畫面應會自動啟動；若仍未啟動請重新整理頁面。');
        case 'error':
          return fail(`相機或辨識發生錯誤：${rec.errorMessage || '未知錯誤'}。`, '請確認已允許相機權限（網址列鎖頭 → 網站設定 → 相機），並關閉其他占用相機的 App，再重新整理頁面。');
      }
      return warn('無法判斷相機狀態。');
    }
  },
  /* ③ AI 模型 */
  {
    id: 'models',
    title: 'AI 模型',
    async run({ ctx }) {
      const d = ctx.recognition.diagnostics();
      if (!d.modelsLoaded) {
        if (ctx.recognition.runState === 'loading') return warn('AI 模型載入中。', '首次載入需要幾秒到幾十秒，稍候再重新檢測。');
        return fail('AI 模型尚未載入，無法辨識人臉。', '確認模型檔（/models）存在且能下載；重新整理頁面；若是離線環境請確認已預先快取。');
      }
      const ver = d.humanVersion ? `，Human ${d.humanVersion}` : '';
      if (d.backend === 'cpu') return warn(`模型已載入，但運算後端是 CPU（速度最慢）${ver}。`, '到「辨識調參」把後端改為 webgl；或確認瀏覽器有開啟硬體加速。');
      return ok(`模型已載入，運算後端 ${d.backend}${ver}。`);
    }
  },
  /* ④ 辨識幀率（量測 3 秒） */
  {
    id: 'fps',
    title: '辨識幀率',
    async run({ ctx, signal }) {
      if (ctx.recognition.runState !== 'running') return warn('辨識沒有在執行，無法量測幀率。', '先處理上面的「相機」「AI 模型」項目。');
      const samples: RecognitionTelemetry[] = [];
      const un = ctx.recognition.onTelemetry((t) => samples.push(t));
      await sleep(3000, signal);
      un();
      if (samples.length === 0) return fail('3 秒內沒有收到任何辨識資料，推論可能卡住了。', '重新整理頁面；若持續發生，到「辨識調參」降低偵測頻率或改用 webgl 後端。');
      const avgFps = samples.reduce((a, t) => a + t.fps, 0) / samples.length;
      const avgInf = samples.reduce((a, t) => a + t.inferenceMs, 0) / samples.length;
      const target = ctx.settings.get().recognition.detectFps;
      const text = `實際約 ${avgFps.toFixed(1)} 幀/秒（設定 ${target}），單次推論約 ${avgInf.toFixed(0)} ms。`;
      if (avgFps < 1) return fail(`${text}幾乎跑不動。`, '到「辨識調參」降低偵測頻率，或把後端改為 webgl；舊手機可考慮降低相機解析度。');
      if (avgFps < 3) return warn(`${text}偏慢，辨識反應會遲鈍。`, `到「辨識調參」降低偵測頻率（目前 ${target}），或改用 webgl 後端；若是刻意設定可忽略。`);
      return ok(text);
    }
  },
  /* ⑤ IndexedDB */
  {
    id: 'idb',
    title: 'IndexedDB 讀寫',
    async run() {
      if (!('indexedDB' in window)) return fail('此瀏覽器不支援 IndexedDB，無法儲存員工與打卡資料。', '請改用較新的 Chrome / Edge。');
      try {
        const { ms } = await idbRoundTrip();
        return ok(`實測寫入 → 讀取 → 刪除成功（${ms} ms，使用獨立測試資料庫，未動正式資料）。`);
      } catch (e) {
        return fail(`IndexedDB 實測失敗：${errMsg(e)}。`, '可能是無痕模式、儲存空間已滿或網站資料被封鎖；請改用一般視窗，並檢查瀏覽器的網站資料設定。');
      }
    }
  },
  /* ⑥ 儲存空間 */
  {
    id: 'storage',
    title: '儲存空間',
    async run() {
      const s = navigator.storage;
      if (!s || typeof s.estimate !== 'function') return info('此瀏覽器不提供儲存空間資訊。');
      let usage = 0;
      let quota = 0;
      try {
        const e = await s.estimate();
        usage = e.usage ?? 0;
        quota = e.quota ?? 0;
      } catch (e) {
        return warn(`讀取儲存空間失敗：${errMsg(e)}。`);
      }
      let persisted: boolean | null = null;
      try {
        persisted = typeof s.persisted === 'function' ? await s.persisted() : null;
      } catch {
        persisted = null;
      }
      const pct = quota ? (usage / quota) * 100 : 0;
      const base = `已用 ${fmtBytes(usage)} / 配額 ${fmtBytes(quota)}（${pct.toFixed(1)}%）；持久化儲存：${persisted === null ? '未知' : persisted ? '已啟用' : '未啟用'}。`;
      if (pct > 80) return warn(`${base}空間快滿了。`, '請匯出並清理舊的打卡紀錄，或釋放手機儲存空間。');
      if (persisted === false && typeof s.persist === 'function') {
        return {
          level: 'warn',
          reason: `${base}未啟用時，手機在空間不足時可能自動清掉員工人臉資料。`,
          advice: '按「請求持久化」讓瀏覽器不要自動清除（部分瀏覽器需先安裝到主畫面才會核准）。',
          action: {
            label: '請求持久化',
            run: async () => {
              const granted = await s.persist();
              return granted ? '已啟用持久化儲存' : '瀏覽器沒有核准（可先把網頁安裝到主畫面再試）';
            }
          }
        };
      }
      return ok(base);
    }
  },
  /* ⑨ Service Worker 與離線快取 */
  {
    id: 'sw',
    title: '離線快取（Service Worker）',
    async run() {
      if (!window.isSecureContext || !('serviceWorker' in navigator)) return warn('目前環境不支援 Service Worker，離線快取不會啟用；仍可正常打卡。', '改用 https（受信任憑證）或 localhost 開啟。');
      let reg: ServiceWorkerRegistration | undefined;
      try {
        reg = await navigator.serviceWorker.getRegistration();
      } catch (e) {
        return warn(`讀取 Service Worker 失敗：${errMsg(e)}。`);
      }
      let cacheNames: string[] = [];
      try {
        if ('caches' in window) cacheNames = await caches.keys();
      } catch {
        cacheNames = [];
      }
      if (reg && reg.active) return ok(`離線快取已啟用（Service Worker：${reg.active.state}，${cacheNames.length} 個快取）。`);
      if (reg && (reg.installing || reg.waiting)) return warn('Service Worker 正在安裝中。', '稍候再重新檢測。');
      if (import.meta.env.DEV) return info('開發模式不註冊 Service Worker，離線快取未啟用（正式建置才會啟用）。');
      return warn('目前用自簽憑證，離線快取不會啟用；仍可正常打卡。', '若要離線快取，請改用受信任的 https 憑證（或把站台放在 localhost）。');
    }
  },
  /* ⑩ 語音 */
  {
    id: 'speech',
    title: '語音播報',
    async run({ ctx, signal }) {
      const enabled = ctx.settings.get().behavior.voice;
      const downgrade = (r: CheckResult): CheckResult => (enabled ? r : { ...r, level: 'info', reason: `${r.reason}（語音播報目前已關閉）` });
      if (!('speechSynthesis' in window)) return downgrade(warn('此瀏覽器不支援語音合成，無法語音播報。', '不影響打卡；可在「外觀與行為」關閉語音。'));
      const voices = await loadVoices(signal);
      const tw = voices.filter((v) => /^zh[-_]TW$/i.test(v.lang));
      if (tw.length) return ok(`找到 ${tw.length} 個繁體中文（zh-TW）語音：${tw[0].name}。`);
      const zh = voices.filter((v) => /^zh/i.test(v.lang));
      if (zh.length) return downgrade(warn(`沒有 zh-TW 語音，只有 ${zh[0].lang}（${zh[0].name}），腔調可能不同。`, 'Android：設定 → 文字轉語音輸出 → 安裝繁體中文語音資料。'));
      return downgrade(warn(`找不到中文語音（共 ${voices.length} 個語音），播報可能沒聲音或念不出中文。`, 'Android：設定 → 文字轉語音輸出 → 安裝繁體中文語音資料；也可到「外觀與行為」關閉語音。'));
    }
  },
  /* ⑪ 螢幕 / 全螢幕 / 方向 / WakeLock */
  {
    id: 'screen',
    title: '螢幕與全螢幕',
    async run() {
      const w = window.innerWidth;
      const h = window.innerHeight;
      const orient = screen.orientation?.type ?? (w >= h ? 'landscape' : 'portrait');
      const landscape = /landscape/.test(orient);
      const fsOk = !!document.fullscreenEnabled;
      const isFs = !!document.fullscreenElement || window.matchMedia('(display-mode: fullscreen)').matches || window.matchMedia('(display-mode: standalone)').matches;
      const wl = 'wakeLock' in navigator;
      const parts = `視窗 ${w}×${h}（${landscape ? '橫向' : '直向'}）· 全螢幕 API ${fsOk ? '支援' : '不支援'}（目前${isFs ? '已' : '未'}全螢幕）· WakeLock ${wl ? '支援' : '不支援'}。`;
      if (!landscape) return warn(`目前是直向。${parts}`, '本機是橫版打卡機，請把手機橫放（並在系統設定關閉自動旋轉鎖定）。');
      if (!wl) return warn(`瀏覽器不支援 WakeLock，螢幕可能自動關閉。${parts}`, '請在手機系統設定把「螢幕逾時」設為最長或「永不」。');
      if (!fsOk) return warn(`瀏覽器不支援全螢幕。${parts}`, '建議把網頁「加到主畫面」以全螢幕開啟。');
      if (!isFs) return info(parts, '正式使用請點「點擊開始」進入全螢幕，或把網頁安裝到主畫面。');
      return ok(parts);
    }
  },
  /* ⑫ 電池 */
  {
    id: 'battery',
    title: '電池與充電',
    async run() {
      const nav = navigator as Navigator & { getBattery?: () => Promise<BatteryLike> };
      if (typeof nav.getBattery !== 'function') return info('此瀏覽器不提供電池資訊。', '請自行確認手機持續充電，並在 Android 系統開啟「電池保護（充電上限 80%）」、關閉自動休眠。');
      let b: BatteryLike;
      try {
        b = await Promise.race([nav.getBattery(), new Promise<never>((_, rej) => setTimeout(() => rej(new Error('讀取逾時')), 3000))]);
      } catch (e) {
        return info(`讀取電池資訊失敗：${errMsg(e)}。`);
      }
      const pct = Math.round(b.level * 100);
      if (!b.charging) {
        if (pct < 15) return fail(`電量只剩 ${pct}% 且沒有在充電，隨時可能關機。`, '請立即接上充電線；24 小時常駐必須持續供電。');
        return warn(`目前沒有在充電（電量 ${pct}%）。`, '請確認充電線與插座；24 小時常駐必須持續供電。');
      }
      return ok(`充電中，電量 ${pct}%。`, '建議在系統設定開啟「電池保護（充電上限 80%）」並關閉自動休眠，延長電池壽命。');
    }
  },
  /* ⑬ 時間與時區 */
  {
    id: 'time',
    title: '時間與時區',
    async run() {
      const now = new Date();
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || '未知';
      const off = -now.getTimezoneOffset();
      const sign = off >= 0 ? '+' : '-';
      const hh = String(Math.floor(Math.abs(off) / 60)).padStart(2, '0');
      const mm = String(Math.abs(off) % 60).padStart(2, '0');
      const local = `${now.getFullYear()}/${String(now.getMonth() + 1).padStart(2, '0')}/${String(now.getDate()).padStart(2, '0')} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}`;
      const head = `本機時間 ${local}，時區 ${tz}（UTC${sign}${hh}:${mm}）`;
      return info(`${head}。`, '打卡時間以本機時鐘為準，請確認裝置已開啟「自動設定日期與時間」。');
    }
  },
  /* ⑭ 裝置資訊 */
  {
    id: 'device',
    title: '裝置資訊',
    async run() {
      const nav = navigator as Navigator & { deviceMemory?: number };
      const cores = nav.hardwareConcurrency;
      const mem = nav.deviceMemory;
      const txt = `螢幕 ${screen.width}×${screen.height}，DPR ${window.devicePixelRatio}，視窗 ${window.innerWidth}×${window.innerHeight}，記憶體 ${mem ? `約 ${mem} GB` : '未知'}，CPU 核心 ${cores ?? '未知'}。UA：${navigator.userAgent}`;
      if ((cores !== undefined && cores <= 2) || (mem !== undefined && mem <= 1)) return warn(`裝置效能偏低。${txt}`, '到「辨識調參」把偵測頻率降到 3–5，必要時降低相機解析度。');
      return ok(txt);
    }
  }
];
