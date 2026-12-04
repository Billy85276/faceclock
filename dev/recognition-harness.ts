/**
 * 辨識模組整合測試台。
 *
 * 用途：
 *  1. 人工：開 `/dev/recognition-harness.html`（真實相機）或 `?mockCam=1`（合成鏡頭），看即時指標、建檔、看事件。
 *  2. 自動：可透過 `window.__rec` 驅動；`?tool=1` 模式可呼叫 analyzeImage。
 *
 * 網址參數：
 *   mockCam=1        使用合成鏡頭（預設只有 empty 場景）
 *   mockScene=<id>   預設場景
 *   autostart=0      不自動 start()
 *   punch=0          一開始就 setPunchEnabled(false)（預設為啟用，與主程式一致）
 *   mockNoise=0      合成鏡頭不加抖動/雜訊
 *   cfg=<json>       以 JSON 覆寫設定，例如 cfg={"recognition":{"gazeHoldMs":200}}
 *   tool=1           只建立引擎、不啟動服務（分析圖片用）
 */
import type { Employee, RecognitionEvent, RecognitionTelemetry } from '../src/contracts';
import { createRecognitionService } from '../src/recognition';
import { createEngine } from '../src/recognition/engine';
import { computeFaceMetrics, type FaceMetrics } from '../src/recognition/metrics';
import { createCollectingLogger, createMemoryRepository, createMemorySettings } from './recognition-fakes';

const q = new URLSearchParams(location.search);
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const w = window as unknown as Record<string, unknown>;

let cfg: Record<string, unknown> | undefined;
try {
  const raw = q.get('cfg');
  if (raw) cfg = JSON.parse(raw);
} catch (e) {
  console.warn('cfg 參數不是合法 JSON', e);
}

const settings = createMemorySettings(cfg as never);
const repo = createMemoryRepository();
const log = createCollectingLogger();

