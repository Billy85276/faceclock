/**
 * 後台「外觀與行為」分頁。
 * 五個可摺疊區：外觀 / 確認畫面 / 版面微調 / 電源與防烙印 / 管理與進階。
 * 所有變更立即套用（settings.set(patch)），右上角淡淡的「已儲存」小字回饋，不彈 toast。
 */
import type { AdminTab, AppContext, DeepPartial, Settings } from '../../../contracts';
import { DEFAULT_SETTINGS } from '../../../config/defaults';
import { formatVoiceText } from '../../../core/speech';
import { formatTime } from '../../kiosk/format';
import { computeUnit } from '../../kiosk/layout';
import { ORIENT_LABEL, currentOrientation, defaultGroup, layoutKey, resetPatchFor, type LayoutGroupKey, type Orient } from '../../kiosk/orient';
import { TEMP_WAKE_MS, isInSleepWindow, minutesOfDay, parseHHmm } from '../../../power/logic';
import { CURVES, TRANSITIONS, TRANSITION_SETTLE_MS, clampTransitionMs, fitClockFontPx, resolveCurve, resolveTransition, sleepClockWidthRatio, type CurveId } from '../../../power/transitions';
import { h, downloadText, toast } from '../ui-kit';
import { Bag, adv, banner, confirmBox, createKit, fieldGrid, fold, foldDesc, getAdminMode, groupCard, liveText, pinModal, savedIndicator, simpleModeNote, simpleOnly, tabHead, textRef, type Ctl } from './panels/controls';

const IDLE_ITEMS = [
  ['time', '時間'],
  ['date', '日期'],
  ['fpIcon', '指紋圖示'],
  ['faceIcon', '人臉圖示']
] as const;
const CONFIRM_ITEMS = [
  ['confirmTitle', '完成提示'],
  ['confirmName', '員工代稱'],
  ['confirmBadge', '狀態徽章'],
  ['confirmTime', '打卡時間'],
  ['confirmDate', '打卡日期']
] as const;

const p2 = (n: number) => String(n).padStart(2, '0');
function stamp(d = new Date()): string {
  return `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}`;
}

