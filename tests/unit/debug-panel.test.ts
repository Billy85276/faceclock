import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS } from '../../src/config/defaults';
import { buildDebugRows, stepValue } from '../../src/ui/debug/debug-panel';
import type { RecognitionTelemetry } from '../../src/contracts';

const rec = { ...DEFAULT_SETTINGS.recognition };
const tel = (o: Partial<RecognitionTelemetry> = {}): RecognitionTelemetry => ({
  ts: 1, fps: 6, inferenceMs: 120, faceCount: 1, faceSizePct: 40, yawDeg: 0, pitchDeg: 0, rollDeg: 0, earL: 0.3, earR: 0.3, gazeOffset: 0.05,
  frontal: true, eyesOpen: true, gazing: true, gateState: 'holding', holdMs: 100, backend: 'webgl', ...o
});
const by = (rows: ReturnType<typeof buildDebugRows>, k: string) => rows.find((r) => r.key === k)!;

describe('除錯面板：buildDebugRows', () => {
  it('正常睜眼：沒有任何紅字（眼睛相關）', () => {
    const rows = buildDebugRows(tel(), rec);
    expect(['earL', 'earR', 'asym'].some((k) => by(rows, k).bad)).toBe(false);
    expect(by(rows, 'earL').value).toBe('0.30');
    expect(by(rows, 'earMin').value).toBe('0.20');
    expect(by(rows, 'asymMax').value).toBe('0.12');
  });
  it('左眼 < earMin → 只有左眼標紅，並多一列「眼睛判定」', () => {
    const rows = buildDebugRows(tel({ earL: 0.1, eyesOpen: false, gateState: 'eyes-closed', eyeFail: { left: true, right: false, reason: 'closed' } }), rec);
    expect(by(rows, 'earL').bad).toBe(true);
    expect(by(rows, 'earR').bad).toBe(false);
    expect(by(rows, 'asym').bad).toBe(true); // 0.2 > 0.12
    expect(by(rows, 'why').value).toContain('左眼');
    expect(by(rows, 'gate').bad).toBe(true);
  });
  it('|L−R| 超過日常上限 → 標紅；峰值也會標紅', () => {
    const rows = buildDebugRows(tel({ earL: 0.22, earR: 0.36 }), rec, 0.14);
    expect(by(rows, 'asym').bad).toBe(true);
    expect(by(rows, 'peak').bad).toBe(true);
  });
  it('角度 / 視線 / 臉大小超標 → 標紅', () => {
    const rows = buildDebugRows(tel({ yawDeg: 30, gazeOffset: 0.9, faceSizePct: 10 }), rec);
    expect(by(rows, 'yaw').bad).toBe(true);
    expect(by(rows, 'gaze').bad).toBe(true);
    expect(by(rows, 'size').bad).toBe(true);
    expect(by(rows, 'pitch').bad).toBe(false);
  });
  it('沒有資料 / 沒有人臉：門檻列照常、數值為「—」、不標紅', () => {
    for (const t of [null, tel({ faceCount: 0 })]) {
      const rows = buildDebugRows(t, rec);
      expect(by(rows, 'earL').value).toBe('—');
      expect(rows.filter((r) => ['earL', 'earR', 'asym', 'yaw', 'gaze', 'size'].includes(r.key)).some((r) => r.bad)).toBe(false);
      expect(by(rows, 'earMin').value).toBe('0.20');
    }
  });
  it('日常差距上限未設定時用 0.12；有設定就用設定值', () => {
    expect(by(buildDebugRows(tel(), { ...rec, gateEyeAsymmetryMax: undefined }), 'asymMax').value).toBe('0.12');
    expect(by(buildDebugRows(tel(), { ...rec, gateEyeAsymmetryMax: 0.05 }), 'asymMax').value).toBe('0.05');
  });
});

describe('除錯面板：stepValue（微調）', () => {
  it('加減 0.01、四捨五入、夾在範圍內', () => {
    expect(stepValue(0.2, 1, 0.01, 0.02, 0.5)).toBe(0.21);
    expect(stepValue(0.2, -1, 0.01, 0.02, 0.5)).toBe(0.19);
    expect(stepValue(0.07 + 0.01, 1, 0.01, 0.02, 0.3)).toBe(0.09); // 浮點誤差
    expect(stepValue(0.02, -1, 0.01, 0.02, 0.5)).toBe(0.02);
    expect(stepValue(0.3, 1, 0.01, 0.02, 0.3)).toBe(0.3);
  });
});
