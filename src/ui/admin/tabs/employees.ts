/**
 * 後台「員工」分頁：員工清單 / 新增（人臉建檔）/ 編輯 / 追加或重新建檔 / 刪除 / 匯出匯入 JSON。
 * 人員建檔工具：用前鏡頭幫員工拍照完成本機人臉建檔（資料只存在這台裝置）。
 */
import type { AdminTab, AppContext, DbDump, Employee, Unsub } from '../../../contracts';
import { h, clear, toast, confirmModal, downloadText } from '../ui-kit';
import { exportFilename } from '../../../core/export';
import { formatLocalDateTime, pickDisplayName } from '../../../core/display-name';
import { uiIconEl } from '../icons';
import './employees.css';
import {
  ALIAS_MAX,
  ENROLL_SHOTS,
  MAX_EMBEDDINGS,
  MAX_EMPLOYEES,
  NAME_MAX,
  buildEmployeesExport,
  checkEmployeeFields,
  findDuplicates,
  parseEmployeesJson,
  planImport,
  shrinkInfo,
  type ImportPlan,
  type ParsedEmployees
} from './employee-logic';
import { openEnrollment, type EnrollMode } from './employees-enroll';

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const MAX_IMPORT_BYTES = 40 * 1024 * 1024;

export const employeesTab: AdminTab = {
  id: 'employees',
  title: '員工',
  icon: '👤',
  mount(container, ctx) {
    return mountEmployees(container, ctx);
  }
};

type View = { kind: 'list' } | { kind: 'edit'; id: string };

