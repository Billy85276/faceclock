/**
 * 後台共用的小工具：DOM 建立、toast、確認對話框（不使用 window.confirm/alert/prompt，
 * 因為 kiosk 全螢幕/PWA 模式下原生對話框會跳出瀏覽器框、手感很差）。
 * 樣式在 src/ui/admin/admin.css（class 前綴 sc-）。
 */

type Child = Node | string | number | null | undefined | false;
type Attrs = Record<string, unknown> & { class?: string; style?: string | Partial<CSSStyleDeclaration>; on?: Record<string, EventListener> };

/** 超輕量 hyperscript：h('div', {class:'sc-card'}, h('h3', {}, '標題'), '文字') */
export function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Attrs = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = String(v);
    else if (k === 'style') {
      if (typeof v === 'string') el.setAttribute('style', v);
      else Object.assign(el.style, v);
    } else if (k === 'on') {
      for (const [ev, fn] of Object.entries(v as Record<string, EventListener>)) el.addEventListener(ev, fn);
    } else if (k in el && k !== 'list' && k !== 'form') {
      (el as unknown as Record<string, unknown>)[k] = v;
    } else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children.flat() as Child[]) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

export function clear(el: Element): void {
  while (el.firstChild) el.removeChild(el.firstChild);
}

let toastHost: HTMLElement | null = null;
export function toast(message: string, kind: 'info' | 'ok' | 'warn' | 'error' = 'info', ms = 2600): void {
  if (!toastHost || !toastHost.isConnected) {
    toastHost = h('div', { class: 'sc-toast-host', role: 'status', 'aria-live': 'polite' });
    document.body.append(toastHost);
  }
  const t = h('div', { class: `sc-toast sc-toast-${kind}` }, message);
  toastHost.append(t);
  requestAnimationFrame(() => t.classList.add('show'));
  setTimeout(() => {
    t.classList.remove('show');
    setTimeout(() => t.remove(), 250);
  }, ms);
}

export interface ModalOpts {
  title: string;
  body?: Node | string;
  confirmText?: string;
  cancelText?: string | null;
  danger?: boolean;
}

/** 通用確認框。回傳 true=確認 / false=取消 */
export function confirmModal(opts: ModalOpts): Promise<boolean> {
  return new Promise((resolve) => {
    const done = (v: boolean) => {
      overlay.classList.remove('show');
      setTimeout(() => overlay.remove(), 200);
      resolve(v);
    };
    const overlay = h(
      'div',
      { class: 'sc-modal-overlay', role: 'dialog', 'aria-modal': 'true' },
      h(
        'div',
        { class: 'sc-modal' },
        h('h3', {}, opts.title),
        opts.body ? h('div', { class: 'sc-modal-body' }, opts.body) : null,
        h(
          'div',
          { class: 'sc-modal-actions' },
          opts.cancelText === null ? null : h('button', { class: 'sc-btn', type: 'button', on: { click: () => done(false) } }, opts.cancelText ?? '取消'),
          h('button', { class: `sc-btn ${opts.danger ? 'sc-btn-danger' : 'sc-btn-primary'}`, type: 'button', on: { click: () => done(true) } }, opts.confirmText ?? '確定')
        )
      )
    );
    document.body.append(overlay);
    requestAnimationFrame(() => overlay.classList.add('show'));
  });
}

/** 單行文字輸入框。回傳 string 或 null(取消) */
export function promptModal(opts: { title: string; label?: string; value?: string; placeholder?: string; confirmText?: string; type?: string }): Promise<string | null> {
  return new Promise((resolve) => {
    const input = h('input', { class: 'sc-input', type: opts.type ?? 'text', value: opts.value ?? '', placeholder: opts.placeholder ?? '' });
    const done = (v: string | null) => {
      overlay.classList.remove('show');
      setTimeout(() => overlay.remove(), 200);
      resolve(v);
    };
    const overlay = h(
      'div',
      { class: 'sc-modal-overlay', role: 'dialog', 'aria-modal': 'true' },
      h(
        'div',
        { class: 'sc-modal' },
        h('h3', {}, opts.title),
        h('label', { class: 'sc-field' }, opts.label ? h('span', {}, opts.label) : null, input),
        h(
          'div',
          { class: 'sc-modal-actions' },
          h('button', { class: 'sc-btn', type: 'button', on: { click: () => done(null) } }, '取消'),
          h('button', { class: 'sc-btn sc-btn-primary', type: 'button', on: { click: () => done(input.value) } }, opts.confirmText ?? '確定')
        )
      )
    );
    input.addEventListener('keydown', (e) => {
      if ((e as KeyboardEvent).key === 'Enter') done(input.value);
      if ((e as KeyboardEvent).key === 'Escape') done(null);
    });
    document.body.append(overlay);
    requestAnimationFrame(() => {
      overlay.classList.add('show');
      input.focus();
    });
  });
}

/** 區塊卡片：card('標題', 內容...) */
export function card(title: string | null, ...children: Child[]): HTMLElement {
  return h('section', { class: 'sc-card' }, title ? h('h3', { class: 'sc-card-title' }, title) : null, ...children);
}

/** 觸發瀏覽器下載文字檔（匯出 JSON/CSV；使用 Blob + a[download]） */
export function downloadText(filename: string, text: string, mime = 'application/json'): void {
  const blob = new Blob([mime.startsWith('text/csv') ? '﻿' + text : text], { type: `${mime};charset=utf-8` });
  const url = URL.createObjectURL(blob);
  const a = h('a', { href: url, download: filename });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

export function fmtDateTime(ts: number): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}/${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
