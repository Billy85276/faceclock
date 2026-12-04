/**
 * 員工建檔畫面（全螢幕子畫面）。
 *
 *  步驟 2 改為「全自動分階段建檔」：按一次「開始錄入」後免碰螢幕，跟著提示晃頭，
 *  每階段（正臉→微轉頭×2→微抬/低頭→正臉確認，共 6 階段）達標自動擷取，完成後自動存檔。見 ui/enroll/auto-capture.ts。
 *
 *  mode = 'new'     ：步驟 1 填資料 → 步驟 2 自動建檔 → 自動存檔
 *  mode = 'replace' ：只有步驟 2，6 階段到齊後「整組覆蓋」既有向量
 *  mode = 'append'  ：只有步驟 2，追加到最多 8 張向量（階段數 = min(6, 8 - 既有)），完成後自動存檔
 *
 * 相機預覽元素由 recognition 服務擁有：這裡只把它「借用」進預覽區，離開時盡量放回原位並還原樣式，
 * 絕不 stop / 清空它。臉框與引導文字都是「局部更新」：只動單一節點的 transform / nodeValue。
 */
import type { AppContext, Employee } from '../../../contracts';
import { createAutoCapture, type AutoCapture } from '../../enroll/auto-capture';
import type { FlowShot } from '../../../recognition/enroll-flow';
import { h, clear, toast, confirmModal } from '../ui-kit';
import { pickDisplayName } from '../../../core/display-name';
import { uuidv4 } from '../../../core/uuid';
import { cosine, l2normalize } from '../../../recognition/matcher';
import {
  ALIAS_MAX,
  EMBEDDING_MODEL,
  MAX_EMBEDDINGS,
  MAX_EMPLOYEES,
  NAME_MAX,
  checkEmployeeFields,
  findDuplicates,
  shrinkInfo
} from './employee-logic';

export type EnrollMode = 'new' | 'append' | 'replace';

export interface EnrollOptions {
  ctx: AppContext;
  mode: EnrollMode;
  /** append / replace 必填：要處理的員工 */
  existing?: Employee;
  /** 目前所有員工（用來提示重名；可省略） */
  existingEmployees?: Employee[];
  /** 完成（回傳存好的員工）或取消（null）。呼叫時畫面已關閉。 */
  onFinish(result: Employee | null): void;
}

interface Shot {
  embedding: number[];
  thumb?: string;
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function openEnrollment(opts: EnrollOptions): { dispose(): void } {
  const { ctx, mode, existing } = opts;
  const existingEmployees = opts.existingEmployees ?? [];
  let disposed = false;
  let step: 1 | 2 = mode === 'new' ? 1 : 2;

  /* ───── 狀態 ───── */
  const form = { name: '', alias: '' };
  /** 本次要收幾筆向量：新建 / 重建 6 筆；追加 = min(6, 8 - 既有)，仍不超過 8 張上限 */
  const capacity = mode === 'append' ? Math.max(0, Math.min(6, MAX_EMBEDDINGS - (existing?.embeddings.length ?? 0))) : 6;
  let saving = false;
  let auto: AutoCapture | null = null;
  let flowRunning = false;
  let collected: FlowShot[] = [];

  /* ───── 預覽借用 ───── */
  type Borrowed = {
    el: HTMLVideoElement | HTMLCanvasElement;
    parent: ParentNode | null;
    next: ChildNode | null;
    prev: Record<string, string>;
    wasPlaying: boolean;
    onPause?: () => void;
  };
  const BORROW_PROPS = ['position', 'left', 'top', 'width', 'height', 'object-fit', 'display', 'max-width', 'max-height', 'margin', 'z-index'] as const;
  let borrowed: Borrowed | null = null;
  let flipped = false;

  function aspectOf(el: HTMLVideoElement | HTMLCanvasElement | null): number {
    let w = 0;
    let hh = 0;
    if (el instanceof HTMLVideoElement) {
      w = el.videoWidth;
      hh = el.videoHeight;
    } else if (el) {
      w = el.width;
      hh = el.height;
    }
    if (w > 0 && hh > 0) return w / hh;
    const cam = ctx.settings.get().recognition.camera;
    return cam.width > 0 && cam.height > 0 ? cam.width / cam.height : 4 / 3;
  }

  function attachPreview(): boolean {
    const el = ctx.recognition.getPreviewElement();
    if (!el) {
      if (borrowed) detachPreview();
      setNoCam(true);
      return false;
    }
    if (borrowed?.el === el) {
      setNoCam(false);
      return true;
    }
    if (borrowed) detachPreview();
    const prev: Record<string, string> = {};
    for (const p of BORROW_PROPS) prev[p] = el.style.getPropertyValue(p);
    borrowed = {
      el,
      parent: el.parentNode,
      next: el.nextSibling,
      prev,
      wasPlaying: el instanceof HTMLVideoElement ? !el.paused : false
    };
    const s = el.style;
    s.position = 'absolute';
    s.left = '0';
    s.top = '0';
    s.width = '100%';
    s.height = '100%';
    s.objectFit = 'cover';
    s.display = 'block';
    s.maxWidth = 'none';
    s.maxHeight = 'none';
    s.margin = '0';
    stage.insertBefore(el, faceBox);
    // <video> 搬動（移出再插入文件）會被瀏覽器暫停 → 畫面全黑、找不到臉；搬進來後一定要重新播放，並在被暫停時立刻接回
    if (el instanceof HTMLVideoElement) {
      const resume = (): void => {
        if (borrowed?.el === el && el.paused) void el.play().catch(() => undefined);
      };
      void el.play().catch(() => undefined);
      el.addEventListener('pause', resume);
      borrowed.onPause = resume;
    }
    setNoCam(false);
    try {
      const m = getComputedStyle(el).transform;
      const mm = /^matrix\(([^)]+)\)$/.exec(m);
      flipped = !!mm && parseFloat(mm[1].split(',')[0]) < 0;
    } catch {
      flipped = false;
    }
    fit();
    return true;
  }

