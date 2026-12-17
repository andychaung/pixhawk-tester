'use strict';

/** 轻量 DOM 工具：不引第三方框架，保持零构建。 */

export function h(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value === null || value === undefined || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'html') node.innerHTML = value;
    else if (key === 'text') node.textContent = value;
    else if (key === 'dataset') Object.assign(node.dataset, value);
    else if (key.startsWith('on') && typeof value === 'function') {
      node.addEventListener(key.slice(2).toLowerCase(), value);
    } else if (key in node && key !== 'style' && key !== 'list') {
      node[key] = value;
    } else {
      node.setAttribute(key, value === true ? '' : value);
    }
  }
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

export function el(html) {
  const tpl = document.createElement('template');
  tpl.innerHTML = html.trim();
  return tpl.content.firstElementChild;
}

export function clear(node) {
  while (node && node.firstChild) node.removeChild(node.firstChild);
}

export function qs(sel, root = document) { return root.querySelector(sel); }
export function qsa(sel, root = document) { return [...root.querySelectorAll(sel)]; }

export function fmtDuration(sec) {
  if (!Number.isFinite(sec)) return '—';
  if (sec < 10) return `${sec.toFixed(1)}s`;
  return `${Math.round(sec)}s`;
}

export function fmtBytes(n) {
  if (!Number.isFinite(n)) return '—';
  const units = ['B', 'KB', 'MB', 'GB'];
  let v = n; let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

export function fmtClock(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export function fmtStamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export function statusText(status) {
  return { PASS: '通过', FAIL: '失败', WARN: '警告', SKIP: '跳过', ERROR: '检测错误', RUNNING: '测试中', PENDING: '待测' }[status] || status || '—';
}

export function statusPill(status) {
  const s = String(status || 'PENDING').toUpperCase();
  return `<span class="status-pill ${s.toLowerCase()}">${statusText(s)}</span>`;
}

export function hex(n, pad = 8) {
  return `0x${(Number(n) >>> 0).toString(16).padStart(pad, '0')}`;
}

export function parseHexAddress(text) {
  const s = String(text || '').trim();
  if (!s) return null;
  const m = /^0x([0-9a-f]{1,8})$/i.exec(s) || /^([0-9a-f]{1,8})$/i.exec(s);
  if (!m) return null;
  return parseInt(m[1], 16);
}

export function downloadTextFallback(text, name) {
  const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}
