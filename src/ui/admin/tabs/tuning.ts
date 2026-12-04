/**
 * 後台「辨識調參」分頁：現場校正光線 / 角度 / 靈敏度的核心工具。
 *
 * 版面：左側（寬螢幕時黏住）即時預覽 + 閘門狀態 + 保持進度 + 三條件燈號與即時診斷（✓／✗＋數值＋白話一句，locked 也不消失）；
 *       手機直向（窄螢幕）改成預覽在上、狀態在下堆疊；
 *       右側光線檢測 + 各項參數（滑桿旁邊就是對應的即時儀表條，調整時能直接看到效果）。
 *
 * 效能守則（低階裝置）：
 *  - telemetry 約 5Hz，只改 Text.data（characterData）與 style（left/width/transform），不重建 DOM。
 *  - 光線檢測每 ~1 秒一次，縮到 32×24 離屏 canvas 取樣（不是每幀）。
 *  - 預覽元素（video/canvas）是 recognition 的，只搬進來顯示，卸載時還原位置，絕不 stop 它。
 */
import type { AdminTab, AppContext, DeepPartial, GateState, RecognitionTelemetry, Settings } from '../../../contracts';
import { DEFAULT_SETTINGS } from '../../../config/defaults';
import { h } from '../ui-kit';
import { createBackendControl, createFpsCapNote, createPerfControls, createPerfEntryCard } from './panels/perf-controls';
import { Bag, adv, clamp, confirmBox, createKit, getAdminMode, liveText, meter, onAdminMode, savedIndicator, setAttr, simpleModeNote, simpleOnly, statusBadge, tabHead, textRef, toggleClass } from './panels/controls';
import { LIGHT_ADVICE, LIGHT_LABEL, analyzeLight, type LightState } from './panels/light';
import { DEFAULT_GATE_EYE_ASYMMETRY_MAX } from '../../../recognition/eye-check';
import { DEFAULT_EYE_MIN_CONTRAST } from '../../../recognition/eye-visibility';
import { LockedAbsenceTracker, deriveGateDiagnosis, type GateCheckKey, type GateDiagnosis } from '../../../recognition/detect-stage';
import { createGateChecks } from '../../detect/gate-checks';

const GATE_LABEL: Record<GateState, string> = {
  'no-face': '無人臉',
  far: '太遠',
  'not-frontal': '非正臉',
  'eyes-closed': '閉眼',
  'not-gazing': '未注視',
  holding: '穩定維持中',
  matching: '比對中',
  locked: '已打卡・等待離開'
};
const GATE_CLASS: Record<GateState, string> = {
  'no-face': '',
  far: 'warn',
  'not-frontal': 'warn',
  'eyes-closed': 'warn',
  'not-gazing': 'warn',
  holding: 'holding',
  matching: 'matching',
  locked: 'locked'
};
const GATE_TITLE: Record<GateState, string> = {
  'no-face': '畫面中沒有偵測到人臉',
  far: '有臉但太小（太遠），或多人同框',
  'not-frontal': '臉沒有正對鏡頭（左右轉頭／低頭抬頭／歪頭超標）',
  'eyes-closed': '眼睛沒睜開或看不到眼睛',
  'not-gazing': '正臉睜眼，但眼睛沒有看著鏡頭',
  holding: '三條件都成立，正在累計穩定維持的時間（滿了才會進比對）',
  matching: '保持夠久，正在比對',
  locked: '已打過卡，等臉離開鏡頭後才會重新偵測（冷卻中，不是辨識壞了；冷卻期間三條件成立也不會再打卡）。三條件即時狀態看下方。'
};
const LIGHT_BADGE: Record<LightState, 'ok' | 'warn' | 'err'> = { ok: 'ok', dark: 'warn', bright: 'warn', backlit: 'err' };

/** 還原「辨識調參」頁上的所有參數（不動相機來源/解析度） */
const TUNED_KEYS = [
  'detectFps',
  'idleDetectFps',
  'matchThreshold',
  'matchMargin',
  'minFaceSizePct',
  'maxYawDeg',
  'maxPitchDeg',
  'maxRollDeg',
  'earMin',
  'gazeMaxOffset',
  'gazeHoldMs',
  'graceMs',
  'rearmAbsentMs',
  'unknownCooldownMs',
  'backend',
  'maxLoadPct',
  'boostOnFace'
] as const;

