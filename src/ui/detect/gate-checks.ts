/**
 * 「三條件即時診斷」面板（正臉 / 睜眼 / 視線對準）：檢測模式與後台「辨識調參」共用。
 *
 * 常駐顯示：任何閘門狀態（含 locked、no-face）都不會消失。每一列都有 ✓／✗、目前數值與門檻，
 * 最上面一句白話診斷；locked 時明確說明「這是打卡後的冷卻、不是辨識壞了」並同時顯示三條件是否仍成立。
 * 資料來源是 recognition/detect-stage 的 deriveGateDiagnosis（純函式）。
 *
 * 面板最上方是「狀態流程」五階（未偵測到人臉 → 偵測到人臉 → 穩定維持中 → 比對中 → 已打卡・等待離開）：
 * 目前階段高亮、其餘灰；第 2 階列出還缺哪些條件（含數值與門檻），第 3 階有「穩定維持中 N / M 毫秒」進度條。
 * 每個條件都有 ✓／✗（不成立＝紅色 ✗ ＋數值與門檻），不只靠顏色。門檻設得幾乎等於不檢查時，底部會出現警示。
 *
 * 效能：只改 Text.data / dataset / hidden，不重建 DOM；字串沒變就不碰 DOM。
 */
import { GATE_FLOW_STEPS, type GateCheckKey, type GateDiagnosis } from '../../recognition/detect-stage';
import { h } from '../admin/ui-kit';
import './gate-checks.css';

const KEYS: GateCheckKey[] = ['frontal', 'eyes', 'gaze'];
const NAMES: Record<GateCheckKey, string> = { frontal: '正臉', eyes: '睜眼', gaze: '視線' };
const CIRCLED = ['①', '②', '③', '④', '⑤'];
const FLOW_TAG = ['待命', '偵測中', '維持中', '比對中', '冷卻中'];

function tx(initial = ''): { node: Text; set(v: string): void } {
  const node = document.createTextNode(initial);
  let last = initial;
  return {
    node,
    set(v) {
      if (v !== last) {
        last = v;
        node.data = v;
      }
    }
  };
}
function setData(el: HTMLElement, key: string, v: string): void {
  if (el.dataset[key] !== v) el.dataset[key] = v;
}

export interface GateChecksView {
  /** 完整面板（診斷句 + 三列數值 + locked 補充） */
  el: HTMLElement;
  update(d: GateDiagnosis): void;
}

