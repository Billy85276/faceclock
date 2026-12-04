/**
 * 後台「檢測模式」分頁：說明＋兩顆開啟按鈕＋各階段的意義對照表。
 *
 * 按下按鈕：先關閉後台（不要擋住畫面），再開啟檢測覆蓋層；檢測關閉後由主程式重新開啟後台（監聽 bus 'detect:closed'）。
 */
import type { AdminTab, AppContext } from '../../../contracts';
import { STAGE_META, STEPPER_STAGES, type DetectStage } from '../../../recognition/detect-stage';
import { TONE_RGB } from '../../detect/draw-overlay';
import { h } from '../ui-kit';

/** 各階段「怎麼看、怎麼處理」的說明（繁中） */
const EXPLAIN: Record<string, string> = {
  standby: '畫面已調暗或進入休眠排程，而且鏡頭前沒有人。走近或碰一下螢幕就會喚醒。',
  ready: '畫面已喚醒、辨識持續待命，但鏡頭前還沒有人臉。有人走進畫面就會開始掃描。',
  scanning: '鏡頭看到有人了，但臉還太小（太遠／剛進入畫面），或畫面裡有多個人臉一樣大。請走近一點、一次一位。',
  unaligned: '已經掃描到人臉，但臉沒有正對鏡頭（左右轉頭、低頭／抬頭或歪頭超過門檻）。看 3D 面板的偏差與綠區，把頭擺正。',
  eyes: '臉是正的，但眼睛閉著、被遮住（墨鏡／反光眼鏡），或眼睛沒有看著鏡頭。請睜開眼睛看鏡頭。',
  holding: '正臉＋睜眼＋凝視三個條件都成立了，正在累計「保持時間」（預設 300 毫秒）。環形進度圈會跑一圈；中途斷掉（超過容忍時間）就歸零重來。',
  matching: '保持夠久了，正在把這張臉與員工資料庫做 1:N 比對，通常不到半秒。',
  ok: '比對成功！畫面邊緣綠色光暈＋大勾勾＋姓名與相似度（照常打卡時也會真的寫入打卡紀錄）。'
};

export const detectTab: AdminTab = {
  id: 'detect',
  title: '檢測模式',
  icon: '◎',
  mount(container: HTMLElement, ctx: AppContext) {
    const start = (punchEnabled: boolean) => {
      // 先關閉後台，再開檢測（後台關閉時主程式會把打卡還原為啟用；檢測模式再依 punchEnabled 設定）
      ctx.admin.close();
      ctx.detect.open({ punchEnabled });
    };

    const intro = h(
      'section',
      { class: 'sc-card', 'data-testid': 'detect-intro' },
      h('h3', { class: 'sc-card-title' }, '檢測模式'),
      h(
        'p',
        { style: 'margin:0 0 8px' },
        '全螢幕即時顯示鏡頭畫面、3D 臉部掃描網格與辨識進度，讓你在現場一眼看出：現在有沒有掃描到臉、臉有沒有正、眼睛有沒有看鏡頭，以及距離打卡還差哪一步。'
      ),
      h('p', { class: 'sc-muted', style: 'margin:0 0 12px' }, '開啟後會暫時關閉後台；在檢測畫面按左上角「✕ 關閉」（或按 Esc、長按相機畫面）即可離開，並回到後台。'),
      h(
        'div',
        { class: 'sc-row sc-btnstack' },
        h('button', { class: 'sc-btn sc-btn-primary', type: 'button', 'data-testid': 'detect-open-punch', on: { click: () => start(true) } }, '開啟檢測模式（照常打卡）'),
        h('button', { class: 'sc-btn', type: 'button', 'data-testid': 'detect-open-only', on: { click: () => start(false) } }, '開啟檢測模式（僅檢測）')
      ),
      h('p', { class: 'sc-muted', style: 'margin:10px 0 0' }, '「照常打卡」：通過辨識會真的寫入打卡紀錄並在檢測畫面顯示 OK 回饋；「僅檢測」：只顯示結果、不寫入任何紀錄（檢測畫面中也可隨時切換）。')
    );

    const rows: HTMLElement[] = [];
    const addRow = (stage: DetectStage, title?: string, hint?: string) => {
      const meta = STAGE_META[stage];
      const c = TONE_RGB[meta.tone];
      rows.push(
        h(
          'div',
          { 'data-stage': stage, style: 'padding:10px 0;border-top:1px solid var(--a-border)' },
          h(
            'div',
            { style: 'display:flex;align-items:center;gap:8px;font-weight:700' },
            h('span', { style: `flex:none;width:11px;height:11px;border-radius:50%;background:rgb(${c[0]},${c[1]},${c[2]})` }),
            title ?? meta.title
          ),
          h('div', { style: 'margin:4px 0 0 19px;color:var(--a-muted);font-size:13px;line-height:1.55;word-break:break-word' }, hint ?? EXPLAIN[stage] ?? meta.hint)
        )
      );
    };
    for (const st of STEPPER_STAGES) addRow(st);
    addRow('unknown', '未登錄', '通過檢查但資料庫找不到這張臉，會顯示紅橘色「未登錄」與最接近的分數。若是員工本人，請到「員工」重新建檔，或調整「辨識調參」的相似度門檻。');
    addRow('locked', '已打卡・等待離開', '已經觸發過一次（冷卻中、不是辨識壞了）：要等臉離開鏡頭一段時間（重新武裝）才會再辨識，避免站著不動一直打卡。冷卻期間三條件成立也不會再打卡。');
    (rows[0] as HTMLElement).style.borderTop = '0';

    const table = h(
      'section',
      { class: 'sc-card', 'data-testid': 'detect-legend' },
      h('h3', { class: 'sc-card-title' }, '各階段的意義'),
      h('div', {}, ...rows),
      h('p', { class: 'sc-muted', style: 'margin:10px 0 0;line-height:1.6' }, '階段 4（未對齊）、5（眼睛未對準）時「保持倒數」還沒開始（環形圈為虛線、顯示「尚未計時」）；進入階段 6 才開始計時。臉框顏色：灰＝待機/無臉、藍＝掃描中、琥珀＝未對齊、紅＝眼睛未對準、青＝穩定維持中、綠＝OK、紅橘＝未登錄。')
    );

    const root = h('div', { 'data-testid': 'tab-detect' }, intro, table);
    container.append(root);
    return () => root.remove();
  }
};
