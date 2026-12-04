import { describe, expect, it } from 'vitest';
import { Matcher, checkIdentityChange, cosine, identityChangeThreshold, l2normalize } from '../../src/recognition/matcher';
import { evaluateEnrollment, makeThumb, roundEmbedding } from '../../src/recognition/enroll';
import type { Employee } from '../../src/contracts';
import type { FaceMetrics } from '../../src/recognition/metrics';

const DIM = 8;
const unit = (i: number): number[] => Array.from({ length: DIM }, (_, k) => (k === i ? 1 : 0));
/** 與 e0 夾角餘弦為 c 的單位向量（落在 e0,e1 平面） */
const withCos = (c: number): number[] => {
  const v = new Array(DIM).fill(0);
  v[0] = c;
  v[1] = Math.sqrt(1 - c * c);
  return v;
};

let seq = 0;
function emp(embeddings: number[][], o: Partial<Employee> = {}): Employee {
  return { id: o.id ?? `e${++seq}`, name: 'x', active: true, embeddings, embeddingModel: 'faceres', createdAt: 0, updatedAt: 0, ...o };
}
const P = { threshold: 0.7, margin: 0.06 };

describe('向量工具', () => {
  it('l2normalize 後長度為 1；零向量不產生 NaN', () => {
    const v = l2normalize([3, 4]);
    expect(Math.hypot(v[0], v[1])).toBeCloseTo(1, 6);
    expect(Array.from(l2normalize([0, 0, 0]))).toEqual([0, 0, 0]);
  });
  it('cosine：同向 1、正交 0、反向 -1、長度不同 0（不丟例外）', () => {
    expect(cosine(l2normalize([1, 2, 3]), l2normalize([2, 4, 6]))).toBeCloseTo(1, 6);
    expect(cosine(l2normalize([1, 0]), l2normalize([0, 1]))).toBeCloseTo(0, 6);
    expect(cosine(l2normalize([1, 0]), l2normalize([-1, 0]))).toBeCloseTo(-1, 6);
    expect(cosine(l2normalize([1, 0]), l2normalize([1, 0, 0]))).toBe(0);
  });
});

describe('Matcher：載入', () => {
  it('只載入 active 且有向量的員工；回傳員工數與向量數', () => {
    const m = new Matcher();
    const n = m.load([emp([unit(0), unit(1)]), emp([unit(2)], { active: false }), emp([]), emp([unit(3)])]);
    expect(n).toBe(2);
    expect(m.size).toBe(2);
    expect(m.vectorCount).toBe(3);
  });
  it('重新載入會整個取代舊的比對庫', () => {
    const m = new Matcher();
    m.load([emp([unit(0)])]);
    m.load([]);
    expect(m.size).toBe(0);
    expect(m.match(unit(0), P).reason).toBe('empty-gallery');
  });
});

describe('Matcher：門檻 threshold', () => {
  it('空比對庫 → employeeId:null / empty-gallery', () => {
    expect(new Matcher().match(unit(0), P)).toMatchObject({ employeeId: null, score: 0, reason: 'empty-gallery' });
  });
  it('分數高於門檻 → 命中；分數、候選回報正確', () => {
    const m = new Matcher();
    const a = emp([unit(0)], { id: 'A' });
    m.load([a]);
    const r = m.match(withCos(0.9), P);
    expect(r).toMatchObject({ employeeId: 'A', bestCandidateId: 'A', reason: 'ok' });
    expect(r.score).toBeCloseTo(0.9, 5);
  });
  it('低於門檻 → null（未登錄），但仍回報最接近的候選與分數供除錯', () => {
    const m = new Matcher();
    m.load([emp([unit(0)], { id: 'A' })]);
    const r = m.match(withCos(0.6), P);
    expect(r).toMatchObject({ employeeId: null, bestCandidateId: 'A', reason: 'below-threshold' });
    expect(r.score).toBeCloseTo(0.6, 5);
  });
  it('門檻邊界：0.69 擋、0.71 過（避開浮點相等）', () => {
    const m = new Matcher();
    m.load([emp([unit(0)], { id: 'A' })]);
    expect(m.match(withCos(0.69), P).employeeId).toBeNull();
    expect(m.match(withCos(0.71), P).employeeId).toBe('A');
  });
  it('門檻可調：同一個查詢在 0.5 命中、在 0.8 不命中', () => {
    const m = new Matcher();
    m.load([emp([unit(0)], { id: 'A' })]);
    expect(m.match(withCos(0.65), { threshold: 0.5, margin: 0.06 }).employeeId).toBe('A');
    expect(m.match(withCos(0.65), { threshold: 0.8, margin: 0.06 }).employeeId).toBeNull();
  });
  it('負相關（反向向量）分數夾在 0', () => {
    const m = new Matcher();
    m.load([emp([unit(0)])]);
    expect(m.match([-1, 0, 0, 0, 0, 0, 0, 0], P).score).toBe(0);
  });
  it('向量維度不同（換過模型的舊資料）→ 略過、不丟例外，結果為低分', () => {
    const m = new Matcher();
    m.load([emp([[1, 0, 0, 0]], { id: 'OLD' })]);
    const r = m.match(unit(0), P);
    expect(r.employeeId).toBeNull();
    expect(r.score).toBe(0);
  });
});

