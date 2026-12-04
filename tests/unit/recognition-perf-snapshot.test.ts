import { beforeEach, describe, expect, it } from 'vitest';
import type { BackendBenchResult, BenchmarkReport } from '../../src/contracts';
import {
  PERF_SNAPSHOT_KEY,
  _resetBootBackendPref,
  loadPerfSnapshot,
  noteBootBackendPref,
  getBootBackendPref,
  onPerfSnapshot,
  pendingBackendReload,
  savePerfSnapshot,
  summarizeSnapshot,
  type PerfSnapshot
} from '../../src/recognition/perf-snapshot';

function mem() {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
    raw: m
  };
}

const R = (backend: BackendBenchResult['backend'], avg: number | null, o: Partial<BackendBenchResult> = {}): BackendBenchResult =>
  avg === null ? { backend, supported: false, frames: 0, reason: '不支援', ...o } : { backend, supported: true, frames: 24, avgMs: avg, fps: Math.round((1000 / avg) * 10) / 10, faces: 1, ...o };

const report = (current: string, results: BackendBenchResult[], o: Partial<BenchmarkReport> = {}): BenchmarkReport => ({
  startedAt: 1,
  durationMs: 50000,
  input: 'camera',
  current,
  cancelled: false,
  results,
  restored: true,
  ...o
});
const snap = (r: BenchmarkReport, at = 1000): PerfSnapshot => ({ v: 1, at, frames: 24, report: r });

describe('perf-snapshot：持久化', () => {
  it('存 → 讀回一致；用專用鍵（不是 settings）', () => {
    const st = mem();
    const s = snap(report('webgl', [R('webgl', 113), R('webgpu', 67), R('cpu', 2235)]));
    expect(savePerfSnapshot(s, st)).toBe(true);
    expect(st.raw.has(PERF_SNAPSHOT_KEY)).toBe(true);
    expect(PERF_SNAPSHOT_KEY).not.toMatch(/settings/);
    expect(loadPerfSnapshot(st)).toEqual(s);
  });
  it('已取消 / 沒有任何有效後端的結果不存（避免用不完整數字誤導推薦）', () => {
    const st = mem();
    expect(savePerfSnapshot(snap(report('webgl', [R('webgl', 100)], { cancelled: true })), st)).toBe(false);
    expect(savePerfSnapshot(snap(report('webgl', [R('wasm', null)])), st)).toBe(false);
    expect(loadPerfSnapshot(st)).toBeNull();
  });
  it('壞資料 / 版本不符 / storage 丟例外 → 回 null，不會炸', () => {
    const st = mem();
    st.setItem(PERF_SNAPSHOT_KEY, '{oops');
    expect(loadPerfSnapshot(st)).toBeNull();
    st.setItem(PERF_SNAPSHOT_KEY, JSON.stringify({ v: 2, at: 1 }));
    expect(loadPerfSnapshot(st)).toBeNull();
    const boom = { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); }, removeItem: () => undefined };
    expect(loadPerfSnapshot(boom)).toBeNull();
    expect(savePerfSnapshot(snap(report('webgl', [R('webgl', 100)])), boom)).toBe(false);
    expect(loadPerfSnapshot(null)).toBeNull();
  });
  it('存成功會通知訂閱者（調參頁即時刷新）；取消訂閱後不再通知', () => {
    const st = mem();
    let n = 0;
    const off = onPerfSnapshot(() => n++);
    savePerfSnapshot(snap(report('webgl', [R('webgl', 100)])), st);
    expect(n).toBe(1);
    off();
    savePerfSnapshot(snap(report('webgl', [R('webgl', 100)])), st);
    expect(n).toBe(1);
  });
});

describe('summarizeSnapshot：調參頁後端選單旁的小提示', () => {
  const s1 = snap(report('webgl', [R('webgl', 113), R('webgpu', 67), R('cpu', 2235)]));
  it('沒有結果 → has=false', () => {
    expect(summarizeSnapshot(null, 'webgl', 'auto')).toMatchObject({ has: false, canAdopt: false, text: '' });
  });
  it('推薦者比目前快：「上次檢測推薦：webgpu（比目前快 1.7 倍）」並可採用', () => {
    const s = summarizeSnapshot(s1, 'webgl', 'auto');
    expect(s.best).toBe('webgpu');
    expect(s.text).toMatch(/上次檢測推薦：webgpu（比目前快 1\.7 倍）/);
    expect(s.canAdopt).toBe(true);
    expect(s.liveIsBest).toBe(false);
    expect(s.fpsByBackend.webgpu).toBeGreaterThan(14);
    expect(s.fpsByBackend.cpu).toBeLessThan(1);
  });
  it('已設定為推薦者但還沒重新載入 → 說明「重新載入後生效」，不再顯示採用', () => {
    const s = summarizeSnapshot(s1, 'webgl', 'webgpu');
    expect(s.text).toMatch(/已設定，重新載入頁面後生效/);
    expect(s.canAdopt).toBe(false);
  });
  it('重新載入後正跑在推薦後端：以「現在實際後端」重新解讀（已是最快，不需採用）', () => {
    const s = summarizeSnapshot(s1, 'webgpu', 'webgpu');
    expect(s.liveIsBest).toBe(true);
    expect(s.text).toMatch(/目前使用的 webgpu 已是最快/);
    expect(s.canAdopt).toBe(false);
    const auto = summarizeSnapshot(s1, 'webgpu', 'auto');
    expect(auto.canAdopt).toBe(false);
  });
  it('設定成別的（cpu）時仍建議採用推薦者', () => {
    expect(summarizeSnapshot(s1, 'cpu', 'cpu').canAdopt).toBe(true);
  });
  it('全部無效 → 老實說沒有有效結果', () => {
    const s = summarizeSnapshot(snap(report('webgl', [R('webgl', 100, { faces: 0 })])), 'webgl', 'auto');
    expect(s.best).toBeNull();
    expect(s.text).toMatch(/沒有量到有效/);
    expect(s.canAdopt).toBe(false);
  });
});

describe('pendingBackendReload：「需重新載入才能生效」提示列', () => {
  beforeEach(() => _resetBootBackendPref());
  it('第一次記下的偏好為準，之後不會被覆蓋', () => {
    noteBootBackendPref('auto');
    noteBootBackendPref('webgl');
    expect(getBootBackendPref()).toBe('auto');
  });
  it('沒改過 → 不提示', () => {
    expect(pendingBackendReload('auto', 'auto', 'webgl')).toBe(false);
    expect(pendingBackendReload('webgl', null, 'webgl')).toBe(false);
  });
  it('改成別的後端而實際還沒換 → 提示；實際已是它 → 不提示', () => {
    expect(pendingBackendReload('webgpu', 'auto', 'webgl')).toBe(true);
    expect(pendingBackendReload('webgpu', 'auto', 'webgpu')).toBe(false);
  });
  it('改成 auto：不知道 auto 會挑誰，一律提示', () => {
    expect(pendingBackendReload('auto', 'webgpu', 'webgpu')).toBe(true);
  });
});
