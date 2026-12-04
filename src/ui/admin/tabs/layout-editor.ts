/**
 * 後台「版面編輯」分頁：入口。
 * 真正的編輯器是 src/ui/edit（全螢幕覆蓋層，直接在畫面上拖曳 / 縮放）。
 * 按下按鈕 → 關閉後台 → 開啟編輯器；編輯結束後由主程式重新開啟後台並回到此分頁。
 */
import type { AdminTab, AppContext, DeepPartial, Settings } from '../../../contracts';
import { DEFAULT_SETTINGS } from '../../../config/defaults';
import { snapshotToPatch, takeSnapshot } from '../../edit/logic';
import { ORIENT_LABEL, currentOrientation, resetPatchFor, type Orient } from '../../kiosk/orient';
import { card, confirmModal, h, toast } from '../ui-kit';

export const layoutEditorTab: AdminTab = {
  id: 'layout',
  title: '版面編輯',
  icon: '✥',
  mount(container: HTMLElement, ctx: AppContext) {
    const launch = (scope: 'idle' | 'confirm'): void => {
      ctx.admin.close();
      ctx.layoutEditor.open(scope);
    };

    const bigBtn = (scope: 'idle' | 'confirm', title: string, sub: string): HTMLElement =>
      h(
        'button',
        {
          class: 'sc-btn sc-btn-primary',
          type: 'button',
          'data-testid': `edit-${scope}`,
          style: 'flex:1 1 220px;flex-direction:column;align-items:flex-start;gap:2px;min-height:76px;padding:12px 18px;font-size:16px;text-align:left',
          on: { click: () => launch(scope) }
        },
        h('span', {}, title),
        h('span', { style: 'font-size:12px;font-weight:500;opacity:.85' }, sub)
      );

    /** 橫向 / 直向版面各自獨立：只還原其中一個方向 */
    const resetOrient = (o: Orient): void => {
      void confirmModal({
        title: `還原${ORIENT_LABEL[o]}版面預設？`,
        body: `只有「${ORIENT_LABEL[o]}」的常駐畫面與確認畫面會回到預設位置與大小；另一個方向的版面不受影響。`,
        confirmText: '還原預設',
        danger: true
      }).then((ok) => {
        if (!ok) return;
        ctx.settings.set(resetPatchFor(o) as unknown as DeepPartial<Settings>);
        toast(`已還原${ORIENT_LABEL[o]}版面預設`, 'ok');
      });
    };
    const resetOrientBtn = (o: Orient): HTMLElement =>
      h('button', { class: 'sc-btn', type: 'button', 'data-testid': `layout-reset-${o}`, on: { click: () => resetOrient(o) } }, `只還原${ORIENT_LABEL[o]}版面`);

    const resetBtn = h(
      'button',
      {
        class: 'sc-btn sc-btn-danger',
        type: 'button',
        'data-testid': 'layout-reset-all',
        on: {
          click: async () => {
            const ok = await confirmModal({
              title: '還原全部預設版面？',
              body: '橫向與直向的常駐畫面、確認畫面的所有元件，都會回到預設的位置、大小與顯示狀態。其他設定不受影響。',
              confirmText: '還原預設',
              danger: true
            });
            if (!ok) return;
            ctx.settings.set(snapshotToPatch(takeSnapshot(DEFAULT_SETTINGS)));
            toast('已還原全部預設版面', 'ok');
          }
        }
      },
      '還原全部預設版面（橫向＋直向）'
    );

    const root = h(
      'div',
      { 'data-testid': 'tab-layout' },
      card(
        '直接在畫面上編輯',
        h('p', { style: 'margin:0 0 12px' }, '進入編輯後，用手指拖曳元件調整位置；雙指捏合或拖曳四角即可縮放，靠近中線與邊界會自動吸附。所有變更即時儲存，按「完成」離開。'),
        h(
          'p',
          { class: 'sc-muted', 'data-testid': 'layout-orient-hint', style: 'margin:0 0 12px' },
          `橫向、直向是兩組獨立的版面，依目前螢幕方向自動對應（現在是「${ORIENT_LABEL[currentOrientation()]}」，編輯器上方會標示「正在編輯：${ORIENT_LABEL[currentOrientation()]}版面」）。要編輯另一個方向，旋轉手機或視窗後再進入即可。`
        ),
        h('div', { class: 'sc-row', style: 'gap:12px;align-items:stretch' }, bigBtn('idle', '編輯常駐畫面', '時間、日期、狀態圖示'), bigBtn('confirm', '編輯確認畫面', '名字、徽章、打卡時間（含範例預覽）'))
      ),
      card(
        '重設',
        h('p', { class: 'sc-muted', style: 'margin:0 0 10px' }, '只重設版面（位置、大小、顯示），不影響辨識、電源等其他設定。'),
        h('div', { class: 'sc-row', style: 'gap:8px;flex-wrap:wrap' }, resetOrientBtn('portrait'), resetOrientBtn('landscape'), resetBtn)
      )
    );
    container.append(root);
    return () => root.remove();
  }
};
