/**
 * 後台「效能檢測」頁（隱藏分頁：不在左側導覽列，從「辨識調參 → 偵測與效能」的「⚡ 開始效能檢測 ›」進入，
 * 頁內有「‹ 返回辨識調參」；admin.open('perf') 仍可直接開）。
 * 像遊戲的「開始檢測」——逐一實測本機各運算後端（webgl / webgpu / wasm / cpu）的推論速度，
 * 列出平均 / 中位 / p95 / 可達 fps / 相對倍率，標出推薦，並可一鍵套用。
 *
 * 與調參頁同步：結果存進 localStorage 專用鍵（不進 settings、不污染設定匯出）；檢測完成若有更快的後端，
 * 會自動把「運算後端」設定改成推薦者（下拉選單立刻反映），並彈出對話框詢問是否立即重新載入；
 * 選「稍後」則由後台外殼在頁面頂端保留「需重新載入才能生效」提示列。
 *
 * 安全性：實際量測由 RecognitionService.runBenchmark 執行（暫停打卡、不關相機、完成/取消/例外一定還原）。
 * 本分頁離開時會呼叫 cancelBenchmark()；結果也會寫進 logger（tag=perf，可由 logs/device.log 遠端讀取）。
 *
 * 測試用網址參數：?perfFrames=6（每個後端量幾幀）&perfWarm=1（暖機幀數）&perfMaxMs=15000（單一後端量測時間上限）&perfBackends=webgl,cpu。
 */
import type { AdminTab, AppContext, BenchBackend, BenchmarkProgress, BenchmarkReport, RecognitionTelemetry } from '../../../contracts';
import { BACKEND_LABEL, BACKEND_PLAIN, BACKEND_TECH, collectDeviceInfo, probeBackends, type BackendProbe, type DeviceInfo } from '../../../recognition/backends';
import { SAMPLE_HELP, SAMPLE_PRESETS, conclusionText, diagnosePace, lookHereText, rankResults, speedStars, starsText, type RankedResult } from '../../../recognition/perf-stats';
import { loadPerfSnapshot, onPerfSnapshot, savePerfSnapshot, type PerfSnapshot } from '../../../recognition/perf-snapshot';
import { h, toast } from '../ui-kit';
import { Bag, ago, banner, confirmBox, createKit, fold, liveText, statusBadge, tabHead } from './panels/controls';
import { createBackendControl, createFpsCapNote, injectStyle, reloadPage } from './panels/perf-controls';

