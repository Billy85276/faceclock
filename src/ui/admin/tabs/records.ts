/**
 * 後台「打卡紀錄」分頁：篩選 / 紀錄清單 / 匯出 CSV·JSON / 清除（資料只存在本機）。
 *
 * 重繪原則（低階裝置、且要能一邊看一邊有新紀錄進來）：
 *  - db.onChange('punches') 只會「節流後」局部更新：清單用 id 做 keyed reconcile，
 *    只新增/移除/替換有變動的列；捲動位置以「畫面上第一列」為錨點補償，不會跳動。
 */
import type { AdminTab, AppContext, Employee, PunchQuery, PunchRecord, Unsub } from '../../../contracts';
import { h, clear, toast, confirmModal, downloadText, fmtDateTime } from '../ui-kit';
import { exportFilename, punchesToCsv, punchesToJson } from '../../../core/export';
import './records.css';
import { fmtScore, fmtShortDateTime, rangeFrom, type DateRange } from './employee-logic';

const PAGE = 200;
const REFRESH_GAP_MS = 500;
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export const recordsTab: AdminTab = {
  id: 'records',
  title: '打卡紀錄',
  icon: '🕘',
  mount(container, ctx) {
    return mountRecords(container, ctx);
  }
};

function mountRecords(container: HTMLElement, ctx: AppContext): () => void {
  const root = h('div', { class: 'scr-root', 'data-testid': 'tab-records' });
  container.append(root);
  let alive = true;

  /* ───── 篩選狀態（跨重繪保留） ───── */
  let range: DateRange = 'today';
  let empId = '';
  let limit = PAGE;
  let rows: PunchRecord[] = [];
  let hasMore = false;
  let employees: Employee[] = [];
  const orphans = new Map<string, string>(); // 已刪除員工：id → 打卡當下姓名

  /* ───── 篩選列 ───── */
  const rangeBtns = new Map<DateRange, HTMLButtonElement>();
  const seg = h('div', { class: 'scr-seg', role: 'group', 'aria-label': '日期範圍' });
  const dayStart = ctx.settings.get().behavior.dayStartHour;
  for (const [key, label] of [
    ['today', '今天'],
    ['7d', '近 7 天'],
    ['all', '全部']
  ] as Array<[DateRange, string]>) {
    const b = h(
      'button',
      {
        type: 'button',
        'aria-pressed': String(range === key),
        'data-testid': `rec-range-${key}`,
        title: key === 'today' ? `以每日 ${String(dayStart).padStart(2, '0')}:00 換日起算` : '',
        on: {
          click: () => {
            range = key;
            for (const [k, el] of rangeBtns) el.setAttribute('aria-pressed', String(k === range));
            applyFilter();
          }
        }
      },
      label
    );
    rangeBtns.set(key, b);
    seg.append(b);
  }
  const empSelect = h('select', { class: 'sc-select scr-select', 'aria-label': '員工', 'data-testid': 'rec-emp', on: { change: () => { empId = empSelect.value; applyFilter(); } } });
  const exportBtn = h('button', { class: 'sc-btn', type: 'button', 'data-testid': 'rec-export', on: { click: () => void openExport() } }, '⬇ 匯出');
  const filters = h('div', { class: 'scr-bar scr-filters' }, seg, empSelect, h('span', { class: 'scr-grow' }), exportBtn);

  /* ───── 清單 ───── */
  const tbody = h('tbody', { 'data-testid': 'rec-body' });
  const table = h(
    'table',
    { class: 'sc-table scr-table' },
    h('thead', {}, h('tr', {}, h('th', {}, '時間'), h('th', {}, '員工'), h('th', {}, '類型'), h('th', {}, '來源'), h('th', { class: 'num' }, '相似度'))),
    tbody
  );
  const tableWrap = h('div', { class: 'sc-table-wrap', 'data-testid': 'rec-table' }, table);
  const emptyEl = h('div', { class: 'scr-empty', 'data-testid': 'rec-empty', hidden: true });
  const shownText = document.createTextNode('');
  const moreBtn = h('button', { class: 'sc-btn', type: 'button', 'data-testid': 'rec-more', hidden: true, on: { click: () => void loadMore() } }, '載入更多');
  const footer = h('div', { class: 'scr-foot' }, h('span', { class: 'sc-muted', 'data-testid': 'rec-shown' }, shownText), moreBtn);

  /* ───── 維護 ───── */
  const clearBtn = h('button', { class: 'sc-btn sc-btn-danger', type: 'button', 'data-testid': 'rec-clear', on: { click: () => void clearAll() } }, '清除全部紀錄');
  const maint = h(
    'section',
    { class: 'sc-card scr-maint' },
    h('h3', { class: 'sc-card-title' }, '資料維護'),
    h('div', { class: 'scr-bar' }, clearBtn),
    h('p', { class: 'sc-muted', style: 'margin:8px 0 0' }, '打卡紀錄只存在這台裝置；「清除全部」後無法復原，請先匯出備份。')
  );

  root.append(filters, tableWrap, emptyEl, footer, maint);

  /* ───── 員工下拉（只在內容有變時才重建，避免下拉展開時被關掉） ───── */
  let empSig = '';
  function rebuildEmployeeOptions(): void {
    const opts: Array<[string, string]> = [['', '全部員工']];
    const known = new Set<string>();
    for (const e of employees) {
      opts.push([e.id, `${e.name}${e.alias ? `（${e.alias}）` : ''}${e.active ? '' : ' · 停用'}`]);
      known.add(e.id);
    }
    for (const [id, name] of orphans) if (!known.has(id)) opts.push([id, `${name}（已刪除）`]);
    const sig = opts.map((o) => o.join('\u0001')).join('\u0002');
    if (sig === empSig) return;
    empSig = sig;
    clear(empSelect);
    for (const [v, label] of opts) empSelect.append(h('option', { value: v }, label));
    empSelect.value = opts.some((o) => o[0] === empId) ? empId : '';
    empId = empSelect.value;
  }

  async function loadEmployees(): Promise<void> {
    try {
      employees = await ctx.db.listEmployees({ includeInactive: true });
      if (alive) rebuildEmployeeOptions();
    } catch (e) {
      ctx.log.warn('records', 'listEmployees failed', errText(e));
    }
  }

  /* ───── 查詢 ───── */
  function filterQuery(): PunchQuery {
    const q: PunchQuery = {};
    const from = rangeFrom(range, Date.now(), dayStart);
    if (from !== undefined) q.from = from;
    if (empId) q.employeeId = empId;
    return q;
  }

  let seq = 0;
  async function refresh(): Promise<void> {
    const my = ++seq;
    try {
      const list = await ctx.db.listPunches({ ...filterQuery(), limit, order: 'desc' });
      if (!alive || my !== seq) return;
      rows = list;
      hasMore = list.length >= limit;
      let newOrphan = false;
      for (const r of list) {
        if (!orphans.has(r.employeeId) && !employees.some((e) => e.id === r.employeeId)) {
          orphans.set(r.employeeId, r.employeeName);
          newOrphan = true;
        }
      }
      if (newOrphan) rebuildEmployeeOptions();
      reconcile(list);
      paintFooter();
    } catch (e) {
      if (!alive) return;
      ctx.log.error('records', 'listPunches failed', errText(e));
      toast(`讀取紀錄失敗：${errText(e)}`, 'error', 3600);
    }
  }

  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  let lastRefreshAt = 0;
  /** 節流：兩次重繪至少間隔 500ms；期間的變動合併成最後一次 */
  function scheduleRefresh(): void {
    if (refreshTimer || !alive) return;
    const wait = Math.max(0, REFRESH_GAP_MS - (Date.now() - lastRefreshAt));
    refreshTimer = setTimeout(() => {
      refreshTimer = undefined;
      lastRefreshAt = Date.now();
      void refresh();
    }, wait);
  }

  function applyFilter(): void {
    limit = PAGE;
    void refresh();
  }

  async function loadMore(): Promise<void> {
    limit += PAGE;
    moreBtn.disabled = true;
    await refresh();
    moreBtn.disabled = false;
  }

  /* ───── keyed reconcile（不重建整張表、保留捲動位置） ───── */
  const rowEls = new Map<string, { el: HTMLTableRowElement; sig: string }>();
  const sigOf = (r: PunchRecord) => `${r.employeeName}|${r.employeeAlias ?? ''}|${r.type}`;

  function reconcile(list: PunchRecord[]): void {
    // 以「目前畫面上第一個可見列」當錨點，更新後補償位置差
    let anchorId: string | null = null;
    let anchorTop = 0;
    if (container.scrollTop > 8) {
      const top = container.getBoundingClientRect().top;
      for (const [id, it] of rowEls) {
        const rect = it.el.getBoundingClientRect();
        if (rect.bottom > top + 1) {
          if (anchorId === null || rect.top < anchorTop) {
            anchorId = id;
            anchorTop = rect.top;
          }
        }
      }
    }
    const seen = new Set<string>();
    let prev: Element | null = null;
    for (const r of list) {
      seen.add(r.id);
      const sig = sigOf(r);
      let item = rowEls.get(r.id);
      if (!item) {
        item = { el: buildRow(r), sig };
        rowEls.set(r.id, item);
      } else if (item.sig !== sig) {
        const el = buildRow(r);
        item.el.replaceWith(el);
        item = { el, sig };
        rowEls.set(r.id, item);
      }
      const expected: Element | null = prev ? prev.nextElementSibling : tbody.firstElementChild;
      if (item.el !== expected) tbody.insertBefore(item.el, expected);
      prev = item.el;
    }
    for (const [id, it] of rowEls) {
      if (!seen.has(id)) {
        it.el.remove();
        rowEls.delete(id);
      }
    }
    if (anchorId !== null) {
      const a = rowEls.get(anchorId);
      if (a) {
        const delta = a.el.getBoundingClientRect().top - anchorTop;
        if (Math.abs(delta) > 1) container.scrollTop += delta;
      }
    }
    const empty = list.length === 0;
    tableWrap.hidden = empty;
    emptyEl.hidden = !empty;
    if (empty) {
      emptyEl.textContent =
        range === 'today' && empId === ''
          ? '今天還沒有打卡紀錄。可切換「近 7 天」或「全部」查看更早的紀錄。'
          : '沒有符合條件的紀錄。';
    }
  }

  function paintFooter(): void {
    const t = rows.length === 0 ? '' : `已顯示 ${rows.length} 筆${hasMore ? '，還有更多' : '（已是全部）'}`;
    if (shownText.nodeValue !== t) shownText.nodeValue = t;
    moreBtn.hidden = !hasMore;
  }

  function buildRow(r: PunchRecord): HTMLTableRowElement {
    const alias = (r.employeeAlias ?? '').trim();
    return h(
      'tr',
      { 'data-testid': 'rec-row', 'data-id': r.id, 'data-type': r.type },
      h('td', { class: 'scr-time', title: fmtDateTime(r.ts) }, fmtShortDateTime(r.ts)),
      h('td', { class: 'scr-who' }, h('span', { 'data-testid': 'rec-row-name' }, r.employeeName), alias && alias !== r.employeeName ? h('small', {}, alias) : null),
      h('td', {}, h('span', { class: `sc-badge ${r.type === 'in' ? 'ok' : 'info'}` }, r.type === 'in' ? '上班' : '下班')),
      h('td', {}, r.source === 'finger' ? '指紋' : '人臉', r.simulated ? h('span', { class: 'sc-badge scr-sim', title: '後台模擬打卡' }, '模擬') : null),
      h('td', { class: 'num' }, fmtScore(r.score))
    );
  }

  /* ───── 匯出 ───── */
  let exporting = false;
  async function exportList(fmt: 'csv' | 'json', scope: 'filtered' | 'all'): Promise<number> {
    const q: PunchQuery = scope === 'all' ? { order: 'asc' } : { ...filterQuery(), order: 'asc' };
    const list = await ctx.db.listPunches(q);
    if (list.length === 0) return 0;
    const text = fmt === 'csv' ? punchesToCsv(list) : punchesToJson(list);
    const name = exportFilename('punches', fmt);
    // text/csv 會讓 downloadText 加上 UTF-8 BOM，Excel 開啟中文才不會亂碼
    downloadText(name, text, fmt === 'csv' ? 'text/csv' : 'application/json');
    toast(`已匯出 ${list.length} 筆：${name}`, 'ok', 3600);
    ctx.log.info('records', 'exported', { fmt, scope, count: list.length, name });
    return list.length;
  }

  function filterSummary(): string {
    const r = range === 'today' ? '今天' : range === '7d' ? '近 7 天' : '全部日期';
    const e = empId ? (empSelect.selectedOptions[0]?.textContent ?? '指定員工') : '全部員工';
    return `${r} · ${e}`;
  }

  async function openExport(): Promise<void> {
    if (exporting) return;
    exporting = true;
    exportBtn.disabled = true;
    try {
      let filtered = 0;
      let total = 0;
      try {
        filtered = (await ctx.db.listPunches(filterQuery())).length;
        total = await ctx.db.countPunches();
      } catch (e) {
        toast(`讀取紀錄失敗：${errText(e)}`, 'error', 3600);
        return;
      }
      if (total === 0) {
        toast('目前沒有任何打卡紀錄可匯出', 'warn');
        return;
      }
      // 矮螢幕（橫版約 375px 高）要放得下：除了「目前篩選」需要多顯示一行條件，其餘說明都接在標題後面
      const radio = (name: string, value: string, checked: boolean, title: string, sub: string, testid: string, inline = true) => {
        const input = h('input', { type: 'radio', name, value, checked, 'data-testid': testid });
        return { input, el: h('label', { class: `scr-radio${inline ? ' inline' : ''}` }, input, h('span', {}, title, h('small', {}, sub))) };
      };
      const scopeFiltered = radio('scr-scope', 'filtered', filtered > 0, `目前篩選結果（${filtered} 筆）`, filterSummary(), 'rec-scope-filtered', false);
      const scopeAll = radio('scr-scope', 'all', filtered === 0, `全部紀錄（${total} 筆）`, '不套用篩選', 'rec-scope-all');
      const fmtCsv = radio('scr-fmt', 'csv', true, 'CSV', 'Excel 可直接開啟，中文不亂碼', 'rec-fmt-csv');
      const fmtJson = radio('scr-fmt', 'json', false, 'JSON', '完整資料，可備援還原', 'rec-fmt-json');
      const body = h(
        'div',
        { class: 'scr-export-body' },
        h('div', { class: 'scr-group' }, h('div', { class: 'scr-group-title' }, '範圍'), scopeFiltered.el, scopeAll.el),
        h('div', { class: 'scr-group' }, h('div', { class: 'scr-group-title' }, '格式'), fmtCsv.el, fmtJson.el)
      );
      const ok = await confirmModal({ title: '匯出打卡紀錄', body, confirmText: '下載' });
      if (!ok || !alive) return;
      const scope: 'filtered' | 'all' = scopeAll.input.checked ? 'all' : 'filtered';
      const fmt: 'csv' | 'json' = fmtJson.input.checked ? 'json' : 'csv';
      try {
        const n = await exportList(fmt, scope);
        if (n === 0) toast('這個範圍內沒有紀錄可匯出', 'warn', 3200);
      } catch (e) {
        toast(`匯出失敗：${errText(e)}`, 'error', 4000);
      }
    } finally {
      exporting = false;
      exportBtn.disabled = false;
    }
  }

  /* ───── 清除 ───── */
  async function clearAll(): Promise<void> {
    let total = 0;
    try {
      total = await ctx.db.countPunches();
    } catch {
      /* 用 0 */
    }
    if (total === 0) {
      toast('目前沒有任何紀錄', 'info');
      return;
    }
    const ok = await typedConfirm({
      title: '清除全部打卡紀錄？',
      word: '清除',
      confirmText: `清除全部 ${total} 筆`,
      body: h(
        'div',
        {},
        h('p', { style: 'margin:0 0 6px' }, `將刪除本機全部 ${total} 筆打卡紀錄，刪除後無法復原。`),
        h('p', { class: 'sc-muted', style: 'margin:0' }, '建議先匯出備份。員工資料不受影響。')
      ),
      secondary: { text: '先匯出全部 CSV', run: async () => { await exportList('csv', 'all'); } }
    });
    if (!ok || !alive) return;
    clearBtn.disabled = true;
    try {
      await ctx.db.clearPunches();
      toast(`已清除全部 ${total} 筆紀錄`, 'ok');
      ctx.log.warn('records', 'clearPunches', { total });
      scheduleRefresh();
    } catch (e) {
      toast(`清除失敗：${errText(e)}`, 'error', 3600);
    } finally {
      clearBtn.disabled = false;
    }
  }

  /* ───── 訂閱 / 啟動 / 卸載 ───── */
  const unsubDb: Unsub = ctx.db.onChange((kind) => {
    if (kind === 'punches') scheduleRefresh();
    else void loadEmployees();
  });
  void loadEmployees().then(() => {
    if (alive) lastRefreshAt = Date.now();
    void refresh();
  });

  return () => {
    alive = false;
    clearTimeout(refreshTimer);
    unsubDb();
    root.remove();
  };
}

