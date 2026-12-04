import { describe, expect, it } from 'vitest';
import type { BackendBenchResult } from '../../src/contracts';
import { DETECT_FPS_MAX, SAMPLE_HELP, SAMPLE_PRESETS, conclusionText, describePaceState, diagnosePace, fpsCapAdvice, fpsCeiling, rankResults, speedupText, summarizeSamples, withStats } from '../../src/recognition/perf-stats';
import { backendChain, wasmFileFor, probeWasmAssets, BACKEND_LABEL } from '../../src/recognition/backends';

describe('summarizeSamples', () => {
  it('平均 / 中位數 / p95 / 最小 / 最大 / fps', () => {
    const s = summarizeSamples([100, 110, 90, 120, 100, 105, 95, 100, 98, 102])!;
    expect(s.n).toBe(10);
    expect(s.avg).toBeCloseTo(102, 1);
    expect(s.median).toBe(100);
    expect(s.min).toBe(90);
    expect(s.max).toBe(120);
    expect(s.p95).toBe(120);
    expect(s.fps).toBeCloseTo(9.8, 1);
  });
  it('偶數個取中間兩個平均；單一取樣；空陣列 → null；忽略 NaN / 負數', () => {
    expect(summarizeSamples([10, 20])!.median).toBe(15);
    expect(summarizeSamples([50])).toMatchObject({ avg: 50, median: 50, p95: 50, fps: 20 });
    expect(summarizeSamples([])).toBeNull();
    expect(summarizeSamples([NaN, -3])).toBeNull();
    expect(summarizeSamples([10, NaN, 30])!.n).toBe(2);
  });
  it('p95：20 筆時取第 19 筆（最近排名法）', () => {
    const v = Array.from({ length: 20 }, (_, i) => i + 1);
    expect(summarizeSamples(v)!.p95).toBe(19);
  });
});

const R = (backend: BackendBenchResult['backend'], avg: number | null, o: Partial<BackendBenchResult> = {}): BackendBenchResult =>
  avg === null ? { backend, supported: false, reason: '原因', frames: 0, ...o } : withStats({ backend, faces: 1, ...o }, [avg, avg, avg]);

describe('rankResults（倍率與推薦）', () => {
  const results = [R('webgl', 40), R('webgpu', null), R('wasm', null), R('cpu', 250)];
  it('最快者 recommended；倍率相對最慢者；不支援者 rank=0', () => {
    const r = rankResults(results, 'cpu');
    expect(r.best).toBe('webgl');
    expect(r.slowest).toBe('cpu');
    const webgl = r.rows.find((x) => x.backend === 'webgl')!;
    const cpu = r.rows.find((x) => x.backend === 'cpu')!;
    expect(webgl.rank).toBe(1);
    expect(webgl.recommended).toBe(true);
    expect(webgl.speedup).toBe(6.3); // 250 / 40 = 6.25 → 6.3
    expect(cpu.speedup).toBe(1);
    expect(r.rows.find((x) => x.backend === 'wasm')!.rank).toBe(0);
    expect(speedupText(webgl, 'cpu')).toBe('比 cpu 快 6.3 倍');
    expect(speedupText(cpu, 'cpu')).toBe('');
    expect(r.currentIsBest).toBe(false);
    expect(r.bestVsCurrent).toBe(6.3);
  });
  it('目前使用的後端與最快者差距 < 10% → 視為已是最佳', () => {
    const r = rankResults([R('webgl', 100), R('webgpu', 95), R('cpu', 500)], 'webgl');
    expect(r.best).toBe('webgpu');
    expect(r.currentIsBest).toBe(true);
    expect(conclusionText(r, 'webgl', BACKEND_LABEL)).toMatch(/已是最快/);
  });
  it('目前使用的比較慢 → 建議套用，附倍率', () => {
    const r = rankResults([R('webgl', 100), R('webgpu', 50)], 'webgl');
    expect(r.currentIsBest).toBe(false);
    expect(conclusionText(r, 'webgl', BACKEND_LABEL)).toMatch(/最快的是 GPU 加速・新介面（WebGPU），比目前使用的 GPU 加速（WebGL） 快 2\.0 倍；建議套用。/);
    expect(r.rows.find((x) => x.backend === 'webgpu')!.vsCurrent).toBe(2);
  });
  it('量測畫面沒有臉（faces=0）→ 數字不可比：不排名、標 invalid', () => {
    const r = rankResults([R('webgl', 10, { faces: 0 }), R('cpu', 200)], 'cpu');
    expect(r.best).toBe('cpu');
    expect(r.rows.find((x) => x.backend === 'webgl')!.invalid).toMatch(/偵測不到人臉/);
  });
  it('全部不支援 → best=null，結論句不誤導', () => {
    const r = rankResults([R('webgl', null), R('cpu', null)], 'webgl');
    expect(r.best).toBeNull();
    expect(conclusionText(r, 'webgl', BACKEND_LABEL)).toMatch(/沒有量到有效/);
  });
  it('只有一個可用的後端', () => {
    const r = rankResults([R('webgl', null), R('cpu', 300)], 'cpu');
    expect(conclusionText(r, 'cpu', BACKEND_LABEL)).toMatch(/只有 CPU 一般（最慢） 可用。/);
  });
  it('指定 current 但沒有它的有效量測（被取消）→ 不說「已是最佳」', () => {
    const r = rankResults([R('cpu', 200)], 'webgl');
    expect(r.currentIsBest).toBe(false);
    expect(conclusionText(r, 'webgl', BACKEND_LABEL)).toMatch(/沒有量到有效結果/);
  });
});

