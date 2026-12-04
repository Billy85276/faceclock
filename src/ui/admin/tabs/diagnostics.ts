/**
 * 後台「連線檢測」分頁：進入自動執行 12 項檢查，每項 5 秒逾時、互不影響。
 * 底部：整體結論 / 重新檢測 / 複製報告（失敗有文字框後備）/ 寫入 log（不含 PIN）。
 */
import type { AdminTab, AppContext } from '../../../contracts';
import { h } from '../ui-kit';
import { Bag, banner, liveText, statusBadge, tabHead, textRef } from './panels/controls';
import { CHECKS, type CheckResult, type Level } from './panels/diag-checks';

const LEVEL_TEXT: Record<Level | 'loading', string> = { loading: '檢測中', ok: '通過', warn: '警告', fail: '失敗', info: '資訊' };
const LEVEL_KIND: Record<Level | 'loading', 'ok' | 'warn' | 'err' | 'info' | ''> = { loading: 'info', ok: 'ok', warn: 'warn', fail: 'err', info: '' };
const CHECK_TIMEOUT_MS = 5000;

class CheckTimeout extends Error {}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new CheckTimeout()), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      }
    );
  });
}

interface Row {
  el: HTMLElement;
  setLoading(): void;
  setResult(r: CheckResult, ms: number): void;
}

function makeRow(id: string, title: string): Row {
  const badge = statusBadge('info', LEVEL_TEXT.loading);
  badge.el.classList.add('spin');
  const rsn = liveText('rsn', '正在檢測…');
  const rsnBox = h('div', { class: 'rsn' });
  rsnBox.append(rsn.el);
  const advT = textRef('');
  const adv = h('div', { class: 'adv', hidden: true });
  adv.append(advT.node);
  const msT = textRef('');
  const ms = h('span', { class: 'ms sc-mono' });
  ms.append(msT.node);
  const act = h('div', { class: 'act', hidden: true });
  const el = h('div', { class: 'sc-pn-diagrow', 'data-id': id, 'data-level': 'loading', 'data-testid': `diag-${id}` }, badge.el, h('div', { class: 'body' }, h('div', { class: 'ttl' }, title, ms), rsnBox, adv, act));
  return {
    el,
    setLoading() {
      el.dataset.level = 'loading';
      badge.set('info', LEVEL_TEXT.loading);
      badge.el.classList.add('spin');
      rsn.set('正在檢測…');
      adv.hidden = true;
      advT.set('');
      act.hidden = true;
      while (act.firstChild) act.removeChild(act.firstChild);
      msT.set('');
    },
    setResult(r, took) {
      el.dataset.level = r.level;
      badge.set(LEVEL_KIND[r.level], LEVEL_TEXT[r.level]);
      badge.el.classList.remove('spin');
      rsn.set(r.reason);
      advT.set(r.advice ?? '');
      adv.hidden = !r.advice;
      msT.set(`${Math.round(took)} ms`);
      while (act.firstChild) act.removeChild(act.firstChild);
      if (r.action) {
        const a = r.action;
        const res = liveText('sc-muted', '');
        const btn = h('button', { class: 'sc-btn sc-btn-sm', type: 'button', 'data-testid': `diag-${id}-action` }, a.label);
        btn.addEventListener('click', async () => {
          btn.disabled = true;
          try {
            const msg = await a.run();
            res.set(msg ? ` ${msg}` : '');
          } catch (e) {
            res.set(` 失敗：${e instanceof Error ? e.message : String(e)}`);
          }
          btn.disabled = false;
          row_rerun?.(id);
        });
        act.append(btn, res.el);
        act.hidden = false;
      } else act.hidden = true;
    }
  };
}
let row_rerun: ((id: string) => void) | null = null;

