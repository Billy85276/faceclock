import type { ConfirmViewModel, KioskUI, LayoutItem, Logger, ModuleState, Settings, SettingsStore, Unsub } from '../../contracts';
import '../../styles/base.css';
import '../../styles/kiosk.css';
import { formatDate, formatTime } from './format';
import { FS_CHANGE_EVENTS, fsActive, fsSupported, fullscreenExitIconSvg, fullscreenIconSvg, requestFs, shouldShowFsButton } from './fullscreen';
import { errorBadgeSvg, faceIconSvg, fingerIconSvg, unknownFaceSvg } from './icons';
import {
  auraBoxShadow,
  availableNameWidth,
  computeUnit,
  fitFactor,
  glowBoxShadow,
  nameSafeMargin,
  remainingSeconds,
  widthLimitByLeftObstacles,
  type Box
} from './layout';
import { orientationFor, pickConfirm, pickIdle, type Orient } from './orient';

/** 長按回饋出現的延遲（ms）：按下後 ~0.8 秒才出現環形/底線 */
const LONGPRESS_FEEDBACK_MS = 800;
/** 手指/滑鼠移動超過此距離（px）即取消長按 */
const LONGPRESS_SLOP_PX = 12;

const THEME_COLOR: Record<Settings['theme'], string> = { light: '#f6f7f9', dark: '#0a0c0f' };

type Which = 'face' | 'finger';

interface ClockRefs {
  el: HTMLElement;
  hm: Text;
  sec: Text;
  period: Text;
}

interface Dom {
  kiosk: HTMLElement;
  idle: HTMLElement;
  idleStage: HTMLElement;
  clock: ClockRefs;
  date: { el: HTMLElement; text: Text };
  fp: HTMLElement;
  face: HTMLElement;
  confirm: HTMLElement;
  aura: HTMLElement;
  title: { el: HTMLElement; text: Text };
  name: { el: HTMLElement; text: Text };
  badge: { el: HTMLElement; text: Text };
  cdNum: Text;
  cTime: ClockRefs;
  cDate: { el: HTMLElement; text: Text };
  progress: HTMLElement;
  measure: HTMLElement;
  /** 「進入全螢幕」小按鈕（常駐畫面層；不是版面元件，位置固定在左下安全角落） */
  fs: HTMLButtonElement;
}

function h<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', parent?: Node): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (parent) parent.appendChild(e);
  return e;
}

function txt(parent: Node, v = ''): Text {
  const t = document.createTextNode(v);
  parent.appendChild(t);
  return t;
}

function setText(node: Text, v: string): void {
  if (node.data !== v) node.data = v;
}

function buildClock(parent: Node, cls: string, layoutId: string): ClockRefs {
  const el = h('div', `sc-it ${cls} sc-num`, parent);
  el.dataset.layoutId = layoutId;
  const hm = txt(h('span', 'sc-t-hm', el));
  const sec = txt(h('span', 'sc-t-sec', el));
  const period = txt(h('span', 'sc-t-period', el));
  return { el, hm, sec, period };
}

function buildIcon(kind: Which, parent: Node, layoutId: string): HTMLElement {
  const el = h('div', 'sc-it sc-it-icon', parent);
  el.dataset.layoutId = layoutId;
  el.dataset.kind = kind;
  el.dataset.state = 'standby';
  h('span', 'sc-ico-pulse', el);
  const plate = h('span', 'sc-ico-plate', el);
  plate.innerHTML = kind === 'face' ? faceIconSvg() : fingerIconSvg();
  const badge = h('span', 'sc-ico-badge', el);
  badge.innerHTML = errorBadgeSvg();
  return el;
}

function placeItem(el: HTMLElement, it: LayoutItem): void {
  el.style.left = `${it.x}%`;
  el.style.top = `${it.y}%`;
  el.style.setProperty('--s', String(it.scale));
  el.hidden = !it.visible;
}

function readShowFp(): boolean {
  try {
    return new URLSearchParams(window.location.search).get('showFp') === '1';
  } catch {
    return false;
  }
}

