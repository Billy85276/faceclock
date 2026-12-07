import { describe, expect, it } from 'vitest';
import type { DbDump, Employee, RecognitionTelemetry } from '../../src/contracts';
import {
  MAX_EMPLOYEES,
  buildEmployeesExport,
  businessDayStart,
  charLen,
  checkEmployeeFields,
  enrollGuidance,
  findDuplicates,
  fmtScore,
  fmtShortDateTime,
  parseEmployeesJson,
  planImport,
  rangeFrom,
  shrinkInfo,
  visualWidth
} from '../../src/ui/admin/tabs/employee-logic';

const tel = (over: Partial<RecognitionTelemetry> = {}): RecognitionTelemetry => ({
  ts: 1_000_000,
  fps: 6,
  inferenceMs: 40,
  faceCount: 1,
  faceSizePct: 45,
  yawDeg: 2,
  pitchDeg: -1,
  rollDeg: 0,
  earL: 0.28,
  earR: 0.28,
  gazeOffset: 0.1,
  frontal: true,
  eyesOpen: true,
  gazing: true,
  gateState: 'holding',
  holdMs: 100,
  backend: 'test',
  ...over
});
const G = { minFaceSizePct: 22, nowMs: 1_000_500 };

describe('文字與欄位檢查', () => {
  it('charLen 以字計算（emoji 不算兩個）', () => {
    expect(charLen('王阿明')).toBe(3);
    expect(charLen('A😀B')).toBe(3);
  });

  it('visualWidth / shrinkInfo：3 字內不縮，長名等比縮小', () => {
    expect(shrinkInfo('阿明').shrinks).toBe(false);
    expect(shrinkInfo('王阿明').shrinks).toBe(false);
    expect(shrinkInfo('王阿明明').scale).toBeCloseTo(0.75, 2);
    const alex = shrinkInfo('Alexander');
    expect(alex.shrinks).toBe(true);
    expect(alex.scale).toBeLessThan(0.7);
    const longName = shrinkInfo('Samantha 示範');
    expect(longName.scale).toBeLessThan(0.6);
    expect(visualWidth('')).toBe(0);
  });

  it('checkEmployeeFields：必填/長度限制', () => {
    expect(checkEmployeeFields({ name: '  ' }).errors.name).toBeTruthy();
    expect(checkEmployeeFields({ name: '王'.repeat(21) }).errors.name).toMatch(/20/);
    expect(checkEmployeeFields({ name: '王'.repeat(20) }).ok).toBe(true);
    expect(checkEmployeeFields({ name: '王', alias: '阿'.repeat(9) }).errors.alias).toMatch(/8/);
    const ok = checkEmployeeFields({ name: ' 王阿明 ', alias: ' 阿明 ' });
    expect(ok).toMatchObject({ ok: true, name: '王阿明', alias: '阿明' });
  });

  it('findDuplicates：重名/重代稱（不分大小寫，排除自己）', () => {
    const list = [
      { id: '1', name: '王阿明', alias: '阿明' },
      { id: '2', name: 'Alexander', alias: 'Alex' }
    ];
    expect(findDuplicates(list, '王阿明', '')).toEqual({ sameName: '王阿明' });
    expect(findDuplicates(list, 'x', 'ALEX')).toEqual({ sameAlias: 'Alex' });
    expect(findDuplicates(list, '王阿明', '阿明', '1')).toEqual({});
  });
});

describe('建檔即時引導', () => {
  it('沒有遙測或過期 → 等待', () => {
    expect(enrollGuidance(null, G).tone).toBe('idle');
    expect(enrollGuidance(tel({ ts: 0 }), G).text).toMatch(/等待/);
  });
  it('各種狀況的提示文字', () => {
    expect(enrollGuidance(tel({ faceCount: 0, gateState: 'no-face' }), G).text).toBe('請正對鏡頭');
    expect(enrollGuidance(tel({ faceCount: 2 }), G).text).toMatch(/只留一個人/);
    expect(enrollGuidance(tel({ faceSizePct: 10 }), G).text).toBe('請靠近一點');
    expect(enrollGuidance(tel({ gateState: 'far' }), G).text).toBe('請靠近一點');
    expect(enrollGuidance(tel({ eyesOpen: false }), G).text).toBe('請睜開眼睛');
    expect(enrollGuidance(tel({ frontal: false, yawDeg: 30 }), G).text).toMatch(/轉正/);
    expect(enrollGuidance(tel({ frontal: false, yawDeg: 2, pitchDeg: 30 }), G).text).toMatch(/擺正/);
  });
  it('單一人臉、夠大、睜眼、轉正 → ready（不要求視線看鏡頭）', () => {
    const g = enrollGuidance(tel({ gazing: false, gateState: 'not-gazing' }), G);
    expect(g).toMatchObject({ text: '很好，請保持不動', tone: 'ok', ready: true });
    expect(enrollGuidance(tel({ eyesOpen: false }), G).ready).toBe(false);
  });
});

const emp = (over: Partial<Employee> = {}): Employee => ({
  id: 'e1',
  name: '王阿明',
  alias: '阿明',
  active: true,
  embeddings: [[0.1, 0.2], [0.3, 0.4]],
  embeddingModel: 'human-faceres',
  thumb: 'data:image/jpeg;base64,AAAA',
  createdAt: 100,
  updatedAt: 200,
  ...over
});