const CSS = `
.sc-perf { min-width: 0; max-width: 100%; }
.sc-perf .sc-card { min-width: 0; max-width: 100%; }
.sc-perf-grid { display: grid; gap: 6px 14px; grid-template-columns: repeat(auto-fit, minmax(min(210px, 100%), 1fr)); }
.sc-perf-kv { display: flex; flex-direction: column; min-width: 0; padding: 6px 0; border-bottom: 1px dashed var(--a-border); }
.sc-perf-kv .k { font-size: 12px; color: var(--a-muted); }
.sc-perf-kv .v { font-size: 13px; font-weight: 600; overflow-wrap: anywhere; }
.sc-perf-kv .v small { font-weight: 400; color: var(--a-muted); }
.sc-perf-chips { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
.sc-perf-chip { display: inline-flex; flex-direction: column; gap: 1px; padding: 6px 10px; border-radius: 10px; border: 1px solid var(--a-border); background: var(--a-surface2); font-size: 12px; max-width: 100%; min-width: 0; }
.sc-perf-chip b { font-size: 13px; }
.sc-perf-chip.ok { border-color: color-mix(in srgb, var(--a-ok) 50%, transparent); background: color-mix(in srgb, var(--a-ok) 10%, var(--a-surface)); }
.sc-perf-chip.no { opacity: .85; }
.sc-perf-chip .why { color: var(--a-muted); overflow-wrap: anywhere; }
.sc-perf-actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-bottom: 8px; }
.sc-perf-actions .sc-select { width: auto; min-width: 120px; flex: 0 1 auto; }
.sc-perf-prog { margin: 6px 0 2px; }
.sc-perf-prog .bar { height: 8px; border-radius: 999px; background: color-mix(in srgb, var(--a-text) 10%, transparent); overflow: hidden; }
.sc-perf-prog .bar i { display: block; height: 100%; width: 0; background: var(--a-primary); transition: width .15s linear; }
.sc-perf-prog .msg { font-size: 12px; color: var(--a-muted); margin-top: 4px; overflow-wrap: anywhere; }
.sc-perf-concl { font-weight: 700; font-size: 14px; margin: 10px 0 4px; overflow-wrap: anywhere; }
.sc-perf-meta { font-size: 12px; color: var(--a-muted); margin: 2px 0 8px; overflow-wrap: anywhere; line-height: 1.5; }
.sc-perf-tablewrap { overflow-x: auto; max-width: 100%; border: 1px solid var(--a-border); border-radius: 12px; }
.sc-perf-table { width: 100%; border-collapse: collapse; font-size: 13px; }
.sc-perf-table th, .sc-perf-table td { padding: 8px 10px; text-align: left; border-bottom: 1px solid var(--a-border); vertical-align: middle; }
.sc-perf-table tr:last-child td { border-bottom: 0; }
.sc-perf-table th { font-size: 12px; color: var(--a-muted); font-weight: 600; background: var(--a-surface2); white-space: nowrap; }
.sc-perf-table td.num { font-variant-numeric: tabular-nums; white-space: nowrap; }
.sc-perf-table td small { display: block; color: var(--a-muted); font-size: 11px; white-space: nowrap; }
.sc-perf-table tr.best td { background: color-mix(in srgb, var(--a-ok) 9%, transparent); }
.sc-perf-table tr.unsup td { color: var(--a-muted); }
.sc-perf-table .name { font-weight: 700; display: flex; flex-wrap: wrap; gap: 4px; align-items: center; }
.sc-perf-table .why { white-space: normal; overflow-wrap: anywhere; font-size: 12px; }
.sc-perf-table .meter { height: 5px; border-radius: 999px; background: color-mix(in srgb, var(--a-text) 10%, transparent); margin-top: 4px; min-width: 56px; overflow: hidden; }
.sc-perf-table .meter i { display: block; height: 100%; background: var(--a-primary); }
.sc-perf-table tr.best .meter i { background: var(--a-ok); }
.sc-perf-note { margin-top: 10px; }
.sc-perf .sc-pn-tabhead { justify-content: flex-start; }
.sc-perf .sc-pn-tabhead h3 { margin-right: auto; }
.sc-perf-back { flex: none; min-height: 40px; padding: 0 14px; font-weight: 700; border-radius: 12px; border: 1.5px solid color-mix(in srgb, var(--a-primary) 55%, transparent); background: color-mix(in srgb, var(--a-primary) 10%, var(--a-surface)); color: var(--a-primary); cursor: pointer; font-size: 14px; }
.sc-perf-back:active { transform: scale(.97); }
.sc-perf-sample { display: flex; flex-direction: column; gap: 4px; margin: 4px 0 10px; min-width: 0; }
.sc-perf-sample .name { font-weight: 700; font-size: 13px; }
.sc-perf-sample .sc-select { width: 100%; max-width: 100%; }
.sc-perf-sample .hint { font-size: 12px; line-height: 1.5; color: var(--a-muted); overflow-wrap: anywhere; }
.sc-perf-sample .last { font-size: 12px; color: var(--a-muted); }
.sc-perf-answer { margin-top: 10px; padding: 10px 12px; border-radius: 12px; font-size: 13px; line-height: 1.6; background: color-mix(in srgb, var(--a-ok) 10%, var(--a-surface)); border: 1px solid color-mix(in srgb, var(--a-ok) 35%, transparent); overflow-wrap: anywhere; }
.sc-perf-answer b { font-weight: 700; }
.sc-perf-answer ul { margin: 6px 0 0; padding-left: 18px; }
.sc-perf-actions .sc-btn-primary { flex: 1 1 150px; min-height: 48px; font-size: 15px; font-weight: 700; }
@media (min-width: 561px) { .sc-perf-actions .sc-btn-primary { max-width: 360px; } }
.sc-perf-look { margin: 10px 0 8px; padding: 10px 12px; border-radius: 12px; font-size: 14px; font-weight: 700; line-height: 1.5; background: color-mix(in srgb, var(--a-ok) 12%, var(--a-surface)); border: 1.5px solid color-mix(in srgb, var(--a-ok) 45%, transparent); overflow-wrap: anywhere; }
.sc-perf-table .stars { color: #e0a100; letter-spacing: 1px; font-size: 15px; white-space: nowrap; }
.sc-perf-table .tech { font-weight: 400; font-size: 11px; color: var(--a-muted); }
.sc-perf-table .desc { white-space: normal; font-size: 12.5px; line-height: 1.5; min-width: 180px; }
.sc-perf-table .desc small { white-space: normal; }
.sc-perf-heat { margin-top: 8px; padding: 10px 12px; border-radius: 12px; font-size: 13px; line-height: 1.6; background: color-mix(in srgb, var(--a-warn) 10%, var(--a-surface)); border: 1px solid color-mix(in srgb, var(--a-warn) 40%, transparent); overflow-wrap: anywhere; }
.sc-perf-heat ul { margin: 4px 0 0; padding-left: 18px; }
.sc-perf-autobtn { width: 100%; min-height: 52px; font-size: 16px; font-weight: 800; margin: 4px 0 8px; }
.sc-perf-autonote { font-size: 12px; color: var(--a-warn); margin: 0 0 8px; overflow-wrap: anywhere; }
.sc-perf [hidden] { display: none !important; }
@media (max-width: 560px) {
  .sc-perf-actions .sc-btn { flex: 1 1 auto; }
  /* 窄螢幕：每個後端改成一張小卡（不用橫向捲動） */
  .sc-perf-table, .sc-perf-table tbody { display: block; }
  .sc-perf-table thead { display: none; }
  .sc-perf-table tr { display: grid; grid-template-columns: 1fr 1fr; gap: 2px 10px; padding: 8px 10px; border-bottom: 1px solid var(--a-border); }
  .sc-perf-table tr:last-child { border-bottom: 0; }
  .sc-perf-table td { display: block; padding: 0; border: 0; min-width: 0; }
  .sc-perf-table td::before { content: attr(data-l); display: block; font-size: 11px; color: var(--a-muted); }
  .sc-perf-table td:first-child, .sc-perf-table td:last-child, .sc-perf-table td.why { grid-column: 1 / -1; }
  .sc-perf-table td:first-child::before, .sc-perf-table td.why::before, .sc-perf-table td:last-child::before { content: none; }
  .sc-perf-table td.num, .sc-perf-table td small { white-space: normal; }
  .sc-perf-table td:last-child:empty { display: none; }
  .sc-perf-table tr.best td { background: transparent; }
  .sc-perf-table tr.best { background: color-mix(in srgb, var(--a-ok) 9%, transparent); }
}
`;

