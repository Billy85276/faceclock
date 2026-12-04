import { afterEach, describe, expect, it, vi } from 'vitest';
import { formatLocalDateTime, pad2, pickDisplayName } from '../../src/core/display-name';
import { uuidv4 } from '../../src/core/uuid';

describe('pickDisplayName', () => {
  it('alias 模式：有代稱用代稱，否則原名', () => {
    expect(pickDisplayName({ name: '王阿明', alias: '阿明' }, 'alias')).toBe('阿明');
    expect(pickDisplayName({ name: '王阿明' }, 'alias')).toBe('王阿明');
    expect(pickDisplayName({ name: '王阿明', alias: '' }, 'alias')).toBe('王阿明');
    expect(pickDisplayName({ name: '王阿明', alias: undefined }, 'alias')).toBe('王阿明');
  });
  it('alias 只有空白（含全形空白、Tab、換行）視為沒有代稱', () => {
    expect(pickDisplayName({ name: '王阿明', alias: '   ' }, 'alias')).toBe('王阿明');
    expect(pickDisplayName({ name: '王阿明', alias: '　\t\n' }, 'alias')).toBe('王阿明');
  });
  it('name 模式：一律原名，忽略代稱', () => {
    expect(pickDisplayName({ name: '王阿明', alias: '阿明' }, 'name')).toBe('王阿明');
  });
  it('去除前後空白，中間空白保留（Samantha 示範）', () => {
    expect(pickDisplayName({ name: '  Samantha 示範 ' }, 'name')).toBe('Samantha 示範');
    expect(pickDisplayName({ name: 'x', alias: ' 阿明　' }, 'alias')).toBe('阿明');
  });
  it('名字與代稱都空 → 空字串（不丟例外）', () => {
    expect(pickDisplayName({ name: '', alias: '' }, 'alias')).toBe('');
    expect(pickDisplayName({ name: undefined as unknown as string }, 'name')).toBe('');
  });
  it('長英文名原樣返回（縮放由 UI 負責）', () => {
    expect(pickDisplayName({ name: 'Alexander' }, 'name')).toBe('Alexander');
  });
});

describe('formatLocalDateTime / pad2', () => {
  it('pad2', () => {
    expect([0, 5, 9, 10, 59].map(pad2)).toEqual(['00', '05', '09', '10', '59']);
  });
  it('YYYY/MM/DD HH:mm:ss（可省略秒）', () => {
    const t = new Date(2026, 0, 2, 3, 4, 5).getTime();
    expect(formatLocalDateTime(t)).toBe('2026/01/02 03:04:05');
    expect(formatLocalDateTime(t, false)).toBe('2026/01/02 03:04');
  });
});

describe('uuidv4', () => {
  const V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('產生 v4 格式且不重複', () => {
    const set = new Set(Array.from({ length: 500 }, () => uuidv4()));
    expect(set.size).toBe(500);
    for (const id of set) expect(id).toMatch(V4);
  });
  it('沒有 crypto.randomUUID（http 內網）時改用 getRandomValues', () => {
    vi.stubGlobal('crypto', { getRandomValues: (a: Uint8Array) => a.fill(0xab) });
    const id = uuidv4();
    expect(id).toMatch(V4);
    expect(id).toBe('abababab-abab-4bab-abab-abababababab');
  });
  it('randomUUID 丟例外也能退回後備實作', () => {
    vi.stubGlobal('crypto', {
      randomUUID: () => {
        throw new Error('insecure');
      },
      getRandomValues: (a: Uint8Array) => a.fill(1)
    });
    expect(uuidv4()).toMatch(V4);
  });
  it('連 crypto 都沒有 → Math.random 後備仍可用', () => {
    vi.stubGlobal('crypto', undefined);
    expect(uuidv4()).toMatch(V4);
  });
});