export const settingsTab: AdminTab = {
  id: 'settings',
  title: '外觀與行為',
  icon: '⚙',
  mount(container: HTMLElement, ctx: AppContext) {
    const bag = new Bag();
    const saved = savedIndicator();
    bag.add(saved.dispose);
    const kit = createKit(ctx.settings, saved.ping);
    bag.add(kit.dispose);

    /* ─────────────── 1. 外觀 ─────────────── */
    const appearance = fold(
      'st-appearance',
      '外觀',
      [
        foldDesc('畫面的配色、名字怎麼顯示、時間怎麼寫。改了馬上看到。'),
        fieldGrid(
          kit.seg('theme', {
            label: '主題（亮色／暗色）',
            hint: '整個打卡畫面與後台的配色',
            options: [
              { value: 'light', label: '亮色' },
              { value: 'dark', label: '暗色' }
            ],
            after: (v) => {
              // 通常由 main 套用；這裡同步一次，確保後台本身也立即換色（冪等）
              document.documentElement.dataset.theme = v;
            }
          }).el,
          kit.seg('behavior.aliasMode', {
            label: '名字顯示',
            hint: '打卡成功時，畫面與語音念出哪一種名字',
            options: [
              { value: 'alias', label: '優先顯示代稱' },
              { value: 'name', label: '一律顯示原名' }
            ]
          }).el,
          kit.seg('timeConfig.hour12', {
            label: '12／24 小時制',
            hint: '時鐘用 24 小時（14:05）或 12 小時（下午 2:05）',
            options: [
              { value: false, label: '24 小時' },
              { value: true, label: '12 小時' }
            ]
          }).el,
          kit.sw('timeConfig.hourPad', { label: '小時補零', hint: '開啟：早上 6 點顯示 06:05；關閉：顯示 6:05（個位數）。24 與 12 小時制都適用' }).el,
          adv(kit.slider('timeConfig.secondsScale', { label: '秒數大小', min: 0.2, max: 1, step: 0.05, unit: '×', recommend: '0.4–0.6', hint: '時間後方「秒」相對於時分的大小' }).el),
          adv(kit.seg('dateConfig.separator', {
            label: '日期分隔符',
            options: [
              { value: '/', label: '2026/12/03' },
              { value: '-', label: '2026-12-03' },
              { value: '.', label: '2026.12.03' }
            ]
          }).el),
          adv(kit.seg('dateConfig.weekdayStyle', {
            label: '週幾樣式',
            options: [
              { value: 'zhou_zh', label: '週四' },
              { value: 'xingqi_zh', label: '星期四' },
              { value: 'none', label: '不顯示' }
            ]
          }).el),
          adv(kit.sw('dateConfig.showYear', { label: '日期顯示年份' }).el),
          adv(kit.seg('nameConfig.font', {
            label: '名字字型',
            options: [
              { value: 'sans', label: '黑體' },
              { value: 'serif', label: '明體' },
              { value: 'rounded', label: '圓體' }
            ]
          }).el),
          adv(kit.sw('nameConfig.autoFit', { label: '長名字自動縮小', hint: '4 字中文名、Alexander 等過長時等比縮小，不超出右邊界' }).el),
          adv(kit.slider('iconConfig.errorBadgeScale', { label: '異常驚嘆號大小', min: 1, max: 4, step: 0.1, unit: '×', recommend: '2–3', hint: '圖示異常時，圖示右上角的紅色驚嘆號徽章' }).el)
        )
      ],
      { defaultOpen: true }
    );

    /* ─────────────── 2. 確認畫面 ─────────────── */
    // 冷卻秒數：15 / 30 / 60 + 自訂
    const COOLDOWN_PRESETS = [15, 30, 60];
    const cdBind = kit.bind('behavior.cooldownSec');
    // 「自訂」模式：值不在預設清單內，或使用者剛按下「自訂」且尚未改值（值一變動就以值本身為準）
    let cdForcedAt: number | null = null;
    let cdCustom = !COOLDOWN_PRESETS.includes(Number(cdBind.get()));
    const cdSlider = kit.slider('behavior.cooldownSec', { label: '自訂冷卻秒數', min: 5, max: 300, step: 1, unit: '秒', recommend: '15–60' });
    const cdBtns = [...COOLDOWN_PRESETS.map((s) => ({ key: String(s), label: `${s} 秒`, value: s as number | 'custom' })), { key: 'custom', label: '自訂', value: 'custom' as number | 'custom' }].map((o) =>
      h(
        'button',
        {
          type: 'button',
          role: 'radio',
          class: 'sc-pn-segbtn',
          'aria-checked': 'false',
          'data-value': o.key,
          on: {
            click: () => {
              if (o.value === 'custom') {
                cdForcedAt = Number(cdBind.get());
                cdCustom = true;
              } else {
                cdForcedAt = null;
                cdCustom = false;
                if (Number(cdBind.get()) !== o.value) {
                  cdBind.set(o.value);
                  saved.ping();
                }
              }
              cdSync();
            }
          }
        },
        o.label
      )
    );
    function cdSync() {
      const v = Number(cdBind.get());
      if (cdForcedAt !== null && v !== cdForcedAt) cdForcedAt = null;
      cdCustom = cdForcedAt !== null || !COOLDOWN_PRESETS.includes(v) || cdSlider.el.contains(document.activeElement);
      cdBtns.forEach((b) => {
        const key = b.dataset.value!;
        const on = key === 'custom' ? cdCustom : !cdCustom && Number(key) === v;
        if (b.getAttribute('aria-checked') !== String(on)) b.setAttribute('aria-checked', String(on));
      });
      cdSlider.el.hidden = !cdCustom;
    }
    const cooldownCtl: Ctl = {
      el: h(
        'div',
        { class: 'sc-pn-field', 'data-path': 'behavior.cooldownSec' },
        h('span', { class: 'name' }, '冷卻秒數（防重複打卡）'),
        h('div', { class: 'sc-pn-seg', role: 'radiogroup', 'aria-label': '冷卻秒數' }, ...cdBtns),
        h('div', { class: 'sc-muted sc-pn-hint' }, '同一人在冷卻時間內再次辨識，只會顯示「已打卡」，不會切換上下班。'),
        cdSlider.el
      ),
      sync: cdSync
    };
    kit.reg(cooldownCtl);
    cdSync();

    // 語音試聽
    const speechOk = ctx.speech.available;
    const voiceTestBtn = h(
      'button',
      {
        class: 'sc-btn',
        type: 'button',
        'data-testid': 'voice-test',
        disabled: !speechOk,
        on: {
          click: () => {
            const b = ctx.settings.get().behavior;
            ctx.speech.speak(formatVoiceText(b.voiceTemplate, '阿明', b.badgeText.in || '上班'));
          }
        }
      },
      '▶ 語音試聽'
    );

    const voiceNote = liveText('sc-muted', '');
    const syncVoiceBtn = () => {
      const on = ctx.settings.get().behavior.voice;
      voiceTestBtn.disabled = !speechOk || !on;
      voiceNote.set(!speechOk ? '此瀏覽器無法試聽' : on ? '' : '需先開啟「語音播報」才能試聽');
    };
    syncVoiceBtn();
    bag.add(ctx.settings.subscribe(syncVoiceBtn));

    const badgeField = (key: 'in' | 'out' | 'cooldown' | 'unknown', label: string) =>
      kit.text(`behavior.badgeText.${key}`, {
        label,
        maxLength: 12,
        normalize: (raw) => (raw.trim() === '' ? null : raw.trim())
      }).el;

    const confirmSec = fold(
      'st-confirm',
      '確認畫面',
      [
        foldDesc('打卡成功後跳出的那個畫面：停留多久、要不要念出聲、多久內不能重複打卡。'),
        fieldGrid(
          kit.slider('progressBar.duration', { label: '確認畫面停留秒數', min: 3, max: 15, step: 1, unit: '秒', recommend: '4–6', hint: '確認畫面停留時間，也是倒數進度條的長度' }).el,
          adv(kit.seg('confirmBg.style', {
            label: '底色光效樣式',
            options: [
              { value: 'edge-aura', label: '四周微光' },
              { value: 'solid', label: '純色' },
              { value: 'none', label: '無' }
            ]
          }).el),
          adv(kit.slider('confirmBg.intensity', { label: '光效強度', min: 0, max: 100, step: 1, unit: '%', recommend: '40–70' }).el),
          cooldownCtl.el
        ),
        adv(h('div', { class: 'sc-pn-sub' }, '倒數進度條')),
        adv(fieldGrid(
          kit.seg('progressBar.position', {
            label: '位置',
            options: [
              { value: 'bottom', label: '靠下' },
              { value: 'top', label: '靠上' }
            ]
          }).el,
          kit.seg('progressBar.direction', {
            label: '走法',
            options: [
              { value: 'fill', label: '左 → 右 填滿' },
              { value: 'drain-ltr', label: '左 → 右 消退' },
              { value: 'drain-rtl', label: '右 → 左 消退' }
            ]
          }).el,
          kit.slider('progressBar.thickness', { label: '厚度', min: 1, max: 40, step: 1, unit: 'px', recommend: '4–10' }).el,
          kit.slider('progressBar.opacity', { label: '透明度（不透明度）', min: 0, max: 100, step: 1, unit: '%' }).el,
          kit.slider('progressBar.glow', { label: '外發光範圍', min: 0, max: 60, step: 1, unit: 'px', recommend: '8–20' }).el,
          kit.slider('progressBar.glowSoftness', { label: '發光柔化', min: 0, max: 100, step: 1, unit: '%', hint: '越高光暈越羽化、越不生硬' }).el,
          kit.slider('progressBar.glowOpacity', { label: '發光強度', min: 0, max: 100, step: 1, unit: '%' }).el
        )),
        h('div', { class: 'sc-pn-sub' }, '語音與徽章'),
        fieldGrid(
          kit.sw('behavior.voice', { label: '語音播報', hint: speechOk ? '打卡成功後用語音念出名字與上下班。預設關閉' : '此瀏覽器不支援語音合成（見「連線檢測」）' }).el,
          adv(h(
            'div',
            { class: 'sc-pn-field' },
            kit.text('behavior.voiceTemplate', {
              label: '語音模板',
              hint: '{name} = 名字、{type} = 上班/下班（徽章文字）。例：{name}，{type}',
              maxLength: 200,
              normalize: (raw) => (raw.trim() === '' ? null : raw)
            }).el,
            h('div', { class: 'sc-pn-actions' }, voiceTestBtn, voiceNote.el)
          ))
        ),
        adv(fieldGrid(badgeField('in', '徽章文字：上班'), badgeField('out', '徽章文字：下班'), badgeField('cooldown', '徽章文字：冷卻中'), badgeField('unknown', '徽章文字：未登錄')))
      ],
      { defaultOpen: getAdminMode() === 'simple' }
    );

    /* ─────────────── 3. 版面微調 ─────────────── */
    const previewConfirm = () => {
      ctx.power.notifyActivity('touch'); // 若正在調暗/休眠，先喚醒，才看得到預覽
      const s = ctx.settings.get();
      const dur = s.progressBar.duration * 1000;
      const sample = (s.confirm.confirmName.text || '王阿明').trim() || '王阿明';
      ctx.kiosk.showConfirm({ variant: 'in', name: sample, badgeText: s.behavior.badgeText.in, ts: Date.now(), durationMs: dur });
      ctx.admin.peek(dur + 800);
    };
    const previewIdle = () => {
      ctx.power.notifyActivity('touch');
      ctx.kiosk.hideConfirm();
      ctx.admin.peek(4000);
    };

    /** key：版面組（橫向 idle / confirm；直向 idleP / confirmP） */
    function itemCard(group: LayoutGroupKey, id: string, label: string): HTMLElement {
      const base = `${group}.${id}`;
      const defItem = (defaultGroup(group) as unknown as Record<string, { visible: boolean; x: number; y: number; scale: number }>)[id]!;
      const vis = kit.sw(`${base}.visible`, { label: '顯示' });
      const resetItem = h(
        'button',
        {
          class: 'sc-btn sc-btn-sm',
          type: 'button',
          'data-testid': `reset-${group}-${id}`,
          on: {
            click: () => {
              ctx.settings.set({ [group]: { [id]: { visible: defItem.visible, x: defItem.x, y: defItem.y, scale: defItem.scale } } } as DeepPartial<Settings>);
              saved.ping();
            }
          }
        },
        '還原此項預設'
      );
      return h(
        'div',
        { class: 'sc-pn-item', 'data-item': base },
        h('div', { class: 'sc-pn-item-head' }, h('span', { class: 'nm' }, label), h('div', { class: 'sc-row' }, vis.el, resetItem)),
        h(
          'div',
          { class: 'sc-pn-item-grid' },
          kit.slider(`${base}.x`, { label: 'X 位置', min: 0, max: 100, step: 0.1, unit: '%', compact: true }).el,
          kit.slider(`${base}.y`, { label: 'Y 位置', min: 0, max: 100, step: 0.1, unit: '%', compact: true }).el,
          kit.slider(`${base}.scale`, { label: '大小', min: 0.1, max: 6, step: 0.01, unit: '×', compact: true }).el
        )
      );
    }
    // 四組版面（橫向 idle / confirm、直向 idleP / confirmP）各一個面板，依「畫面 × 方向」只顯示其中一組
    const LAYOUT_KEYS: LayoutGroupKey[] = ['idle', 'confirm', 'idleP', 'confirmP'];
    const boxes = {} as Record<LayoutGroupKey, HTMLElement>;
    for (const k of LAYOUT_KEYS) {
      const items = k === 'idle' || k === 'idleP' ? IDLE_ITEMS : CONFIRM_ITEMS;
      boxes[k] = h('div', { 'data-group': k, hidden: true }, ...items.map(([id, label]) => itemCard(k, id, label)));
    }
    let group: 'idle' | 'confirm' = 'idle';
    // 預設編輯「目前螢幕方向」那一組；也可手動切到另一個方向（調數值不需要真的旋轉螢幕）
    let editOrient: Orient = currentOrientation();
    const orientNote = h('div', { class: 'sc-muted sc-pn-hint', 'data-testid': 'layout-orient-label', style: 'margin:0 0 8px' });
    const syncLayoutPanels = () => {
      const active = layoutKey(group, editOrient);
      for (const k of LAYOUT_KEYS) boxes[k].hidden = k !== active;
      groupBtns.forEach((b) => b.setAttribute('aria-checked', String(b.dataset.groupBtn === group)));
      orientBtns.forEach((b) => b.setAttribute('aria-checked', String(b.dataset.orientBtn === editOrient)));
      const screen = currentOrientation();
      orientNote.textContent =
        `正在調整：${ORIENT_LABEL[editOrient]}版面` +
        (editOrient === screen ? '（與目前螢幕方向相同，「預覽」可直接看到）' : `（目前螢幕是${ORIENT_LABEL[screen]}，預覽看不到這組；旋轉螢幕或在版面編輯模式即可看到）`);
    };
    const groupBtns = (
      [
        ['idle', '常駐畫面'],
        ['confirm', '確認畫面']
      ] as const
    ).map(([g, label]) =>
      h(
        'button',
        {
          type: 'button',
          role: 'radio',
          class: 'sc-pn-segbtn',
          'aria-checked': String(g === group),
          'data-group-btn': g,
          on: {
            click: () => {
              group = g;
              syncLayoutPanels();
            }
          }
        },
        label
      )
    );
    const orientBtns = (
      [
        ['landscape', '橫向版面'],
        ['portrait', '直向版面']
      ] as const
    ).map(([o, label]) =>
      h(
        'button',
        {
          type: 'button',
          role: 'radio',
          class: 'sc-pn-segbtn',
          'aria-checked': String(o === editOrient),
          'data-orient-btn': o,
          'data-testid': `layout-orient-${o}`,
          on: {
            click: () => {
              editOrient = o;
              syncLayoutPanels();
            }
          }
        },
        label
      )
    );
    syncLayoutPanels();
    const resetOrientBtn = h(
      'button',
      {
        class: 'sc-btn sc-btn-sm',
        type: 'button',
        'data-testid': 'layout-reset-orient',
        on: {
          click: () => {
            ctx.settings.set(resetPatchFor(editOrient) as unknown as DeepPartial<Settings>);
            saved.ping();
          }
        }
      },
      '還原此方向的全部版面預設'
    );
    const layoutSec = fold(
      'st-layout',
      '版面微調',
      [
        foldDesc('調整常駐畫面與確認畫面上，時間、日期、圖示、名字的位置與大小。'),
        h('div', { class: 'sc-muted sc-pn-hint', style: 'margin-bottom:8px' }, '座標為元件「中心點」占整個畫面的百分比；調整後按「預覽」暫時隱藏後台，直接看真實畫面。'),
        h(
          'div',
          { class: 'sc-pn-actions' },
          h('button', { class: 'sc-btn sc-btn-primary', type: 'button', 'data-testid': 'preview-confirm', on: { click: previewConfirm } }, '預覽確認畫面'),
          h('button', { class: 'sc-btn sc-btn-primary', type: 'button', 'data-testid': 'preview-idle', on: { click: previewIdle } }, '預覽常駐畫面')
        ),
        h('div', { class: 'sc-pn-seg', role: 'radiogroup', 'aria-label': '調整方向', style: 'margin-bottom:8px' }, ...orientBtns),
        orientNote,
        h('div', { class: 'sc-pn-seg', role: 'radiogroup', 'aria-label': '調整對象', style: 'margin-bottom:10px' }, ...groupBtns),
        ...LAYOUT_KEYS.map((k) => boxes[k]),
        h('div', { class: 'sc-pn-actions', style: 'margin-top:10px' }, resetOrientBtn)
      ],
      { defaultOpen: false }
    );

    /* ─────────────── 4. 電源與防烙印 ─────────────── */
    let powerTestTimer: ReturnType<typeof setTimeout> | undefined;
    let powerTesting = false;
    const dimBtn = h('button', { class: 'sc-btn', type: 'button', 'data-testid': 'test-dim', on: { click: () => testPower('dim') } }, '測試調暗 5 秒');
    const sleepBtn = h('button', { class: 'sc-btn', type: 'button', 'data-testid': 'test-sleep', on: { click: () => testPower('sleep') } }, '測試休眠 5 秒');
    function testPower(mode: 'dim' | 'sleep') {
      if (powerTesting || txBusy) return;
      powerTesting = true;
      dimBtn.disabled = sleepBtn.disabled = true;
      ctx.power.forceMode(mode);
      ctx.admin.peek(5000);
      powerTestTimer = setTimeout(endPowerTest, 5000);
    }
    function endPowerTest() {
      clearTimeout(powerTestTimer);
      if (!powerTesting) return;
      powerTesting = false;
      ctx.power.forceMode(null);
      dimBtn.disabled = sleepBtn.disabled = false;
    }
    bag.add(endPowerTest); // 離開分頁 / 關閉後台時一定要把強制模式還原

    /* —— 待機時鐘大小：即時預覽（小螢幕，比例與真實畫面相同；含「顯示秒數」） —— */
    const pvText = document.createTextNode('');
    const pvSecText = document.createTextNode('');
    const pvPerText = document.createTextNode('');
    const pvSec = h('span', { class: 'sc-pn-sleeppv-sec' });
    pvSec.append(pvSecText);
    const pvClock = h('div', { class: 'sc-pn-sleeppv-clock' });
    pvClock.append(pvText, pvSec, pvPerText);
    const pvBox = h('div', { class: 'sc-pn-sleeppv', 'data-testid': 'sleep-clock-preview', 'aria-label': '待機時鐘預覽' }, pvClock);
    const pvMeasure = document.createElement('canvas').getContext('2d');
    function pvRender() {
      const st = ctx.settings.get();
      const t = formatTime(Date.now(), st.timeConfig);
      const showSec = !!st.power.sleepShowSeconds;
      const secScale = st.timeConfig.secondsScale;
      if (pvText.data !== t.hm) pvText.data = t.hm;
      const per = t.period ? ` ${t.period}` : '';
      if (pvPerText.data !== per) pvPerText.data = per;
      const secTxt = `:${t.seconds}`;
      if (pvSecText.data !== secTxt) pvSecText.data = secTxt;
      pvSec.style.display = showSec ? 'inline' : 'none';
      pvSec.style.fontSize = `${secScale}em`;
      pvSec.style.marginLeft = '0.14em';
      const W = pvBox.clientWidth;
      if (!W) return;
      // 預覽框比例 = 真實畫面比例（不用 aspect-ratio，舊版瀏覽器也能正確顯示）
      const H = Math.round((W * Math.max(1, window.innerHeight)) / Math.max(1, window.innerWidth));
      if (pvBox.style.height !== `${H}px`) pvBox.style.height = `${H}px`;
      let ratio = 0;
      if (pvMeasure) {
        const ff = getComputedStyle(pvClock).fontFamily || 'sans-serif';
        pvMeasure.font = `600 100px ${ff}`;
        const main = t.period ? `${t.hm} ${t.period}` : t.hm;
        ratio = sleepClockWidthRatio(pvMeasure.measureText(main).width / 100, pvMeasure.measureText(':88').width / 100, secScale, showSec);
      }
      const px = fitClockFontPx(computeUnit(W, H), st.power.sleepClockScale ?? 2.2, ratio, W, H);
      pvClock.style.fontSize = `${px}px`;
    }
    bag.add(ctx.settings.subscribe(pvRender));
    bag.interval(pvRender, 1000);
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(() => pvRender());
      ro.observe(pvBox);
      bag.add(() => ro.disconnect());
    }
    requestAnimationFrame(pvRender);

    /* —— 待機轉場：點選即套用並預覽（進入 → 離開） —— */
    let txBusy = false;
    let txT1: ReturnType<typeof setTimeout> | undefined;
    let txT2: ReturnType<typeof setTimeout> | undefined;
    const txBtns = TRANSITIONS.map((t) =>
      h(
        'button',
        {
          type: 'button',
          role: 'radio',
          class: 'sc-pn-txbtn',
          'aria-checked': 'false',
          'data-value': t.id,
          'data-testid': `tx-pick-${t.id}`,
          title: t.desc,
          on: { click: () => pickTransition(t.id) }
        },
        h('b', {}, t.name),
        h('small', {}, t.desc)
      )
    );
    const txStatus = liveText('sc-muted', '');
    const txPreviewBtn = h('button', { class: 'sc-btn sc-btn-primary', type: 'button', 'data-testid': 'tx-preview', on: { click: () => previewTransition() } }, '▶ 預覽一次（進入 → 離開）');

    /* —— 轉場曲線（速度變化）：預設組 + 自訂貝茲曲線，旁邊即時畫出曲線形狀 —— */
    const NS = 'http://www.w3.org/2000/svg';
    const svgEl = (tag: string, attrs: Record<string, string>): SVGElement => {
      const e = document.createElementNS(NS, tag);
      for (const k of Object.keys(attrs)) e.setAttribute(k, attrs[k]);
      return e;
    };
    const curveSvg = svgEl('svg', { viewBox: '0 0 140 140', class: 'sc-pn-curvesvg', role: 'img', 'aria-label': '轉場曲線預覽' });
    curveSvg.append(
      svgEl('rect', { x: '20', y: '20', width: '100', height: '100', class: 'frame' }),
      svgEl('line', { x1: '20', y1: '120', x2: '120', y2: '20', class: 'ref' })
    );
    const pathOut = svgEl('path', { class: 'out', fill: 'none' });
    const pathIn = svgEl('path', { class: 'in', fill: 'none' });
    curveSvg.append(pathOut, pathIn);
    const bezPath = (b: readonly number[]) => {
      const X = (x: number) => 20 + x * 100;
      const Y = (y: number) => 120 - y * 100;
      return `M${X(0)},${Y(0)} C${X(b[0])},${Y(b[1])} ${X(b[2])},${Y(b[3])} ${X(1)},${Y(1)}`;
    };
    const curveLegend = liveText('sc-muted sc-pn-hint', '');
    const curveBtns = CURVES.map((c) =>
      h(
        'button',
        {
          type: 'button',
          role: 'radio',
          class: 'sc-pn-segbtn',
          'aria-checked': 'false',
          'data-value': c.id,
          'data-testid': `curve-pick-${c.id}`,
          title: c.desc,
          on: { click: () => pickCurve(c.id) }
        },
        c.name
      )
    );
    const curveDesc = liveText('sc-muted sc-pn-hint', '');
    const customBox = h(
      'div',
      { class: 'sc-pn-curvecustom', 'data-testid': 'curve-custom', hidden: true },
      kit.slider('power.curveX1', { label: '起點把手 橫向（X1）', min: 0, max: 1, step: 0.01, compact: true, hint: '越大＝一開始越晚加速' }).el,
      kit.slider('power.curveY1', { label: '起點把手 縱向（Y1）', min: -1, max: 2, step: 0.01, compact: true, hint: '負值＝先往反方向退一點再出發' }).el,
      kit.slider('power.curveX2', { label: '終點把手 橫向（X2）', min: 0, max: 1, step: 0.01, compact: true, hint: '越小＝越早開始減速' }).el,
      kit.slider('power.curveY2', { label: '終點把手 縱向（Y2）', min: -1, max: 2, step: 0.01, compact: true, hint: '大於 1＝衝過頭再彈回來' }).el
    );
    function syncCurve() {
      const p = ctx.settings.get().power;
      const r = resolveCurve(p);
      pathIn.setAttribute('d', bezPath(r.bezierIn));
      pathOut.setAttribute('d', bezPath(r.bezierOut));
      (pathOut as unknown as HTMLElement).style.display = r.id === 'custom' ? 'none' : '';
      curveBtns.forEach((b) => {
        const on = b.dataset.value === r.id;
        if (b.getAttribute('aria-checked') !== String(on)) b.setAttribute('aria-checked', String(on));
      });
      customBox.hidden = r.id !== 'custom';
      const info = CURVES.find((c) => c.id === r.id);
      curveDesc.set(info ? info.desc : '');
      curveLegend.set(r.id === 'custom' ? '藍線＝進入與離開共用的曲線（斜虛線＝等速）' : '藍線＝進入待機（縮小）、橘線＝離開待機（放大）；斜虛線＝等速');
    }
    function pickCurve(id: CurveId) {
      const cur = ctx.settings.get().power;
      if (id === 'custom' && cur.transitionCurve !== 'custom') {
        // 從目前這組曲線開始改，不要讓使用者從一條陌生的線重來
        const r = resolveCurve(cur);
        ctx.settings.set({ power: { transitionCurve: 'custom', curveX1: r.bezierIn[0], curveY1: r.bezierIn[1], curveX2: r.bezierIn[2], curveY2: r.bezierIn[3] } });
      } else if (cur.transitionCurve !== id) {
        ctx.settings.set({ power: { transitionCurve: id } });
      }
      saved.ping();
      syncCurve();
    }
    bag.add(ctx.settings.subscribe(syncCurve));
    syncCurve();

    function syncTx() {
      const cur = resolveTransition(ctx.settings.get().power.transition);
      txBtns.forEach((b) => {
        const on = b.dataset.value === cur;
        if (b.getAttribute('aria-checked') !== String(on)) b.setAttribute('aria-checked', String(on));
      });
    }
    function lockPower(lock: boolean) {
      txBtns.forEach((b) => (b.disabled = lock));
      txPreviewBtn.disabled = lock;
      dimBtn.disabled = sleepBtn.disabled = lock;
    }
    function endTxPreview() {
      clearTimeout(txT1);
      clearTimeout(txT2);
      if (!txBusy) return;
      txBusy = false;
      ctx.power.forceMode(null);
      lockPower(false);
      txStatus.set('');
    }
    bag.add(endTxPreview); // 離開分頁 / 關閉後台時一定要把強制模式還原
    function previewTransition() {
      if (txBusy || powerTesting) return;
      txBusy = true;
      lockPower(true);
      const ms = clampTransitionMs(ctx.settings.get().power.transitionMs);
      const noAnim = resolveTransition(ctx.settings.get().power.transition) === 'none';
      const enter = noAnim ? 0 : ms + TRANSITION_SETTLE_MS;
      const hold = noAnim ? 800 : 1000;
      const total = enter + hold + enter + 350;
      txStatus.set('預覽中：進入待機 → 離開待機…');
      ctx.power.forceMode('sleep');
      ctx.admin.peek(total + 200);
      txT1 = setTimeout(() => ctx.power.forceMode(null), enter + hold);
      txT2 = setTimeout(endTxPreview, total);
    }
    function pickTransition(id: (typeof TRANSITIONS)[number]['id']) {
      if (txBusy || powerTesting) return;
      if (ctx.settings.get().power.transition !== id) {
        ctx.settings.set({ power: { transition: id } });
        saved.ping();
      }
      syncTx();
      previewTransition();
    }
    bag.add(ctx.settings.subscribe(syncTx));
    syncTx();

    /* —— 目前狀態說明（休眠排程到底有沒有在作用） —— */
    const sleepStatus = liveText('', '');
    function syncSleepStatus() {
      const p = ctx.settings.get().power;
      const d = new Date();
      const hhmm = `${p2(d.getHours())}:${p2(d.getMinutes())}`;
      const wake = Math.round(TEMP_WAKE_MS / 1000);
      let msg: string;
      if (!p.sleepScheduleEnabled) {
        msg = `目前「關閉」：${p.sleepStart}～${p.sleepEnd} 不會進入待機畫面，整晚都維持平常的打卡畫面（只會依「閒置調暗」變暗）。`;
      } else {
        const inWin = isInSleepWindow(minutesOfDay(Date.now()), parseHHmm(p.sleepStart, 22 * 60), parseHHmm(p.sleepEnd, 7 * 60));
        msg = inWin
          ? `目前「開啟」，現在 ${hhmm} 正在休眠時段（${p.sleepStart}～${p.sleepEnd}）內 → 畫面是待機畫面；有人靠近或碰螢幕會暫時喚醒約 ${wake} 秒，沒事再回到待機。`
          : `目前「開啟」，現在 ${hhmm} 不在休眠時段 → 正常顯示打卡畫面；到 ${p.sleepStart} 會自動進入待機畫面，${p.sleepEnd} 自動恢復。`;
      }
      sleepStatus.set(msg);
    }
    bag.add(ctx.settings.subscribe(syncSleepStatus));
    bag.interval(syncSleepStatus, 30_000);
    syncSleepStatus();

    /* —— 像素微移：放大示範 —— */
    const shiftNote = liveText('sc-muted', '');
    const shiftBtn = h(
      'button',
      {
        class: 'sc-btn',
        type: 'button',
        'data-testid': 'test-shift',
        on: {
          click: () => {
            ctx.power.notifyActivity('touch');
            ctx.kiosk.hideConfirm();
            const d = ctx.power.previewPixelShift?.(10, 4000);
            ctx.admin.peek(4400);
            shiftNote.set(d ? `示範：時間/日期往右下移 ${d.dx}px（實際微移只有 ${ctx.settings.get().power.pixelShiftPx}px），4 秒後自動回位` : '');
          }
        }
      },
      '放大示範像素微移 4 秒'
    );

    const block = (id: string, title: string, intro: string, ...children: Node[]) =>
      h('section', { class: 'sc-pn-block', 'data-block': id }, h('h4', { class: 'sc-pn-block-title' }, title), h('p', { class: 'sc-pn-block-intro' }, intro), ...children);

    const powerSec = fold(
      'st-power',
      '待機與省電',
      [
        foldDesc('讓店裡這台機器在沒人時省電、夜裡不亮、不留殘影。下面每一張卡片管不同的事，彼此互不影響。'),

        groupCard(
          'standby',
          '待機與省電',
          '沒人的時候怎麼省電：先變暗，到了夜間時段再改成待機畫面。',
          block(
          'dim',
          '① 閒置調暗｜沒人時把畫面變暗',
          '一段時間沒有人靠近、也沒人碰螢幕，就在畫面蓋一層半透明的黑色，省電、也減少烙印。有人靠近或碰螢幕，立刻恢復全亮。（全天都有效）',
          fieldGrid(
            kit.sw('power.dimEnabled', { label: '閒置自動調暗', hint: '沒人靠近、沒人碰螢幕一段時間後，把畫面變暗' }).el,
            kit.slider('power.idleDimMin', { label: '閒置幾分鐘後調暗', min: 1, max: 60, step: 1, unit: '分鐘', recommend: '2–5' }).el,
            kit.slider('power.dimBrightnessPct', { label: '調暗後亮度', min: 5, max: 60, step: 1, unit: '%', recommend: '10–30', hint: '數字越小越暗' }).el
          )
        ),
        block(
          'sleep',
          '② 夜間休眠｜下班時段改成待機畫面',
          '「休眠排程」＝你指定一個時段（例：22:00～07:00），這段時間店裡通常沒人，畫面就不再顯示完整的打卡畫面，改成幾乎全黑、只留一個暗暗的時鐘（待機畫面）。開啟＝每天這個時段自動進入待機；關閉＝不管幾點都維持平常畫面（只靠上面的「閒置調暗」）。時段內有人靠近或碰螢幕，仍會暫時喚醒讓人打卡。',
          h('div', { class: 'sc-pn-status', 'data-testid': 'sleep-status', role: 'status' }, sleepStatus.el),
          fieldGrid(
            kit.sw('power.sleepScheduleEnabled', { label: '啟用休眠排程', hint: '關閉＝整晚維持平常畫面' }).el,
            h(
              'div',
              { class: 'sc-pn-field' },
              h('span', { class: 'name' }, '休眠時段（可跨午夜，例：22:00 → 07:00）'),
              h(
                'div',
                { class: 'sc-pn-pair' },
                kit.text('power.sleepStart', { label: '開始', type: 'time', normalize: (r) => (/^\d{1,2}:\d{2}$/.test(r) ? r : null) }).el,
                kit.text('power.sleepEnd', { label: '結束', type: 'time', normalize: (r) => (/^\d{1,2}:\d{2}$/.test(r) ? r : null) }).el
              )
            ),
            kit.sw('power.sleepShowClock', { label: '待機畫面保留微弱時鐘', hint: '關閉＝全黑，什麼都不顯示' }).el,
            adv(kit.sw('power.sleepShowSeconds', { label: '待機時鐘也顯示秒數', hint: '秒數大小與外面「外觀」裡的「秒數大小」同步（目前一起連動，不需另外設定）。開啟後待機時鐘每秒更新一次；需先開啟上一項「保留微弱時鐘」' }).el),
            adv(h(
              'div',
              { class: 'sc-pn-field' },
              kit.slider('power.sleepClockScale', {
                label: '待機時鐘大小',
                min: 0.5,
                max: 6,
                step: 0.1,
                unit: '×',
                recommend: '1.5–3',
                hint: '待機畫面正中間時間的大小（1 = 舊版大小）；過大時會自動縮小，不會超出畫面'
              }).el,
              pvBox
            ))
          )
        ),
        fieldGrid(kit.sw('power.wakeLock', { label: '螢幕恆亮', hint: '防止系統自動把螢幕關掉；仍建議同時在手機系統設定關閉自動休眠' }).el)
        ),

        adv(groupCard(
          'anim',
          '動畫（轉場）',
          '進入、離開待機畫面的那一下怎麼切換（只管「怎麼動」，不管「何時休眠」）。',
          block(
          'anim',
          '③ 待機動畫｜進入、離開待機畫面時怎麼切換',
          '只在「進入夜間休眠」和「被喚醒回到打卡畫面」的那一下播放。進入＝畫面縮小收起，離開＝由小放大進入。這一塊只管「怎麼動」，不影響「何時休眠」（那是上一塊）。',
          h('div', { class: 'sc-pn-field', 'data-path': 'power.transition' }, h('span', { class: 'name' }, '動畫款式'), h('div', { class: 'sc-pn-txgrid', role: 'radiogroup', 'aria-label': '待機轉場動畫' }, ...txBtns)),
          fieldGrid(kit.slider('power.transitionMs', { label: '動畫時長', min: 300, max: 1500, step: 50, unit: '毫秒', recommend: '500–900', hint: '整個動畫跑多久（只管長短）；選「無動畫」時無作用' }).el),
          h(
            'div',
            { class: 'sc-pn-field', 'data-path': 'power.transitionCurve' },
            h('span', { class: 'name' }, '動畫曲線（曲率）'),
            h('div', { class: 'sc-muted sc-pn-hint' }, '曲線決定「速度怎麼變化」：同樣跑 0.7 秒，可以是慢慢起步再加速、一開始就很快再慢慢停、或是衝過頭再彈回來。覺得動畫「粗糙」多半是曲線問題，換一組試試。'),
            h('div', { class: 'sc-pn-seg', role: 'radiogroup', 'aria-label': '動畫曲線' }, ...curveBtns),
            h('div', { class: 'sc-pn-curvewrap' }, curveSvg as unknown as Node, h('div', {}, curveDesc.el, curveLegend.el)),
            customBox
          ),
          h('div', { class: 'sc-pn-actions' }, txPreviewBtn, txStatus.el, h('span', { class: 'sc-muted' }, '點選款式會自動預覽；改曲線或時長後按左邊按鈕再看一次（預覽時後台暫時隱藏）'))
        ))),

        adv(groupCard(
          'antiburn',
          '防烙印',
          '避免螢幕長時間顯示同一個畫面而留下殘影：讓時間、日期每隔幾分鐘悄悄移動幾個像素。',
          block(
          'shift',
          '④ 防烙印｜讓畫面慢慢偷偷移動',
          '手機螢幕如果長時間在同一個位置顯示同樣的東西，可能留下殘影（烙印）。開啟後，時間/日期會每隔幾分鐘悄悄往隨機方向移動幾個像素，讓同一個像素不會一直亮著。幅度很小是正常的，肉眼幾乎看不出來，不影響閱讀。',
          fieldGrid(
            kit.sw('power.pixelShiftEnabled', { label: '像素微移' }).el,
            kit.slider('power.pixelShiftIntervalMin', { label: '微移間隔', min: 1, max: 30, step: 1, unit: '分鐘', recommend: '5–10' }).el,
            kit.slider('power.pixelShiftPx', { label: '微移幅度', min: 1, max: 8, step: 1, unit: 'px', recommend: '2–4' }).el
          )
        ))),

        adv(groupCard(
          'test',
          '效果測試',
          '不用等到半夜：按一下就能看到調暗、休眠、防烙印實際長什麼樣子。',
          block(
          'test',
          '⑤ 效果測試｜按下去會看到什麼',
          '「測試調暗」「測試休眠」會真的把畫面切成該狀態 5 秒（跟夜裡實際看到的完全一樣，不是縮小版），後台會暫時隱藏，5 秒後自動回來。像素微移平常只動幾個像素、看不太出來，所以另外給「放大示範」：把位移放大 10 倍讓你看清楚方向與感覺，4 秒後回位（只是示範，實際幅度仍是上面設定的值）。',
          h('div', { class: 'sc-pn-actions' }, dimBtn, sleepBtn, shiftBtn, shiftNote.el)
        ))
        )
      ],
      { defaultOpen: getAdminMode() === 'simple' }
    );

    /* ─────────────── 5. 管理與進階 ─────────────── */
    const pinState = liveText('sc-badge', '');
    const pinInfo = liveText('sc-muted', '');
    const setPinBtn = h('button', { class: 'sc-btn', type: 'button', 'data-testid': 'pin-set' }, '設定 PIN');
    const clearPinBtn = h('button', { class: 'sc-btn', type: 'button', 'data-testid': 'pin-clear' }, '清除 PIN');
    function syncPin() {
      const has = !!ctx.settings.get().admin.pin;
      pinState.set(has ? '已設定' : '未設定');
      pinState.el.className = `sc-badge ${has ? 'ok' : 'warn'}`;
      pinInfo.set(has ? '進入後台需輸入 PIN（內容不會顯示）' : '目前任何人長按都能進入後台');
      setPinBtn.textContent = has ? '變更 PIN' : '設定 PIN';
      clearPinBtn.hidden = !has;
    }
    const unsubPin = ctx.settings.subscribe(syncPin);
    bag.add(unsubPin);
    setPinBtn.addEventListener('click', async () => {
      const v = await pinModal();
      if (v === null) return;
      ctx.settings.set({ admin: { pin: v } });
      saved.ping();
      toast('已設定管理 PIN', 'ok');
    });
    clearPinBtn.addEventListener('click', async () => {
      const ok = await confirmBox({ title: '清除管理 PIN？', body: '清除後任何人長按都能進入後台。', confirmText: '清除', danger: true });
      if (!ok) return;
      ctx.settings.set({ admin: { pin: '' } });
      saved.ping();
      toast('已清除 PIN', 'ok');
    });

    // 匯出 / 匯入
    const importMsg = h('div', { class: 'sc-pn-result', hidden: true, role: 'status', 'data-testid': 'import-msg' });
    const importMsgT = textRef('');
    importMsg.append(importMsgT.node);
    const showImportMsg = (kind: 'ok' | 'err', text: string) => {
      importMsg.hidden = false;
      importMsg.className = `sc-pn-result ${kind}`;
      importMsgT.set(text);
    };
    async function applyImport(text: string) {
      if (!text.trim()) {
        showImportMsg('err', '沒有內容可匯入');
        return;
      }
      try {
        JSON.parse(text);
      } catch (e) {
        showImportMsg('err', `匯入失敗，目前設定未變更。原因：JSON 格式錯誤（${e instanceof Error ? e.message : String(e)}）`);
        return;
      }
      const go = await confirmBox({ title: '匯入並覆蓋設定？', body: '檔案中的設定會覆蓋目前值（檔案沒有的欄位維持不變；匯出檔不含 PIN，匯入不會洗掉它）。', confirmText: '匯入' });
      if (!go) return;
      const before = ctx.settings.get();
      const res = ctx.settings.importJSON(text);
      if (!res.ok) {
        if (ctx.settings.get() !== before) ctx.settings.replace(before); // 保險：失敗不得改動現有設定
        showImportMsg('err', `匯入失敗，目前設定未變更。原因：${res.error}`);
        return;
      }
      showImportMsg('ok', '匯入成功，設定已套用。');
      saved.ping();
    }
    const fileInput = h('input', { type: 'file', accept: '.json,application/json', hidden: true, 'data-testid': 'import-file' });
    fileInput.addEventListener('change', async () => {
      const f = fileInput.files?.[0];
      fileInput.value = '';
      if (!f) return;
      try {
        await applyImport(await f.text());
      } catch (e) {
        showImportMsg('err', `讀取檔案失敗：${e instanceof Error ? e.message : String(e)}`);
      }
    });
    const pasteArea = h('textarea', { class: 'sc-textarea', placeholder: '把設定 JSON 貼在這裡…', spellcheck: false, 'data-testid': 'import-text' });
    const pasteWrap = h(
      'div',
      { hidden: true, style: 'margin-top:8px' },
      pasteArea,
      h('div', { class: 'sc-pn-actions', style: 'margin-top:8px' }, h('button', { class: 'sc-btn sc-btn-primary', type: 'button', 'data-testid': 'import-apply', on: { click: () => void applyImport(pasteArea.value) } }, '套用貼上的設定'))
    );

    const exportBtn = h(
      'button',
      {
        class: 'sc-btn',
        type: 'button',
        'data-testid': 'export-settings',
        on: {
          click: () => {
            downloadText(`faceclock-settings-${stamp()}.json`, ctx.settings.exportJSON(), 'application/json');
            toast('已匯出設定（不含 PIN）', 'ok');
          }
        }
      },
      '匯出設定'
    );
    const importBtn = h('button', { class: 'sc-btn', type: 'button', on: { click: () => fileInput.click() } }, '選擇檔案匯入');
    const pasteBtn = h('button', { class: 'sc-btn sc-btn-ghost', type: 'button', 'data-testid': 'import-toggle', on: { click: () => (pasteWrap.hidden = !pasteWrap.hidden) } }, '或貼上 JSON');

    const resetBtn = h(
      'button',
      {
        class: 'sc-btn sc-btn-danger',
        type: 'button',
        'data-testid': 'reset-all',
        on: {
          click: async () => {
            const ok = await confirmBox({
              title: '重設為預設值？',
              body: ['所有設定（外觀、版面、辨識參數、電源與管理 PIN）都會還原成出廠預設。', h('br'), '員工與打卡資料不受影響。此動作無法復原。'],
              confirmText: '確定重設',
              danger: true
            });
            if (!ok) return;
            ctx.settings.reset();
            document.documentElement.dataset.theme = ctx.settings.get().theme;
            saved.ping();
            toast('已重設為預設值', 'ok');
          }
        }
      },
      '重設為預設'
    );

    const adminSec = fold(
      'st-admin',
      '管理與安全',
      [
        foldDesc('誰能進後台、設定備份與還原、清除設定。一般日常用不到。'),
        h('div', { class: 'sc-pn-sub' }, '管理 PIN'),
        h('div', { class: 'sc-pn-actions' }, pinState.el, pinInfo.el),
        h('div', { class: 'sc-pn-actions' }, setPinBtn, clearPinBtn),
        h('hr', { class: 'sc-pn-sep' }),
        fieldGrid(
          kit.slider('admin.longPressMs', { label: '進入後台的長按時間', min: 1000, max: 8000, step: 100, unit: '毫秒', recommend: '2000–4000', hint: '太短容易被路人誤觸', note: (v) => `約 ${(v / 1000).toFixed(1)} 秒` }).el,
          kit.slider('behavior.dayStartHour', { label: '每日換日時間', min: 0, max: 12, step: 1, unit: '點', hint: '此時間以前的打卡仍算「前一天」（影響今天第一筆 = 上班的判斷）' }).el
        ),
        h('hr', { class: 'sc-pn-sep' }),
        h('div', { class: 'sc-pn-sub' }, '設定備份'),
        h('div', { class: 'sc-pn-actions' }, exportBtn, importBtn, pasteBtn, fileInput),
        pasteWrap,
        importMsg,
        h('hr', { class: 'sc-pn-sep' }),
        h('div', { class: 'sc-pn-sub' }, '危險區'),
        h('div', { class: 'sc-pn-actions' }, resetBtn)
      ],
      { defaultOpen: false }
    );
    syncPin();
    // 待機摺疊區標題：簡易只露出「待機與省電」；進階再補「動畫・防烙印・效果測試」
    powerSec.querySelector('summary .t')?.append(adv(h('small', {}, '＋動畫、防烙印、效果測試')));

    /* ─────────────── 組裝 ─────────────── */
    const root = h(
      'div',
      { class: 'sc-pn-root', 'data-testid': 'tab-settings' },
      tabHead('外觀與行為', saved.el),
      banner('info', h('span', {}, '所有變更都會', h('b', {}, '立即套用並自動儲存'), '。', adv(h('span', {}, '想直接看效果，可在「版面微調」按預覽。')))),
      simpleModeNote('目前是「簡易」模式：只顯示日常會用到的設定。要調動畫、防烙印、版面、備份等，請切到「進階」。'),
      appearance,
      confirmSec,
      adv(layoutSec),
      powerSec,
      adv(adminSec)
    );
    container.append(root);

    return () => {
      bag.dispose();
      root.remove();
    };
  }
};
