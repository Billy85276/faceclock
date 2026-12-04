import { describe, expect, it } from 'vitest';
import { backendChain } from '../../src/recognition/engine';
import { describeCameraError } from '../../src/recognition/camera';

describe('backendChain（backend 後備順序）', () => {
  it("auto：沒有 wasm 檔 → webgl → cpu；有 wasm 檔 → webgl → wasm → cpu", () => {
    expect(backendChain('auto', false)).toEqual(['webgl', 'cpu']);
    expect(backendChain('auto', true)).toEqual(['webgl', 'wasm', 'cpu']);
  });
  it('指定 backend：先試指定的，失敗再依 webgl → wasm → cpu 往後退', () => {
    expect(backendChain('cpu', true)).toEqual(['cpu', 'webgl', 'wasm']);
    expect(backendChain('wasm', true)).toEqual(['wasm', 'webgl', 'cpu']);
    expect(backendChain('webgl', true)).toEqual(['webgl', 'wasm', 'cpu']);
  });
  it('指定 wasm 但沒有 wasm 檔 → 退回一般順序（不會把不存在的 backend 排第一）', () => {
    expect(backendChain('wasm', false)).toEqual(['webgl', 'cpu']);
  });
  it('指定 cpu 且沒有 wasm → cpu 優先，其次 webgl', () => {
    expect(backendChain('cpu', false)).toEqual(['cpu', 'webgl']);
  });
});

describe('describeCameraError（繁中、可直接顯示給現場人員）', () => {
  const e = (name: string, message = 'x') => Object.assign(new Error(message), { name });
  it('權限被拒', () => {
    expect(describeCameraError(e('NotAllowedError'))).toBe('無法使用相機：請在瀏覽器網址列允許相機權限');
    expect(describeCameraError(e('PermissionDeniedError'))).toMatch(/允許相機權限/);
    expect(describeCameraError(e('SecurityError'))).toMatch(/允許相機權限/);
  });
  it('找不到相機', () => {
    expect(describeCameraError(e('NotFoundError'))).toMatch(/找不到相機/);
    expect(describeCameraError(e('OverconstrainedError'))).toMatch(/找不到相機/);
  });
  it('相機被占用 / 讀不到', () => {
    expect(describeCameraError(e('NotReadableError'))).toMatch(/占用/);
    expect(describeCameraError(e('AbortError'))).toMatch(/占用/);
  });
  it('其他錯誤帶上原始訊息', () => {
    expect(describeCameraError(e('WeirdError', 'boom'))).toBe('相機啟動失敗：boom');
    expect(describeCameraError('字串例外')).toContain('字串例外');
  });
});