describe('diagnosePace（瓶頸診斷）', () => {
  it('使用者案例：推論 110ms → 最多約 9 fps，調高偵測頻率無效，建議換後端/降解析度', () => {
    const d = diagnosePace({
      fps: 7.5,
      inferenceMs: 110,
      detectFps: 10,
      backend: 'webgl',
      pace: { targetFps: 10, boosted: false, busyMs: 118, limit: 'inference', maxLoadPct: 100 },
      hasFace: true
    });
    expect(d.limiter).toBe('inference');
    expect(d.headline).toMatch(/由推論時間決定/);
    expect(d.headline).toMatch(/110 ms/);
    expect(d.headline).toMatch(/最多 8\.\d fps/);
    expect(d.headline).toMatch(/偵測頻率調高無效/);
    expect(d.tips.join('')).toMatch(/更快的後端/);
    expect(d.tips.join('')).toMatch(/解析度/);
    expect(d.maxFps).toBeGreaterThan(8);
    expect(d.maxFps).toBeLessThan(9.5);
  });
  it('cpu 後端會特別提醒', () => {
    const d = diagnosePace({ fps: 1, inferenceMs: 900, detectFps: 6, backend: 'cpu', pace: { targetFps: 6, boosted: false, busyMs: 920, limit: 'inference', maxLoadPct: 100 } });
    expect(d.tips.join('')).toMatch(/cpu/);
  });
  it('受頻率設定限制：說明推論還有餘裕、可調高或開全速', () => {
    const d = diagnosePace({ fps: 6, inferenceMs: 30, detectFps: 6, backend: 'webgl', pace: { targetFps: 6, boosted: false, busyMs: 36, limit: 'setting', maxLoadPct: 100 } });
    expect(d.limiter).toBe('setting');
    expect(d.headline).toMatch(/偵測頻率設定限制/);
    expect(d.tips.join('')).toMatch(/有人臉時加速/);
  });
  it('受最大佔用比例限制', () => {
    const d = diagnosePace({ fps: 8, inferenceMs: 30, detectFps: 6, backend: 'webgl', pace: { targetFps: 0, boosted: true, busyMs: 36, limit: 'load', maxLoadPct: 50 } });
    expect(d.limiter).toBe('load');
    expect(d.headline).toMatch(/最大佔用比例 50%/);
  });
  it('沒有數據時不亂說', () => {
    expect(diagnosePace({ fps: 0, inferenceMs: 0, detectFps: 6, backend: 'webgl' }).limiter).toBe('unknown');
  });
  it('沒有 pace 資訊（舊版）也能由推論 vs 週期判斷', () => {
    expect(diagnosePace({ fps: 5, inferenceMs: 180, detectFps: 6, backend: 'webgl' }).limiter).toBe('inference');
    expect(diagnosePace({ fps: 6, inferenceMs: 30, detectFps: 6, backend: 'webgl' }).limiter).toBe('setting');
  });
});