/** 需要輸入確認字樣才能按下確定的危險操作對話框（沿用共用 modal 樣式） */
function typedConfirm(opts: { title: string; body: Node; word: string; confirmText: string; secondary?: { text: string; run: () => Promise<void> } }): Promise<boolean> {
  return new Promise((resolve) => {
    const input = h('input', { class: 'sc-input', type: 'text', placeholder: `請輸入「${opts.word}」`, autocomplete: 'off', 'data-testid': 'rec-clear-input' });
    const okBtn = h('button', { class: 'sc-btn sc-btn-danger', type: 'button', disabled: true, 'data-testid': 'rec-clear-confirm' }, opts.confirmText);
    const cancelBtn = h('button', { class: 'sc-btn', type: 'button', 'data-testid': 'rec-clear-cancel' }, '取消');
    const done = (v: boolean) => {
      overlay.classList.remove('show');
      setTimeout(() => overlay.remove(), 200);
      resolve(v);
    };
    let secondaryBtn: HTMLButtonElement | null = null;
    if (opts.secondary) {
      const sec = opts.secondary;
      secondaryBtn = h('button', { class: 'sc-btn', type: 'button', 'data-testid': 'rec-clear-export' }, sec.text);
      secondaryBtn.addEventListener('click', async () => {
        secondaryBtn!.disabled = true;
        const old = secondaryBtn!.textContent;
        secondaryBtn!.textContent = '匯出中…';
        try {
          await sec.run();
        } catch (e) {
          toast(`匯出失敗：${errText(e)}`, 'error', 3600);
        } finally {
          secondaryBtn!.disabled = false;
          secondaryBtn!.textContent = old;
        }
      });
    }
    const overlay = h(
      'div',
      { class: 'sc-modal-overlay', role: 'dialog', 'aria-modal': 'true' },
      h(
        'div',
        { class: 'sc-modal' },
        h('h3', {}, opts.title),
        h('div', { class: 'sc-modal-body' }, opts.body),
        h('label', { class: 'sc-field', style: 'margin-top:10px' }, h('span', {}, `輸入「${opts.word}」兩個字以確認`), input),
        h('div', { class: 'sc-modal-actions scr-modal-actions' }, secondaryBtn, cancelBtn, okBtn)
      )
    );
    input.addEventListener('input', () => {
      okBtn.disabled = input.value.trim() !== opts.word;
    });
    input.addEventListener('keydown', (e) => {
      const ke = e as KeyboardEvent;
      if (ke.key === 'Enter' && !okBtn.disabled) done(true);
      if (ke.key === 'Escape') done(false);
    });
    cancelBtn.addEventListener('click', () => done(false));
    okBtn.addEventListener('click', () => {
      if (!okBtn.disabled) done(true);
    });
    document.body.append(overlay);
    requestAnimationFrame(() => {
      overlay.classList.add('show');
      input.focus();
    });
  });
}