describe('Matcher：多筆向量取最高分', () => {
  it('員工有 3 筆向量，只要其中一筆夠像就命中（取最高，不是平均）', () => {
    const m = new Matcher();
    m.load([emp([unit(2), unit(3), withCos(0.95)], { id: 'A' })]);
    const r = m.match(unit(0), P);
    expect(r.employeeId).toBe('A');
    expect(r.score).toBeCloseTo(0.95, 5);
  });
  it('比較對象是各員工「自己的最高分」：多向量員工不會因為向量多而吃虧或佔便宜', () => {
    const m = new Matcher();
    m.load([emp([unit(4), unit(5), unit(6)], { id: 'many' }), emp([withCos(0.9)], { id: 'one' })]);
    expect(m.match(unit(0), P).employeeId).toBe('one');
  });
});

describe('Matcher：領先幅度 margin（兩人長得像時不亂認）', () => {
  const A = unit(0);
  const B = withCos(0.93); // 與 A 很像
  it('best 與 second 差距 < margin → null / ambiguous（但仍回報分數與候選）', () => {
    const m = new Matcher();
    m.load([emp([A], { id: 'A' }), emp([B], { id: 'B' })]);
    const q = withCos(0.97); // 對 A 0.97、對 B 約 0.97*0.93+... 接近
    const r = m.match(q, { threshold: 0.7, margin: 0.2 });
    expect(r.employeeId).toBeNull();
    expect(r.reason).toBe('ambiguous');
    expect(r.bestCandidateId).toBeDefined();
    expect(r.margin).toBeLessThan(0.2);
    expect(r.secondScore).toBeGreaterThan(0.8);
  });
  it('margin = 0 → 只要過門檻就命中', () => {
    const m = new Matcher();
    m.load([emp([A], { id: 'A' }), emp([B], { id: 'B' })]);
    // 查詢 = A 本人：對 A 1.0、對 B 0.93 → 領先 0.07
    expect(m.match(A, { threshold: 0.7, margin: 0 }).employeeId).toBe('A');
    expect(m.match(A, { threshold: 0.7, margin: 0.05 }).employeeId).toBe('A');
    expect(m.match(A, { threshold: 0.7, margin: 0.08 }).employeeId).toBeNull();
  });
  it('領先夠多（A 0.99 vs B 0.55）→ 命中 A', () => {
    const m = new Matcher();
    m.load([emp([A], { id: 'A' }), emp([unit(1)], { id: 'B' })]);
    const r = m.match(withCos(0.99), P);
    expect(r.employeeId).toBe('A');
    expect(r.margin).toBeGreaterThan(0.5);
  });
  it('只有一位員工時沒有「第二名」，margin 不適用', () => {
    const m = new Matcher();
    m.load([emp([A], { id: 'A' })]);
    expect(m.match(withCos(0.9), { threshold: 0.7, margin: 0.9 }).employeeId).toBe('A');
  });
  it('停用員工不參與：即使它的向量最像，也不會出現在候選或當作第二名', () => {
    const m = new Matcher();
    m.load([emp([A], { id: 'ghost', active: false }), emp([withCos(0.8)], { id: 'real' })]);
    const r = m.match(A, P);
    expect(r.bestCandidateId).toBe('real');
    expect(r.employeeId).toBe('real');
    expect(r.secondScore).toBe(0);
  });
  it('即使第二名相同、查詢向量長度不同也能正規化（只看方向）', () => {
    const m = new Matcher();
    m.load([emp([[10, 0, 0, 0, 0, 0, 0, 0]], { id: 'A' })]);
    expect(m.match([0.001, 0, 0, 0, 0, 0, 0, 0], P).employeeId).toBe('A');
  });
});