describe('backends 輔助', () => {
  it('backendChain 支援 webgpu 偏好；auto 不含 webgpu', () => {
    expect(backendChain('auto', true)).toEqual(['webgl', 'wasm', 'cpu']);
    expect(backendChain('webgpu', false)).toEqual(['webgpu', 'webgl', 'cpu']);
    expect(backendChain('webgpu', true)).toEqual(['webgpu', 'webgl', 'wasm', 'cpu']);
  });
  it('wasmFileFor：依 SIMD / 多執行緒挑檔名', () => {
    expect(wasmFileFor(false, false)).toBe('tfjs-backend-wasm.wasm');
    expect(wasmFileFor(true, false)).toBe('tfjs-backend-wasm-simd.wasm');
    expect(wasmFileFor(true, true)).toBe('tfjs-backend-wasm-threaded-simd.wasm');
    expect(wasmFileFor(false, true)).toBe('tfjs-backend-wasm.wasm');
  });
  it('probeWasmAssets：404 / 回傳網頁（SPA fallback）/ 連線失敗 → 不可用並說明原因；正常檔案 → 可用', async () => {
    const mkFetch = (status: number, ct: string) => (async () => ({ ok: status >= 200 && status < 300, status, headers: { get: () => ct } }) as unknown as Response) as typeof fetch;
    const a = await probeWasmAssets('/models/wasm/', mkFetch(404, 'text/html'));
    expect(a.available).toBe(false);
    expect(a.reason).toMatch(/public\/models\/wasm/);
    const b = await probeWasmAssets('/models/wasm/', mkFetch(200, 'text/html; charset=utf-8'));
    expect(b.available).toBe(false);
    expect(b.reason).toMatch(/網頁/);
    const c = await probeWasmAssets('/models/wasm/', (async () => {
      throw new Error('offline');
    }) as typeof fetch);
    expect(c.available).toBe(false);
    expect(c.reason).toMatch(/offline/);
    const d = await probeWasmAssets('/models/wasm/', mkFetch(200, 'application/wasm'));
    expect(d.available).toBe(true);
  });
});

describe('取樣張數（取代「快速 / 標準 / 精準」）', () => {
  it('三個選項：12 / 24 / 48 張，文字寫明「張」，不再出現會被誤解成辨識效率的字眼', () => {
    expect(SAMPLE_PRESETS.map((p) => p.frames)).toEqual([12, 24, 48]);
    for (const p of SAMPLE_PRESETS) {
      expect(p.label).toMatch(/張/);
      expect(p.label).not.toMatch(/快速|標準|精準/);
    }
  });
  it('說明寫清楚：只影響檢測時間與準不準，不影響平常辨識速度與佔用', () => {
    expect(SAMPLE_HELP).toMatch(/取樣張數/);
    expect(SAMPLE_HELP).toMatch(/不影響平常的辨識速度與佔用/);
    expect(SAMPLE_HELP).not.toMatch(/快速|標準|精準/);
  });
});

describe('fpsCeiling / fpsCapAdvice（依推論時間的實際上限）', () => {
  it('推論 110ms → 約 8.5–9 幀；推論 67ms → 約 14 幀；沒資料 → 0', () => {
    expect(fpsCeiling(110)).toBeGreaterThan(8);
    expect(fpsCeiling(110)).toBeLessThanOrEqual(9);
    expect(fpsCeiling(67)).toBeGreaterThan(13);
    expect(fpsCeiling(67)).toBeLessThan(15);
    expect(fpsCeiling(0)).toBe(0);
    expect(fpsCeiling(NaN)).toBe(0);
  });
  it('每幀忙碌時間比推論長時以忙碌時間為準（上限更低）', () => {
    expect(fpsCeiling(100, 160)).toBeLessThan(fpsCeiling(100));
  });
  it('設定超過上限 → over，建議值在 1–30；文字寫明「設更高不會更快」', () => {
    const a = fpsCapAdvice({ detectFps: 30, inferenceMs: 110 });
    expect(a.over).toBe(true);
    expect(a.suggested).toBeGreaterThanOrEqual(8);
    expect(a.suggested).toBeLessThanOrEqual(9);
    expect(a.text).toMatch(/110 ms/);
    expect(a.text).toMatch(/實際上限約 \d+\.\d 幀\/秒/);
    expect(a.text).toMatch(/設更高不會更快/);
    expect(a.text).toMatch(/已超過上限/);
  });
  it('設定在範圍內 → 不標超過', () => {
    const a = fpsCapAdvice({ detectFps: 6, inferenceMs: 110 });
    expect(a.over).toBe(false);
    expect(a.text).toMatch(/沒有超過/);
  });
  it('推論很快時建議值被夾在 30；沒有資料不亂說', () => {
    expect(fpsCapAdvice({ detectFps: 10, inferenceMs: 5 }).suggested).toBe(DETECT_FPS_MAX);
    const none = fpsCapAdvice({ detectFps: 10, inferenceMs: 0 });
    expect(none.ceiling).toBe(0);
    expect(none.over).toBe(false);
  });
});