  function detachPreview(): void {
    const b = borrowed;
    if (!b) return;
    borrowed = null;
    const { el } = b;
    if (b.onPause) el.removeEventListener('pause', b.onPause);
    for (const p of BORROW_PROPS) {
      if (b.prev[p]) el.style.setProperty(p, b.prev[p]);
      else el.style.removeProperty(p);
    }
    try {
      const parent = b.parent;
      if (parent && (parent as Node).isConnected !== false) {
        const next = b.next && b.next.parentNode === parent ? b.next : null;
        parent.insertBefore(el, next);
      } else {
        el.remove();
      }
      // 從文件移除的 <video> 會被瀏覽器暫停；若原本在播放就讓它繼續（辨識服務還在擷取畫面）
      if (b.wasPlaying && el instanceof HTMLVideoElement && el.paused) void el.play().catch(() => undefined);
    } catch {
      /* 忽略：預覽元素屬於 recognition，盡力而為 */
    }
  }

  /* ───── DOM：步驟 1（資料） ───── */
  const nameInput = h('input', { class: 'sc-input', type: 'text', autocomplete: 'off', placeholder: '例如：王阿明', 'data-testid': 'enroll-name', maxLength: 60 });
  const aliasInput = h('input', { class: 'sc-input', type: 'text', autocomplete: 'off', placeholder: '例如：阿明', 'data-testid': 'enroll-alias', maxLength: 60 });
  const nameHelp = h('small', { class: 'sce-help', 'data-testid': 'enroll-name-help' });
  const aliasHelp = h('small', { class: 'sce-help' });
  const dispText = document.createTextNode('');
  const dispCard = h('div', { class: 'sce-namecard', 'data-testid': 'enroll-display' }, h('span', { class: 'sce-namecard-text' }, dispText));
  const dispLabel = h('div', { class: 'sce-namecard-label' }, '畫面上會顯示：');
  const shrinkHelp = h('p', { class: 'sce-help', 'data-testid': 'enroll-shrink' });
  const modeHelp = h('p', { class: 'sce-help' });

  const step1 = h(
    'div',
    { class: 'sce-step1' },
    h(
      'div',
      { class: 'sce-form' },
      h('label', { class: 'sc-field' }, h('span', {}, `原名（必填，1–${NAME_MAX} 字）`), nameInput, nameHelp),
      h('label', { class: 'sc-field' }, h('span', {}, `代稱（選填，最多 ${ALIAS_MAX} 字）`), aliasInput, aliasHelp)
    ),
    h('div', { class: 'sce-form sce-form-preview' }, dispLabel, dispCard, shrinkHelp, modeHelp)
  );

