/**
 * 後台「測試工具」分頁：不用真人站在鏡頭前就能驗證畫面與打卡流程。
 * 規則：會影響 kiosk 畫面的測試，都先呼叫 kiosk API 再 admin.peek() 暫時隱藏後台，時間到自動還原。
 */
import type { AdminTab, AppContext, ConfirmVariant, ConfirmViewModel, Employee, ModuleState, PowerMode, PunchOutcome, PunchType } from '../../../contracts';
import { pickDisplayName } from '../../../core/display-name';
import { uuidv4 } from '../../../core/uuid';
import { card, fmtDateTime, h, toast } from '../ui-kit';
import { Bag, adv, banner, createKit, liveText, savedIndicator, simpleModeNote, tabHead, textRef, typedConfirm } from './panels/controls';

const NAME_SAMPLES = ['王阿明', '王小明明', 'Alexander', 'Samantha 示範', 'Maximilian Alexander'];
const DEMOS = [
  { name: '王阿明（示範）', alias: '阿明' },
  { name: 'Alexander Wu（示範）', alias: 'Alexander' },
  { name: 'Samantha（示範）', alias: 'Samantha' }
];
const TYPE_LABEL: Record<PunchType, string> = { in: '上班', out: '下班' };
const STATE_LABEL: Record<ModuleState, string> = { standby: '待命', sensing: '感應中', success: '成功', error: '異常', uninstalled: '未安裝' };
const pad = (n: number) => String(n).padStart(2, '0');
const hms = (ts: number) => {
  const d = new Date(ts);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
};
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** 不綁設定的小型分段按鈕 */
function localSeg<T extends string>(opts: { label?: string; options: Array<{ value: T; label: string }>; value: T; testid?: string; onChange?: (v: T) => void }) {
  let cur = opts.value;
  const btns = opts.options.map((o) =>
    h(
      'button',
      {
        type: 'button',
        role: 'radio',
        class: 'sc-pn-segbtn',
        'aria-checked': String(o.value === cur),
        'data-value': o.value,
        on: {
          click: () => {
            set(o.value);
            opts.onChange?.(o.value);
          }
        }
      },
      o.label
    )
  );
  function set(v: T) {
    cur = v;
    btns.forEach((b) => b.setAttribute('aria-checked', String(b.dataset.value === v)));
  }
  const el = h('div', { class: 'sc-pn-field', 'data-testid': opts.testid }, opts.label ? h('span', { class: 'name' }, opts.label) : null, h('div', { class: 'sc-pn-seg', role: 'radiogroup', 'aria-label': opts.label ?? '' }, ...btns));
  return { el, get: () => cur, set };
}