describe('describePaceState（待命 / 全速）', () => {
  const pace = (o: Partial<import('../../src/contracts').PaceInfo> = {}) => ({ targetFps: 0, boosted: true, busyMs: 90, limit: 'load' as const, maxLoadPct: 80, ...o });
  it('全速中：顯示幀率、實際占用與上限', () => {
    const s = describePaceState({ fps: 8.8, pace: pace(), faceCount: 1, detectFps: 6, boostOnFace: true });
    expect(s.mode).toBe('boost');
    expect(s.text).toMatch(/全速中 8\.8 幀\/秒/);
    expect(s.text).toMatch(/實際占用約 79%/);
    expect(s.text).toMatch(/上限 80%/);
  });
  it('占用不會超過 100%', () => {
    expect(describePaceState({ fps: 20, pace: pace({ busyMs: 100 }), detectFps: 6 }).loadPct).toBe(100);
  });
  it('待命：照偵測頻率；打完卡站著＝不全速；關掉加速＝一般速度', () => {
    const idle = describePaceState({ fps: 6, pace: pace({ boosted: false, targetFps: 6 }), faceCount: 0, gateState: 'no-face', detectFps: 6 });
    expect(idle.mode).toBe('standby');
    expect(idle.text).toMatch(/待命 6\.0 幀\/秒/);
    const locked = describePaceState({ fps: 6, pace: pace({ boosted: false, targetFps: 6 }), faceCount: 1, gateState: 'locked', detectFps: 6, boostOnFace: true });
    expect(locked.text).toMatch(/等人離開/);
    const off = describePaceState({ fps: 6, pace: pace({ boosted: false, targetFps: 6 }), faceCount: 1, gateState: 'holding', detectFps: 6, boostOnFace: false });
    expect(off.text).toMatch(/已關閉/);
  });
  it('沒有 telemetry → unknown', () => {
    expect(describePaceState({ fps: 0, detectFps: 6 }).mode).toBe('unknown');
  });
});

describe('白話版結果：星等與看這裡就好', () => {
  const mk = (backend: 'webgl' | 'webgpu' | 'wasm' | 'cpu', avgMs: number) => ({ backend, supported: true, frames: 6, avgMs, fps: Math.round(10000 / avgMs) / 10, faces: 1 }) as import('../../src/contracts').BackendBenchResult;
  it('speedStars：≥60% 三顆、≥30% 兩顆、其餘一顆、無效 0', async () => {
    const { speedStars, starsText } = await import('../../src/recognition/perf-stats');
    expect(speedStars(30, 30)).toBe(3);
    expect(speedStars(12, 30)).toBe(2);
    expect(speedStars(3, 30)).toBe(1);
    expect(speedStars(undefined, 30)).toBe(0);
    expect(starsText(2)).toBe('★★☆');
  });
  it('lookHereText：推薦＝白話名＋快幾倍；已是最佳不要求更動', async () => {
    const { lookHereText, rankResults } = await import('../../src/recognition/perf-stats');
    const r = rankResults([mk('webgl', 40), mk('webgpu', 20), mk('cpu', 400)], 'webgl');
    expect(lookHereText(r, 'webgl', BACKEND_LABEL)).toMatch(/推薦＝GPU 加速・新介面（WebGPU），比你現在用的快 2\.0 倍（你現在用的是 GPU 加速（WebGL））。/);
    const r2 = rankResults([mk('webgl', 20), mk('cpu', 400)], 'webgl');
    expect(lookHereText(r2, 'webgl', BACKEND_LABEL)).toMatch(/不需要更動/);
  });
  it('backendChain：auto 優先用上次檢測推薦，沒有則保守順序', () => {
    expect(backendChain('auto', true, 'webgpu')).toEqual(['webgpu', 'webgl', 'wasm', 'cpu']);
    expect(backendChain('auto', false, 'wasm')).toEqual(['webgl', 'cpu']);
    expect(backendChain('auto', true, null)).toEqual(['webgl', 'wasm', 'cpu']);
    expect(backendChain('cpu', true, 'webgpu')).toEqual(['cpu', 'webgl', 'wasm']);
  });
});