  /* ───── DOM：步驟 2（自動建檔） ───── */
  const faceBox = h('div', { class: 'sce-facebox', hidden: true });
  const flash = h('div', { class: 'sce-flash' });
  const camMsg = document.createTextNode('相機尚未啟動');
  const retryBtn = h('button', { class: 'sc-btn sc-btn-primary', type: 'button', 'data-testid': 'enroll-retry', on: { click: () => void retryCamera() } }, '重試');
  const noCam = h('div', { class: 'sce-nocam', hidden: true, 'data-testid': 'enroll-nocam' }, h('div', { class: 'sce-nocam-msg' }, camMsg), retryBtn);
  const stage = h('div', { class: 'sce-stage', 'data-testid': 'enroll-stage' }, faceBox, flash, noCam);
  const stageCol = h('div', { class: 'sce-stagecol' }, stage);
  const side = h('div', { class: 'sce-side' });
  const step2 = h('div', { class: 'sce-cap' }, stageCol, side);

  /* ───── DOM：外殼 ───── */
  const titleText = document.createTextNode('');
  const stepText = document.createTextNode('');
  const cancelBtn = h('button', { class: 'sc-btn sc-btn-ghost', type: 'button', 'data-testid': 'enroll-cancel', on: { click: () => void requestCancel() } }, '✕ 取消');
  const backBtn = h('button', { class: 'sc-btn sc-btn-ghost', type: 'button', 'data-testid': 'enroll-back', hidden: true, on: { click: () => goStep(1) } }, '‹ 上一步');
  const nextBtn = h('button', { class: 'sc-btn sc-btn-primary', type: 'button', 'data-testid': 'enroll-next', on: { click: () => void onPrimary() } });
  const head = h(
    'header',
    { class: 'sc-admin-head sce-head' },
    cancelBtn,
    backBtn,
    h('h2', {}, titleText, h('span', { class: 'sce-step sc-muted' }, stepText)),
    nextBtn
  );
  const body = h('div', { class: 'sce-body' }, step1, step2);
  const root = h('div', { class: 'sc-admin sce-screen', role: 'dialog', 'aria-modal': 'true', 'aria-label': '員工建檔', 'data-testid': 'enroll-screen' }, head, body);