export function createKioskUI(deps: { settings: SettingsStore; log: Logger }): KioskUI {
  const { settings, log } = deps;

  /** 供電源模組的覆蓋層掛載點：工廠階段就存在（power 在 mount 之前就會取用），mount 時才接上 DOM */
  const overlayHost = h('div', 'sc-overlay-host');

  let dom: Dom | null = null;
  let mountRoot: HTMLElement | null = null;
  let unsubSettings: Unsub | null = null;
  let tickTimer: ReturnType<typeof setTimeout> | undefined;
  let hideTimer: ReturnType<typeof setTimeout> | undefined;
  let cdTimer: ReturnType<typeof setInterval> | undefined;
  let cdEnd = 0;
  let cdLast = -1;
  let confirmVisible = false;
  let runFlip = false;
  let gatePromise: Promise<void> | null = null;
  let gateEl: HTMLElement | null = null;
  let gateTimer: ReturnType<typeof setTimeout> | undefined;
  let showFp = false;
  const modState: Record<Which, ModuleState> = { face: 'standby', finger: 'uninstalled' };
  const adminCbs = new Set<() => void>();
  const touchCbs = new Set<() => void>();
  const cleanups: Array<() => void> = [];

  /* 量測快取（名字寬度只在「名字 / 字型」改變時量測；縮放倍率只在尺寸/設定改變時重算） */
  const widthCache = new Map<string, number>();
  let stageW = 0;
  let stageH = 0;
  let unit = 0;
  let kName = 1.45;
  let kIcon = 2.2;
  /** 目前視窗方向：決定用橫向（idle/confirm）還是直向（idleP/confirmP）版面 */
  let orient: Orient = 'landscape';
  let isUnknownName = false;
  let curVm: ConfirmViewModel | null = null;

  /* ════════════════════════ DOM ════════════════════════ */

  function build(): Dom {
    const kiosk = h('div', 'sc-kiosk');
    kiosk.dataset.aura = 'edge-aura';
    kiosk.dataset.pbPos = 'bottom';
    kiosk.dataset.nameFont = 'sans';

    // —— 常駐畫面 ——
    const idle = h('div', 'sc-layer sc-idle', kiosk);
    const idleStage = h('div', 'sc-stage', idle);
    const clock = buildClock(idleStage, 'sc-it-time', 'time');
    h('i', 'sc-lp', clock.el);
    const dateEl = h('div', 'sc-it sc-it-date sc-num', idleStage);
    dateEl.dataset.layoutId = 'date';
    const date = { el: dateEl, text: txt(dateEl) };
    const fp = buildIcon('finger', idleStage, 'fpIcon');
    const face = buildIcon('face', idleStage, 'faceIcon');
    // 重新進入全螢幕：退出全螢幕後沒有手勢就無法再要求，所以常駐一顆小而不顯眼的按鈕（顯示條件見 updateFs）
    const fs = h('button', 'sc-fs', idle);
    fs.type = 'button';
    fs.hidden = true;
    fs.title = '點一下：全螢幕／退出；長按：切換橫直向';
    fs.setAttribute('aria-label', '切換全螢幕（長按切換橫直向）');
    fs.dataset.testid = 'kiosk-fullscreen';
    fs.innerHTML = fullscreenIconSvg();

    // —— 確認畫面 ——
    const confirm = h('div', 'sc-layer sc-confirm', kiosk);
    confirm.setAttribute('aria-hidden', 'true');
    confirm.dataset.variant = 'in';
    const aura = h('div', 'sc-aura', confirm);
    const stage = h('div', 'sc-stage', confirm);

    const titleEl = h('div', 'sc-it sc-it-title', stage);
    titleEl.dataset.layoutId = 'confirmTitle';
    const title = { el: titleEl, text: txt(titleEl) };

    const nameEl = h('div', 'sc-it sc-it-name', stage);
    nameEl.dataset.layoutId = 'confirmName';
    const nameText = txt(h('span', 'sc-name-text', nameEl));
    h('span', 'sc-name-icon', nameEl).innerHTML = unknownFaceSvg();
    const name = { el: nameEl, text: nameText };

    const badgeEl = h('div', 'sc-it sc-it-badge', stage);
    badgeEl.dataset.layoutId = 'confirmBadge';
    const pill = h('span', 'sc-pill', badgeEl);
    const badge = { el: badgeEl, text: txt(pill) };
    const cd = h('span', 'sc-cd', badgeEl);
    const cdNumEl = h('b', 'sc-cd-num', cd);
    const cdNum = txt(cdNumEl, '0');
    h('span', 'sc-cd-unit', cd).textContent = ' 秒後可再打卡';

    const cTime = buildClock(stage, 'sc-it-ctime', 'confirmTime');
    const cDateEl = h('div', 'sc-it sc-it-cdate sc-num', stage);
    cDateEl.dataset.layoutId = 'confirmDate';
    const cDate = { el: cDateEl, text: txt(cDateEl) };

    const progress = h('div', 'sc-progress', confirm);
    h('div', 'sc-pb-track', progress);
    h('div', 'sc-pb-glow', progress);
    h('div', 'sc-pb-fill', progress);

    const measure = h('span', 'sc-measure', kiosk);
    measure.setAttribute('aria-hidden', 'true');
    kiosk.appendChild(overlayHost);

    return {
      kiosk, idle, idleStage, clock, date, fp, face, confirm, aura, title, name, badge, cdNum, cTime, cDate, progress, measure, fs
    };
  }

  /* ════════════════════════ 設定 → 畫面 ════════════════════════ */

  function applyTheme(s: Settings): void {
    const root = document.documentElement;
    if (root.dataset.theme !== s.theme) root.dataset.theme = s.theme;
    let meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    if (!meta) {
      meta = document.createElement('meta');
      meta.name = 'theme-color';
      document.head.appendChild(meta);
    }
    const c = THEME_COLOR[s.theme] ?? THEME_COLOR.light;
    if (meta.content !== c) meta.content = c;
  }

  function applyIconVisibility(s: Settings): void {
    if (!dom) return;
    const idle = pickIdle(s, orient);
    dom.face.hidden = !idle.faceIcon.visible;
    const fpHidden = !idle.fpIcon.visible || (modState.finger === 'uninstalled' && !showFp);
    dom.fp.hidden = fpHidden;
  }

  /** 依目前方向把版面（座標 / 大小 / 顯示）套到元件上；方向改變或設定變更時呼叫 */
  function applyLayout(s: Settings): void {
    if (!dom) return;
    const d = dom;
    const idle = pickIdle(s, orient);
    const conf = pickConfirm(s, orient);
    placeItem(d.clock.el, idle.time);
    placeItem(d.date.el, idle.date);
    placeItem(d.fp, idle.fpIcon);
    placeItem(d.face, idle.faceIcon);
    applyIconVisibility(s);
    placeItem(d.title.el, conf.confirmTitle);
    setText(d.title.text, conf.confirmTitle.text ?? '');
    placeItem(d.name.el, conf.confirmName);
    placeItem(d.badge.el, conf.confirmBadge);
    placeItem(d.cTime.el, conf.confirmTime);
    placeItem(d.cDate.el, conf.confirmDate);
    d.kiosk.dataset.orient = orient;
  }

  function applySettings(s: Settings): void {
    if (!dom) return;
    const d = dom;
    applyTheme(s);
    showFp = readShowFp();

    // 版面（先量視窗方向，才知道要套橫向還是直向版面）
    measureStage();
    applyLayout(s);

    // 時間 / 日期 / 圖示 / 名字字型 / 光效 / 進度條
    const k = d.kiosk;
    k.style.setProperty('--sec', String(s.timeConfig.secondsScale));
    k.style.setProperty('--bs', String(s.iconConfig.errorBadgeScale));
    d.fp.style.setProperty('--bs', String(s.iconConfig.errorBadgeScale));
    d.face.style.setProperty('--bs', String(s.iconConfig.errorBadgeScale));
    k.dataset.nameFont = s.nameConfig.font;
    k.dataset.aura = s.confirmBg.style;
    k.dataset.pbPos = s.progressBar.position;
    k.dataset.pbDir = s.progressBar.direction ?? 'fill';
    const c = d.confirm.style;
    c.setProperty('--aura-shadow', auraBoxShadow(s.confirmBg.intensity));
    c.setProperty('--solid-a', String(Math.min(0.5, (s.confirmBg.intensity / 100) * 0.3)));
    c.setProperty('--glow-shadow', glowBoxShadow(s.progressBar.glow, s.progressBar.glowSoftness, s.progressBar.glowOpacity));
    c.setProperty('--pb-th', String(Math.max(1, s.progressBar.thickness)));
    c.setProperty('--pb-op', String(Math.min(1, Math.max(0, s.progressBar.opacity / 100))));

    widthCache.clear();
    recomputeMetrics();
    tick(false);
    refreshConfirmClock();
    fitName();
  }

  /* ════════════════════════ 尺寸 / 名字自動縮放 ════════════════════════ */

  /** 量舞台尺寸 → 基準單位 --u 與視窗方向 */
  function measureStage(): void {
    if (!dom) return;
    // 用版面尺寸（offset*）而非 getBoundingClientRect：待機轉場期間內容層正被縮放，後者會量到縮放後的大小
    const st = dom.idleStage;
    stageW = st.offsetWidth;
    stageH = st.offsetHeight;
    unit = computeUnit(stageW, stageH);
    if (unit > 0) dom.kiosk.style.setProperty('--u', `${unit}px`);
    if (stageW > 0 && stageH > 0) orient = orientationFor(stageW, stageH);
  }

  function recomputeMetrics(): void {
    if (!dom) return;
    measureStage();
    const cs = getComputedStyle(dom.kiosk);
    const k = parseFloat(cs.getPropertyValue('--k-name'));
    kName = Number.isFinite(k) && k > 0 ? k : 1.45;
    const ki = parseFloat(cs.getPropertyValue('--k-icon'));
    kIcon = Number.isFinite(ki) && ki > 0 ? ki : 2.2;
    applyBadgeFit();
  }

  /**
   * 模組圖示的異常驚嘆號徽章向右上延伸（上緣/右緣各約 0.0672×圖示直徑×倍率）。
   * 倍率過大、圖示又貼近視窗上/右緣時會被裁切 → 自動把有效倍率壓到「剛好完整可見」。
   */
  function applyBadgeFit(): void {
    if (!dom || !(unit > 0)) return;
    const s = settings.get();
    const want = s.iconConfig.errorBadgeScale;
    const fit = (el: HTMLElement, it: LayoutItem): void => {
      const is = it.scale * unit * kIcon;
      const cx = (it.x / 100) * stageW;
      const cy = (it.y / 100) * stageH;
      const room = Math.min(cy - is / 2, stageW - (cx + is / 2));
      const ext = 0.0672 * is;
      let bs = want;
      if (ext > 0 && room >= 0) bs = Math.min(want, room / ext);
      else if (room < 0) bs = Math.min(want, 0.5);
      bs = Math.max(0.5, Math.floor(bs * 1000) / 1000);
      const v = String(bs);
      if (el.style.getPropertyValue('--bs') !== v) el.style.setProperty('--bs', v);
    };
    const idle = pickIdle(s, orient);
    fit(dom.fp, idle.fpIcon);
    fit(dom.face, idle.faceIcon);
  }

  /** 元件在舞台內的版面盒（不受祖先 transform 影響；`.sc-it` 的置中位移 translate(-50%,-50%) 已補償） */
  function layoutBox(el: HTMLElement, stage: HTMLElement): Box {
    let l = 0;
    let t = 0;
    let cur: HTMLElement | null = el;
    while (cur && cur !== stage) {
      l += cur.offsetLeft;
      t += cur.offsetTop;
      if (cur.classList.contains('sc-it')) {
        l -= cur.offsetWidth / 2;
        t -= cur.offsetHeight / 2;
      } else if (cur.classList.contains('sc-cd')) {
        l -= cur.offsetWidth / 2;
      }
      cur = cur.offsetParent as HTMLElement | null;
    }
    return { l, r: l + el.offsetWidth, t, b: t + el.offsetHeight };
  }

  /** 以 100px 量測名字自然寬度（離屏 span；同字型同字串只量一次） */
  function nameWidthAt100(text: string): number {
    if (!dom) return 0;
    const key = `${dom.kiosk.dataset.nameFont}|${text}`;
    const hit = widthCache.get(key);
    if (hit !== undefined) return hit;
    dom.measure.textContent = text;
    const w = dom.measure.getBoundingClientRect().width;
    if (widthCache.size > 300) widthCache.clear();
    widthCache.set(key, w);
    return w;
  }

  /** 名字左側可能擋到的元件（相對舞台座標）。只在重算縮放時讀取，不寫 DOM。 */
  function leftObstacles(): Box[] {
    if (!dom) return [];
    const stage = dom.idleStage;
    const els: Array<Element | null> = [dom.badge.el.firstElementChild, dom.badge.el.querySelector('.sc-cd'), dom.cTime.el, dom.cDate.el, dom.title.el];
    const boxes: Box[] = [];
    for (const el of els) {
      const he = el as HTMLElement | null;
      if (!he || !he.offsetParent) continue; // display:none（hidden / 非冷卻時的倒數字樣）
      if (he.offsetWidth === 0 && he.offsetHeight === 0) continue;
      boxes.push(layoutBox(he, stage));
    }
    return boxes;
  }

  function fitName(): void {
    if (!dom) return;
    const s = settings.get();
    const it = pickConfirm(s, orient).confirmName;
    const text = dom.name.text.data;
    let f = 1;
    if (s.nameConfig.autoFit && it.visible && !isUnknownName && text && stageW > 0 && unit > 0) {
      const nominal = it.scale * unit * kName;
      const natural = (nameWidthAt100(text) * nominal) / 100;
      const cx = (it.x / 100) * stageW;
      const cy = (it.y / 100) * stageH;
      const halfH = (nominal * 1.12) / 2; // 與 CSS line-height 一致（以未縮放高度保守估計）
      const avail = Math.min(
        availableNameWidth(it.x, stageW, nameSafeMargin(stageW)),
        widthLimitByLeftObstacles(cx, cy - halfH, cy + halfH, leftObstacles(), Math.max(8, stageW * 0.02))
      );
      f = fitFactor(natural, avail);
    }
    const v = String(f);
    if (dom.name.el.style.getPropertyValue('--fit') !== v) dom.name.el.style.setProperty('--fit', v);
  }

  function onResize(): void {
    const before = orient;
    measureStage();
    // 旋轉 / 視窗縮放使方向改變 → 換套另一組版面
    if (orient !== before) applyLayout(settings.get());
    recomputeMetrics();
    fitName();
  }

  /* ════════════════════════ 常駐時鐘（對齊整秒，只改文字節點） ════════════════════════ */

  function writeClock(c: ClockRefs, ts: number, s: Settings): void {
    const t = formatTime(ts, s.timeConfig);
    setText(c.hm, t.hm);
    setText(c.sec, t.seconds);
    setText(c.period, t.period);
  }

  function tick(reschedule = true): void {
    if (!dom) return;
    const s = settings.get();
    const now = Date.now();
    writeClock(dom.clock, now, s);
    setText(dom.date.text, formatDate(now, s.dateConfig));
    if (reschedule) {
      clearTimeout(tickTimer);
      tickTimer = setTimeout(() => tick(true), 1000 - (Date.now() % 1000) + 8);
    }
  }

  /** 設定（12/24 小時制、日期格式）變更時，同步更新目前顯示中的確認畫面時間 */
  function refreshConfirmClock(): void {
    if (!dom || !curVm) return;
    const s = settings.get();
    writeClock(dom.cTime, curVm.ts, s);
    setText(dom.cDate.text, formatDate(curVm.ts, s.dateConfig));
  }

  /* ════════════════════════ 確認畫面 ════════════════════════ */

  function updateCooldownText(): void {
    if (!dom) return;
    const sec = remainingSeconds(cdEnd - performance.now());
    if (sec !== cdLast) {
      cdLast = sec;
      // 只改這一個文字節點，絕不重建卡片 DOM
      dom.cdNum.data = String(sec);
    }
  }

  function startCooldown(remainingMs: number): void {
    cdEnd = performance.now() + Math.max(0, remainingMs);
    cdLast = -1;
    updateCooldownText();
    if (cdTimer === undefined) cdTimer = setInterval(updateCooldownText, 250);
  }

  function stopCooldown(): void {
    if (cdTimer !== undefined) {
      clearInterval(cdTimer);
      cdTimer = undefined;
    }
  }

  function restartProgress(durationMs: number): void {
    if (!dom) return;
    const p = dom.progress;
    if (!(durationMs > 0)) {
      // 常駐（版面編輯預覽）：不跑倒數動畫，進度條顯示滿格靜態
      p.dataset.run = 'static';
      return;
    }
    p.style.setProperty('--dur', `${Math.max(100, durationMs)}ms`);
    // 交替動畫名稱即可重啟動畫（不需強制 reflow、不會閃爍）
    runFlip = !runFlip;
    p.dataset.run = runFlip ? 'a' : 'b';
  }

  function showConfirm(vm: ConfirmViewModel): void {
    if (!dom) {
      log.warn('kiosk', 'showConfirm 被呼叫但尚未 mount');
      return;
    }
    const d = dom;
    const s = settings.get();
    curVm = vm;
    d.confirm.dataset.variant = vm.variant;

    // 內容：原地更新（不重建節點）
    isUnknownName = vm.variant === 'unknown' || !vm.name;
    d.name.el.classList.toggle('is-unknown', isUnknownName);
    setText(d.name.text, vm.name);
    setText(d.badge.text, vm.badgeText);
    writeClock(d.cTime, vm.ts, s);
    setText(d.cDate.text, formatDate(vm.ts, s.dateConfig));
    fitName();

    if (vm.variant === 'cooldown' && vm.cooldown) startCooldown(vm.cooldown.remainingMs);
    else stopCooldown();

    restartProgress(vm.durationMs);

    if (!confirmVisible) {
      confirmVisible = true;
      d.kiosk.dataset.confirm = '1';
      d.confirm.classList.add('is-on');
      d.confirm.setAttribute('aria-hidden', 'false');
      updateFs();
    }
    clearTimeout(hideTimer);
    hideTimer = undefined;
    // durationMs <= 0 = 常駐不自動消失（需呼叫 hideConfirm）
    if (vm.durationMs > 0) hideTimer = setTimeout(hideConfirm, Math.max(300, vm.durationMs));
    log.debug('kiosk', 'confirm shown', { variant: vm.variant, durationMs: vm.durationMs });
  }

  function hideConfirm(): void {
    clearTimeout(hideTimer);
    hideTimer = undefined;
    if (!dom || !confirmVisible) return;
    confirmVisible = false;
    stopCooldown();
    dom.kiosk.dataset.confirm = '0';
    dom.confirm.classList.remove('is-on');
    dom.confirm.setAttribute('aria-hidden', 'true');
    updateFs();
  }

  /* ════════════════════════ 重新進入全螢幕按鈕 ════════════════════════ */

  /** 依「支援 / 已全螢幕 / 確認畫面 / 調暗休眠 / 啟動閘」決定按鈕要不要顯示 */
  function updateFs(): void {
    if (!dom) return;
    const wrap = overlayHost.querySelector<HTMLElement>('.sc-power');
    const show = shouldShowFsButton({
      supported: fsSupported(),
      isFullscreen: false, // 新設計：按鈕常駐（全螢幕時變成「退出」），不因已全螢幕而隱藏
      confirmVisible,
      powerMode: wrap?.dataset.mode,
      sleepTransition: dom.kiosk.dataset.sb !== undefined,
      gateVisible: !!gateEl?.isConnected
    });
    if (dom.fs.hidden === show) dom.fs.hidden = !show;
    const on = fsActive();
    if (dom.fs.dataset.fs !== (on ? '1' : '0')) {
      dom.fs.dataset.fs = on ? '1' : '0';
      dom.fs.innerHTML = on ? fullscreenExitIconSvg() : fullscreenIconSvg();
    }
  }

  /** 長按左上角按鈕：切換橫向 / 直向（鎖定螢幕方向；需全螢幕，必要時先進全螢幕） */
  function rotateScreen(): void {
    const next = orient === 'portrait' ? 'landscape' : 'portrait';
    const doLock = (): void => {
      try {
        const o = screen.orientation as ScreenOrientation & { lock?: (o: string) => Promise<void> };
        const p = o?.lock?.(next);
        if (p && typeof p.catch === 'function') p.catch((err) => log.warn('kiosk', '切換橫直向失敗（此瀏覽器可能不支援）', String(err)));
        else log.warn('kiosk', '此瀏覽器不支援鎖定螢幕方向');
      } catch (e) {
        log.warn('kiosk', '切換橫直向失敗', String(e));
      }
    };
    if (fsActive()) doLock();
    else requestFs().then(doLock, (err) => log.warn('kiosk', '切換橫直向需要全螢幕，但進入失敗', String(err)));
  }

  let fsLongFired = false;
  let fsLongTimer: ReturnType<typeof setTimeout> | undefined;
  function onFsDown(): void {
    fsLongFired = false;
    clearTimeout(fsLongTimer);
    fsLongTimer = setTimeout(() => {
      fsLongFired = true;
      rotateScreen();
    }, 600);
  }
  function onFsUp(): void {
    clearTimeout(fsLongTimer);
  }

  function onFsClick(e: Event): void {
    e.preventDefault();
    if (fsLongFired) {
      fsLongFired = false;
      return;
    }
    if (fsActive()) {
      try {
        const d = document as Document & { webkitExitFullscreen?: () => void };
        if (document.exitFullscreen) void document.exitFullscreen().catch(() => undefined);
        else d.webkitExitFullscreen?.();
      } catch (err) {
        log.warn('kiosk', '退出全螢幕失敗', String(err));
      }
      return;
    }
    // 在使用者手勢（click）同步呼叫鏈內要求全螢幕；失敗只記錄，按鈕維持顯示讓人再試
    requestFs().then(
      () => lockToCurrentOrientation(),
      (err) => log.warn('kiosk', 'requestFullscreen（按鈕）失敗', String(err))
    );
  }

  /* ════════════════════════ 長按「時間」→ 管理手勢 ════════════════════════ */

  const lp: {
    id: number;
    x: number;
    y: number;
    fb?: ReturnType<typeof setTimeout>;
    fire?: ReturnType<typeof setTimeout>;
    active: boolean;
  } = { id: -1, x: 0, y: 0, active: false };

  function lpCancel(): void {
    clearTimeout(lp.fb);
    clearTimeout(lp.fire);
    lp.fb = lp.fire = undefined;
    lp.active = false;
    dom?.clock.el.classList.remove('is-pressing');
  }

  /**
   * 指標是否落在「時間」元件的版面位置上。
   * 用 offset*（版面盒，不受祖先 transform 影響）而非 getBoundingClientRect：
   * 待機轉場期間內容層正在縮放，但長按進入後台的手勢仍須以原本位置為準，不可被轉場擋住。
   */
  function hitClock(e: PointerEvent): boolean {
    if (!dom) return false;
    const el = dom.clock.el;
    if (el.hidden) return false;
    const stage = dom.idleStage;
    const k = dom.kiosk.getBoundingClientRect();
    const cx = k.left + stage.offsetLeft + el.offsetLeft;
    const cy = k.top + stage.offsetTop + el.offsetTop;
    const w = el.offsetWidth;
    const hh = el.offsetHeight;
    return Math.abs(e.clientX - cx) <= w / 2 && Math.abs(e.clientY - cy) <= hh / 2;
  }

  /** 內容層正被縮放（待機轉場 / 調暗喚醒彈入）時，時間元件的實際位置在移動 → 以版面位置判斷長按 */
  function onKioskDown(e: PointerEvent): void {
    if (!dom) return;
    const k = dom.kiosk;
    if (!k.dataset.sb && !k.dataset.pop) return;
    if (dom.clock.el.contains(e.target as Node)) return; // 已由時間元件自己的監聽處理
    if (gateEl?.isConnected) return; // 「點擊開始」閘門顯示中：不處理長按
    if (hitClock(e)) onClockDown(e);
  }

  function onClockDown(e: PointerEvent): void {
    if (!dom || confirmVisible) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    lpCancel();
    lp.active = true;
    lp.id = e.pointerId;
    lp.x = e.clientX;
    lp.y = e.clientY;
    try {
      dom.clock.el.setPointerCapture(e.pointerId);
    } catch {
      /* 不支援也沒關係 */
    }
    const total = Math.max(500, settings.get().admin.longPressMs);
    const fbAt = Math.min(LONGPRESS_FEEDBACK_MS, total * 0.4);
    dom.clock.el.style.setProperty('--lp-dur', `${total - fbAt}ms`);
    lp.fb = setTimeout(() => {
      if (lp.active) dom?.clock.el.classList.add('is-pressing');
    }, fbAt);
    lp.fire = setTimeout(() => {
      if (!lp.active) return;
      lpCancel();
      log.info('kiosk', 'admin gesture (long press on clock)');
      for (const cb of [...adminCbs]) {
        try {
          cb();
        } catch (err) {
          log.error('kiosk', 'onAdminGesture 回呼錯誤', String(err));
        }
      }
    }, total);
  }

  function onClockMove(e: PointerEvent): void {
    if (!lp.active || e.pointerId !== lp.id) return;
    if (Math.hypot(e.clientX - lp.x, e.clientY - lp.y) > LONGPRESS_SLOP_PX) lpCancel();
  }

  function onClockUp(e: PointerEvent): void {
    if (lp.active && e.pointerId === lp.id) lpCancel();
  }

  /* ════════════════════════ 模組圖示 ════════════════════════ */

  function renderModuleState(which: Which): void {
    if (!dom) return;
    const el = which === 'face' ? dom.face : dom.fp;
    const st = modState[which];
    if (el.dataset.state !== st) el.dataset.state = st;
    applyIconVisibility(settings.get());
  }

  /* ════════════════════════ 公開 API ════════════════════════ */

  function mount(root: HTMLElement): void {
    if (dom) {
      if (mountRoot === root) return; // 冪等
      unmount();
    }
    dom = build();
    mountRoot = root;
    root.appendChild(dom.kiosk);
    const s = settings.get();
    modState.face = s.idle.faceIcon.state ?? 'standby';
    // 指紋模組未安裝（圖示預設隱藏；?showFp=1 才顯示紅底大驚嘆號供驗收）
    modState.finger = 'uninstalled';
    renderModuleState('face');
    renderModuleState('finger');
    applySettings(s);
    unsubSettings = settings.subscribe(applySettings);
    tick(true);

    const k = dom.kiosk;
    const onDown = (): void => {
      for (const cb of [...touchCbs]) {
        try {
          cb();
        } catch (err) {
          log.error('kiosk', 'onTouch 回呼錯誤', String(err));
        }
      }
    };
    const stop = (e: Event): void => e.preventDefault();
    k.addEventListener('pointerdown', onDown, { capture: true });
    k.addEventListener('pointerdown', onKioskDown);
    k.addEventListener('pointermove', onClockMove);
    k.addEventListener('pointerup', onClockUp);
    k.addEventListener('pointercancel', onClockUp);
    k.addEventListener('contextmenu', stop);
    k.addEventListener('selectstart', stop);
    k.addEventListener('dragstart', stop);
    const c = dom.clock.el;
    c.addEventListener('pointerdown', onClockDown);
    c.addEventListener('lostpointercapture', onClockUp);
    window.addEventListener('resize', onResize);
    // 全螢幕按鈕：點擊進入；全螢幕狀態 / 電源模式 / 待機轉場變化時即時更新顯示
    const fsBtn = dom.fs;
    fsBtn.addEventListener('click', onFsClick);
    for (const ev of ['pointerdown'] as const) fsBtn.addEventListener(ev, onFsDown);
    for (const ev of ['pointerup', 'pointercancel', 'pointerleave'] as const) fsBtn.addEventListener(ev, onFsUp);
    for (const ev of FS_CHANGE_EVENTS) document.addEventListener(ev, updateFs);
    let mo: MutationObserver | undefined;
    if (typeof MutationObserver !== 'undefined') {
      mo = new MutationObserver(updateFs);
      mo.observe(overlayHost, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-mode'] });
      mo.observe(dom.kiosk, { attributes: true, attributeFilter: ['data-sb'] });
    }
    updateFs();
    const onVis = (): void => {
      if (!document.hidden) {
        tick(true);
        updateCooldownText();
      }
    };
    document.addEventListener('visibilitychange', onVis);
    let ro: ResizeObserver | undefined;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(() => onResize());
      ro.observe(dom.idleStage);
    }
    cleanups.push(() => {
      k.removeEventListener('pointerdown', onDown, { capture: true });
      k.removeEventListener('pointerdown', onKioskDown);
      k.removeEventListener('pointermove', onClockMove);
      k.removeEventListener('pointerup', onClockUp);
      k.removeEventListener('pointercancel', onClockUp);
      k.removeEventListener('contextmenu', stop);
      k.removeEventListener('selectstart', stop);
      k.removeEventListener('dragstart', stop);
      c.removeEventListener('pointerdown', onClockDown);
      c.removeEventListener('lostpointercapture', onClockUp);
      window.removeEventListener('resize', onResize);
      document.removeEventListener('visibilitychange', onVis);
      fsBtn.removeEventListener('click', onFsClick);
      fsBtn.removeEventListener('pointerdown', onFsDown);
      for (const ev of ['pointerup', 'pointercancel', 'pointerleave'] as const) fsBtn.removeEventListener(ev, onFsUp);
      for (const ev of FS_CHANGE_EVENTS) document.removeEventListener(ev, updateFs);
      mo?.disconnect();
      ro?.disconnect();
    });
    log.info('kiosk', 'mounted', { unit: Math.round(unit * 10) / 10, w: Math.round(stageW), h: Math.round(stageH) });
  }

  function unmount(): void {
    if (!dom) return;
    lpCancel();
    clearTimeout(tickTimer);
    clearTimeout(hideTimer);
    clearTimeout(gateTimer);
    tickTimer = hideTimer = gateTimer = undefined;
    stopCooldown();
    unsubSettings?.();
    unsubSettings = null;
    for (const fn of cleanups.splice(0)) fn();
    dom.kiosk.remove();
    gateEl?.remove();
    gateEl = null;
    gatePromise = null;
    dom = null;
    mountRoot = null;
    confirmVisible = false;
    curVm = null;
  }

  function showStartGate(opts: { message?: string }): Promise<void> {
    if (!dom) return Promise.resolve();
    if (gatePromise) return gatePromise;
    const gate = h('div', 'sc-gate', dom.kiosk);
    gateEl = gate;
    updateFs();
    if (opts?.message) h('p', 'sc-gate-msg', gate).textContent = opts.message;
    const btn = h('button', 'sc-gate-btn', gate);
    btn.type = 'button';
    btn.textContent = '點擊開始';
    // 在「點擊開始」上長按（預設 2 秒）也能直接進後台；長按後放開的那次 click 不算「開始」
    let gateLp: ReturnType<typeof setTimeout> | undefined;
    let gateLpFired = false;
    btn.addEventListener('pointerdown', () => {
      gateLpFired = false;
      clearTimeout(gateLp);
      gateLp = setTimeout(() => {
        gateLpFired = true;
        log.info('kiosk', 'admin gesture (long press on start gate)');
        for (const cb of [...adminCbs]) {
          try {
            cb();
          } catch (err) {
            log.error('kiosk', 'onAdminGesture 回呼錯誤', String(err));
          }
        }
      }, Math.max(500, settings.get().admin.longPressMs));
    });
    for (const ev of ['pointerup', 'pointercancel', 'pointerleave'] as const) btn.addEventListener(ev, () => clearTimeout(gateLp));
    btn.addEventListener(
      'click',
      (e) => {
        if (gateLpFired) {
          gateLpFired = false;
          e.stopImmediatePropagation();
        }
      },
      true
    );
    gatePromise = new Promise<void>((resolve) => {
      btn.addEventListener(
        'click',
        () => {
          // 全部在使用者手勢（click）同步呼叫鏈內，且各自 try/catch
          try {
            const req = document.documentElement.requestFullscreen?.({ navigationUI: 'hide' });
            if (req && typeof req.then === 'function') {
              req.then(lockToCurrentOrientation, lockToCurrentOrientation);
            } else {
              lockToCurrentOrientation();
            }
          } catch (e) {
            log.warn('kiosk', 'requestFullscreen 失敗', String(e));
            lockToCurrentOrientation();
          }
          gate.classList.add('is-leaving');
          gateTimer = setTimeout(() => {
            gate.remove();
            if (gateEl === gate) gateEl = null;
            updateFs(); // 全螢幕若沒成功（被拒絕 / 不支援），讓「進入全螢幕」按鈕出現
          }, 350);
          gatePromise = null;
          resolve();
        },
        { once: true }
      );
    });
    return gatePromise;
  }

  /**
   * 全螢幕後把螢幕方向鎖在「目前的方向」（橫向維持橫向、直向維持直向）。
   * 以前一律鎖橫向，會把直立使用的手機硬轉成橫的；現在跟著使用者實際擺放的方向走。
   */
  function lockToCurrentOrientation(): void {
    try {
      const o = screen.orientation as ScreenOrientation & { lock?: (o: string) => Promise<void> };
      const p = o?.lock?.(orient === 'portrait' ? 'portrait' : 'landscape');
      if (p && typeof p.catch === 'function') p.catch(() => undefined);
    } catch {
      /* 不支援（桌面瀏覽器、非全螢幕）→ 略過 */
    }
  }

  return {
    mount,
    unmount,
    showConfirm,
    hideConfirm,
    isConfirmVisible: () => confirmVisible,
    setModuleState(which, state) {
      modState[which] = state;
      renderModuleState(which);
    },
    onAdminGesture(cb) {
      adminCbs.add(cb);
      return () => adminCbs.delete(cb);
    },
    onTouch(cb) {
      touchCbs.add(cb);
      return () => touchCbs.delete(cb);
    },
    showStartGate,
    setPixelShift(dx, dy) {
      dom?.kiosk.style.setProperty('--px', `${dx}px`);
      dom?.kiosk.style.setProperty('--py', `${dy}px`);
    },
    overlayHost
  };
}