/* ───────────── 建檔檢查 ───────────── */
const EP = { minFaceSizePct: 22, maxYawDeg: 18, maxPitchDeg: 18, maxRollDeg: 25, earMin: 0.2 };
function face(o: Partial<FaceMetrics> = {}): FaceMetrics {
  return { box: { x: 0.3, y: 0.2, w: 0.3, h: 0.5 }, sizePct: 50, areaPct: 15, yawDeg: 0, pitchDeg: 0, rollDeg: 0, earL: 0.32, earR: 0.32, gazeOffset: 0.05, confidence: 0.99, ...o };
}

describe('evaluateEnrollment', () => {
  it('合格：回傳品質資訊', () => {
    const r = evaluateEnrollment([face()], EP);
    expect(r.ok).toBe(true);
    expect(r.quality).toMatchObject({ faceSizePct: 50, yawDeg: 0, pitchDeg: 0 });
    expect(r.quality!.score).toBeGreaterThan(0.8);
  });
  it('無臉 → no-face（繁中提示）', () => {
    expect(evaluateEnrollment([], EP)).toMatchObject({ ok: false, reason: 'no-face' });
    expect(evaluateEnrollment([], EP).hint).toMatch(/人臉/);
  });
  it('兩張面積相近的臉 → multi-face；遠處很小的背景臉（< 15%）不算', () => {
    expect(evaluateEnrollment([face({ areaPct: 15 }), face({ areaPct: 12 })], EP)).toMatchObject({ ok: false, reason: 'multi-face' });
    expect(evaluateEnrollment([face({ areaPct: 15 }), face({ areaPct: 1, sizePct: 8 })], EP).ok).toBe(true);
  });
  it('太小：建檔要求至少 28%（比閘門 22% 嚴格）', () => {
    expect(evaluateEnrollment([face({ sizePct: 27 })], EP)).toMatchObject({ ok: false, reason: 'too-small', hint: '請靠近一點' });
    expect(evaluateEnrollment([face({ sizePct: 28 })], EP).ok).toBe(true);
  });
  it('角度比閘門寬鬆 1.3 倍（yaw 20° 閘門不過、建檔可過；25° 兩者都不過）', () => {
    expect(evaluateEnrollment([face({ yawDeg: 20 })], EP).ok).toBe(true);
    expect(evaluateEnrollment([face({ yawDeg: 25 })], EP)).toMatchObject({ ok: false, reason: 'not-frontal' });
    expect(evaluateEnrollment([face({ pitchDeg: -23 })], EP).ok).toBe(true);
    expect(evaluateEnrollment([face({ pitchDeg: 24 })], EP).ok).toBe(false);
    expect(evaluateEnrollment([face({ rollDeg: 35 })], EP)).toMatchObject({ ok: false, reason: 'not-frontal' });
  });
  it('閉眼 → eyes-closed（提示：請睜開眼睛）；建檔不要求凝視', () => {
    const r = evaluateEnrollment([face({ earL: 0.08, earR: 0.09 })], EP);
    expect(r).toMatchObject({ ok: false, reason: 'eyes-closed', hint: '請睜開眼睛' });
    expect(evaluateEnrollment([face({ gazeOffset: 0.9 })], EP).ok).toBe(true);
  });
  it('眼睛要求「最近幾幀都睜眼」：目前這幀睜眼但前一幀閉眼（網格抖動 / 剛眨完）→ 仍拒絕', () => {
    const closed = face({ earL: 0.08, earR: 0.09 });
    expect(evaluateEnrollment([face()], EP, [closed])).toMatchObject({ ok: false, reason: 'eyes-closed' });
    expect(evaluateEnrollment([face()], EP, [face(), face()]).ok).toBe(true);
    expect(evaluateEnrollment([face()], EP, []).ok).toBe(true);
  });
  it('遮住眼睛（eyeContrast 太低）→ low-quality，提示拿下墨鏡/遮擋物；對比不足但 EAR 正常也一樣', () => {
    const r = evaluateEnrollment([face({ eyeContrast: 1.5 })], EP);
    expect(r).toMatchObject({ ok: false, reason: 'low-quality' });
    expect(r.hint).toMatch(/墨鏡|遮擋/);
    expect(evaluateEnrollment([face({ eyeContrast: 40 })], EP).ok).toBe(true);
    expect(evaluateEnrollment([face({ eyeContrast: 5 })], { ...EP, eyeMinContrast: 3 }).ok).toBe(true);
  });
  it('偵測信心太低 → low-quality', () => {
    expect(evaluateEnrollment([face({ confidence: 0.4 })], EP)).toMatchObject({ ok: false, reason: 'low-quality' });
  });
  it('閘門的 minFaceSizePct 設得比 28 大時，建檔以較大者為準', () => {
    expect(evaluateEnrollment([face({ sizePct: 35 })], { ...EP, minFaceSizePct: 40 }).ok).toBe(false);
  });
});