  /* ───── 視覺：預覽區尺寸（依相機比例等比放入欄位） ───── */
  let stageW = 0;
  let stageH = 0;
  let lastAspect = 0;
  function fit(): void {
    const colW = stageCol.clientWidth;
    const colH = stageCol.clientHeight;
    if (colW <= 0 || colH <= 0) return;
    const ar = aspectOf(borrowed?.el ?? null);
    lastAspect = ar;
    let w = colW;
    let hh = w / ar;
    if (hh > colH) {
      hh = colH;
      w = hh * ar;
    }
    w = Math.floor(w);
    hh = Math.floor(hh);
    if (w !== stageW || hh !== stageH) {
      stageW = w;
      stageH = hh;
      stage.style.width = `${w}px`;
      stage.style.height = `${hh}px`;
      auto?.resize(w, hh);
    }
  }
  const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => fit()) : null;

  function setNoCam(on: boolean): void {
    if (noCam.hidden !== !on) noCam.hidden = !on;
    if (on) {
      const rs = ctx.recognition.runState;
      const msg = rs === 'error' ? `相機發生錯誤${ctx.recognition.errorMessage ? `：${ctx.recognition.errorMessage}` : ''}` : rs === 'loading' ? '相機啟動中…' : '相機尚未啟動';
      if (camMsg.nodeValue !== msg) camMsg.nodeValue = msg;
      faceBox.hidden = true;
    }
  }

  let retrying = false;
  async function retryCamera(): Promise<void> {
    if (retrying) return;
    retrying = true;
    retryBtn.disabled = true;
    retryBtn.textContent = '啟動中…';
    try {
      await ctx.recognition.start();
      if (!attachPreview()) toast('相機已啟動，但還沒有畫面，請稍候再試', 'warn');
    } catch (e) {
      toast(`相機啟動失敗：${errText(e)}`, 'error', 3600);
    } finally {
      retrying = false;
      retryBtn.disabled = false;
      retryBtn.textContent = '重試';
    }
  }

  /* ───── 步驟 1：驗證與預覽 ───── */
  function refreshForm(): void {
    form.name = nameInput.value;
    form.alias = aliasInput.value;
    const chk = checkEmployeeFields(form);
    nameHelp.textContent = chk.errors.name && form.name ? chk.errors.name : '';
    nameHelp.classList.toggle('err', !!(chk.errors.name && form.name));
    aliasHelp.textContent = chk.errors.alias ?? '';
    aliasHelp.classList.toggle('err', !!chk.errors.alias);
    const dups = findDuplicates(existingEmployees, chk.name, chk.alias, existing?.id);
    const warns: string[] = [];
    if (dups.sameName) warns.push(`已有同名員工「${dups.sameName}」（仍可建檔）`);
    if (dups.sameAlias) warns.push(`已有人使用代稱「${dups.sameAlias}」，畫面上可能分不出是誰`);
    if (warns.length && !chk.errors.name) {
      nameHelp.textContent = warns.join('；');
      nameHelp.classList.add('warn');
    } else nameHelp.classList.remove('warn');

    const aliasMode = ctx.settings.get().behavior.aliasMode;
    const shown = chk.name ? pickDisplayName({ name: chk.name, alias: chk.alias }, aliasMode) : '';
    dispText.nodeValue = shown || '（請先輸入原名）';
    dispCard.classList.toggle('empty', !shown);
    const info = shrinkInfo(shown);
    (dispCard.firstElementChild as HTMLElement).style.fontSize = shown ? `${Math.max(14, Math.round(44 * info.scale))}px` : '16px';
    shrinkHelp.textContent = !shown
      ? '代稱例如「王阿明」→「阿明」；畫面上的名字依「優先顯示代稱」設定決定。'
      : info.shrinks
        ? `字數較多（約 ${info.width.toFixed(1)} 個中文字寬），畫面上會自動縮小字體（約 ${Math.round(info.scale * 100)}%）以免超出邊界。`
        : '3 個中文字以內，使用標準字級。4 字以上或英文長名會自動縮小。';
    modeHelp.textContent = chk.alias && aliasMode === 'name' ? '目前設定為「一律顯示原名」，代稱暫時不會顯示在畫面上。' : '';
    nextBtn.disabled = step === 1 ? !chk.ok : false;
  }
  for (const i of [nameInput, aliasInput]) i.addEventListener('input', refreshForm);
  const onEnterKey = (e: Event) => {
    const ke = e as KeyboardEvent;
    if (ke.key === 'Enter' && !nextBtn.disabled) {
      ke.preventDefault();
      void onPrimary();
    }
  };
  for (const i of [nameInput, aliasInput]) i.addEventListener('keydown', onEnterKey);

  /* ───── 步驟切換 ───── */
  let tickTimer: ReturnType<typeof setInterval> | undefined;
  let boxTimer: ReturnType<typeof setInterval> | undefined;
  let unsubRun: (() => void) | undefined;

  function goStep(n: 1 | 2): void {
    step = n;
    step1.hidden = n !== 1;
    step2.hidden = n !== 2;
    backBtn.hidden = !(n === 2 && mode === 'new');
    updateHeader();
    if (n === 1) {
      stopCapture();
      refreshForm();
      queueMicrotask(() => nameInput.focus());
    } else {
      startCapture();
    }
  }

  function startCapture(): void {
    fit();
    attachPreview();
    fit();
    unsubRun?.();
    unsubRun = ctx.recognition.onRunState(() => {
      attachPreview();
    });
    clearInterval(tickTimer);
    clearInterval(boxTimer);
    tickTimer = setInterval(tick, 250);
    boxTimer = setInterval(updateBox, 100);
    if (!auto && capacity > 0) {
      auto = createAutoCapture({
        ctx,
        capacity,
        reference: mode === 'append' ? (existing?.embeddings ?? []) : [],
        stage,
        onRunningChange: (r) => {
          flowRunning = r;
          updateButtons();
        },
        onDone: (shots) => {
          collected = shots;
          void save();
        }
      });
      side.append(auto.panelEl);
      auto.resize(stageW, stageH);
    } else if (capacity <= 0) {
      side.textContent = '';
      side.append(h('p', { class: 'sce-instr', 'data-testid': 'enroll-instr' }, '已達 8 張上限，請改用「重新建檔」覆蓋'));
    }
    tick();
  }

  function stopCapture(): void {
    clearInterval(tickTimer);
    clearInterval(boxTimer);
    tickTimer = boxTimer = undefined;
    unsubRun?.();
    unsubRun = undefined;
    auto?.dispose();
    auto = null;
    side.textContent = '';
    flowRunning = false;
    detachPreview();
  }

  function updateHeader(): void {
    const target = mode === 'new' ? '新增員工' : mode === 'replace' ? '重新建檔' : '追加照片';
    const who = existing ? `：${pickDisplayName(existing, 'name')}` : '';
    titleText.nodeValue = `${target}${who}`;
    stepText.nodeValue = mode === 'new' ? `　步驟 ${step}/2` : '';
    if (step === 1) nextBtn.textContent = '下一步：錄入臉部 ›';
    nextBtn.hidden = step !== 1;
  }

  async function onPrimary(): Promise<void> {
    if (step === 1) {
      const chk = checkEmployeeFields(form);
      if (!chk.ok) {
        toast(Object.values(chk.errors)[0] ?? '請檢查輸入', 'warn');
        return;
      }
      goStep(2);
    }
  }

  /* ───── 步驟 2：每 250ms 維護預覽借用與尺寸（引導文字、進度由 auto-capture 負責） ───── */
  function tick(): void {
    if (disposed || step !== 2) return;
    if (!borrowed) attachPreview();
    else if (Math.abs(aspectOf(borrowed.el) - lastAspect) > 0.01) fit();
  }

  /** 臉框：僅更新 transform / 尺寸，約 10Hz */
  let boxKey = '';
  function updateBox(): void {
    if (disposed || step !== 2 || !borrowed || stageW <= 0) {
      if (!faceBox.hidden) faceBox.hidden = true;
      return;
    }
    const b = ctx.recognition.getLastFaceBox();
    if (!b || b.w <= 0 || b.h <= 0) {
      if (!faceBox.hidden) faceBox.hidden = true;
      return;
    }
    const x = flipped ? 1 - b.x - b.w : b.x;
    const key = `${x.toFixed(3)}|${b.y.toFixed(3)}|${b.w.toFixed(3)}|${b.h.toFixed(3)}|${stageW}|${stageH}`;
    if (key === boxKey && !faceBox.hidden) return;
    boxKey = key;
    faceBox.style.width = `${b.w * stageW}px`;
    faceBox.style.height = `${b.h * stageH}px`;
    faceBox.style.transform = `translate(${x * stageW}px, ${b.y * stageH}px)`;
    if (faceBox.hidden) faceBox.hidden = false;
  }

  function updateButtons(): void {
    cancelBtn.disabled = saving;
    backBtn.disabled = saving || flowRunning;
  }

  /* ───── 存檔 ───── */
  async function save(): Promise<void> {
    if (saving || disposed) return;
    const vectors = collected.map((s) => s.embedding);
    if (vectors.length === 0) return;
    saving = true;
    updateButtons();
    updateHeader();
    try {
      const now = Date.now();
      const firstThumb = collected.find((s) => s.thumb)?.thumb;
      // 重複人臉檢查：這張臉若已登錄在「別的員工」底下就擋下（同一個人不能用不同員工身分重複建檔）
      {
        const dupThr = ctx.settings.get().recognition.matchThreshold;
        const others = (await ctx.db.listEmployees({ includeInactive: true })).filter((e) => e.id !== existing?.id);
        let best = { sim: 0, name: '' };
        for (const o of others) {
          for (const ref of o.embeddings) {
            const rv = l2normalize(ref);
            for (const v of vectors) {
              const sim = cosine(l2normalize(v), rv);
              if (sim > best.sim) best = { sim, name: pickDisplayName(o, 'name') };
            }
          }
        }
        if (best.sim >= dupThr) {
          ctx.log.warn('enroll', '重複人臉，已拒絕存檔', { similarity: best.sim, with: best.name });
          throw new Error(`這張臉已經登錄為「${best.name}」（相似度 ${best.sim.toFixed(2)} ≥ ${dupThr.toFixed(2)}），不能重複新增。若要更新該員工的臉，請到「${best.name}」使用「追加照片」或「重新建檔」`);
        }
      }
      let emp: Employee;
      if (mode === 'new') {
        const chk = checkEmployeeFields(form);
        if (!chk.ok) throw new Error(Object.values(chk.errors)[0] ?? '資料不完整');
        const count = (await ctx.db.listEmployees({ includeInactive: true })).length;
        if (count >= MAX_EMPLOYEES) throw new Error(`員工已達上限 ${MAX_EMPLOYEES} 人`);
        emp = {
          id: uuidv4(),
          name: chk.name,
          active: true,
          embeddings: vectors,
          embeddingModel: EMBEDDING_MODEL,
          createdAt: now,
          updatedAt: now
        };
        if (chk.alias) emp.alias = chk.alias;
        if (firstThumb) emp.thumb = firstThumb;
      } else {
        const fresh = existing ? ((await ctx.db.getEmployee(existing.id)) ?? undefined) : undefined;
        if (!fresh) throw new Error('找不到這位員工（可能已被刪除）');
        emp =
          mode === 'replace'
            ? { ...fresh, embeddings: vectors, embeddingModel: EMBEDDING_MODEL, updatedAt: now }
            : { ...fresh, embeddings: [...fresh.embeddings, ...vectors].slice(0, MAX_EMBEDDINGS), updatedAt: now };
        const th = mode === 'replace' ? (firstThumb ?? fresh.thumb) : (fresh.thumb ?? firstThumb);
        if (th) emp.thumb = th;
      }
      await ctx.db.putEmployee(emp);
      try {
        await ctx.recognition.reloadGallery();
      } catch (e) {
        ctx.log.warn('enroll', 'reloadGallery 失敗', errText(e));
        toast('已儲存，但重新載入比對庫失敗，稍後會自動套用', 'warn', 3200);
      }
      const who = pickDisplayName(emp, 'name');
      toast(mode === 'new' ? `已建檔：${who}（${vectors.length} 張）` : mode === 'replace' ? `已重新建檔：${who}（${vectors.length} 張）` : `已追加 ${vectors.length} 張：${who}（共 ${emp.embeddings.length} 張）`, 'ok', 2600);
      ctx.log.info('enroll', `${mode} ok`, { id: emp.id, vectors: emp.embeddings.length });
      done(emp);
    } catch (e) {
      saving = false;
      toast(`儲存失敗：${errText(e)}`, 'error', 9000);
      ctx.log.error('enroll', 'save failed', errText(e));
      updateButtons();
      updateHeader();
    }
  }

  /* ───── 關閉 ───── */
  function done(result: Employee | null): void {
    if (disposed) return;
    dispose();
    opts.onFinish(result);
  }

  async function requestCancel(): Promise<void> {
    if (saving || disposed) return;
    const dirty = flowRunning || (mode === 'new' && !!(form.name.trim() || form.alias.trim()));
    if (dirty) {
      const ok = await confirmModal({
        title: '放棄建檔？',
        body: mode === 'new' ? '已輸入的資料與拍攝的照片都會丟棄。' : '剛拍的照片會丟棄，原本的人臉資料不變。',
        confirmText: '放棄',
        cancelText: '繼續',
        danger: true
      });
      if (!ok || disposed) return;
    }
    done(null);
  }

  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape' && !document.querySelector('.sc-modal-overlay')) void requestCancel();
  };

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    stopCapture();
    ro?.disconnect();
    document.removeEventListener('keydown', onKey, true);
    root.remove();
  }

  /* ───── 啟動 ───── */
  document.body.append(root);
  document.addEventListener('keydown', onKey, true);
  ro?.observe(stageCol);
  step1.hidden = step !== 1;
  step2.hidden = step !== 2;
  updateHeader();
  if (step === 1) {
    refreshForm();
    queueMicrotask(() => nameInput.focus());
  } else {
    // 版面就緒後再借用預覽（需要量到欄位尺寸）
    requestAnimationFrame(() => {
      if (!disposed) startCapture();
    });
  }

  return { dispose };
}
