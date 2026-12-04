import { describe, expect, it } from 'vitest';
import { closeReason, decideStatus } from '../../src/ui/camfeed/logic';

const base = { faceCount: 1, faceSizePct: 45, frontal: true, eyesOpen: true, gazing: true, earL: 0.3, earR: 0.3 };

describe('鏡頭反饋：狀態文字決策', () => {
  it('無資料 / 無臉', () => {
    expect(decideStatus(null, false).key).toBe('noface');
    expect(decideStatus({ ...base, faceCount: 0 }, false).text).toBe('沒偵測到人臉');
  });
  it('太遠 / 太近 / 多人', () => {
    expect(decideStatus({ ...base, faceSizePct: 10 }, false).text).toBe('請靠近一點');
    expect(decideStatus({ ...base, faceSizePct: 90 }, false).key).toBe('close');
    expect(decideStatus({ ...base, multiFace: true }, false).key).toBe('multi');
  });
  it('未正對 > 眼睛', () => {
    expect(decideStatus({ ...base, frontal: false, gazing: false }, false).text).toBe('請正對鏡頭');
    expect(decideStatus({ ...base, gazing: false }, false).text).toBe('眼睛請看鏡頭');
  });
  it('全部通過 = locked', () => {
    const r = decideStatus(base, false);
    expect(r.key).toBe('ok');
    expect(r.tone).toBe('locked');
    expect(r.text).toContain('OK');
  });
  it('閉眼時標出較小 EAR 的那隻（鏡像時左右對調）', () => {
    const t = { ...base, eyesOpen: false, earL: 0.1, earR: 0.3 };
    expect(decideStatus(t, false)).toMatchObject({ leftEye: 'bad', rightEye: 'ok' });
    expect(decideStatus(t, true)).toMatchObject({ leftEye: 'ok', rightEye: 'bad' });
  });
});

describe('鏡頭反饋：休眠條件', () => {
  const s = { now: 1000, openedAt: 1000, lastFaceAt: 1000, mode: 'active' as const, hidden: false };
  it('正常不關閉', () => expect(closeReason(s)).toBeNull());
  it('power dim / sleep 關閉', () => {
    expect(closeReason({ ...s, mode: 'dim' })).toBe('power-dim');
    expect(closeReason({ ...s, mode: 'sleep' })).toBe('power-sleep');
  });
  it('頁面 hidden 關閉', () => expect(closeReason({ ...s, hidden: true })).toBe('page-hidden'));
  it('常駐：沒有人臉、開很久都不因時間自動關閉（只有待機/調暗/切到背景才關）', () => {
    const now = 1000 + 24 * 3600_000;
    expect(closeReason({ ...s, now, lastFaceAt: 1000 })).toBeNull();
    expect(closeReason({ ...s, now, lastFaceAt: now })).toBeNull();
  });
});