export const diagnosticsTab: AdminTab = {
  id: 'diagnostics',
  title: '連線檢測',
  icon: '🩺',
  mount(container: HTMLElement, ctx: AppContext) {
    const bag = new Bag();
    let disposed = false;
    let runId = 0;
    let controller: AbortController | null = null;
    const results = new Map<string, CheckResult & { ms: number }>();
    let finishedAt = 0;

    const rows = new Map<string, Row>();
    for (const c of CHECKS) rows.set(c.id, makeRow(c.id, c.title));
    const list = h('div', { class: 'sc-pn-diag', 'data-testid': 'diag-list' }, ...CHECKS.map((c) => rows.get(c.id)!.el));

    /* 底部總結 */
    const sumBadge = statusBadge('info', '檢測中');
    const sumText = liveText('sum', '正在檢測…');
    const rerunBtn = h('button', { class: 'sc-btn', type: 'button', 'data-testid': 'diag-rerun' }, '重新檢測');
    const copyBtn = h('button', { class: 'sc-btn', type: 'button', 'data-testid': 'diag-copy' }, '複製報告');
    const logBtn = h('button', { class: 'sc-btn', type: 'button', 'data-testid': 'diag-log' }, '寫入 log');
    const actMsg = liveText('sc-muted', '');
    const reportArea = h('textarea', { class: 'sc-textarea sc-pn-report', readOnly: true, hidden: true, 'data-testid': 'diag-report' });
    const summaryBar = h(
      'div',
      { class: 'sc-pn-summary', 'data-testid': 'diag-summary-bar' },
      sumBadge.el,
      (() => {
        const w = h('div', { class: 'sum', 'data-testid': 'diag-summary' });
        w.append(sumText.el);
        return w;
      })(),
      rerunBtn,
      copyBtn,
      logBtn
    );

    function counts() {
      let ok = 0;
      let warn = 0;
      let fail = 0;
      let info = 0;
      for (const r of results.values()) {
        if (r.level === 'ok') ok++;
        else if (r.level === 'warn') warn++;
        else if (r.level === 'fail') fail++;
        else info++;
      }
      return { ok, warn, fail, info, attention: warn + fail };
    }
    function updateSummary() {
      const n = results.size;
      const total = CHECKS.length;
      if (n < total) {
        sumBadge.set('info', '檢測中');
        sumBadge.el.classList.add('spin');
        sumText.set(`正在檢測…（${n}/${total}）`);
        return;
      }
      sumBadge.el.classList.remove('spin');
      const c = counts();
      if (c.attention === 0) {
        sumBadge.set('ok', '正常');
        sumText.set('全部正常');
      } else {
        sumBadge.set(c.fail > 0 ? 'err' : 'warn', c.fail > 0 ? '需處理' : '需注意');
        sumText.set(`${c.attention} 項需注意${c.fail > 0 ? `（其中 ${c.fail} 項失敗）` : ''}`);
      }
    }

    function makeEnv(my: number, signal: AbortSignal) {
      return {
        ctx,
        signal,
        my
      };
    }

    async function runOne(id: string, my: number, env: ReturnType<typeof makeEnv>) {
      const def = CHECKS.find((c) => c.id === id)!;
      const row = rows.get(id)!;
      const t0 = performance.now();
      let res: CheckResult;
      try {
        res = await withTimeout(def.run(env), CHECK_TIMEOUT_MS);
      } catch (e) {
        res =
          e instanceof CheckTimeout
            ? { level: 'fail', reason: '檢測逾時（超過 5 秒沒有回應）。', advice: '可按「重新檢測」再試一次；若持續逾時，該功能可能卡住了。' }
            : { level: 'fail', reason: `檢測時發生錯誤：${e instanceof Error ? e.message : String(e)}。`, advice: '可按「重新檢測」再試一次。' };
      }
      if (disposed || my !== runId) return;
      const ms = performance.now() - t0;
      results.set(id, { ...res, ms });
      row.setResult(res, ms);
      updateSummary();
    }

    async function runAll() {
      controller?.abort();
      controller = new AbortController();
      const my = ++runId;
      results.clear();
      finishedAt = 0;
      reportArea.hidden = true;
      actMsg.set('');
      for (const r of rows.values()) r.setLoading();
      updateSummary();
      rerunBtn.disabled = true;
      const env = makeEnv(my, controller.signal);
      await Promise.all(CHECKS.map((c) => runOne(c.id, my, env)));
      if (disposed || my !== runId) return;
      finishedAt = Date.now();
      rerunBtn.disabled = false;
    }
    row_rerun = (id: string) => {
      if (disposed) return;
      const my = runId;
      rows.get(id)?.setLoading();
      results.delete(id);
      updateSummary();
      void runOne(id, my, makeEnv(my, controller?.signal ?? new AbortController().signal));
    };

    /* 報告 */
    const LV: Record<Level, string> = { ok: '通過', warn: '警告', fail: '失敗', info: '資訊' };
    function overallText(): string {
      const c = counts();
      return c.attention === 0 ? '全部正常' : `${c.attention} 項需注意`;
    }
    function buildReport(): string {
      const d = new Date(finishedAt || Date.now());
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
      const lines = [`FaceClock 連線檢測報告`, `時間：${d.toLocaleString('zh-TW', { hour12: false })}（${tz}）`, `裝置：${ctx.deviceId}`, `整體：${overallText()}`, ''];
      for (const c of CHECKS) {
        const r = results.get(c.id);
        if (!r) {
          lines.push(`[未完成] ${c.title}`);
          continue;
        }
        lines.push(`[${LV[r.level]}] ${c.title} — ${r.reason}${r.advice ? `\n    建議：${r.advice}` : ''}`);
      }
      return lines.join('\n');
    }
    async function copyReport() {
      const text = buildReport();
      let done = false;
      try {
        if (navigator.clipboard && window.isSecureContext) {
          await navigator.clipboard.writeText(text);
          done = true;
        }
      } catch {
        done = false;
      }
      if (!done) {
        // 後備 1：隱藏 textarea + execCommand
        reportArea.value = text;
        reportArea.hidden = false;
        reportArea.focus();
        reportArea.select();
        try {
          done = document.execCommand('copy');
        } catch {
          done = false;
        }
        if (done) reportArea.hidden = true;
      }
      if (done) actMsg.set('已複製報告到剪貼簿');
      else {
        reportArea.value = text;
        reportArea.hidden = false;
        reportArea.focus();
        reportArea.select();
        actMsg.set('無法自動複製，請在下方文字框長按「全選」後複製');
      }
    }
    function writeLog() {
      const payload = {
        overall: overallText(),
        at: finishedAt || Date.now(),
        results: CHECKS.map((c) => {
          const r = results.get(c.id);
          return { id: c.id, level: r?.level ?? 'pending', reason: r?.reason ?? '', ms: r ? Math.round(r.ms) : undefined };
        })
      };
      ctx.log.info('diag', 'report', payload);
      actMsg.set('已寫入 log');
    }
    rerunBtn.addEventListener('click', () => void runAll());
    copyBtn.addEventListener('click', () => void copyReport());
    logBtn.addEventListener('click', writeLog);

    const root = h(
      'div',
      { class: 'sc-pn-root', 'data-testid': 'tab-diagnostics' },
      tabHead('連線檢測', h('button', { class: 'sc-btn sc-btn-sm', type: 'button', 'data-testid': 'diag-rerun-top', on: { click: () => void runAll() } }, '重新檢測')),
      banner('info', h('span', {}, '共 12 項檢查，每項最多 5 秒；', h('b', {}, '警告不代表不能打卡'), '，但建議依「建議」欄處理。')),
      list,
      h('div', { class: 'sc-pn-actions', style: 'margin:0 0 8px' }, actMsg.el),
      reportArea,
      summaryBar
    );
    container.append(root);
    void runAll();

    return () => {
      disposed = true;
      controller?.abort();
      bag.dispose();
      row_rerun = null;
      root.remove();
    };
  }
};
