// Small DOM helpers and a non-blocking sheet (no native alert/confirm/prompt,
// because a blocking dialog freezes the page and with it the audio).

export const $ = (sel, root = document) => root.querySelector(sel);

export function el(tag, attrs = {}, ...kids) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'style' && typeof v === 'object') { for (const [sk, sv] of Object.entries(v)) node.style.setProperty(sk.startsWith('--') ? sk : sk.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase()), sv); }
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
    else if (v === true) node.setAttribute(k, '');
    else node.setAttribute(k, v);
  }
  for (const kid of kids.flat()) {
    if (kid == null || kid === false) continue;
    node.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return node;
}

let sheetClose = null;

export function openSheet(title, body, { onClose } = {}) {
  closeSheet();
  const root = $('#sheet');
  root.replaceChildren(
    el('div', { class: 'sheet-card', role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
      el('div', { class: 'sheet-head' },
        el('h2', {}, title),
        el('button', { class: 'btn ghost', type: 'button', onclick: () => closeSheet() }, 'Close')),
      el('div', { class: 'sheet-body' }, body)));
  root.hidden = false;
  sheetClose = onClose || null;
}

export function closeSheet() {
  const root = $('#sheet');
  if (!root || root.hidden) return;
  root.hidden = true;
  root.replaceChildren();
  const fn = sheetClose;
  sheetClose = null;
  if (fn) fn();
}

export function sheetOpen() {
  const root = $('#sheet');
  return !!root && !root.hidden;
}

export function load(key, fallback) {
  try { const v = localStorage.getItem(key); return v == null ? fallback : JSON.parse(v); } catch { return fallback; }
}

export function save(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch {}
}

let wakeLock = null;

// Keep the screen on. Re-requested whenever the page becomes visible again,
// because iOS drops the lock when the screen locks or the app is switched.
export function keepAwake() {
  const ask = async () => {
    if (document.visibilityState !== 'visible' || !('wakeLock' in navigator)) return;
    if (wakeLock && !wakeLock.released) return;
    try { wakeLock = await navigator.wakeLock.request('screen'); } catch {}
  };
  ask();
  document.addEventListener('visibilitychange', ask);
  return () => !!(wakeLock && !wakeLock.released);
}