/** localStorage 不可用時的記憶體後備（離開分頁再回來還看得到上一次結果） */
let memSnap: PerfSnapshot | null = null;
const getSnap = (): PerfSnapshot | null => loadPerfSnapshot() ?? memSnap;

function baseUrl(): string {
  try {
    return (import.meta as unknown as { env?: { BASE_URL?: string } }).env?.BASE_URL ?? '/';
  } catch {
    return '/';
  }
}

function urlParam(name: string): string | null {
  try {
    return new URLSearchParams(location.search).get(name);
  } catch {
    return null;
  }
}

const f1 = (v: number | undefined) => (v === undefined || !Number.isFinite(v) ? '—' : v.toFixed(1));

function kv(k: string, v: string | Node, small?: string): HTMLElement {
  return h('div', { class: 'sc-perf-kv' }, h('span', { class: 'k' }, k), h('span', { class: 'v' }, v, small ? h('small', {}, ` ${small}`) : null));
}

export const perfTab: AdminTab = {
  id: 'perf',
  title: '效能檢測',
  icon: '⚡',
  mount(container: HTMLElement, ctx: AppContext) {
    injectStyle('sc-perf-tab-style', CSS);
    const bag = new Bag();
    let alive = true;
    bag.add(() => {
      alive = false;
    });
    const rec = ctx.recognition;
    const supported = typeof rec.runBenchmark === 'function';
    const liveName = (): string => rec.diagnostics().backend || '';
    // 運算後端下拉選單：與「辨識調參」頁是同一個設定（kit 訂閱 settings，所以任一邊改都會立刻反映）
    const kit = createKit(ctx.settings, () => undefined);
    bag.add(kit.dispose);

    /* ───────────── 這支手機（裝置與後端可用性） ───────────── */
    const liveBackend = liveText('', '—');
    const liveFps = liveText('', '—');
    const deviceGrid = h('div', { class: 'sc-perf-grid', 'data-testid': 'perf-device' });
    const chips = h('div', { class: 'sc-perf-chips', 'data-testid': 'perf-probes' });
    const deviceCard = h(
      'section',
      { class: 'sc-card', 'data-testid': 'perf-device-card' },
      h('h3', { class: 'sc-card-title' }, '這支手機'),
      deviceGrid,
      h('div', { class: 'sc-muted', style: 'margin-top:10px' }, '可用的加速方式（只是「理論上能不能跑」；實際速度請按「自動檢測」）'),
      chips
    );

    const liveBackendEl = kv('目前使用的運算後端', liveBackend.el);
    const liveFpsEl = kv('目前實際幀率 / 推論', liveFps.el);

    function renderDevice(info: DeviceInfo, probes: BackendProbe[]) {
      deviceGrid.replaceChildren(
        liveBackendEl,
        liveFpsEl,
        kv('WebGL', info.webgl.supported ? `${info.webgl.webgl2 ? 'WebGL 2' : 'WebGL 1'}` : '不支援', info.webgl.supported ? (info.webgl.version ?? '') : ''),
        kv('GPU', info.webgl.renderer ? info.webgl.renderer : '—', info.webgl.software ? '（軟體渲染：沒有硬體加速）' : ''),
        kv('CPU 核心數', info.hardwareConcurrency === null ? '—' : String(info.hardwareConcurrency)),
        kv('記憶體', info.deviceMemory === null ? '瀏覽器未提供' : `約 ${info.deviceMemory} GB`),
        kv('WebAssembly SIMD', info.wasmSimd ? '支援' : '不支援'),
        kv('相機解析度', rec.diagnostics().resolution ?? '—'),
        kv('辨識模型', rec.diagnostics().humanVersion ? `human ${rec.diagnostics().humanVersion}` : '—')
      );
      chips.replaceChildren(
        ...probes.map((p) =>
          h(
            'div',
            { class: `sc-perf-chip ${p.supported ? 'ok' : 'no'}`, 'data-backend': p.backend, 'data-supported': String(p.supported) },
            h('b', {}, `${p.supported ? '✓' : '✗'} ${BACKEND_LABEL[p.backend]}`),
            h('span', { class: 'why' }, p.supported ? (p.note ?? '可用') : `不支援：${p.reason ?? '—'}`)
          )
        )
      );
    }
    deviceGrid.append(liveBackendEl, liveFpsEl, h('div', { class: 'sc-muted' }, '讀取裝置資訊中…'));
    void (async () => {
      try {
        const info = await collectDeviceInfo();
        const probes = await probeBackends(`${baseUrl()}models/wasm/`, info);
        if (alive) renderDevice(info, probes);
      } catch (e) {
        ctx.log.warn('perf', '裝置資訊讀取失敗', String((e as Error)?.message ?? e));
      }
    })();

    /* ───────────── 幀率診斷＋幀率上限怎麼設 ───────────── */
    const diagHead = liveText('sc-perf-head', '尚無即時數據');
    const diagTip = liveText('sc-muted sc-pn-hint sc-perf-tip', '');
    const answerDyn = h('div', { 'data-testid': 'perf-fps-dyn' });
    const answer = h(
      'div',
      { class: 'sc-perf-answer', 'data-testid': 'perf-fps-answer' },
      h('b', {}, '偵測頻率上限（目前最高 30）要調高嗎？不用。'),
      h(
        'ul',
        {},
        h('li', {}, '幀率由「推論時間」決定，約 1000 ÷ 推論毫秒。例：推論 110 毫秒最多約 9 幀/秒；推論 67 毫秒約 15 幀/秒。'),
        h('li', {}, '設成 48、60 都不會更快，30 已經足夠；真正的瓶頸是推論速度，不是這個設定。'),
        h('li', {}, '想更快：換更快的運算後端（本頁檢測）、或降低相機解析度。'),
        h('li', {}, '如果你看到「48」，那是檢測的「取樣張數」，不是幀率上限。')
      ),
      answerDyn
    );
    const diagCard = h(
      'section',
      { class: 'sc-card', 'data-testid': 'perf-diag' },
      h('h3', { class: 'sc-card-title' }, '幀率診斷與上限'),
      h('div', { class: 'sc-perf-pace' }, diagHead.el, diagTip.el),
      createFpsCapNote(ctx),
      answer
    );
    function paintAnswer() {
      const snap = getSnap();
      if (!snap) {
        answerDyn.replaceChildren();
        return;
      }
      const lines = snap.report.results
        .filter((r) => r.supported && r.frames > 0 && r.avgMs && r.faces !== 0)
        .map((r) => `${BACKEND_LABEL[r.backend]} 推論 ${r.avgMs!.toFixed(0)} ms ≈ 最多 ${r.fps?.toFixed(1) ?? '—'} 幀/秒`);
      answerDyn.replaceChildren(
        h('div', { style: 'margin-top:6px' }, h('b', {}, '你這支手機（上次檢測實測）：'), lines.length ? lines.join('；') : '沒有有效結果', `。幀率上限就是這些數字，不會因為設定更高而變快。`)
      );
    }
    paintAnswer();
    bag.add(onPerfSnapshot(paintAnswer));

    let lastTel: RecognitionTelemetry | null = null;
    let lastLive = 0;
    function paintLive(force = false) {
      const now = performance.now();
      if (!force && now - lastLive < 700) return;
      lastLive = now;
      const s = ctx.settings.get().recognition;
      const t = lastTel;
      const d = rec.diagnostics();
      const nm = (b: string) => BACKEND_LABEL[b as keyof typeof BACKEND_LABEL] ?? b;
      const pref = s.backend === 'auto' ? '（設定：自動）' : s.backend !== d.backend ? `（設定：${nm(s.backend)}，重新載入後生效）` : '';
      liveBackend.set(`${d.backend ? nm(d.backend) : '—'}${pref}`);
      if (!t || !(t.fps > 0)) {
        liveFps.set('—');
        diagHead.set('尚無即時數據（辨識尚未跑起來或相機未就緒）');
        diagTip.set('');
        return;
      }
      liveFps.set(`${t.fps.toFixed(1)} 幀/秒 · ${t.inferenceMs} ms`);
      const dg = diagnosePace({ fps: t.fps, inferenceMs: t.inferenceMs, detectFps: s.detectFps, idleDetectFps: s.idleDetectFps, backend: t.backend, pace: t.pace, cameraResolution: d.resolution, hasFace: t.faceCount > 0 });
      diagHead.set(dg.headline);
      diagTip.set(dg.tips.join(' '));
    }
    bag.add(
      rec.onTelemetry((t) => {
        lastTel = t;
        paintLive();
      })
    );
    bag.add(ctx.settings.subscribe(() => paintLive(true)));
    bag.interval(() => paintLive(true), 2000);
    paintLive(true);

    /* ───────────── 效能檢測 ───────────── */
    const presetSel = h(
      'select',
      { class: 'sc-select', 'aria-label': '取樣張數', 'data-testid': 'perf-preset' },
      ...SAMPLE_PRESETS.map((p) => h('option', { value: p.value }, p.label))
    );
    presetSel.value = 'mid';
    const lastRun = liveText('last', '');
    const sampleBox = h(
      'label',
      { class: 'sc-perf-sample', 'data-testid': 'perf-sample' },
      h('span', { class: 'name' }, '取樣張數（每個後端量幾張畫面）'),
      presetSel,
      h('span', { class: 'hint', 'data-testid': 'perf-sample-help' }, SAMPLE_HELP),
      h('span', { class: 'last', 'data-testid': 'perf-sample-last' }, lastRun.el)
    );
    function paintLastRun() {
      const snap = getSnap();
      lastRun.set(snap ? `上次檢測：取樣 ${snap.frames} 張，總共花了 ${Math.round(snap.report.durationMs / 1000)} 秒（${ago(snap.at)}）` : '');
    }
    paintLastRun();
    bag.add(onPerfSnapshot(paintLastRun));

    const startBtn = h('button', { class: 'sc-btn sc-btn-primary', type: 'button', 'data-testid': 'perf-start' }, '自動檢測');
    const cancelBtn = h('button', { class: 'sc-btn', type: 'button', hidden: true, 'data-testid': 'perf-cancel' }, '取消');
    const status = statusBadge('', '待機');
    status.el.setAttribute('data-testid', 'perf-status');
    const progBar = h('i');
    const progMsg = liveText('msg', '');
    const prog = h('div', { class: 'sc-perf-prog', hidden: true, 'data-testid': 'perf-progress' }, h('div', { class: 'bar' }, progBar), progMsg.el);
    const resultBox = h('div', { 'data-testid': 'perf-result' });

    const benchCard = h(
      'section',
      { class: 'sc-card', 'data-testid': 'perf-bench-card' },
      h('h3', { class: 'sc-card-title' }, '加速方式檢測'),
      h('div', { class: 'sc-muted', style: 'margin-bottom:8px' }, '檢測期間會暫停辨識打卡、不會關閉相機，完成或取消後自動還原。依裝置速度約需 10–60 秒。'),
      h('div', { class: 'sc-perf-autonote', 'data-testid': 'perf-heat-note' }, '檢測期間手機會較燙，約 1 分鐘，請勿長時間重複執行。'),
      sampleBox,
      h('div', { class: 'sc-perf-actions' }, startBtn, cancelBtn, status.el),
      prog,
      resultBox
    );
    if (!supported) {
      startBtn.disabled = true;
      resultBox.append(banner('warn', '這個環境的辨識服務不支援效能檢測。'));
    }

    // 加速方式設定：與「辨識調參」頁同一個設定；預設「自動」。最醒目處放「自動檢測」主色按鈕
    const autoBtn = h('button', { class: 'sc-btn sc-btn-primary sc-perf-autobtn', type: 'button', 'data-testid': 'perf-autodetect' }, '⚡ 自動檢測（找出最快的加速方式）');
    const backendCard = h(
      'section',
      { class: 'sc-card', 'data-testid': 'perf-backend-card' },
      h('h3', { class: 'sc-card-title' }, '加速方式設定'),
      autoBtn,
      h('div', { class: 'sc-muted', style: 'margin-bottom:8px' }, '預設「自動」就好：有檢測過就用最快的，沒檢測過就用最穩的。和「辨識調參」頁是同一個設定。'),
      h('div', { class: 'sc-pn-params' }, createBackendControl(ctx, kit))
    );
    const heatCard = h(
      'section',
      { class: 'sc-card', 'data-testid': 'perf-heat-card' },
      h('h3', { class: 'sc-card-title' }, '手機發燙怎麼辦'),
      h(
        'div',
        { class: 'sc-perf-heat' },
        h('b', {}, '預設已經是省電模式：沒人在前面時降速待機，有人臉才全速。'),
        h(
          'ul',
          {},
          h('li', {}, '先把下面的「加速時最大佔用」調低（預設 60%，還燙就試 40–50%）。'),
          h('li', {}, '避免長時間連續做效能檢測（檢測期間是全速，手機會比平常燙）。'),
          h('li', {}, '平常用「自動」就好，不需要常常重新檢測；充電線、保護殼太厚也會讓手機更燙。')
        )
      ),
      h('div', { class: 'sc-pn-params', style: 'margin-top:8px' }, kit.slider('recognition.maxLoadPct', { label: '加速時最大佔用', min: 10, max: 100, step: 5, unit: '%', recommend: '40–70', hint: '有人臉時最多佔用多少運算時間；越低越不燙、辨識略慢。' }).el)
    );

    let running = false;
    let progressSeen = 0;

    function setRunning(on: boolean) {
      running = on;
      startBtn.disabled = on || !supported;
      autoBtn.disabled = on || !supported;
      presetSel.disabled = on;
      cancelBtn.hidden = !on;
      cancelBtn.disabled = false;
      cancelBtn.textContent = '取消';
      prog.hidden = !on;
      status.set(on ? 'info' : '', on ? '檢測中' : '待機');
      if (on) {
        progBar.style.width = '0%';
        progMsg.set('準備中…');
      }
    }

    function onProgress(p: BenchmarkProgress) {
      if (!alive) return;
      // 進度＝(已完成後端 + 目前後端內的進度) / 總後端數
      const within = p.frames ? Math.min(1, (p.frame ?? 0) / p.frames) : 0;
      const phaseBase = p.phase === 'measure' ? 0.4 + within * 0.6 : p.phase === 'warmup' ? 0.25 + within * 0.15 : p.phase === 'load' ? 0.05 : 0;
      const pct = p.total > 0 ? (Math.max(0, p.index - 1) + phaseBase) / p.total : 0;
      progressSeen = Math.max(progressSeen, pct);
      progBar.style.width = `${Math.round((p.phase === 'done' ? 1 : p.phase === 'restore' ? 0.98 : progressSeen) * 100)}%`;
      progMsg.set(p.message);
    }

    /** 手動套用某個後端（結果表的「套用此後端」）。下拉選單透過 settings 訂閱立刻跟著變；頂端提示列由後台外殼負責 */
    function applyBackend(b: BenchBackend) {
      ctx.settings.set({ recognition: { backend: b } });
      ctx.log.info('perf', `套用運算後端 ${b}（需重新載入頁面）`, { from: rec.diagnostics().backend });
      toast(`已將加速方式設為「${BACKEND_LABEL[b]}」，重新載入頁面後生效`, 'ok');
      refreshReport();
    }

    let shown: { report: BenchmarkReport; at: number; saved: boolean } | null = null;
    function refreshReport() {
      if (shown) renderReport(shown.report, shown.at, shown.saved);
    }
    bag.add(ctx.settings.subscribe(() => refreshReport()));

    function renderReport(report: BenchmarkReport, at: number, fromSaved: boolean) {
      shown = { report, at, saved: fromSaved };
      const live = liveName() || report.current;
      // 「目前」永遠指「現在實際執行的後端」（重新載入換後端後，舊結果的「目前」會跟著更新）
      const results = report.results.map((r) => ({ ...r, current: r.backend === live }));
      const rank = rankResults(results, live);
      const slowestLabel = rank.slowest;
      const maxFps = Math.max(1, ...rank.rows.filter((r) => r.rank > 0).map((r) => r.fps ?? 0));
      const prefNow = ctx.settings.get().recognition.backend;
      const concl = report.cancelled && !rank.best ? '已取消，沒有量到完整的結果。' : report.cancelled ? `（已取消，結果不完整）${conclusionText(rank, live, BACKEND_LABEL)}` : conclusionText(rank, live, BACKEND_LABEL);

      const rows = rank.rows.map((r) => renderRow(r, slowestLabel, maxFps, prefNow, live));
      const table = h(
        'table',
        { class: 'sc-perf-table', 'data-testid': 'perf-table' },
        h('thead', {}, h('tr', {}, h('th', {}, '加速方式'), h('th', {}, '速度'), h('th', {}, '這是什麼、適合誰'), h('th', {}, '實測'), h('th', {}, ''))),
        h('tbody', {}, ...rows)
      );
      const metaParts = [
        fromSaved ? `這是上次的檢測結果（${ago(at)}）` : '',
        report.input === 'camera' ? `量測畫面：真實相機畫面${report.inputSize ? ` ${report.inputSize}` : ''}（含人臉）` : `量測畫面：內建測試人臉${report.inputSize ? ` ${report.inputSize}` : ''}`,
        report.inputNote ?? '',
        `耗時 ${(report.durationMs / 1000).toFixed(1)} 秒`,
        report.cancelled ? '已取消（結果不完整）' : '',
        fromSaved
          ? ''
          : report.backendAfter && report.backendAfter !== report.current
            ? `原本的 ${report.current} 重新載入失敗，目前改用 ${report.backendAfter}；辨識與打卡已恢復`
            : report.restored
              ? `已還原為原本的運算後端（${report.current}），辨識與打卡已恢復`
              : `已重新載入模型並還原為原本的運算後端（${report.current}），辨識與打卡已恢復`
      ].filter(Boolean);
      const best = rank.best && !rank.currentIsBest ? rank.rows.find((r) => r.backend === rank.best) : undefined;
      const nodes: Array<Node | null> = [
        h('div', { class: 'sc-perf-look', 'data-testid': 'perf-lookhere' }, report.cancelled && !rank.best ? '看這裡就好：已取消，沒有量到完整的結果。' : lookHereText(rank, live, BACKEND_LABEL)),
        h('div', { class: 'sc-perf-concl', 'data-testid': 'perf-conclusion' }, concl),
        best && best.backend !== prefNow ? h('button', { class: 'sc-btn sc-btn-primary sc-btn-sm', type: 'button', 'data-testid': 'perf-apply-best', on: { click: () => applyBackend(best.backend) } }, `套用推薦：${BACKEND_LABEL[best.backend]}`) : null,
        h('div', { class: 'sc-perf-meta', 'data-testid': 'perf-meta', style: 'margin-top:8px' }, metaParts.join(' · ')),
        h('div', { class: 'sc-perf-tablewrap' }, table)
      ];
      resultBox.replaceChildren(...nodes.filter((n): n is Node => n !== null));
    }

    function renderRow(r: RankedResult, slowestLabel: string | null, maxFps: number, prefNow: string, live: string): HTMLElement {
      const label = h('div', { class: 'name' }, BACKEND_LABEL[r.backend], h('span', { class: 'tech' }, `（${BACKEND_TECH[r.backend]}）`));
      if (r.backend === live) label.append(h('span', { class: 'sc-badge info', 'data-testid': 'perf-current' }, '目前使用'));
      else if (r.backend === prefNow) label.append(h('span', { class: 'sc-badge warn', 'data-testid': 'perf-pending' }, '已設定・待重新載入'));
      if (r.recommended) label.append(h('span', { class: 'sc-badge ok', 'data-testid': 'perf-recommended' }, '推薦'));
      const plain = BACKEND_PLAIN[r.backend];
      const desc = h('td', { class: 'desc', 'data-l': '這是什麼、適合誰' }, plain.what, h('small', {}, `適合：${plain.who}`));
      if (!r.supported) {
        return h('tr', { class: 'unsup', 'data-backend': r.backend, 'data-supported': 'false' }, h('td', {}, label), h('td', { class: 'num', 'data-l': '速度' }, '不能用'), desc, h('td', { class: 'why', 'data-l': '原因' }, `這支手機不支援（${r.reason ?? '—'}）`), h('td', {}));
      }
      if (r.frames === 0) {
        return h('tr', { class: 'unsup', 'data-backend': r.backend, 'data-supported': 'true' }, h('td', {}, label), h('td', { class: 'num', 'data-l': '速度' }, '—'), desc, h('td', { class: 'why', 'data-l': '原因' }, '未量測（已取消）'), h('td', {}));
      }
      const valid = r.rank > 0;
      const stars = valid ? speedStars(r.fps, maxFps) : 0;
      const action =
        valid && r.backend !== prefNow
          ? h('button', { class: 'sc-btn sc-btn-sm', type: 'button', 'data-testid': `perf-apply-${r.backend}`, on: { click: () => applyBackend(r.backend) } }, '套用這個')
          : valid
            ? h('span', { class: 'sc-muted' }, '目前設定')
            : null;
      const frames = `${r.frames} 幀${r.truncated ? '（提早結束）' : ''}`;
      const speedWord = stars === 3 ? '很快' : stars === 2 ? '普通' : stars === 1 ? '偏慢' : '';
      return h(
        'tr',
        { class: r.recommended ? 'best' : '', 'data-backend': r.backend, 'data-supported': 'true' },
        h('td', {}, label, r.invalid ? h('small', {}, r.invalid) : null),
        h('td', { class: 'num', 'data-l': '速度' }, h('span', { class: 'stars', 'data-testid': `perf-stars-${r.backend}` }, starsText(stars)), h('small', {}, speedWord)),
        desc,
        h('td', { class: 'num', 'data-l': '實測' }, `每秒約 ${f1(r.fps)} 幀`, h('small', {}, `每幀 ${f1(r.avgMs)} 毫秒 · ${frames}`), h('small', {}, `中位 ${f1(r.medianMs)} · p95 ${f1(r.p95Ms)}${r.loadMs ? ` · 載入 ${(r.loadMs / 1000).toFixed(1)} 秒` : ''}`), h('div', { class: 'meter' }, h('i', { style: `width:${Math.max(2, Math.round(((r.fps ?? 0) / maxFps) * 100))}%` })), r.vsCurrent && r.backend !== live && r.vsCurrent !== 1 ? h('small', {}, `比目前用的 ×${r.vsCurrent.toFixed(1)}`) : null),
        h('td', {}, action)
      );
    }

    /**
     * 檢測完成後：有更快的後端 → 自動把設定改成推薦者（下拉選單立刻反映），並直接彈出對話框問要不要立即重新載入；
     * 「稍後」→ 後台頂端會一直留著「需重新載入才能生效」提示列。沒有更快的 → 只提示一聲。
     */
    async function afterBenchmark(report: BenchmarkReport) {
      const live = liveName() || report.current;
      const rank = rankResults(
        report.results.map((r) => ({ ...r, current: r.backend === live })),
        live
      );
      if (!rank.best) {
        toast('沒有量到有效的結果，加速方式維持不變', 'warn');
        return;
      }
      if (rank.currentIsBest) {
        toast('目前就是最佳，不需要更動', 'ok');
        return;
      }
      const best = rank.best;
      const bestRow = rank.rows.find((r) => r.backend === best);
      const ok = await confirmBox({
        title: `發現最佳方案：${BACKEND_LABEL[best]}`,
        body: [
          h('p', { style: 'margin:0 0 8px' }, `比現在快 ${rank.bestVsCurrent.toFixed(1)} 倍${bestRow?.fps ? `（約每秒 ${bestRow.fps.toFixed(1)} 幀）` : ''}。要套用並重新整理嗎？`),
          h('p', { class: 'sc-muted', style: 'margin:0;font-size:12px' }, '按「套用並重新整理」會立刻重新載入頁面；選「先不要」則維持現狀。')
        ],
        confirmText: '套用並重新整理',
        cancelText: '先不要'
      });
      if (ok) {
        // 設定為「自動」時，auto 會直接採用上次檢測的推薦（已存入 snapshot）；其餘情況明確改成最佳後端
        if (ctx.settings.get().recognition.backend !== 'auto') ctx.settings.set({ recognition: { backend: best } });
        ctx.log.info('perf', `使用者套用最佳加速方式 ${best} 並重新載入`, { from: live, pref: ctx.settings.get().recognition.backend });
        refreshReport();
        reloadPage();
      } else {
        ctx.log.info('perf', `使用者選擇先不套用推薦的 ${best}`, { from: live });
        toast('維持現狀。想用時可在結果表按「套用這個」', 'info');
      }
    }

    async function start() {
      if (running || !supported) return;
      const preset = SAMPLE_PRESETS.find((p) => p.value === presetSel.value) ?? SAMPLE_PRESETS[1];
      const qFrames = Number(urlParam('perfFrames'));
      const frames = Number.isFinite(qFrames) && qFrames > 0 ? qFrames : preset.frames;
      const qWarm = urlParam('perfWarm');
      const warmupFrames = qWarm !== null && Number.isFinite(Number(qWarm)) ? Number(qWarm) : undefined;
      const qMax = Number(urlParam('perfMaxMs'));
      const maxMsPerBackend = Number.isFinite(qMax) && qMax > 0 ? qMax : undefined;
      const qBackends = urlParam('perfBackends');
      const backends = qBackends ? (qBackends.split(',').filter((b) => ['webgl', 'webgpu', 'wasm', 'cpu'].includes(b)) as BenchBackend[]) : undefined;
      progressSeen = 0;
      resultBox.replaceChildren();
      shown = null;
      setRunning(true);
      ctx.log.info('perf', '使用者啟動效能檢測', { frames, warmupFrames, backends });
      let finished: BenchmarkReport | null = null;
      try {
        const report = await rec.runBenchmark!({ frames, warmupFrames, backends, maxMsPerBackend, onProgress });
        const snap: PerfSnapshot = { v: 1, at: Date.now(), frames, report };
        memSnap = report.cancelled ? memSnap : snap;
        savePerfSnapshot(snap); // 已取消 / 無有效結果不會寫入
        const rank = rankResults(report.results, report.current);
        ctx.log.info('perf', `結論：${conclusionText(rank, report.current, BACKEND_LABEL)}`, { best: rank.best, current: report.current, cancelled: report.cancelled, restored: report.restored });
        if (!alive) return;
        renderReport(report, snap.at, false);
        finished = report;
        if (report.cancelled) toast('已取消檢測，已還原原本設定', 'info');
      } catch (e) {
        const msg = String((e as Error)?.message ?? e);
        ctx.log.error('perf', '效能檢測失敗', msg);
        if (alive) resultBox.replaceChildren(banner('err', h('div', {}, h('b', {}, '檢測失敗：'), msg, h('div', { class: 'sc-muted' }, '辨識已恢復運作；可稍後再試。'))));
      } finally {
        if (alive) {
          setRunning(false);
          paintLive(true);
        }
      }
      if (finished && alive && !finished.cancelled) await afterBenchmark(finished);
    }

    startBtn.addEventListener('click', () => void start());
    autoBtn.addEventListener('click', () => void start());
    cancelBtn.addEventListener('click', () => {
      cancelBtn.disabled = true;
      cancelBtn.textContent = '取消中…';
      progMsg.set('取消中，等待目前這一幀完成…');
      rec.cancelBenchmark?.();
    });
    const prev = getSnap();
    if (prev) renderReport(prev.report, prev.at, true);
    if (rec.isBenchmarking?.()) setRunning(true); // 理論上不會（離開分頁會取消），保險

    const backBtn = h('button', { class: 'sc-perf-back', type: 'button', 'data-testid': 'perf-back', on: { click: () => ctx.admin.open('tuning') } }, '‹ 返回辨識調參');
    const head = tabHead('效能檢測');
    head.prepend(backBtn);

    const root = h(
      'div',
      { class: 'sc-pn-root sc-perf', 'data-testid': 'tab-perf' },
      head,
      banner('info', h('div', {}, '不知道選哪個？按「自動檢測」：會實測這支手機每種加速方式的速度，直接告訴你誰最強，確認後一鍵套用並重新整理。平常維持「自動」就好。')),
      backendCard,
      benchCard,
      heatCard,
      diagCard,
      deviceCard,
      fold(
        'perf-help',
        '怎麼看這些數字',
        [
          h(
            'div',
            { class: 'sc-muted sc-pn-hint' },
            '星星越多越快（★★★＝很快）。「每秒約 N 幀」是這支手機實際能辨識的次數；「每幀毫秒」越小越好，中位與 p95 反映穩定度（p95 遠大於平均代表偶爾卡頓）。處理器加速（WASM）需要額外的 .wasm 檔案，缺檔時會標示「不能用」；新一代顯示晶片加速（WebGPU）為實驗性，僅在瀏覽器提供時才能測。套用後需重新載入頁面。'
          )
        ],
        { defaultOpen: false }
      )
    );
    container.append(root);

    return () => {
      if (running) rec.cancelBenchmark?.(); // 離開分頁一定要停掉；服務端 finally 會還原後端與打卡開關
      bag.dispose();
      root.remove();
    };
  }
};
