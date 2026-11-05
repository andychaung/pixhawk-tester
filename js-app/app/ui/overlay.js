'use strict';

import { h, clear, statusPill } from './dom.js';

const modalRoot = () => document.getElementById('modalRoot');
const pickerRoot = () => document.getElementById('pickerRoot');

function mount(node, root) {
  root.append(node);
  return () => { try { node.remove(); } catch (_) { /* noop */ } };
}

function escClose(fn) {
  const handler = (e) => { if (e.key === 'Escape') { e.preventDefault(); fn(); } };
  document.addEventListener('keydown', handler);
  return () => document.removeEventListener('keydown', handler);
}

/** 通用模态框。body 可以是字符串/节点。返回 { close, mask } */
export function showModal({ title, subtitle = '', body = '', footer = null, wide = false, onClose = null }) {
  const mask = h('div', { class: 'modal-mask' });
  const modal = h('div', { class: `modal${wide ? ' wide' : ''}` });
  const bodyNode = h('div', { class: 'modal-body' });
  if (body instanceof Node) bodyNode.append(body);
  else if (Array.isArray(body)) {
    for (const b of body) bodyNode.append(b instanceof Node ? b : h('p', { text: String(b) }));
  } else if (body) bodyNode.append(h('p', { text: String(body), style: 'white-space:pre-wrap' }));

  let unEsc = () => {};
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    unEsc();
    mask.remove();
    if (onClose) onClose();
  };
  const foot = footer || h('div', { class: 'modal-foot' },
    h('button', { class: 'btn', text: '关闭', onclick: close }));

  modal.append(
    h('div', { class: 'modal-head' },
      h('div', {}, h('h3', { text: title }), subtitle ? h('p', { text: subtitle }) : null),
      h('div', { class: 'spacer' }),
      h('button', { class: 'icon-btn', text: '✕', title: '关闭', onclick: close })),
    bodyNode,
    foot,
  );
  mask.append(modal);
  mask.addEventListener('mousedown', (e) => { if (e.target === mask) close(); });
  mount(mask, modalRoot());
  unEsc = escClose(close);
  return { mask, modal, body: bodyNode, close };
}

/** 确认框，返回 Promise<boolean>。 */
export function confirmDialog({
  title = '确认操作', subtitle = '', body = '', okText = '确认', cancelText = '取消',
  danger = false, wide = false, extra = null,
} = {}) {
  return new Promise((resolve) => {
    let decided = false;
    const finish = (value) => {
      if (decided) return;
      decided = true;
      handle.close();
      resolve(value);
    };
    const ok = h('button', { class: `btn ${danger ? 'danger' : 'primary'}`, text: okText, onclick: () => finish(true) });
    const foot = h('div', { class: 'modal-foot' },
      extra || null,
      h('div', { class: 'spacer' }),
      h('button', { class: 'btn', text: cancelText, onclick: () => finish(false) }),
      ok);
    const handle = showModal({ title, subtitle, body, footer: foot, wide, onClose: () => finish(false) });
  });
}

/**
 * 设备选择框（串口/USB）。
 * items: [{ value, title, sub, tag }]
 * 返回 Promise<value|null>
 */
export function pickerDialog({ title, subtitle = '', items, emptyText = '没有可用设备', cancelText = '取消' }) {
  return new Promise((resolve) => {
    let decided = false;
    const finish = (value) => {
      if (decided) return;
      decided = true;
      handle.close();
      resolve(value);
    };
    const list = h('div', { class: 'picker-list' });
    if (!items.length) list.append(h('div', { class: 'empty-note', text: emptyText }));
    for (const item of items) {
      list.append(h('button', {
        class: 'picker-item', type: 'button',
        onclick: () => finish(item.value),
      },
      h('div', { class: 'pi-main' },
        h('b', { text: item.title || item.value }),
        item.sub ? h('small', { text: item.sub }) : null),
      item.tag ? h('span', { class: 'pi-tag', text: item.tag }) : null));
    }
    const foot = h('div', { class: 'modal-foot' },
      h('div', { class: 'spacer' }),
      h('button', { class: 'btn', text: cancelText, onclick: () => finish(null) }));
    const handle = showModal({ title, subtitle, body: list, footer: foot, onClose: () => finish(null) });
  });
}

/** 右侧抽屉（高级测试工作区）。 */
export function openDrawer({ title, subtitle = '', body = '', onClose = null }) {
  const mask = h('div', { class: 'adv-drawer-mask' });
  const drawer = h('div', { class: 'adv-drawer' });
  const bodyNode = h('div', { class: 'adv-drawer-body' });
  if (body instanceof Node) bodyNode.append(body);
  const close = () => {
    unEsc();
    mask.remove();
    if (onClose) onClose();
  };
  drawer.append(
    h('div', { class: 'adv-drawer-head' },
      h('div', {}, h('h3', { text: title }), subtitle ? h('div', { class: 'sub', text: subtitle }) : null),
      h('div', { class: 'spacer' }),
      h('button', { class: 'icon-btn', text: '✕', title: '关闭', onclick: close })),
    bodyNode,
  );
  mask.append(drawer);
  mask.addEventListener('mousedown', (e) => { if (e.target === mask) close(); });
  document.body.append(mask);
  const unEsc = escClose(close);
  return { close, body: bodyNode, mask, drawer };
}

let toastSeq = 0;
export function toast(message, kind = 'info', ms = 3200) {
  const root = document.getElementById('toastRoot');
  if (!root) return;
  const node = h('div', { class: `toast ${kind}`, text: message });
  node.dataset.id = String(++toastSeq);
  root.append(node);
  setTimeout(() => {
    node.classList.add('out');
    setTimeout(() => node.remove(), 220);
  }, ms);
}

export { statusPill };