function elementSelfMirrored(el: Element): boolean {
  try {
    const tf = getComputedStyle(el).transform;
    if (!tf || tf === 'none') return false;
    const m = /matrix\(([^)]+)\)/.exec(tf);
    return !!m && parseFloat(m[1].split(',')[0]) < 0;
  } catch {
    return false;
  }
}

export const tuningTab: AdminTab = {
  id: 'tuning',
  title: '辨識調參',
  icon: '🎯',
  mount(container: HTMLElement, ctx: AppContext) {
    const bag = new Bag();
    const saved = savedIndicator();
    bag.add(saved.dispose);
    const kit = createKit(ctx.settings, saved.ping);
    bag.add(kit.dispose);
    const rec = () => ctx.settings.get().recognition;

    /* ───────────── 儀表條（放在對應參數的滑桿下方） ───────────── */
    const mYaw = meter({ label: 'Yaw', min: -45, max: 45, zoneFrom: -rec().maxYawDeg, zoneTo: rec().maxYawDeg, unit: '°', title: '左右轉頭（綠區＝容許範圍）' });
    const mPitch = meter({ label: 'Pitch', min: -45, max: 45, zoneFrom: -rec().maxPitchDeg, zoneTo: rec().maxPitchDeg, unit: '°', title: '上下點頭（綠區＝容許範圍）' });
    const mRoll = meter({ label: 'Roll', min: -45, max: 45, zoneFrom: -rec().maxRollDeg, zoneTo: rec().maxRollDeg, unit: '°', title: '歪頭（綠區＝容許範圍）' });
    const mEarL = meter({ label: 'L', min: 0, max: 0.5, zoneFrom: rec().earMin, zoneTo: 0.5, decimals: 2, title: '左眼睜眼比 EAR（綠區＝算睜眼）' });
    const mEarR = meter({ label: 'R', min: 0, max: 0.5, zoneFrom: rec().earMin, zoneTo: 0.5, decimals: 2, title: '右眼睜眼比 EAR（綠區＝算睜眼）' });
    const mGaze = meter({ label: '偏移', min: 0, max: 1, zoneFrom: 0, zoneTo: rec().gazeMaxOffset, decimals: 2, title: '視線偏離鏡頭（0＝正視；綠區＝容許）' });
    const mSize = meter({ label: '臉高', min: 0, max: 100, zoneFrom: rec().minFaceSizePct, zoneTo: 100, unit: '%', decimals: 0, title: '臉框高度占畫面%（綠區＝夠近）' });
    const mScore = meter({ label: '分數', min: 0, max: 1, zoneFrom: rec().matchThreshold, zoneTo: 1, decimals: 2, title: '最近一次比對的相似度（綠區＝達門檻）' });
    const fpsLine = liveText('sc-muted sc-mono', '實際：—');

    /* ───────────── 左側：即時預覽與狀態 ───────────── */
    const pvInner = h('div', { class: 'sc-pn-pv-inner' });
    const pvEmpty = h('div', { class: 'sc-pn-pv-empty' }, '尚無相機預覽（辨識尚未啟動或相機被占用）');
    const faceBox = h('div', { class: 'sc-pn-facebox', 'data-testid': 'face-box' });
    pvInner.append(faceBox);
    const minBar = h('div', { class: 'sc-pn-minbar', title: '最小臉高（太遠的判定線）' });
    const pv = h('div', { class: 'sc-pn-pv', 'data-testid': 'tuning-preview' }, pvEmpty, pvInner, minBar, h('div', { class: 'sc-pn-pvlabel' }, '虛線＝最小臉高'));

    const gateChipT = textRef('—');
    const gateChip = h('div', { class: 'chip', 'data-testid': 'gate-chip' });
    gateChip.append(gateChipT.node);

    const lampMarks = {} as Record<GateCheckKey, ReturnType<typeof textRef>>;
    const mkLamp = (key: GateCheckKey, name: string) => {
      const mark = textRef('✗');
      lampMarks[key] = mark;
      return h('div', { class: 'sc-pn-lamp', 'data-check': key }, h('i'), name, h('b', { class: 'mk', 'aria-hidden': 'true' }, mark.node));
    };
    const lampFrontal = mkLamp('frontal', '正臉');
    const lampEyes = mkLamp('eyes', '睜眼');
    const lampGaze = mkLamp('gaze', '視線');
    const lamps = h('div', { class: 'sc-pn-lamps', 'data-testid': 'lamps' }, lampFrontal, lampEyes, lampGaze);
    // 三條件即時診斷：任何閘門狀態（含 locked / 無人臉）都常駐顯示 ✓／✗＋數值＋白話一句
    const gc = createGateChecks();
    gc.el.classList.add('sc-pn-gc');
    // 橫向手機（寬但矮）時，黏住的左欄放不下診斷面板：改在右欄最上方放一份（CSS 依視窗擇一顯示）
    const gcWide = createGateChecks('gatew');
    gcWide.el.classList.add('sc-pn-gc');
    const absence = new LockedAbsenceTracker();
    let lastTel: RecognitionTelemetry | null = null;
    function diagnose(): GateDiagnosis {
      const r = rec();
      return deriveGateDiagnosis({
        telemetry: lastTel,
        limits: {
          maxYawDeg: r.maxYawDeg,
          maxPitchDeg: r.maxPitchDeg,
          maxRollDeg: r.maxRollDeg,
          earMin: r.earMin,
          eyeAsymmetryMax: r.gateEyeAsymmetryMax ?? DEFAULT_GATE_EYE_ASYMMETRY_MAX,
          gazeMaxOffset: r.gazeMaxOffset,
          minFaceSizePct: r.minFaceSizePct,
          rearmAbsentMs: r.rearmAbsentMs,
          eyeMinContrast: r.eyeMinContrast ?? DEFAULT_EYE_MIN_CONTRAST
        },
        lockedAbsentMs: absence.absentMs(Date.now()),
        gazeHoldMs: r.gazeHoldMs,
        nowMs: Date.now()
      });
    }
    const lampEls: Record<GateCheckKey, HTMLElement> = { frontal: lampFrontal, eyes: lampEyes, gaze: lampGaze };
    function renderDiag() {
      const d = diagnose();
      gc.update(d);
      gcWide.update(d);
      // 燈號與 ✓／✗ 同一個來源（diagnosis）：資料過期 / 沒有人臉 → 灰；成立 → 綠；不成立 → 紅（✗）
      for (const c of d.checks) {
        lampMarks[c.key].set(c.mark);
        toggleClass(lampEls[c.key], 'on', c.state === 'ok');
        toggleClass(lampEls[c.key], 'na', c.state === 'na');
      }
    }

    const stat = (k: string, init = '—') => {
      const v = liveText('v', init);
      return { el: h('div', { class: 'sc-pn-stat' }, h('span', { class: 'k' }, k), v.el), set: v.set };
    };
    const sFps = stat('FPS');
    const sInf = stat('推論');
    const sBackend = stat('後端');
    const sFaces = stat('臉數');
    const sSize = stat('臉框');
    const sEar = stat('EAR');
    const stats = h('div', { class: 'sc-pn-stats' }, sFps.el, sInf.el, sBackend.el, sFaces.el, sSize.el, sEar.el);

    const matchName = liveText('v', '—');
    const matchScore = liveText('sc-mono', '');
    const matchRow = h('div', { class: 'sc-pn-match', title: '最近一次比對的最佳候選與分數' }, h('span', { class: 'k' }, '最近比對'), h('span', { class: 'v' }, matchName.el, ' ', matchScore.el));

    const live = h('aside', { class: 'sc-pn-live', 'data-testid': 'tuning-live' }, pv, h('div', { class: 'sc-pn-gate' }, gateChip), lamps, adv(gc.el), adv(matchRow));
const statsCard = adv(h('section', { class: 'sc-card', 'data-testid': 'tuning-stats' }, h('h3', { class: 'sc-card-title' }, '即時數據'), stats));

    /* ───────────── 預覽元素搬進來 / 還原 ───────────── */
    let pvEl: HTMLVideoElement | HTMLCanvasElement | null = null;
    let origParent: Node | null = null;
    let origNext: Node | null = null;
    let origStyle: string | null = null;
    let codeFlip = false; // 臉框是否需要自己做水平翻轉

    function applyMirror() {
      if (!pvEl) return;
      const want = rec().camera.mirror;
      const self = elementSelfMirrored(pvEl);
      toggleClass(pvInner, 'mirror', want && !self);
      codeFlip = self;
    }
    function attachPreview() {
      const el = ctx.recognition.getPreviewElement();
      if (!el || el === pvEl) return;
      pvEl = el;
      el.addEventListener('pause', onPvPause);
      origParent = el.parentNode;
      origNext = el.nextSibling;
      origStyle = el.getAttribute('style');
      pvInner.prepend(el);
      pvEmpty.hidden = true;
      applyMirror();
      keepPlaying(el);
    }
    /**
     * 把 <video> 從文件移除再插入會被瀏覽器「暫停」（HTML 規格），不主動 play() 畫面就會凍結；
     * 辨識另有隱藏的 video 在跑，所以才會「數據在動、預覽卻卡住」。搬進來/搬回去都要接著播，並監聽 pause 立刻接回。
     */
    function keepPlaying(el: HTMLVideoElement | HTMLCanvasElement) {
      if (!(el instanceof HTMLVideoElement)) return;
      if (el.paused) void el.play().catch(() => undefined);
    }
    const onPvPause = () => {
      if (pvEl) keepPlaying(pvEl);
    };
    function detachPreview() {
      const el = pvEl;
      if (!el) return;
      pvEl = null;
      el.removeEventListener('pause', onPvPause);
      if (origStyle === null) el.removeAttribute('style');
      else el.setAttribute('style', origStyle);
      if (origParent && origParent.isConnected) origParent.insertBefore(el, origNext && origNext.parentNode === origParent ? origNext : null);
      else el.remove();
      keepPlaying(el);
    }
    attachPreview();
    bag.add(detachPreview);

    /* ───────────── 即時數據（只改文字節點 / style） ───────────── */
    const candNames = new Map<string, string>();
    let candPending = '';
    let lastRender = 0;
    let lastBox = '';
    let lastCand: string | undefined;
    let lastScoreVal: number | undefined;

    function renderMatch(t: RecognitionTelemetry) {
      const id = t.lastCandidateId;
      if (t.lastScore === undefined) {
        matchName.set('—');
        matchScore.set('');
        mScore.setValue(null);
        return;
      }
      const name = id ? candNames.get(id) : undefined;
      if (id && name === undefined && candPending !== id) {
        candPending = id;
        void ctx.db
          .getEmployee(id)
          .then((e) => {
            candNames.set(id, e ? e.alias?.trim() || e.name : '（已刪除的員工）');
            lastCand = undefined; // 下一次 telemetry 重畫
          })
          .catch(() => candNames.set(id, '（讀取失敗）'))
          .finally(() => {
            if (candPending === id) candPending = '';
          });
      }
      const thr = rec().matchThreshold;
      matchName.set(id ? (name ?? '…') : '未登錄');
      matchScore.set(`${t.lastScore.toFixed(2)} ${t.lastScore >= thr ? '≥' : '<'} ${thr.toFixed(2)}`);
      mScore.setValue(t.lastScore);
    }

    function onTelemetry(t: RecognitionTelemetry) {
      lastTel = t;
      absence.update(t, rec().minFaceSizePct, Date.now());
      const now = performance.now();
      if (now - lastRender < 90) return; // 最多 ~11Hz（實際約 5Hz）
      lastRender = now;
      const r = rec();
      // 閘門
      const label = GATE_LABEL[t.gateState] ?? t.gateState;
      gateChipT.set(label);
      if (gateChip.title !== GATE_TITLE[t.gateState]) gateChip.title = GATE_TITLE[t.gateState] ?? '';
      const cls = `chip ${GATE_CLASS[t.gateState] ?? ''}`.trim();
      if (gateChip.className !== cls) gateChip.className = cls;
      // 保持進度（穩定維持中 N / M 毫秒）、燈號、✓／✗ 都在 renderDiag（狀態流程面板內）
      renderDiag();
      // 數據
      sFps.set(t.fps.toFixed(1));
      sInf.set(`${t.inferenceMs.toFixed(0)} ms`);
      sBackend.set(t.backend || '—');
      sFaces.set(String(t.faceCount));
      sSize.set(t.faceCount ? `${t.faceSizePct.toFixed(0)}%` : '—');
      sEar.set(t.faceCount ? ((t.earL + t.earR) / 2).toFixed(2) : '—');
      fpsLine.set(`實際：${t.fps.toFixed(1)} 幀/秒 · 推論 ${t.inferenceMs.toFixed(0)} ms`);
      // 儀表條（沒有臉就清空游標）
      const has = t.faceCount > 0;
      mYaw.setValue(has ? t.yawDeg : null);
      mPitch.setValue(has ? t.pitchDeg : null);
      mRoll.setValue(has ? t.rollDeg : null);
      mEarL.setValue(has ? t.earL : null);
      mEarR.setValue(has ? t.earR : null);
      mGaze.setValue(has ? t.gazeOffset : null);
      mSize.setValue(has ? t.faceSizePct : null);
      // 最近比對
      if (t.lastCandidateId !== lastCand || t.lastScore !== lastScoreVal) {
        lastCand = t.lastCandidateId;
        lastScoreVal = t.lastScore;
        renderMatch(t);
      }
      // 臉框
      const b = has ? ctx.recognition.getLastFaceBox() : null;
      let key = '';
      if (b) {
        const x = codeFlip ? 1 - b.x - b.w : b.x;
        key = `${(x * 100).toFixed(1)}|${(b.y * 100).toFixed(1)}|${(b.w * 100).toFixed(1)}|${(b.h * 100).toFixed(1)}`;
        if (key !== lastBox) {
          faceBox.style.left = `${(x * 100).toFixed(1)}%`;
          faceBox.style.top = `${(b.y * 100).toFixed(1)}%`;
          faceBox.style.width = `${(b.w * 100).toFixed(1)}%`;
          faceBox.style.height = `${(b.h * 100).toFixed(1)}%`;
        }
      }
      lastBox = key;
      toggleClass(faceBox, 'on', !!b);
      // 臉框只有「穩定維持中／比對中」才用綠；已打卡・等待離開（冷卻）不是綠，避免被誤認成可以打卡
      toggleClass(faceBox, 'good', !!b && (t.gateState === 'holding' || t.gateState === 'matching'));
    }
    bag.add(ctx.recognition.onTelemetry(onTelemetry));

    /* 設定改變：綠區、最小臉高線、鏡像 */
    function applySettingsVisuals() {
      const r = rec();
      mYaw.setZone(-r.maxYawDeg, r.maxYawDeg);
      mPitch.setZone(-r.maxPitchDeg, r.maxPitchDeg);
      mRoll.setZone(-r.maxRollDeg, r.maxRollDeg);
      mEarL.setZone(r.earMin, 0.5);
      mEarR.setZone(r.earMin, 0.5);
      mGaze.setZone(0, r.gazeMaxOffset);
      mSize.setZone(r.minFaceSizePct, 100);
      mScore.setZone(r.matchThreshold, 1);
      const hPct = clamp(r.minFaceSizePct, 0, 100);
      minBar.style.height = `${hPct}%`;
      minBar.style.marginTop = `${-hPct / 2}%`;
      applyMirror();
      renderDiag();
    }
    applySettingsVisuals();
    bag.add(ctx.settings.subscribe(applySettingsVisuals));

    /* ───────────── 光線檢測（每秒一次，32×24 取樣） ───────────── */
    const lightCanvas = document.createElement('canvas');
    lightCanvas.width = 32;
    lightCanvas.height = 24;
    const lightCtx = lightCanvas.getContext('2d', { willReadFrequently: true });
    const lightBadge = statusBadge('', '等待畫面…');
    const lightMark = h('div', { class: 'mk' });
    lightMark.style.left = '0%';
    const lightNums = liveText('sc-muted sc-mono', '—');
    const lightAdvice = liveText('', '尚無畫面可分析。');
    let lastLightState: LightState | null = null;
    let lastMarkLeft = '';
    function lightTick() {
      const el = pvEl;
      if (!el || !lightCtx || document.hidden) return;
      if (el instanceof HTMLVideoElement && (el.readyState < 2 || el.videoWidth === 0)) return;
      if (el instanceof HTMLCanvasElement && (el.width === 0 || el.height === 0)) return;
      try {
        lightCtx.drawImage(el, 0, 0, 32, 24);
        const data = lightCtx.getImageData(0, 0, 32, 24).data;
        const res = analyzeLight(data, 32, 24, ctx.recognition.getLastFaceBox());
        if (res.state !== lastLightState) {
          lastLightState = res.state;
          lightBadge.set(LIGHT_BADGE[res.state], LIGHT_LABEL[res.state]);
          lightAdvice.set(LIGHT_ADVICE[res.state]);
          lightCard.dataset.state = res.state;
        }
        const left = `${((res.mean / 255) * 100).toFixed(0)}%`;
        if (left !== lastMarkLeft) {
          lastMarkLeft = left;
          lightMark.style.left = left;
        }
        lightNums.set(`平均 ${res.mean.toFixed(0)} · 中心 ${res.center.toFixed(0)} · 邊緣 ${res.edge.toFixed(0)}${res.face !== null ? ` · 臉部 ${res.face.toFixed(0)}` : ''}`);
      } catch {
        /* 偶發的 drawImage 失敗（元素尚未就緒）直接略過 */
      }
    }
    const lightCard = h(
      'section',
      { class: 'sc-card sc-adv-only', 'data-testid': 'light-card' },
      h('h3', { class: 'sc-card-title' }, '光線檢測'),
      h(
        'div',
        { class: 'sc-pn-light' },
        h('span', { class: 'sc-muted' }, '判定'),
        lightBadge.el,
        h('span', { class: 'sc-muted' }, '亮度'),
        h('div', {}, h('div', { class: 'sc-pn-lightbar' }, lightMark), h('div', {}, lightNums.el))
      ),
      h('div', { class: 'sc-pn-hint', style: 'margin-top:8px;font-weight:600', 'data-testid': 'light-advice' }, lightAdvice.el),
      h('div', { class: 'sc-muted sc-pn-hint', style: 'margin-top:4px' }, '每秒取樣一次（縮成 32×24），有臉時以臉部區域為準。請在「實際站的位置、實際的光線」下檢查。')
    );

    /* 每秒：補抓預覽元素、光線檢測 */
    bag.interval(() => {
      if (!pvEl) attachPreview();
      else {
        applyMirror();
        keepPlaying(pvEl);
      }
      lightTick();
      renderDiag(); // locked 的「離開倒數」每秒更新
    }, 1000);
    setTimeout(lightTick, 400);
    renderDiag();

    /* ───────────── 參數卡片 ───────────── */
    const pc = (...n: Node[]) => h('div', { class: 'sc-pn-pcard' }, ...n);
    const group = (title: string, desc: string, ...children: Node[]) => h('section', { class: 'sc-card' }, h('h3', { class: 'sc-card-title' }, title), h('p', { class: 'sc-pn-gdesc' }, desc), h('div', { class: 'sc-pn-params' }, ...children));

    const gDetect = group(
      '偵測與效能',
      '辨識多快、用哪種運算、耗多少電。不確定就保持預設，或按下面的「效能檢測」讓它自動挑最適合這台手機的。',
      createPerfEntryCard(ctx),
      adv(pc(
        kit.slider('recognition.detectFps', {
          label: '偵測頻率（待命速度）',
          min: 1,
          max: 30,
          step: 1,
          unit: '幀/秒',
          recommend: '5–10',
          hint: '沒有人臉（待命）時每秒偵測幾次。實際幀率還受「推論時間」限制，約 1000 ÷ 推論毫秒（例：推論 110 毫秒最多約 9 幀/秒）；上限 30 已綽綽有餘，設到 48 也不會更快，要更快請換更快的運算後端。越高越耗電、手機越燙。',
          extra: h('div', {}, fpsLine.el, createFpsCapNote(ctx))
        }).el
      )),
      adv(pc(kit.slider('recognition.idleDetectFps', { label: '調暗/休眠時偵測頻率', min: 0.5, max: 30, step: 0.5, unit: '幀/秒', recommend: '1–3', hint: '調暗或休眠時降頻省電，但仍要能偵測到人靠近來喚醒。' }).el)),
      createBackendControl(ctx, kit),
      ...createPerfControls(ctx, kit).map((e) => adv(e)),
      adv(pc(kit.sw('recognition.camera.mirror', { label: '鏡像預覽', hint: '像照鏡子一樣左右相反，比較直覺；不影響辨識結果。' }).el))
    );

    const pcThreshold = pc(
        kit.slider('recognition.matchThreshold', {
          label: '相似度門檻',
          min: 0.1,
          max: 0.99,
          step: 0.01,
          recommend: '0.55–0.70',
          hint: '越高越嚴格：認錯人機率低，但可能認不出本人；越低越寬鬆：容易認出，但有認錯風險。',
          extra: mScore.el
        }).el
      );
    const gMatch = adv(group(
      '比對（認不認得出是誰）',
      '認不認得出是誰。門檻越高越嚴格（不容易認錯人，但可能認不出本人）。最常調的「相似度門檻」在簡易模式的「靈敏度」卡片。',
      pcThreshold,
      pc(kit.slider('recognition.matchMargin', { label: '領先第二名的差距', min: 0, max: 0.5, step: 0.01, recommend: '0.03–0.08', hint: '最佳候選必須領先第二名至少這麼多才採用。越高越不會把長得像的兩人認錯，但可能判成「未登錄」。' }).el)
    ));

    const pcMinFace = pc(
        kit.slider('recognition.minFaceSizePct', {
          label: '最小臉大小',
          min: 5,
          max: 90,
          step: 1,
          unit: '%',
          recommend: '18–30',
          hint: '臉框高度占畫面的比例。越高＝人要站越近才會觸發；路過的人臉通常比較小。',
          extra: mSize.el
        }).el
      );
    const pcGazeHold = pc(kit.slider('recognition.gazeHoldMs', { label: '凝視保持時間', min: 100, max: 1000, step: 50, unit: '毫秒', recommend: '200–400', hint: '三條件須連續成立這麼久才觸發。越長越不容易誤觸，但需要多看一下鏡頭。' }).el);
    const gGate = adv(group(
      '三條件閘門（正臉 ∧ 睜眼 ∧ 凝視，缺一不可）',
      '站在鏡頭前要同時「正臉、睜眼、看著鏡頭」才會打卡；下面調這三個條件各有多嚴格。「最小臉大小」「凝視保持時間」在簡易模式的「靈敏度」卡片。',
      pcMinFace,
      pc(kit.slider('recognition.maxYawDeg', { label: '左右轉頭容許角度（Yaw）', min: 3, max: 60, step: 1, unit: '°', recommend: '12–20', hint: '越小越要求正對鏡頭；側臉路過就不會觸發。', extra: mYaw.el }).el),
      pc(kit.slider('recognition.maxPitchDeg', { label: '上下點頭容許角度（Pitch）', min: 3, max: 60, step: 1, unit: '°', recommend: '12–20', hint: '低頭整理貨物、抬頭看天花板時不觸發。', extra: mPitch.el }).el),
      pc(kit.slider('recognition.maxRollDeg', { label: '歪頭容許角度（Roll）', min: 3, max: 60, step: 1, unit: '°', recommend: '20–30', extra: mRoll.el }).el),
      pc(
        kit.slider('recognition.earMin', {
          label: '睜眼門檻（EAR）',
          min: 0.02,
          max: 0.5,
          step: 0.01,
          recommend: '0.14–0.22',
          hint: '眼睛開合比。越高要睜越大才算睜眼；光線暗或眼睛較小的人可調低。',
          extra: h('div', {}, mEarL.el, mEarR.el)
        }).el
      ),
      pc(
        kit.slider('recognition.gateEyeAsymmetryMax', {
          label: '兩眼開合差上限（單眼閉合）',
          min: 0.02,
          max: 0.3,
          step: 0.01,
          recommend: '0.10–0.14',
          hint: '左右眼 EAR 差距超過這個值＝單眼閉合/眨單眼，不觸發。實機睜眼時兩眼差 p90 約 0.10、p99 約 0.14；設太小會誤擋正常睜眼。可開 ?debug=1 看即時左右眼數值再微調。'
        }).el
      ),
      pc(kit.slider('recognition.gazeMaxOffset', { label: '視線偏移上限', min: 0.05, max: 1.5, step: 0.01, recommend: '0.2–0.35', hint: '0＝正視鏡頭（實測正視 ≤ 0.15）。眼睛看旁邊約 0.4–0.5，所以上限超過 0.4 就會開始放行看旁邊的人，超過 0.7 幾乎等於不檢查（面板會出現警示）。', extra: mGaze.el }).el),
      pcGazeHold,
      pc(kit.slider('recognition.graceMs', { label: '漏幀/眨眼容忍', min: 0, max: 500, step: 10, unit: '毫秒', recommend: '80–200', hint: '保持期間允許瞬間漏幀或眨眼的時間，避免保持進度被打斷。' }).el)
    ));

    const gAfter = adv(group(
      '觸發之後',
      '打卡一次之後，要等多久、怎樣才會再次偵測。',
      pc(kit.slider('recognition.rearmAbsentMs', { label: '重新武裝所需的離開時間', min: 300, max: 10000, step: 100, unit: '毫秒', recommend: '1000–2500', hint: '觸發一次後，臉必須離開鏡頭這麼久才會重新偵測，避免同一人站著不動被連續觸發。' }).el),
      pc(kit.slider('recognition.unknownCooldownMs', { label: '未登錄觸發間隔', min: 1000, max: 60000, step: 500, unit: '毫秒', recommend: '4000–10000', hint: '陌生人連續觸發之間的最小間隔，避免紅色「未登錄」畫面一直閃。' }).el)
    ));

    /* 簡易模式的「靈敏度」精簡卡片：把最常調的三項（相似度門檻／最小臉大小／凝視保持時間）從各自的進階卡片「搬」進來，
       切回進階時搬回原位 → 每個控制項永遠只有一份（data-path / data-testid 不重複，既有 e2e 選擇器不受影響）。 */
    const sensBody = h('div', { class: 'sc-pn-params' });
    const gSens = simpleOnly(
      h(
        'section',
        { class: 'sc-card', 'data-testid': 'tuning-sensitivity' },
        h('h3', { class: 'sc-card-title' }, '靈敏度'),
        h('p', { class: 'sc-pn-gdesc' }, '最常調的三個。打卡太容易被誤觸發或認錯人 → 調嚴（門檻調高、臉要更大、看久一點）；老是打不進去 → 調鬆。看左邊（上方）預覽邊調。'),
        sensBody
      )
    );
    const moved = [pcThreshold, pcMinFace, pcGazeHold].map((el) => ({ el, home: document.createComment(el.className) }));
    for (const m of moved) m.el.before(m.home);
    const placeSensitivity = (mode: 'simple' | 'advanced') => {
      for (const m of moved) {
        if (mode === 'simple') {
          if (m.el.parentNode !== sensBody) sensBody.append(m.el);
        } else if (m.home.nextSibling !== m.el) m.home.after(m.el);
      }
    };
    placeSensitivity(getAdminMode());
    bag.add(onAdminMode(placeSensitivity));

    const resetAllBtn = h(
      'button',
      {
        class: 'sc-btn sc-btn-sm',
        type: 'button',
        'data-testid': 'tuning-reset-all',
        on: {
          click: async () => {
            const ok = await confirmBox({ title: '還原所有辨識參數？', body: '本頁所有參數會回到預設值（不影響相機來源與解析度）。', confirmText: '還原', danger: true });
            if (!ok) return;
            const patch: Record<string, unknown> = {};
            for (const k of TUNED_KEYS) patch[k] = (DEFAULT_SETTINGS.recognition as unknown as Record<string, unknown>)[k];
            ctx.settings.set({ recognition: patch } as DeepPartial<Settings>);
            saved.ping();
          }
        }
      },
      '還原全部'
    );

    const root = h(
      'div',
      { class: 'sc-pn-root sc-pn-tuning', 'data-testid': 'tab-tuning' },
      tabHead('辨識調參', h('span', { class: 'sc-badge info sc-pn-nopunch', 'data-testid': 'no-punch-note', title: '辨識仍持續運作供調校，但通過閘門也不會寫入紀錄。參數改動會立即套用。' }, '🔒 後台開啟時不會打卡'), adv(resetAllBtn), saved.el),
      simpleModeNote('目前是「簡易」模式：只顯示最常調的「靈敏度」與效能入口。要看即時數據、光線檢測、角度與眼睛門檻等細項，請切到「進階」。'),
      h('div', { class: 'sc-pn-tune' }, live, h('div', { class: 'sc-pn-tune-main' }, adv(gcWide.el), statsCard, lightCard, gSens, gDetect, gMatch, gGate, gAfter))
    );
    container.append(root);
    setAttr(root, 'data-ready', '1');

    return () => {
      bag.dispose();
      root.remove();
    };
  }
};