export const toolsTab: AdminTab = {
  id: 'tools',
  title: '測試工具',
  icon: '🧪',
  mount(container: HTMLElement, ctx: AppContext) {
    const bag = new Bag();
    const saved = savedIndicator();
    bag.add(saved.dispose);
    const kit = createKit(ctx.settings, saved.ping);
    bag.add(kit.dispose);
    let disposed = false;
    const cleanups: Array<() => void> = [];
    bag.add(() => {
      disposed = true;
      for (const c of cleanups.splice(0)) c();
    });

    const s = () => ctx.settings.get();
    const peekMs = () => s().progressBar.duration * 1000 + 800;
    const displayName = (e: Employee) => pickDisplayName(e, s().behavior.aliasMode);

    /* ───────────── 員工清單（多個下拉共用） ───────────── */
    let employees: Employee[] = [];
    const empSelects: Array<{ sel: HTMLSelectElement; withSamples: boolean }> = [];
    function fillSelect(sel: HTMLSelectElement, withSamples: boolean) {
      const prev = sel.value;
      while (sel.firstChild) sel.removeChild(sel.firstChild);
      if (withSamples) {
        const g1 = h('optgroup', { label: '名字樣本' });
        NAME_SAMPLES.forEach((n, i) => g1.append(h('option', { value: `sample:${i}` }, n)));
        sel.append(g1);
        if (employees.length) {
          const g2 = h('optgroup', { label: '員工（依「名字顯示」設定）' });
          employees.forEach((e) => g2.append(h('option', { value: `emp:${e.id}` }, displayName(e))));
          sel.append(g2);
        }
      } else {
        if (!employees.length) sel.append(h('option', { value: '' }, '（尚無員工，請先建立示範資料）'));
        employees.forEach((e) => sel.append(h('option', { value: e.id }, displayName(e))));
      }
      if (prev && [...sel.options].some((o) => o.value === prev)) sel.value = prev;
    }
    function empSelect(withSamples: boolean, testid: string): HTMLSelectElement {
      const sel = h('select', { class: 'sc-select', 'data-testid': testid });
      empSelects.push({ sel, withSamples });
      fillSelect(sel, withSamples);
      return sel;
    }
    async function refreshEmployees() {
      try {
        const list = await ctx.db.listEmployees();
        if (disposed) return;
        employees = list;
        empSelects.forEach((x) => fillSelect(x.sel, x.withSamples));
        updateNextType();
      } catch {
        /* 資料庫暫時不可用：維持現有清單 */
      }
    }

    /* ───────────── 1. 確認畫面預覽 ───────────── */
    const prevType = localSeg<ConfirmVariant>({
      label: '類型',
      testid: 'prev-type',
      options: [
        { value: 'in', label: '上班' },
        { value: 'out', label: '下班' },
        { value: 'cooldown', label: '冷卻' },
        { value: 'unknown', label: '未登錄' }
      ],
      value: 'in'
    });
    const prevName = empSelect(true, 'prev-name');
    const prevCustom = h('input', { class: 'sc-input', type: 'text', placeholder: '或自行輸入名字（優先於上方選擇）', maxLength: 40, 'data-testid': 'prev-custom' });

    function vmFor(variant: ConfirmVariant, name: string, ts = Date.now(), lastTs?: number): ConfirmViewModel {
      const st = s();
      const dur = st.progressBar.duration * 1000;
      const vm: ConfirmViewModel = { variant, name: variant === 'unknown' ? '' : name, badgeText: st.behavior.badgeText[variant], ts, durationMs: dur };
      if (variant === 'cooldown') {
        const total = st.behavior.cooldownSec * 1000;
        const elapsed = Math.min(8000, Math.floor(total * 0.4));
        vm.ts = lastTs ?? Date.now() - elapsed;
        vm.cooldown = { remainingMs: Math.max(1000, total - elapsed), totalMs: total };
      }
      return vm;
    }
    function resolvePreviewName(): string {
      const custom = prevCustom.value.trim();
      if (custom) return custom;
      const v = prevName.value;
      if (v.startsWith('sample:')) return NAME_SAMPLES[Number(v.slice(7))] ?? NAME_SAMPLES[0];
      if (v.startsWith('emp:')) {
        const e = employees.find((x) => x.id === v.slice(4));
        if (e) return displayName(e);
      }
      return NAME_SAMPLES[0];
    }
    const previewBtn = h(
      'button',
      {
        class: 'sc-btn sc-btn-primary',
        type: 'button',
        'data-testid': 'prev-show',
        on: {
          click: () => {
            ctx.power.notifyActivity('touch'); // 若正在調暗/休眠，先喚醒，才看得到預覽
            const vm = vmFor(prevType.get(), resolvePreviewName());
            ctx.kiosk.showConfirm(vm);
            ctx.admin.peek(vm.durationMs + 800);
          }
        }
      },
      '預覽確認畫面'
    );
    const previewCard = card(
      '確認畫面預覽',
      h('div', { class: 'sc-muted sc-pn-hint', style: 'margin-bottom:8px' }, '用假資料顯示真實的確認畫面（不寫入任何紀錄）。可用長名字檢查是否會溢出。'),
      prevType.el,
      h('label', { class: 'sc-pn-field' }, h('span', { class: 'name' }, '名字'), prevName),
      prevCustom,
      h('div', { class: 'sc-pn-actions', style: 'margin-top:10px' }, previewBtn)
    );

    /* ───────────── 2. 圖示狀態預覽 ───────────── */
    const iconTarget = localSeg<'face' | 'finger'>({
      label: '圖示',
      testid: 'icon-target',
      options: [
        { value: 'face', label: '人臉' },
        { value: 'finger', label: '指紋' }
      ],
      value: 'face'
    });
    let iconTimer: ReturnType<typeof setTimeout> | undefined;
    let iconActive: 'face' | 'finger' | null = null;
    function restoreIcon() {
      clearTimeout(iconTimer);
      if (!iconActive) return;
      ctx.kiosk.setModuleState(iconActive, iconActive === 'face' ? ctx.recognition.moduleState : 'uninstalled');
      iconActive = null;
    }
    cleanups.push(restoreIcon);
    function showIcon(st: ModuleState) {
      restoreIcon();
      ctx.power.notifyActivity('touch');
      const which = iconTarget.get();
      iconActive = which;
      ctx.kiosk.setModuleState(which, st);
      ctx.admin.peek(4000);
      iconTimer = setTimeout(restoreIcon, 4000);
    }
    const iconBtns = (['standby', 'sensing', 'success', 'error', 'uninstalled'] as ModuleState[]).map((st) => h('button', { class: 'sc-btn', type: 'button', 'data-testid': `icon-${st}`, on: { click: () => showIcon(st) } }, STATE_LABEL[st]));
    const iconCard = card(
      '圖示狀態預覽',
      h('div', { class: 'sc-muted sc-pn-hint', style: 'margin-bottom:8px' }, '暫時把右下角圖示切成指定狀態，4 秒後自動還原。指紋為日後預留：「未安裝」狀態預設隱藏（網址加 ?showFp=1 可看到紅底驚嘆號）。'),
      iconTarget.el,
      h('div', { class: 'sc-pn-btnrow' }, ...iconBtns)
    );

    /* ───────────── 3. 完整流程模擬 ───────────── */
    const flowEmp = empSelect(false, 'flow-emp');
    const nextTypeT = liveText('sc-muted', '');
    const resultBox = h('div', { class: 'sc-pn-result', 'data-testid': 'flow-result' });
    const resultT = textRef('尚未執行。');
    resultBox.append(resultT.node);
    const showResult = (kind: 'ok' | 'warn' | 'err' | '', text: string) => {
      resultBox.className = `sc-pn-result ${kind}`;
      resultBox.dataset.kind = kind;
      resultT.set(text);
    };
    async function updateNextType() {
      const id = flowEmp.value;
      if (!id) {
        nextTypeT.set('');
        return;
      }
      try {
        const t = await ctx.punch.nextTypeFor(id);
        if (!disposed && flowEmp.value === id) nextTypeT.set(`此員工下一次打卡會是「${TYPE_LABEL[t]}」`);
      } catch {
        nextTypeT.set('');
      }
    }
    flowEmp.addEventListener('change', () => void updateNextType());

    function describe(o: PunchOutcome): { kind: 'ok' | 'warn' | 'err'; text: string } {
      if (o.kind === 'punched') {
        const r = o.record;
        return { kind: 'ok', text: `✓ 已打卡：${displayName(o.employee)} ${TYPE_LABEL[r.type]} ${hms(r.ts)}${r.simulated ? '（標記為模擬）' : ''}` };
      }
      if (o.kind === 'cooldown') return { kind: 'warn', text: `⏳ 冷卻中：${displayName(o.employee)} 上一筆 ${hms(o.lastPunch.ts)}，還需 ${Math.ceil(o.remainingMs / 1000)} 秒（不會寫入）` };
      return { kind: 'err', text: `✗ 未登錄：比對不到任何員工（相似度 ${o.score.toFixed(2)}）` };
    }
    function vmFromOutcome(o: PunchOutcome): ConfirmViewModel {
      if (o.kind === 'punched') return vmFor(o.record.type, displayName(o.employee), o.record.ts);
      if (o.kind === 'cooldown') {
        const vm = vmFor('cooldown', displayName(o.employee), o.lastPunch.ts, o.lastPunch.ts);
        vm.cooldown = { remainingMs: o.remainingMs, totalMs: o.totalMs };
        return vm;
      }
      return vmFor('unknown', '');
    }

    let waitTimer: ReturnType<typeof setTimeout> | undefined;
    cleanups.push(() => clearTimeout(waitTimer));
    bag.add(
      ctx.bus.on('punch:outcome', ({ outcome }) => {
        clearTimeout(waitTimer);
        const d = describe(outcome);
        showResult(d.kind, d.text);
        void updateNextType();
      })
    );
    function emitRecognition(employeeId: string | null) {
      clearTimeout(waitTimer);
      ctx.power.notifyActivity('touch');
      showResult('', '已送出辨識事件，等待結果…');
      ctx.bus.emit('recognition:event', { source: 'face', ts: Date.now(), employeeId, score: employeeId ? 0.99 : 0.31 });
      ctx.admin.peek(peekMs());
      waitTimer = setTimeout(() => {
        if (resultT.get().startsWith('已送出辨識事件')) showResult('warn', '已送出辨識事件，但沒有收到打卡結果回報（可到「打卡紀錄」確認是否已寫入）。');
      }, 3000);
    }
    const simType = localSeg<'auto' | PunchType>({
      label: '直接打卡的類型',
      testid: 'sim-type',
      options: [
        { value: 'auto', label: '自動' },
        { value: 'in', label: '上班' },
        { value: 'out', label: '下班' }
      ],
      value: 'auto'
    });
    const ignoreCd = h('input', { type: 'checkbox', 'data-testid': 'sim-ignore-cd' });
    const needEmp = (): string | null => {
      const id = flowEmp.value;
      if (!id) {
        showResult('err', '尚無員工可模擬，請先到下方按「建立示範員工」或在「員工」分頁建檔。');
        return null;
      }
      return id;
    };
    const flowCard = card(
      '完整流程模擬',
      h('div', { class: 'sc-muted sc-pn-hint', style: 'margin-bottom:8px' }, '「模擬辨識事件」走真實管線：打卡 → 確認畫面 → 語音 → 寫入本機紀錄。每次執行後後台會暫時隱藏，讓你看到結果。'),
      h('label', { class: 'sc-pn-field' }, h('span', { class: 'name' }, '員工'), flowEmp, nextTypeT.el),
      h(
        'div',
        { class: 'sc-pn-btnrow' },
        h('button', { class: 'sc-btn sc-btn-primary', type: 'button', 'data-testid': 'flow-recognize', on: { click: () => needEmp() && emitRecognition(flowEmp.value) } }, '模擬辨識事件'),
        h('button', { class: 'sc-btn', type: 'button', 'data-testid': 'flow-unknown', on: { click: () => emitRecognition(null) } }, '模擬未登錄')
      ),
      h('hr', { class: 'sc-pn-sep' }),
      simType.el,
      h('label', { class: 'sc-pn-chk' }, ignoreCd, '忽略冷卻'),
      h(
        'div',
        { class: 'sc-pn-btnrow' },
        h(
          'button',
          {
            class: 'sc-btn',
            type: 'button',
            'data-testid': 'flow-simulate',
            on: {
              click: async () => {
                const id = needEmp();
                if (!id) return;
                try {
                  const t = simType.get();
                  const o = await ctx.punch.simulate(id, { ignoreCooldown: ignoreCd.checked, type: t === 'auto' ? undefined : t });
                  const d = describe(o);
                  showResult(d.kind, d.text);
                  // 正式接線（main.ts）會因 punch:outcome 自動顯示確認畫面；這裡只在「沒有顯示」時補上，避免重複重啟倒數
                  await sleep(180);
                  if (!ctx.kiosk.isConfirmVisible()) ctx.kiosk.showConfirm(vmFromOutcome(o));
                  ctx.admin.peek(peekMs());
                  void updateNextType();
                } catch (e) {
                  showResult('err', `模擬打卡失敗：${e instanceof Error ? e.message : String(e)}`);
                }
              }
            }
          },
          '直接模擬打卡（不經辨識）'
        )
      ),
      resultBox
    );

    /* ───────────── 5. 語音測試 ───────────── */
    const speechInput = h('input', { class: 'sc-input', type: 'text', value: '阿明，上班', maxLength: 80, 'data-testid': 'speech-text', 'aria-label': '語音內容' });
    const voiceOffNote = liveText('sc-muted sc-pn-hint', '');
    const syncVoiceNote = () => voiceOffNote.set(ctx.speech.available && !s().behavior.voice ? '⚠ 「語音播報」目前是關閉的，測試不會出聲（到「外觀與行為」開啟）。' : '');
    syncVoiceNote();
    bag.add(ctx.settings.subscribe(syncVoiceNote));
    const speechCard = card(
      '語音測試',
      h('div', { class: 'sc-muted sc-pn-hint', style: 'margin-bottom:8px' }, ctx.speech.available ? '輸入文字後按「播放」，確認喇叭音量與中文語音。' : '此瀏覽器不支援語音合成（見「連線檢測」）。'),
      speechInput,
      voiceOffNote.el,
      h(
        'div',
        { class: 'sc-pn-actions', style: 'margin-top:8px' },
        h('button', { class: 'sc-btn sc-btn-primary', type: 'button', disabled: !ctx.speech.available, 'data-testid': 'speech-play', on: { click: () => ctx.speech.speak(speechInput.value || '測試') } }, '▶ 播放'),
        h('button', { class: 'sc-btn', type: 'button', disabled: !ctx.speech.available, on: { click: () => ctx.speech.cancel() } }, '停止')
      )
    );

    /* ───────────── 6. Mock 鏡頭場景 ───────────── */
    const mockCam = ctx.recognition.mock;
    let camCard: HTMLElement;
    if (mockCam) {
      const scenes = mockCam.scenes();
      const sel = h('select', { class: 'sc-select', 'data-testid': 'cam-scene' }, ...scenes.map((id) => h('option', { value: id }, id)));
      sel.value = mockCam.currentScene();
      const cur = liveText('sc-muted', `目前場景：${mockCam.currentScene() || '—'}`);
      camCard = card(
        'Mock 鏡頭場景',
        h('div', { class: 'sc-muted sc-pn-hint', style: 'margin-bottom:8px' }, '合成鏡頭（?mockCam=1）專用：切換場景讓辨識管線看到不同的人/姿勢。'),
        h('label', { class: 'sc-pn-field' }, h('span', { class: 'name' }, '場景'), sel),
        h(
          'div',
          { class: 'sc-pn-actions' },
          h(
            'button',
            {
              class: 'sc-btn sc-btn-primary',
              type: 'button',
              'data-testid': 'cam-apply',
              on: {
                click: async () => {
                  try {
                    await mockCam.setScene(sel.value);
                    cur.set(`目前場景：${mockCam.currentScene() || sel.value}`);
                  } catch (e) {
                    cur.set(`切換失敗：${e instanceof Error ? e.message : String(e)}`);
                  }
                }
              }
            },
            '套用場景'
          ),
          cur.el
        )
      );
    } else {
      camCard = card('Mock 鏡頭場景', h('div', { class: 'sc-muted' }, '目前使用實體鏡頭，沒有 Mock 場景可切換（網址加 ?mockCam=1 或把相機來源設為 mock 才會出現）。'));
    }

    /* ───────────── 7. 電源模式強制 ───────────── */
    let powerTimer: ReturnType<typeof setTimeout> | undefined;
    let powerForced = false;
    const powerBtns: HTMLButtonElement[] = [];
    function endPower() {
      clearTimeout(powerTimer);
      if (!powerForced) return;
      powerForced = false;
      ctx.power.forceMode(null);
      powerBtns.forEach((b) => (b.disabled = false));
    }
    cleanups.push(endPower);
    const forcePower = (m: PowerMode) => {
      if (powerForced) return;
      powerForced = true;
      powerBtns.forEach((b) => (b.disabled = true));
      ctx.power.forceMode(m);
      ctx.admin.peek(5000);
      powerTimer = setTimeout(endPower, 5000);
    };
    (['active', 'dim', 'sleep'] as PowerMode[]).forEach((m) => powerBtns.push(h('button', { class: 'sc-btn', type: 'button', 'data-testid': `power-${m}`, on: { click: () => forcePower(m) } }, m === 'active' ? '一般（亮）' : m === 'dim' ? '調暗' : '休眠')));
    const powerCard = card('電源模式強制', h('div', { class: 'sc-muted sc-pn-hint', style: 'margin-bottom:8px' }, '強制切換 5 秒後自動還原為自動模式；期間後台會暫時隱藏。'), h('div', { class: 'sc-pn-btnrow' }, ...powerBtns));

    /* ───────────── 8. 主題快速切換 ───────────── */
    const themeCard = card(
      '主題快速切換',
      kit.seg('theme', {
        options: [
          { value: 'light', label: '亮色' },
          { value: 'dark', label: '暗色' }
        ],
        after: (v) => {
          document.documentElement.dataset.theme = v;
        }
      }).el
    );

    /* ───────────── 9. 示範資料 ───────────── */
    const demoResult = liveText('sc-muted', '');
    async function createDemo() {
      try {
        const all = await ctx.db.listEmployees({ includeInactive: true });
        const have = new Set(all.filter((e) => e.embeddingModel === 'demo').map((e) => e.name));
        let n = 0;
        const now = Date.now();
        for (const d of DEMOS) {
          if (have.has(d.name)) continue;
          await ctx.db.putEmployee({ id: uuidv4(), name: d.name, alias: d.alias, active: true, embeddings: [], embeddingModel: 'demo', createdAt: now, updatedAt: now });
          n++;
        }
        await ctx.recognition.reloadGallery().catch(() => undefined);
        await refreshEmployees();
        demoResult.set(n ? `已建立 ${n} 位示範員工（沒有臉部資料，辨識不到；僅供畫面與流程測試）。` : '示範員工已存在，沒有新增。');
      } catch (e) {
        demoResult.set(`建立失敗：${e instanceof Error ? e.message : String(e)}`);
      }
    }
    async function removeDemo() {
      try {
        const all = await ctx.db.listEmployees({ includeInactive: true });
        const demos = all.filter((e) => e.embeddingModel === 'demo');
        for (const e of demos) await ctx.db.deleteEmployee(e.id);
        await ctx.recognition.reloadGallery().catch(() => undefined);
        await refreshEmployees();
        demoResult.set(demos.length ? `已移除 ${demos.length} 位示範員工（既有打卡紀錄不受影響）。` : '沒有示範員工可移除。');
      } catch (e) {
        demoResult.set(`移除失敗：${e instanceof Error ? e.message : String(e)}`);
      }
    }
    const demoCard = card(
      '示範資料',
      h('div', { class: 'sc-muted sc-pn-hint', style: 'margin-bottom:8px' }, '建立 3 位「示範」員工（含長名字）供畫面與流程測試。他們沒有真實臉部向量，不會被辨識到。'),
      h('div', { class: 'sc-pn-btnrow' }, h('button', { class: 'sc-btn sc-btn-primary', type: 'button', 'data-testid': 'demo-create', on: { click: () => void createDemo() } }, '建立示範員工'), h('button', { class: 'sc-btn', type: 'button', 'data-testid': 'demo-remove', on: { click: () => void removeDemo() } }, '移除示範員工')),
      demoResult.el
    );

    /* ───────────── 10. 危險區 ───────────── */
    const dangerResult = liveText('sc-muted', '');
    const clearBtn = h(
      'button',
      {
        class: 'sc-btn sc-btn-danger',
        type: 'button',
        'data-testid': 'clear-all',
        on: {
          click: async () => {
            const ok = await typedConfirm({
              title: '清除本機所有資料？',
              body: [h('div', {}, '將刪除這台手機上的「所有員工（含臉部資料）」與「所有打卡紀錄」。'), h('div', { style: 'margin-top:6px;font-weight:700' }, '此動作無法復原；設定不受影響。')],
              phrase: '清除',
              confirmText: '永久清除'
            });
            if (!ok) return;
            try {
              await ctx.db.clearAll();
              await ctx.recognition.reloadGallery().catch(() => undefined);
              await refreshEmployees();
              dangerResult.set('已清除本機員工與打卡資料。');
              toast('已清除本機所有資料', 'ok');
            } catch (e) {
              dangerResult.set(`清除失敗：${e instanceof Error ? e.message : String(e)}`);
            }
          }
        }
      },
      '清除本機所有資料'
    );
    const dangerCard = card('危險區', h('div', { class: 'sc-muted sc-pn-hint', style: 'margin-bottom:8px' }, '需輸入「清除」二字才能確認。打卡紀錄只存在本機，請先到「打卡紀錄」匯出備份。'), clearBtn, dangerResult.el);

    /* ───────────── 11. 版本 / 建置資訊 ───────────── */
    const env = import.meta.env;
    const infoRows: Array<[string, string]> = [
      ['建置模式', `${env.MODE}（${env.DEV ? '開發' : '正式'}）`],
      ['Base URL', env.BASE_URL],
      ['裝置 ID', ctx.deviceId],
      ['頁面', location.href.replace(/[?#].*$/, '')],
      ['載入時間', fmtDateTime(Date.now())],
      ['瀏覽器', navigator.userAgent]
    ];
    const infoCard = card('版本 / 建置資訊', h('dl', { class: 'sc-pn-info' }, ...infoRows.flatMap(([k, v]) => [h('dt', {}, k), h('dd', {}, v)])));

    /* ───────────── 組裝 ───────────── */
    const root = h(
      'div',
      { class: 'sc-pn-root', 'data-testid': 'tab-tools' },
      tabHead('測試工具', saved.el),
      simpleModeNote('「測試工具」是安裝、除錯與示範用的功能（模擬打卡、壓力測試、清除資料等），日常不會用到，所以簡易模式先收起來。需要時請切到「進階」。'),
      adv(banner('info', h('span', {}, '這一頁是給安裝、除錯與示範用的：', h('b', {}, '會影響畫面的測試會讓後台暫時隱藏數秒'), '再自動回來；模擬打卡會寫入標記為「模擬」的紀錄。每張卡片的標題就是它的用途。'))),
      adv(h('div', { class: 'sc-pn-tools' }, previewCard, iconCard, flowCard, speechCard, camCard, powerCard, themeCard, demoCard, dangerCard, infoCard))
    );
    container.append(root);
    void refreshEmployees();
    bag.add(ctx.db.onChange((k) => k === 'employees' && void refreshEmployees()));
    return () => {
      bag.dispose();
      root.remove();
    };
  }
};