describe('roundEmbedding / makeThumb', () => {
  it('向量取 5 位小數，長度不變，對 cosine 影響可忽略', () => {
    const v = Array.from({ length: 64 }, (_, i) => Math.sin(i) * 3.14159265);
    const r = roundEmbedding(v);
    expect(r).toHaveLength(64);
    expect(Math.max(...r.map((x, i) => Math.abs(x - v[i])))).toBeLessThan(1e-5);
    expect(cosine(l2normalize(v), l2normalize(r))).toBeGreaterThan(0.9999999);
  });
  it('makeThumb 在沒有 DOM 的環境不丟例外（回傳 undefined）', () => {
    expect(makeThumb({} as CanvasImageSource, { width: 640, height: 480 }, face())).toBeUndefined();
  });
});

describe('換人偵測（checkIdentityChange，locked 期間）', () => {
  it('門檻 = min(matchThreshold − 0.15, 0.55)：預設 0.70 → 0.55；門檻低到 0.6 → 0.45；很高 0.9 → 0.55', () => {
    expect(identityChangeThreshold(0.7)).toBeCloseTo(0.55, 9);
    expect(identityChangeThreshold(0.6)).toBeCloseTo(0.45, 9);
    expect(identityChangeThreshold(0.9)).toBeCloseTo(0.55, 9);
  });
  it('同一個人（cos 0.62–1.0）不算換人', () => {
    for (const c of [1, 0.94, 0.8, 0.62, 0.56]) {
      const r = checkIdentityChange(unit(0), withCos(c), 0.7);
      expect(r.changed).toBe(false);
      expect(r.similarity).toBeCloseTo(c, 5);
    }
  });
  it('明顯不像（0.50、0.46、0）→ 換人；邊界 0.54 換、0.56 不換', () => {
    for (const c of [0.5, 0.46, 0]) expect(checkIdentityChange(unit(0), withCos(c), 0.7).changed).toBe(true);
    expect(checkIdentityChange(unit(0), withCos(0.54), 0.7).changed).toBe(true);
    expect(checkIdentityChange(unit(0), withCos(0.56), 0.7).changed).toBe(false);
  });
  it('參考向量與目前向量長度不同 / 參考為空 → 無法判斷，不換人（不會誤重新武裝）', () => {
    expect(checkIdentityChange([1, 0, 0, 0], unit(0), 0.7).changed).toBe(false);
    expect(checkIdentityChange([], unit(0), 0.7).changed).toBe(false);
  });
  it('向量長度（未正規化）不影響結果', () => {
    expect(checkIdentityChange(unit(0).map((x) => x * 12), withCos(0.5).map((x) => x * 0.01), 0.7).changed).toBe(true);
  });
});