/* ═════════════════ 工具模式：只做影像分析 ═════════════════ */
if (q.get('tool') === '1') {
  const engine = createEngine({ log, getBackendPref: () => settings.get().recognition.backend });
  w.__tool = {
    async ready() {
      return engine.load();
    },
    /** 載入圖片、（可選縮放）畫到 canvas 後偵測，回傳每張臉的指標（臉框為網格外接框，正規化） */
    async analyzeImage(url: string, opts: { maxDim?: number } = {}): Promise<{ width: number; height: number; faces: FaceMetrics[]; meshes?: number[][][] }> {
      const img = new Image();
      img.src = url;
      await img.decode();
      const maxDim = opts.maxDim ?? 960;
      const s = Math.min(1, maxDim / Math.max(img.naturalWidth, img.naturalHeight));
      const c = document.createElement('canvas');
      c.width = Math.round(img.naturalWidth * s);
      c.height = Math.round(img.naturalHeight * s);
      c.getContext('2d')!.drawImage(img, 0, 0, c.width, c.height);
      const { faces } = await engine.detect(c);
      const frame = { width: c.width, height: c.height };
      const out: FaceMetrics[] = [];
      const meshes: number[][][] = [];
      for (const f of faces) {
        const m = computeFaceMetrics(f, frame);
        if (m) {
          out.push(m);
          // 只回傳眼睛附近需要的點，避免傳 478 點
          meshes.push([33, 133, 263, 362, 159, 145, 386, 374, 468, 473, 1, 10, 152].map((i) => Array.from(f.meshRaw[i]) as number[]));
        }
      }
      return { width: frame.width, height: frame.height, faces: out, meshes };
    }
  };
  document.title = 'tool ready';
  w.__toolReady = true;
} else {
  /* ═════════════════ 一般模式：完整服務 ═════════════════ */
  const service = createRecognitionService({ settings, db: repo, log });
  const events: RecognitionEvent[] = [];
  const telemetry: RecognitionTelemetry[] = [];
  const runStates: Array<{ s: string; msg?: string; ts: number }> = [];
  const moduleStates: Array<{ s: string; ts: number }> = [];
  let lastTel: RecognitionTelemetry | undefined;

  service.onEvent((ev) => {
    events.push(ev);
    const emp = repo.dump().find((e) => e.id === ev.employeeId);
    const el = $('events');
    el.textContent = `${new Date(ev.ts).toLocaleTimeString()}  ${emp ? emp.name : ev.employeeId ?? '未登錄'}  score=${ev.score.toFixed(3)}\n` + el.textContent;
  });
  service.onTelemetry((t) => {
    lastTel = t;
    telemetry.push(t);
    // 測試用陣列以 length 判斷「有新資料」，所以上限放大（約 5000 筆 ≈ 1 小時 @1fps）；超過才裁掉最舊的
    if (telemetry.length > 5000) telemetry.splice(0, telemetry.length - 5000);
    renderTelemetry(t);
  });
  service.onRunState((s, msg) => {
    runStates.push({ s, msg, ts: Date.now() });
    $('runstate').textContent = s + (msg ? `：${msg}` : '');
    $('runstate').className = s === 'running' ? 'ok' : s === 'error' ? 'bad' : 'warn';
  });
  service.onModuleState((s) => moduleStates.push({ s, ts: Date.now() }));

  /* ───── UI ───── */
  const stage = $('stage');
  const overlay = $<HTMLCanvasElement>('overlay');
  function attachPreview() {
    const el = service.getPreviewElement();
    if (el && el.parentElement !== stage) stage.insertBefore(el, overlay);
  }
  function renderTelemetry(t: RecognitionTelemetry) {
    const flag = (b: boolean) => `<span class="${b ? 'ok' : 'bad'}">${b ? '✓' : '✗'}</span>`;
    const s = settings.get().recognition;
    $('tel').innerHTML = [
      ['gate', `<b>${t.gateState}</b>${t.multiFace ? ' <span class="warn">(多人同框)</span>' : ''}`],
      ['faces / size', `${t.faceCount} / ${t.faceSizePct}% （≥ ${s.minFaceSizePct}）`],
      ['yaw / pitch / roll', `${t.yawDeg}° / ${t.pitchDeg}° / ${t.rollDeg}° ${flag(t.frontal)} （≤ ${s.maxYawDeg}/${s.maxPitchDeg}/${s.maxRollDeg}）`],
      ['EAR L / R', `${t.earL} / ${t.earR} ${flag(t.eyesOpen)} （≥ ${s.earMin}）`],
      ['gaze offset', `${t.gazeOffset} ${flag(t.gazing)} （≤ ${s.gazeMaxOffset}）`],
      ['hold', `${t.holdMs} ms / ${s.gazeHoldMs}`],
      ['fps / inference', `${t.fps} fps / ${t.inferenceMs} ms （${t.backend}）`],
      ['last score', `${t.lastScore ?? '-'}  cand=${t.lastCandidateId?.slice(0, 8) ?? '-'}`]
    ]
      .map(([k, v]) => `<tr><td>${k}</td><td>${v}</td></tr>`)
      .join('');
    ($('holdbar').style as CSSStyleDeclaration).width = `${Math.min(100, (t.holdMs / s.gazeHoldMs) * 100)}%`;
  }
  function drawOverlay() {
    const r = stage.getBoundingClientRect();
    if (overlay.width !== r.width || overlay.height !== r.height) {
      overlay.width = r.width;
      overlay.height = r.height;
    }
    const g = overlay.getContext('2d')!;
    g.clearRect(0, 0, overlay.width, overlay.height);
    const b = service.getLastFaceBox();
    if (b) {
      g.strokeStyle = lastTel?.gateState === 'holding' || lastTel?.gateState === 'matching' ? '#4da3ff' : lastTel?.gateState === 'locked' ? '#7bd88f' : '#ffd166';
      g.lineWidth = 2;
      g.strokeRect(b.x * overlay.width, b.y * overlay.height, b.w * overlay.width, b.h * overlay.height);
    }
    $('diag').textContent = JSON.stringify(service.diagnostics(), null, 1);
    requestAnimationFrame(() => setTimeout(drawOverlay, 100));
  }

  function renderEmployees() {
    $('emp-list').innerHTML = repo
      .dump()
      .map((e) => `<div>${e.thumb ? `<img class="thumb" src="${e.thumb}"/>` : ''}${e.name}（${e.embeddings.length} 筆向量）</div>`)
      .join('');
  }
  repo.onChange(renderEmployees);

  const draft: Array<{ embedding: number[]; thumb?: string }> = [];
  $('btn-shot').onclick = async () => {
    const cap = await service.captureEnrollment();
    if (cap.ok && cap.embedding) {
      draft.push({ embedding: cap.embedding, thumb: cap.thumb });
      $('shot-info').textContent = `已拍 ${draft.length} 張（品質 ${cap.quality?.score}）`;
    } else {
      $('shot-info').textContent = `失敗：${cap.hint ?? cap.reason}`;
    }
  };
  $('btn-save').onclick = async () => {
    const name = $<HTMLInputElement>('emp-name').value.trim();
    if (!name || !draft.length) {
      $('shot-info').textContent = '請輸入名字並至少拍一張';
      return;
    }
    await saveEmployee(name, draft.map((d) => d.embedding), draft[0].thumb);
    draft.length = 0;
    $('shot-info').textContent = `已儲存 ${name}`;
  };
  $('btn-start').onclick = () => void service.start();
  $('btn-stop').onclick = () => service.stop();
  const chk = $<HTMLInputElement>('chk-punch');
  chk.onchange = () => service.setPunchEnabled(chk.checked);

  async function saveEmployee(name: string, embeddings: number[][], thumb?: string): Promise<Employee> {
    const now = Date.now();
    const emp: Employee = {
      id: crypto.randomUUID(),
      name,
      active: true,
      embeddings,
      embeddingModel: 'faceres',
      thumb,
      createdAt: now,
      updatedAt: now
    };
    await repo.putEmployee(emp);
    await service.reloadGallery();
    return emp;
  }

  /* ───── 給自動化測試用的 API ───── */
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  async function waitFreshFrame(timeoutMs = 20000) {
    const t0 = Date.now();
    const base = telemetry.length;
    while (telemetry.length <= base + 1 && Date.now() - t0 < timeoutMs) await sleep(40);
  }
  w.__rec = {
    service,
    settings,
    repo,
    log,
    events,
    telemetry,
    runStates,
    moduleStates,
    sleep,
    /** 等到有新的（切場景後的）一幀被處理 */
    waitFreshFrame,
    /** 用 mock 場景為員工建檔：每個場景拍一張，全部成功才存。回傳 id 與每張的品質 */
    async enrollEmployee(name: string, scenes: string[]): Promise<{ id: string; qualities: unknown[]; thumb?: string }> {
      const embeddings: number[][] = [];
      const qualities: unknown[] = [];
      let thumb: string | undefined;
      for (const scene of scenes) {
        await service.mock!.setScene(scene);
        let ok = false;
        let last = '';
        for (let attempt = 0; attempt < 8 && !ok; attempt++) {
          await waitFreshFrame();
          const cap = await service.captureEnrollment();
          if (cap.ok && cap.embedding) {
            embeddings.push(cap.embedding);
            qualities.push({ scene, ...cap.quality });
            thumb ??= cap.thumb;
            ok = true;
          } else last = `${cap.reason}:${cap.hint}`;
        }
        if (!ok) throw new Error(`建檔失敗 ${name} / ${scene}：${last}`);
      }
      const emp = await saveEmployee(name, embeddings, thumb);
      return { id: emp.id, qualities, thumb };
    },
    async enrollFromEmbeddings(name: string, embeddings: number[][]) {
      return (await saveEmployee(name, embeddings)).id;
    },
    /** 取得目前 telemetry 最新值 */
    lastTelemetry: () => lastTel,
    clearEvents() {
      events.length = 0;
    }
  };

  /* ───── 啟動 ───── */
  if (q.get('mockCam') === '1' || settings.get().recognition.cameraSource === 'mock') {
    $('scenes-card').hidden = false;
    const renderScenes = () => {
      const m = service.mock;
      if (!m) return;
      $('scenes').innerHTML = '';
      for (const id of m.scenes()) {
        const b = document.createElement('button');
        b.textContent = id;
        if (id === m.currentScene()) b.className = 'active';
        b.onclick = async () => {
          await m.setScene(id);
          renderScenes();
        };
        $('scenes').appendChild(b);
      }
    };
    service.onRunState((s) => s === 'running' && renderScenes());
  }
  attachPreview();
  if (q.get('punch') === '0') service.setPunchEnabled(false);
  chk.checked = q.get('punch') !== '0';
  $('hint').textContent = q.get('mockCam') === '1' ? '合成鏡頭' : '真實相機（需 HTTPS 或 localhost）';
  drawOverlay();
  if (q.get('autostart') !== '0') void service.start().then(attachPreview);
  w.__recReady = true;
}