function mountEmployees(container: HTMLElement, ctx: AppContext): () => void {
  const root = h('div', { class: 'sce-root', 'data-testid': 'tab-employees' });
  container.append(root);

  let alive = true;
  let employees: Employee[] = [];
  let loaded = false;
  let query = '';
  let view: View = { kind: 'list' };
  let enroll: { dispose(): void } | null = null;
  let loadSeq = 0;
  /**
   * 隱私：員工人臉縮圖預設隱藏（顯示中性剪影）。只放在這個 mount 的記憶體裡——
   * 離開員工分頁、關閉/重開後台都會回到隱藏，刻意不寫 localStorage。
   */
  const revealedIds = new Set<string>();
  const faceShown = (id: string) => revealedIds.has(id);
  const allRevealed = () => {
    const withThumb = employees.filter((e) => e.thumb);
    return withThumb.length > 0 && withThumb.every((e) => revealedIds.has(e.id));
  };
  let reloadTimer: ReturnType<typeof setTimeout> | undefined;
  /** 目前畫面的「局部重畫」函式（資料變動時呼叫，不會整頁重建） */
  let repaint: () => void = () => undefined;

  const aliasMode = () => ctx.settings.get().behavior.aliasMode;
  const fileInput = h('input', { type: 'file', accept: '.json,application/json', hidden: true, 'data-testid': 'emp-import-file', on: { change: () => void onImportFile() } });
  root.append(fileInput);

  /* ───────────────────── 資料 ───────────────────── */
  async function reload(): Promise<void> {
    const seq = ++loadSeq;
    try {
      const list = await ctx.db.listEmployees({ includeInactive: true });
      if (!alive || seq !== loadSeq) return;
      employees = list;
      loaded = true;
      repaint();
    } catch (e) {
      if (!alive) return;
      ctx.log.error('employees', 'listEmployees failed', errText(e));
      toast(`讀取員工失敗：${errText(e)}`, 'error', 3600);
    }
  }

  function scheduleReload(): void {
    clearTimeout(reloadTimer);
    reloadTimer = setTimeout(() => void reload(), 200);
  }

  async function reloadGallerySafe(): Promise<boolean> {
    try {
      await ctx.recognition.reloadGallery();
      return true;
    } catch (e) {
      ctx.log.warn('employees', 'reloadGallery failed', errText(e));
      toast('已儲存，但比對庫重新載入失敗（稍後會自動套用）', 'warn', 3000);
      return false;
    }
  }

  const unsubDb: Unsub = ctx.db.onChange((kind) => {
    if (kind === 'employees') scheduleReload();
  });
  const unsubSettings: Unsub = ctx.settings.subscribe(() => {
    if (alive) repaint();
  });

  /* ───────────────────── 共用：刪除 ───────────────────── */
  async function deleteEmployee(e: Employee): Promise<boolean> {
    const who = pickDisplayName(e, 'name');
    const ok = await confirmModal({
      title: `刪除「${who}」？`,
      body: h(
        'div',
        {},
        h('p', { style: 'margin:0 0 6px' }, '刪除後這個人將不再被辨識，也無法再打卡。'),
        h('p', { class: 'sc-muted', style: 'margin:0' }, '歷史打卡紀錄會保留（以打卡當下的姓名顯示）。此動作無法復原。')
      ),
      confirmText: '刪除',
      danger: true
    });
    if (!ok || !alive) return false;
    try {
      await ctx.db.deleteEmployee(e.id);
      await reloadGallerySafe();
      toast(`已刪除「${who}」`, 'ok');
      ctx.log.info('employees', 'deleted', { id: e.id });
      return true;
    } catch (err) {
      toast(`刪除失敗：${errText(err)}`, 'error', 3600);
      return false;
    }
  }

  /* ───────────────────── 建檔 ───────────────────── */
  function startEnroll(mode: EnrollMode, existing?: Employee): void {
    if (enroll) return;
    if (mode === 'new' && employees.length >= MAX_EMPLOYEES) {
      toast(`員工已達上限 ${MAX_EMPLOYEES} 人，請先刪除不需要的員工`, 'warn', 3200);
      return;
    }
    if (mode === 'append' && existing && existing.embeddings.length >= MAX_EMBEDDINGS) {
      toast(`已達 ${MAX_EMBEDDINGS} 張上限，請改用「重新建檔」覆蓋`, 'warn', 3200);
      return;
    }
    enroll = openEnrollment({
      ctx,
      mode,
      existing,
      existingEmployees: employees,
      onFinish: (emp) => {
        enroll = null;
        if (!alive) return;
        void reload().then(() => {
          if (!alive) return;
          if (emp && mode === 'new') showList();
          else if (emp && existing) showEdit(existing.id);
        });
      }
    });
  }

  /* ───────────────────── 匯出 / 匯入 ───────────────────── */
  async function exportEmployees(): Promise<void> {
    if (employees.length === 0) {
      toast('目前沒有員工可匯出', 'warn');
      return;
    }
    const withThumb = h('input', { type: 'checkbox', 'data-testid': 'emp-export-thumbs' });
    const body = h(
      'div',
      {},
      h('p', { style: 'margin:0 0 8px' }, `將匯出 ${employees.length} 位員工（含停用）的資料與人臉特徵向量。`),
      h('label', { class: 'sce-radio' }, withThumb, h('span', {}, '一併匯出縮圖', h('small', {}, '檔案會變大；縮圖只供後台辨識是誰'))),
      h('p', { class: 'sc-muted', style: 'margin:8px 0 0' }, '⚠ 檔案內含人臉特徵資料，請妥善保管，不要上傳到公開的地方。')
    );
    const ok = await confirmModal({ title: '匯出員工 JSON', body, confirmText: '下載' });
    if (!ok || !alive) return;
    try {
      const dump = await ctx.db.exportAll({ includeThumbs: withThumb.checked });
      const out = buildEmployeesExport(dump, withThumb.checked);
      const name = exportFilename('employees', 'json');
      downloadText(name, JSON.stringify(out), 'application/json');
      toast(`已匯出 ${out.employees.length} 位員工：${name}`, 'ok', 3200);
      ctx.log.info('employees', 'exported', { count: out.employees.length, thumbs: withThumb.checked });
    } catch (e) {
      toast(`匯出失敗：${errText(e)}`, 'error', 3600);
    }
  }

  async function onImportFile(): Promise<void> {
    const f = fileInput.files?.[0];
    fileInput.value = '';
    if (!f) return;
    if (f.size > MAX_IMPORT_BYTES) {
      toast('檔案太大（超過 40MB），這看起來不是員工檔', 'error', 3600);
      return;
    }
    let text: string;
    try {
      text = await f.text();
    } catch (e) {
      toast(`讀取檔案失敗：${errText(e)}`, 'error', 3600);
      return;
    }
    const parsed = parseEmployeesJson(text);
    if (!parsed.ok) {
      toast(`匯入失敗：${parsed.error}`, 'error', 4200);
      return;
    }
    if (!alive) return;
    let local: Employee[];
    try {
      local = await ctx.db.listEmployees({ includeInactive: true });
    } catch (e) {
      toast(`讀取員工失敗：${errText(e)}`, 'error', 3600);
      return;
    }
    const choice = await askImportMode(f.name, parsed.value, local);
    if (!choice || !alive) return;
    await runImport(parsed.value, local, choice);
  }

  async function askImportMode(fileName: string, p: ParsedEmployees, local: Employee[]): Promise<'merge' | 'replace' | null> {
    const merge = planImport(local, p.employees, 'merge');
    const replace = planImport(local, p.employees, 'replace');
    const planText = (pl: ImportPlan) =>
      pl.mode === 'merge'
        ? `新增 ${pl.add} 位、更新 ${pl.update} 位${pl.skip ? `、略過 ${pl.skip} 位（本機較新）` : ''} → 共 ${pl.total} 位`
        : `本機 ${local.length} 位${pl.remove ? `中有 ${pl.remove} 位會被刪除` : ''}，改為檔案內的 ${p.employees.length} 位`;
    const mk = (value: 'merge' | 'replace', title: string, pl: ImportPlan, checked: boolean) => {
      const input = h('input', { type: 'radio', name: 'sce-import-mode', value, checked, 'data-testid': `emp-import-${value}` });
      const over = pl.total > MAX_EMPLOYEES;
      return {
        input,
        el: h(
          'label',
          { class: 'sce-radio' },
          input,
          h('span', {}, title, h('small', { style: over ? 'color:var(--a-danger,#d93025)' : '' }, planText(pl) + (over ? `（超過上限 ${MAX_EMPLOYEES} 位，無法匯入）` : '')))
        )
      };
    };
    const rMerge = mk('merge', '合併（建議）', merge, true);
    const rReplace = mk('replace', '取代（以檔案為準）', replace, false);
    const notes: string[] = [];
    if (p.invalid > 0) notes.push(`${p.invalid} 筆格式不正確，已略過`);
    if (p.duplicateIds > 0) notes.push(`${p.duplicateIds} 筆 ID 重複，以後者為準`);
    if (p.noFace > 0) notes.push(`${p.noFace} 位沒有人臉資料（匯入後不會被辨識）`);
    if (p.dims.length > 1) notes.push(`人臉向量維度不一致（${p.dims.join('、')}），可能混用了不同模型`);
    const body = h(
      'div',
      {},
      h('p', { style: 'margin:0 0 8px' }, `檔案「${fileName}」內有 `, h('b', { 'data-testid': 'emp-import-count' }, String(p.employees.length)), ` 位員工${p.withThumb ? `（${p.withThumb} 位含縮圖）` : ''}。`),
      rMerge.el,
      rReplace.el,
      notes.length ? h('ul', { class: 'sce-modal-list sc-muted' }, ...notes.map((n) => h('li', {}, n))) : null,
      h('p', { class: 'sc-muted', style: 'margin:8px 0 0' }, '匯入只會處理員工資料，不會動到打卡紀錄。')
    );
    const ok = await confirmModal({ title: '匯入員工 JSON', body, confirmText: '匯入' });
    if (!ok) return null;
    return rReplace.input.checked ? 'replace' : 'merge';
  }

  async function runImport(p: ParsedEmployees, local: Employee[], mode: 'merge' | 'replace'): Promise<void> {
    const plan = planImport(local, p.employees, mode);
    if (plan.total > MAX_EMPLOYEES) {
      toast(`匯入後共 ${plan.total} 位，超過上限 ${MAX_EMPLOYEES} 位，已取消`, 'error', 4200);
      return;
    }
    try {
      const localMap = new Map(local.map((e) => [e.id, e]));
      // 取代模式：讓檔案內的資料一定「比本機新」，Repository.importAll(merge) 才會覆蓋同 ID 者（replace 模式會連打卡紀錄一起清空，所以不用）
      const incoming = p.employees.map((e) => {
        const cur = localMap.get(e.id);
        return mode === 'replace' && cur && e.updatedAt <= cur.updatedAt ? { ...e, updatedAt: cur.updatedAt + 1 } : e;
      });
      const dump: DbDump = { version: 1, exportedAt: Date.now(), deviceId: ctx.deviceId, employees: incoming, punches: [] };
      const res = await ctx.db.importAll(dump, 'merge');
      let removed = 0;
      if (mode === 'replace') {
        const keep = new Set(p.employees.map((e) => e.id));
        for (const e of local) {
          if (!keep.has(e.id)) {
            await ctx.db.deleteEmployee(e.id);
            removed++;
          }
        }
      }
      await reloadGallerySafe();
      await reload();
      toast(mode === 'replace' ? `已取代：匯入 ${res.employees} 位，移除 ${removed} 位` : `已匯入 ${res.employees} 位員工${plan.skip ? `（略過 ${plan.skip} 位本機較新者）` : ''}`, 'ok', 3200);
      ctx.log.info('employees', 'imported', { mode, written: res.employees, removed });
    } catch (e) {
      toast(`匯入失敗：${errText(e)}`, 'error', 4200);
      ctx.log.error('employees', 'import failed', errText(e));
    }
  }

  /* ───────────────────── 畫面：清單 ───────────────────── */
  function showList(): void {
    view = { kind: 'list' };
    clear(root);
    root.append(fileInput);

    const countText = document.createTextNode('');
    const searchInput = h('input', {
      class: 'sc-input sce-search',
      type: 'search',
      placeholder: '搜尋員工',
      value: query,
      'aria-label': '搜尋員工',
      'data-testid': 'emp-search',
      on: {
        input: (ev) => {
          query = (ev.target as HTMLInputElement).value;
          paintList();
        }
      }
    });
    const exportBtn = h('button', { class: 'sc-btn', type: 'button', 'data-testid': 'emp-export', on: { click: () => void exportEmployees() } }, '匯出');
    const importBtn = h(
      'button',
      {
        class: 'sc-btn',
        type: 'button',
        'data-testid': 'emp-import',
        on: {
          click: () => {
            fileInput.value = '';
            fileInput.click();
          }
        }
      },
      '匯入'
    );
    const addBtn = h('button', { class: 'sc-btn sc-btn-primary', type: 'button', 'data-testid': 'emp-add', on: { click: () => startEnroll('new') } }, '＋ 新增員工');
    const faceAllBtn = h('button', {
      class: 'sc-btn sce-faceall',
      type: 'button',
      'data-testid': 'emp-face-all',
      on: {
        click: () => {
          if (allRevealed()) revealedIds.clear();
          else for (const e of employees) if (e.thumb) revealedIds.add(e.id);
          paintList();
        }
      }
    });
    const toolbar = h(
      'div',
      { class: 'sce-toolbar' },
      h('h3', {}, '員工'),
      h('span', { class: 'sce-count', 'data-testid': 'emp-count' }, countText),
      searchInput,
      h('span', { class: 'sce-grow' }),
      faceAllBtn,
      exportBtn,
      importBtn,
      addBtn
    );
    const listEl = h('div', { class: 'sce-list', 'data-testid': 'emp-list' });
    const note = h('p', { class: 'sce-note' });
    root.append(toolbar, listEl, note);

    function paintList(): void {
      const keepTop = container.scrollTop;
      const q = query.trim().toLowerCase();
      const active = employees.filter((e) => e.active).length;
      countText.nodeValue = loaded ? `${employees.length} / ${MAX_EMPLOYEES} 位 · ${employees.length >= MAX_EMPLOYEES ? '已達上限' : `啟用 ${active}`}` : '載入中…';
      searchInput.hidden = employees.length === 0;
      faceAllBtn.hidden = !employees.some((e) => e.thumb);
      const all = allRevealed();
      clear(faceAllBtn);
      faceAllBtn.append(uiIconEl(all ? 'eyeOff' : 'eye'), h('span', {}, all ? '隱藏人臉' : '顯示人臉'));
      faceAllBtn.setAttribute('aria-pressed', String(all));
      faceAllBtn.title = all ? '隱藏所有員工的人臉縮圖' : '顯示員工的人臉縮圖（預設隱藏以保護隱私）';
      exportBtn.disabled = employees.length === 0;
      clear(listEl);
      if (!loaded) return;
      if (employees.length === 0) {
        listEl.append(
          h(
            'div',
            { class: 'sce-empty', 'data-testid': 'emp-empty' },
            h('div', { class: 'big', 'aria-hidden': 'true' }, uiIconEl('person')),
            h('p', {}, '尚未建檔，點右上「新增員工」'),
            h('div', { class: 'sc-muted', style: 'margin-bottom:12px' }, '用前鏡頭引導員工轉頭、抬頭、低頭，系統自動完成本機人臉建檔。'),
            h('button', { class: 'sc-btn sc-btn-primary', type: 'button', on: { click: () => startEnroll('new') } }, '＋ 新增第一位員工')
          )
        );
        note.textContent = '';
        return;
      }
      const shownList = q ? employees.filter((e) => `${e.name} ${e.alias ?? ''}`.toLowerCase().includes(q)) : employees;
      if (shownList.length === 0) {
        listEl.append(h('div', { class: 'sce-empty', 'data-testid': 'emp-noresult' }, h('p', {}, `找不到符合「${query.trim()}」的員工`)));
      }
      for (const e of shownList) listEl.append(buildRow(e));
      note.textContent = employees.some((e) => !e.active) ? '已停用的員工不會被辨識，也不會出現在打卡畫面；紀錄仍會保留。' : '';
      container.scrollTop = keepTop;
    }

    repaint = paintList;
    paintList();
    container.scrollTop = 0;
  }

  /**
   * 人臉縮圖／剪影。隱藏時只畫中性人像剪影（DOM 內完全沒有 <img>、也沒有縮圖 dataURL）；
   * 有縮圖者整塊是一顆眼睛按鈕，點一下才換成真正縮圖，再點可再隱藏。
   * size：'row' 48px 圓形、'card' 64px 圓角方形（由 CSS 決定）。
   */
  function buildFaceThumb(e: Employee, shown: boolean, onToggle: (next: boolean) => void, size: 'row' | 'card' = 'row'): HTMLElement {
    const showReal = shown && !!e.thumb;
    const face = showReal
      ? h('img', { class: 'sce-thumb sce-thumb-img', src: e.thumb, alt: '', 'aria-hidden': 'true', 'data-testid': 'emp-thumb-img' })
      : h('div', { class: 'sce-thumb sce-thumb-ph', 'aria-hidden': 'true', 'data-testid': 'emp-thumb-ph' }, uiIconEl('person'));
    if (!e.thumb) return h('div', { class: `sce-avatar ${size}` }, face); // 沒有縮圖：只有剪影，沒東西可顯示
    return h(
      'button',
      {
        class: `sce-avatar ${size} has-eye${showReal ? ' on' : ''}`,
        type: 'button',
        'aria-pressed': String(showReal),
        'aria-label': showReal ? `隱藏 ${e.name} 的人臉` : `顯示 ${e.name} 的人臉`,
        title: showReal ? '隱藏人臉' : '顯示人臉',
        'data-testid': 'emp-face-toggle',
        on: { click: () => onToggle(!showReal) }
      },
      face,
      h('span', { class: 'sce-eye', 'aria-hidden': 'true' }, uiIconEl(showReal ? 'eyeOff' : 'eye'))
    );
  }

  function buildRow(e: Employee): HTMLElement {
    const mode = aliasMode();
    const shown = pickDisplayName(e, mode);
    const thumb = buildFaceThumb(e, faceShown(e.id), (next) => {
      if (next) revealedIds.add(e.id);
      else revealedIds.delete(e.id);
      repaint();
    });
    const sw = h('input', {
      type: 'checkbox',
      checked: e.active,
      'aria-label': `${e.name} 啟用`,
      'data-testid': 'emp-active',
      on: {
        change: (ev) => {
          const input = ev.target as HTMLInputElement;
          void toggleActive(e, input);
        }
      }
    });
    const aliasText = (e.alias ?? '').trim();
    return h(
      'div',
      { class: `sce-row${e.active ? '' : ' off'}`, 'data-testid': 'emp-row', 'data-id': e.id, 'data-name': e.name },
      thumb,
      h(
        'div',
        { class: 'sce-main' },
        h(
          'div',
          { class: 'sce-name' },
          h('span', { 'data-testid': 'emp-row-name' }, e.name),
          e.active ? null : h('span', { class: 'sc-badge' }, '已停用')
        ),
        h(
          'div',
          { class: 'sce-meta' },
          h('span', {}, '代稱 ', h('b', {}, aliasText || '—')),
          h('span', {}, '畫面顯示 ', h('b', { 'data-testid': 'emp-row-display' }, shown)),
          h('span', {}, h('b', {}, String(e.embeddings.length)), ' 張向量'),
          h('span', {}, `建檔 ${formatLocalDateTime(e.createdAt, false)}`)
        )
      ),
      h(
        'div',
        { class: 'sce-actions' },
        h('label', { class: 'sc-switch' }, sw, h('span', {}, '啟用')),
        h('button', { class: 'sc-btn', type: 'button', 'data-testid': 'emp-edit', on: { click: () => showEdit(e.id) } }, '編輯'),
        h(
          'button',
          {
            class: 'sc-btn sce-iconbtn',
            type: 'button',
            'aria-label': `刪除 ${e.name}`,
            title: '刪除',
            'data-testid': 'emp-delete',
            on: { click: () => void deleteEmployee(e) }
          },
          uiIconEl('trash')
        )
      )
    );
  }

  async function toggleActive(e: Employee, input: HTMLInputElement): Promise<void> {
    const want = input.checked;
    input.disabled = true;
    try {
      const fresh = (await ctx.db.getEmployee(e.id)) ?? e;
      await ctx.db.putEmployee({ ...fresh, active: want, updatedAt: Date.now() });
      await reloadGallerySafe();
      toast(want ? `已啟用「${pickDisplayName(e, 'name')}」` : `已停用「${pickDisplayName(e, 'name')}」（不再辨識）`, 'ok', 1800);
    } catch (err) {
      input.checked = !want;
      toast(`更新失敗：${errText(err)}`, 'error', 3600);
    } finally {
      input.disabled = false;
    }
  }

  /* ───────────────────── 畫面：編輯 ───────────────────── */
  function showEdit(id: string): void {
    const emp0 = employees.find((e) => e.id === id);
    if (!emp0) {
      toast('找不到這位員工', 'warn');
      showList();
      return;
    }
    view = { kind: 'edit', id };
    clear(root);
    root.append(fileInput);
    container.scrollTop = 0;

    let cur = emp0;
    let saving = false;
    const nameInput = h('input', { class: 'sc-input', type: 'text', value: cur.name, autocomplete: 'off', 'data-testid': 'edit-name', maxLength: 60 });
    const aliasInput = h('input', { class: 'sc-input', type: 'text', value: cur.alias ?? '', autocomplete: 'off', 'data-testid': 'edit-alias', maxLength: 60 });
    const activeInput = h('input', { type: 'checkbox', checked: cur.active, 'data-testid': 'edit-active' });
    const nameHelp = h('small', { class: 'sce-help' });
    const aliasHelp = h('small', { class: 'sce-help' });
    const dispText = document.createTextNode('');
    const dispHelp = h('small', { class: 'sce-help', 'data-testid': 'edit-display' }, dispText);
    const saveBtn = h('button', { class: 'sc-btn sc-btn-primary', type: 'button', 'data-testid': 'edit-save', on: { click: () => void save() } }, '儲存');
    const backBtn = h('button', { class: 'sc-btn', type: 'button', 'data-testid': 'edit-back', on: { click: () => void goBack() } }, '‹ 返回');

    let faceRevealed = false; // 編輯頁每次進入都先隱藏
    const faceThumb = h('div', { class: 'sce-face-thumb' });
    const faceInfo = h('div', { class: 'sce-face-info' });
    const appendBtn = h('button', { class: 'sc-btn', type: 'button', 'data-testid': 'edit-append', on: { click: () => startEnroll('append', cur) } }, '追加照片');
    const replaceBtn = h('button', { class: 'sc-btn', type: 'button', 'data-testid': 'edit-replace', on: { click: () => startEnroll('replace', cur) } }, '重新建檔（覆蓋）');
    const faceHint = h('p', { class: 'sce-help', style: 'margin-top:8px' });

    function paintFace(): void {
      clear(faceThumb);
      faceThumb.append(
        buildFaceThumb(cur, faceRevealed, (next) => {
          faceRevealed = next;
          paintFace();
        }, 'card')
      );
      const dim = cur.embeddings[0]?.length;
      clear(faceInfo);
      faceInfo.append(
        h('div', {}, '人臉向量 ', h('b', { 'data-testid': 'edit-vec-count' }, String(cur.embeddings.length)), ` / ${MAX_EMBEDDINGS} 張`),
        h('div', { class: 'sc-muted' }, `${dim ? `${dim} 維 · ` : ''}${cur.embeddingModel || '未知模型'}`),
        h('div', { class: 'sc-muted' }, `更新 ${formatLocalDateTime(cur.updatedAt, false)}`)
      );
      const full = cur.embeddings.length >= MAX_EMBEDDINGS;
      appendBtn.disabled = full;
      faceHint.textContent = full
        ? `已達 ${MAX_EMBEDDINGS} 張上限，想換照片請用「重新建檔」。`
        : cur.embeddings.length === 0
          ? '這位員工還沒有人臉資料，請按「重新建檔」拍攝。'
          : `追加：再多拍幾張（最多再 ${MAX_EMBEDDINGS - cur.embeddings.length} 張）；重新建檔：用新拍的 ${ENROLL_SHOTS} 張取代原有全部。`;
    }

    function current() {
      return checkEmployeeFields({ name: nameInput.value, alias: aliasInput.value });
    }
    function isDirty(): boolean {
      const c = current();
      return c.name !== cur.name || c.alias !== (cur.alias ?? '') || activeInput.checked !== cur.active;
    }
    function refresh(): void {
      const c = current();
      nameHelp.textContent = c.errors.name ?? '';
      nameHelp.className = `sce-help${c.errors.name ? ' err' : ''}`;
      aliasHelp.textContent = c.errors.alias ?? '';
      aliasHelp.className = `sce-help${c.errors.alias ? ' err' : ''}`;
      if (!c.errors.name) {
        const dups = findDuplicates(employees, c.name, c.alias, cur.id);
        const w: string[] = [];
        if (dups.sameName) w.push(`已有同名員工「${dups.sameName}」`);
        if (dups.sameAlias) w.push(`已有人使用代稱「${dups.sameAlias}」`);
        if (w.length) {
          nameHelp.textContent = w.join('；');
          nameHelp.className = 'sce-help warn';
        }
      }
      const shown = c.name ? pickDisplayName({ name: c.name, alias: c.alias }, aliasMode()) : '';
      const info = shrinkInfo(shown);
      dispText.nodeValue = shown
        ? `畫面上會顯示：${shown}${info.shrinks ? `（字數較多，會自動縮小到約 ${Math.round(info.scale * 100)}%）` : ''}${c.alias && aliasMode() === 'name' ? '（目前設為一律顯示原名）' : ''}`
        : '';
      saveBtn.disabled = saving || !c.ok || !isDirty();
    }
    for (const i of [nameInput, aliasInput, activeInput]) i.addEventListener(i === activeInput ? 'change' : 'input', refresh);

    async function save(): Promise<void> {
      const c = current();
      if (!c.ok || saving) return;
      saving = true;
      saveBtn.disabled = true;
      saveBtn.textContent = '儲存中…';
      try {
        const fresh = (await ctx.db.getEmployee(cur.id)) ?? cur;
        const next: Employee = { ...fresh, name: c.name, active: activeInput.checked, updatedAt: Date.now() };
        if (c.alias) next.alias = c.alias;
        else delete next.alias;
        await ctx.db.putEmployee(next);
        await reloadGallerySafe();
        cur = next;
        toast(`已儲存「${pickDisplayName(next, 'name')}」`, 'ok', 1800);
        ctx.log.info('employees', 'updated', { id: next.id });
        await reload();
        showList();
      } catch (e) {
        toast(`儲存失敗：${errText(e)}`, 'error', 3600);
      } finally {
        saving = false;
        saveBtn.textContent = '儲存';
        refresh();
      }
    }

    async function goBack(): Promise<void> {
      if (saving) return;
      if (isDirty()) {
        const ok = await confirmModal({ title: '放棄未儲存的變更？', body: '你修改的內容還沒有儲存。', confirmText: '放棄變更', cancelText: '繼續編輯', danger: true });
        if (!ok || !alive) return;
      }
      showList();
    }

    async function onDelete(): Promise<void> {
      if (await deleteEmployee(cur)) {
        await reload();
        if (alive) showList();
      }
    }

    root.append(
      h('div', { class: 'sce-edit-head' }, backBtn, h('h3', { 'data-testid': 'edit-title' }, `編輯：${pickDisplayName(cur, 'name')}`), saveBtn),
      h(
        'div',
        { class: 'sce-edit-grid' },
        h(
          'section',
          { class: 'sc-card' },
          h('h3', { class: 'sc-card-title' }, '基本資料'),
          h('label', { class: 'sc-field' }, h('span', {}, `原名（必填，1–${NAME_MAX} 字）`), nameInput, nameHelp),
          h('label', { class: 'sc-field' }, h('span', {}, `代稱（選填，最多 ${ALIAS_MAX} 字）`), aliasInput, aliasHelp, dispHelp),
          h('label', { class: 'sc-switch' }, activeInput, h('span', {}, '啟用（停用後不再辨識）'))
        ),
        h(
          'div',
          {},
          h('section', { class: 'sc-card' }, h('h3', { class: 'sc-card-title' }, '人臉資料'), h('div', { class: 'sce-face' }, faceThumb, faceInfo), h('div', { class: 'sce-btnrow' }, appendBtn, replaceBtn), faceHint),
          h(
            'section',
            { class: 'sc-card sce-danger-zone' },
            h('h3', { class: 'sc-card-title' }, '刪除'),
            h('p', { class: 'sce-help', style: 'margin:0 0 8px' }, '刪除後不再辨識，歷史打卡紀錄保留。'),
            h('button', { class: 'sc-btn sc-btn-danger', type: 'button', 'data-testid': 'edit-delete', on: { click: () => void onDelete() } }, '刪除這位員工')
          )
        )
      )
    );

    repaint = () => {
      // 資料變動：只更新人臉區塊（不動輸入框，避免洗掉正在輸入的內容）
      const latest = employees.find((e) => e.id === id);
      if (!latest) {
        toast('這位員工已被刪除', 'warn');
        showList();
        return;
      }
      if (latest.updatedAt !== cur.updatedAt && !isDirty()) {
        cur = latest;
        nameInput.value = cur.name;
        aliasInput.value = cur.alias ?? '';
        activeInput.checked = cur.active;
      } else {
        cur = { ...cur, embeddings: latest.embeddings, embeddingModel: latest.embeddingModel, thumb: latest.thumb, updatedAt: isDirty() ? cur.updatedAt : latest.updatedAt };
      }
      paintFace();
      refresh();
    };
    paintFace();
    refresh();
  }

  /* ───────────────────── 啟動 / 卸載 ───────────────────── */
  showList();
  void reload();

  return () => {
    alive = false;
    clearTimeout(reloadTimer);
    unsubDb();
    unsubSettings();
    enroll?.dispose();
    enroll = null;
    root.remove();
  };
}