/** prefix：data-testid 前綴（同一頁放兩份時要不同，預設 gate → gate-checks / gate-diag / gate-check-frontal / gate-lock） */
export function createGateChecks(prefix = 'gate'): GateChecksView {
  const tag = tx('');
  const text = tx('');
  const diagEl = h('div', { class: 'sc-gc-diag', 'data-testid': `${prefix}-diag`, role: 'status' }, h('span', { class: 'tag' }, tag.node), h('span', { class: 'tx' }, text.node));

  /* ───── 狀態流程（五階）───── */
  const flowSteps = GATE_FLOW_STEPS.map((st, i) => h('li', { class: 'sc-gf-s', 'data-i': String(i), 'data-state': 'off', 'data-testid': `${prefix}-flow-${st.id}` }, h('b', { 'aria-hidden': 'true' }, CIRCLED[i]), h('span', {}, st.label)));
  const flowSteps2 = h('ol', { class: 'sc-gf-steps', 'data-testid': `${prefix}-flow-steps` }, ...flowSteps);
  const barFill = h('i');
  const barTx = tx('');
  const flowBar = h('div', { class: 'sc-gf-bar', 'data-state': 'idle', 'data-testid': `${prefix}-flow-bar` }, barFill, h('span', {}, barTx.node));
  const detailTx = tx('');
  const flowDetail = h('div', { class: 'sc-gf-detail', 'data-testid': `${prefix}-flow-detail` }, detailTx.node);
  const flowEl = h('div', { class: 'sc-gf', 'data-step': '0', 'data-tone': 'idle', 'data-testid': `${prefix}-flow` }, flowSteps2, flowBar, flowDetail);

  const mkRow = (testKey: string, check: string, name: string, cls = '') => {
    const ic = tx('✗');
    const val = tx('—');
    const lim = tx('');
    const li = h(
      'li',
      { class: `sc-gc-row ${cls}`.trim(), 'data-check': check, 'data-state': 'na', 'data-testid': `${prefix}-check-${testKey}` },
      h('span', { class: 'ic', 'aria-hidden': 'true' }, ic.node),
      h('span', { class: 'nm' }, name),
      h('span', { class: 'dt' }, h('span', { class: 'val' }, val.node), ' ', h('span', { class: 'lim' }, lim.node))
    );
    return { li, ic, val, lim };
  };
  const rows = {} as Record<GateCheckKey, ReturnType<typeof mkRow>>;
  const list = h('ul', { class: 'sc-gc-list', 'data-testid': `${prefix}-check-list` });
  // 前置：距離／單人（臉太小或多人同框時閘門停在 far；不算三條件，但不成立就不會開始計時）
  const preRow = mkRow('size', 'size', '距離', 'pre');
  list.append(preRow.li);
  for (const k of KEYS) {
    rows[k] = mkRow(k, k, NAMES[k]);
    list.append(rows[k].li);
  }
  const warnEl = h('ul', { class: 'sc-gc-warn', 'data-testid': `${prefix}-limit-warn` });
  warnEl.hidden = true;
  let lastWarnKey = '';

  const lockTx = tx('');
  const lockEl = h('div', { class: 'sc-gc-lock', 'data-testid': `${prefix}-lock` }, lockTx.node);
  lockEl.hidden = true;

  const el = h('section', { class: 'sc-gc', 'data-testid': `${prefix}-checks`, 'data-level': 'idle', 'data-locked': '0', 'data-step': '0' }, flowEl, warnEl, diagEl, list, lockEl);

  return {
    el,
    update(d) {
      setData(el, 'level', d.level);
      setData(el, 'locked', d.locked ? '1' : '0');
      setData(el, 'stale', d.stale ? '1' : '0');
      tag.set(d.stale ? '資料中斷' : FLOW_TAG[d.flow.step]);
      text.set(d.text);
      // 狀態流程
      const f = d.flow;
      setData(el, 'step', String(f.step));
      setData(flowEl, 'step', String(f.step));
      setData(flowEl, 'tone', f.tone);
      flowSteps.forEach((li, i) => setData(li, 'state', i === f.step ? 'on' : 'off'));
      setData(flowBar, 'state', f.barState);
      setData(flowBar, 'grace', f.grace ? '1' : '0');
      const tf = `scaleX(${Math.max(0, Math.min(1, f.holdProgress)).toFixed(3)})`;
      if (barFill.style.transform !== tf) barFill.style.transform = tf;
      barTx.set(f.barText);
      detailTx.set(f.detail);
      // 前置 + 三條件
      const setRow = (r: (typeof preRow), c: { state: string; mark: string; value: string; limit: string }) => {
        setData(r.li, 'state', c.state);
        r.ic.set(c.mark);
        r.val.set(c.value || '—');
        r.lim.set(c.limit ? `／ ${c.limit}` : '');
      };
      setRow(preRow, d.prereq);
      for (const c of d.checks) setRow(rows[c.key], c);
      // 門檻太寬的警示
      const wk = d.warnings.map((w) => `${w.level}|${w.text}`).join('\n');
      if (wk !== lastWarnKey) {
        lastWarnKey = wk;
        warnEl.replaceChildren(...d.warnings.map((w) => h('li', { 'data-level': w.level, 'data-key': w.key }, h('b', { 'aria-hidden': 'true' }, '⚠'), w.text)));
        warnEl.hidden = d.warnings.length === 0;
      }
      if (d.locked) {
        lockEl.hidden = false;
        const note = d.faceCount > 0 ? `冷卻期間三條件：${d.summary}${d.allOk ? '（只代表你還站在鏡頭前；成立也不會再打卡，要先離開鏡頭）' : ''}。離開鏡頭後才會重新偵測。` : '畫面已沒有人臉，等待重新偵測。';
        lockTx.set(note);
      } else if (!lockEl.hidden) lockEl.hidden = true;
    }
  };
}

/** 小型三燈（疊在相機畫面上 / 調參頁預覽旁）：✓／✗ + 名稱 */
export interface GateLampsView {
  el: HTMLElement;
  update(d: GateDiagnosis): void;
}
export function createGateLamps(testid = 'gate-lamps'): GateLampsView {
  const items = {} as Record<GateCheckKey, { el: HTMLElement; mark: ReturnType<typeof tx> }>;
  const el = h('div', { class: 'sc-gl', 'data-testid': testid });
  for (const k of KEYS) {
    const mark = tx('✗');
    const li = h('span', { class: 'sc-gl-i', 'data-check': k, 'data-state': 'na' }, h('b', { 'aria-hidden': 'true' }, mark.node), NAMES[k]);
    el.append(li);
    items[k] = { el: li, mark };
  }
  return {
    el,
    update(d) {
      for (const c of d.checks) {
        setData(items[c.key].el, 'state', c.state);
        items[c.key].mark.set(c.mark);
      }
    }
  };
}