describe('員工匯出 / 匯入', () => {
  it('buildEmployeesExport：不含縮圖、punches 恆為空', () => {
    const dump: DbDump = { version: 1, exportedAt: 5, deviceId: 'd', employees: [emp()], punches: [{ id: 'p' } as never] };
    const a = buildEmployeesExport(dump, false);
    expect(a.employees[0]).not.toHaveProperty('thumb');
    expect(a.punches).toEqual([]);
    const b = buildEmployeesExport(dump, true);
    expect(b.employees[0].thumb).toBeTruthy();
  });

  it('parseEmployeesJson：接受完整匯出檔與裸陣列', () => {
    const dump = { version: 1, exportedAt: 1, deviceId: 'd', employees: [emp(), emp({ id: 'e2', name: '林小美' })], punches: [] };
    const r = parseEmployeesJson(JSON.stringify(dump));
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.employees).toHaveLength(2);
      expect(r.value.withThumb).toBe(2);
      expect(r.value.dims).toEqual([2]);
    }
    expect(parseEmployeesJson(JSON.stringify([emp()])).ok).toBe(true);
  });

  it('parseEmployeesJson：錯誤情境', () => {
    expect(parseEmployeesJson('{ bad')).toMatchObject({ ok: false, error: expect.stringMatching(/JSON/) });
    expect(parseEmployeesJson('{"foo":1}')).toMatchObject({ ok: false, error: expect.stringMatching(/employees/) });
    expect(parseEmployeesJson('{"employees":[]}')).toMatchObject({ ok: false });
    expect(parseEmployeesJson('{"employees":[{"id":"x"}]}')).toMatchObject({ ok: false, error: expect.stringMatching(/1/) });
  });

  it('parseEmployeesJson：略過壞資料、補預設值、去重、丟棄不安全的縮圖', () => {
    const raw = {
      employees: [
        { id: 'a', name: '甲', embeddings: [[1, 2, 3]] },
        { id: 'a', name: '甲二', embeddings: [] },
        { id: 'b', name: '乙', embeddings: [['x']] },
        { id: 'c', name: '丙', thumb: 'javascript:alert(1)' },
        'garbage',
        { name: '沒有 id' }
      ]
    };
    const r = parseEmployeesJson(JSON.stringify(raw), 999);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.invalid).toBe(3);
    expect(r.value.duplicateIds).toBe(1);
    const byId = Object.fromEntries(r.value.employees.map((e) => [e.id, e]));
    expect(byId.a.name).toBe('甲二'); // 後者覆蓋
    expect(byId.a).toMatchObject({ active: true, embeddingModel: 'human-faceres', createdAt: 999, updatedAt: 999 });
    expect(byId.c.thumb).toBeUndefined();
    expect(r.value.noFace).toBe(2); // a(後者)與 c 沒有向量
  });

  it('planImport：合併只覆蓋較新者（與 Repository.importAll 一致）；取代會移除本機多出者', () => {
    const local = [
      { id: 'a', updatedAt: 100 },
      { id: 'b', updatedAt: 300 },
      { id: 'z', updatedAt: 1 }
    ];
    const incoming = [
      { id: 'a', updatedAt: 200 }, // 檔案較新 → 更新
      { id: 'b', updatedAt: 300 }, // 一樣新 → 略過
      { id: 'n', updatedAt: 1 } // 新增
    ];
    expect(planImport(local, incoming, 'merge')).toMatchObject({ add: 1, update: 1, skip: 1, remove: 0, total: 4 });
    expect(planImport(local, incoming, 'replace')).toMatchObject({ add: 1, update: 2, skip: 0, remove: 1, total: 3 });
    expect(planImport([], Array.from({ length: MAX_EMPLOYEES + 1 }, (_, i) => ({ id: String(i), updatedAt: 1 })), 'merge').total).toBeGreaterThan(MAX_EMPLOYEES);
  });
});

describe('打卡紀錄篩選', () => {
  const at = (h: number, m = 0) => new Date(2026, 11, 3, h, m, 0).getTime(); // 2026/12/03

  it('businessDayStart：換日小時前仍算前一天', () => {
    expect(businessDayStart(at(10), 4)).toBe(at(4));
    expect(businessDayStart(at(2, 30), 4)).toBe(new Date(2026, 11, 2, 4, 0, 0).getTime());
    expect(businessDayStart(at(4), 4)).toBe(at(4));
    expect(businessDayStart(at(0, 5), 0)).toBe(at(0));
  });

  it('rangeFrom：今天 / 近 7 天 / 全部', () => {
    expect(rangeFrom('all', at(10), 4)).toBeUndefined();
    expect(rangeFrom('today', at(10), 4)).toBe(at(4));
    expect(rangeFrom('7d', at(10), 4)).toBe(new Date(2026, 11, 3 - 6, 4, 0, 0).getTime());
  });

  it('時間與分數格式', () => {
    const now = new Date(2026, 11, 3, 12).getTime();
    expect(fmtShortDateTime(new Date(2026, 11, 3, 9, 5, 7).getTime(), now)).toBe('12/03 09:05:07');
    expect(fmtShortDateTime(new Date(2025, 0, 2, 9, 5, 7).getTime(), now)).toBe('2025/01/02 09:05:07');
    expect(fmtScore(0.9234)).toBe('92.3%');
    expect(fmtScore(NaN)).toBe('—');
  });
});
