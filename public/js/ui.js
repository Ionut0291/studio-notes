// Shared UI helpers: DOM builder, icons, popovers, modals, toasts, pickers, sanitizer.

// Let append()/replaceChildren() skip null/false children so conditional UI stays terse.
for (const proto of [Element.prototype, DocumentFragment.prototype]) {
  for (const name of ['append', 'replaceChildren']) {
    const orig = proto[name];
    proto[name] = function (...kids) { return orig.apply(this, kids.flat(Infinity).filter((k) => k != null && k !== false)); };
  }
}

export function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'style' && typeof v === 'object') { for (const [sk, sv] of Object.entries(v)) { if (sk.startsWith('--')) el.style.setProperty(sk, sv); else el.style[sk] = sv; } }
      else if (k === 'dataset') Object.assign(el.dataset, v);
      else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
      else if (k === 'html') el.innerHTML = v;
      else if (k === 'value') el.value = v;
      else if (k in el && typeof v !== 'string') el[k] = v;
      else el.setAttribute(k, v === true ? '' : v);
    }
  }
  append(el, children);
  return el;
}
function append(el, children) {
  for (const c of children) {
    if (c == null || c === false) continue;
    if (Array.isArray(c)) append(el, c);
    else el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
}

const P = {
  home: 'M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6h-6v6H4a1 1 0 0 1-1-1z',
  notes: 'M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9zM14 3v6h6M8 13h8M8 17h5',
  board: 'M4 5a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1zM10.5 5a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1h-3a1 1 0 0 1-1-1zM17 5a1 1 0 0 1 1-1h1a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1h-1a1 1 0 0 1-1-1z',
  calendar: 'M4 7a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2zM4 10h16M8 3v4M16 3v4',
  flame: 'M12 22c4 0 7-2.7 7-7 0-3-2-5.5-3.5-7-.3 2-1.5 3.5-3 3.5C13.5 8 13 5 10 2c0 4-5 6.5-5 13 0 4.3 3 7 7 7z',
  alert: 'M10.3 4.2 2.6 18a2 2 0 0 0 1.7 3h15.4a2 2 0 0 0 1.7-3L13.7 4.2a2 2 0 0 0-3.4 0zM12 9v4M12 17h.01',
  pin: 'M12 17v5M9 3h6l-1 6 4 4v2H6v-2l4-4z',
  star: 'M12 3l2.8 5.7 6.2.9-4.5 4.4 1.1 6.2L12 17.3l-5.6 2.9 1.1-6.2L3 9.6l6.2-.9z',
  trash: 'M4 7h16M10 11v6M14 11v6M5 7l1 13a1 1 0 0 0 1 1h10a1 1 0 0 0 1-1l1-13M9 7V4h6v3',
  archive: 'M3 5a1 1 0 0 1 1-1h16a1 1 0 0 1 1 1v3H3zM5 8v11a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8M10 12h4',
  search: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM20 20l-4-4',
  plus: 'M12 5v14M5 12h14',
  folder: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
  tag: 'M3 12V4a1 1 0 0 1 1-1h8l9 9-9 9zM7.5 7.5h.01',
  category: 'M4 5a1 1 0 0 1 1-1h5v6H4zM14 4h5a1 1 0 0 1 1 1v5h-6zM4 14h6v6H5a1 1 0 0 1-1-1zM14 14h6v5a1 1 0 0 1-1 1h-5z',
  settings: 'M4 6h9M17 6h3M4 12h3M11 12h9M4 18h11M19 18h1M15 4v4M9 10v4M17 16v4',
  more: 'M5 12h.01M12 12h.01M19 12h.01',
  down: 'M6 9l6 6 6-6', right: 'M9 6l6 6-6 6', left: 'M15 6l-6 6 6 6', up: 'M6 15l6-6 6 6',
  x: 'M6 6l12 12M18 6 6 18',
  link: 'M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1',
  image: 'M4 6a1 1 0 0 1 1-1h14a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1zM4 16l5-5 4 4 2-2 5 5M15 9h.01',
  play: 'M8 5v14l11-7z', pause: 'M7 5h3v14H7zM14 5h3v14h-3z',
  check: 'M5 12l5 5L20 7',
  bell: 'M6 16V11a6 6 0 1 1 12 0v5l2 2H4zM10 21h4',
  menu: 'M4 6h16M4 12h16M4 18h16',
  logout: 'M15 4h3a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-3M10 17l-5-5 5-5M5 12h11',
  users: 'M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM2 21v-1a6 6 0 0 1 6-6h2a6 6 0 0 1 6 6v1M16 3.5a4 4 0 0 1 0 7.5M22 21v-1a6 6 0 0 0-4-5.6',
  sun: 'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4',
  moon: 'M20 14.5A8 8 0 1 1 9.5 4 6.5 6.5 0 0 0 20 14.5z',
  copy: 'M9 9h11v11H9zM5 15H4V4h11v1',
  download: 'M12 4v12M7 11l5 5 5-5M5 20h14',
  upload: 'M12 20V8M7 13l5-5 5 5M5 4h14',
  grip: 'M9 6h.01M15 6h.01M9 12h.01M15 12h.01M9 18h.01M15 18h.01',
  comment: 'M4 5h16v11H9l-5 4z',
  prompter: 'M3 5h18v11H3zM8 20h8M12 16v4M7 9h10M7 12h6',
  flag: 'M5 21V4M5 4h11l-2 4 2 4H5',
  user: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4 21a8 8 0 0 1 16 0',
  clock: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 7v5l3 2',
  external: 'M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5',
  list: 'M9 6h11M9 12h11M9 18h11M4.5 6h.01M4.5 12h.01M4.5 18h.01',
  grid: 'M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z',
  filter: 'M4 5h16l-6 8v5l-4 2v-7z',
  bulb: 'M9 18h6M10 21h4M12 3a6 6 0 0 0-4 10.5c.7.7 1 1.5 1 2.5h6c0-1 .3-1.8 1-2.5A6 6 0 0 0 12 3z',
  offline: 'M3 3l18 18M8.5 16.4a5 5 0 0 1 7 0M5 12.9a10 10 0 0 1 5.2-2.7M19 12.9a10 10 0 0 0-2.4-1.8M2 9.3A15 15 0 0 1 6.6 6.6M22 9.3A15 15 0 0 0 11 5.1M12 20h.01',
  refresh: 'M20 11a8 8 0 0 0-14.6-4.5L4 8M4 4v4h4M4 13a8 8 0 0 0 14.6 4.5L20 16M20 20v-4h-4',
  edit: 'M4 20h4L19 9l-4-4L4 16zM14 6l4 4',
  hash: 'M5 9h14M5 15h14M10 4 8 20M16 4l-2 16',
  text: 'M5 6V4h14v2M12 4v16M9 20h6',
  heading: 'M6 4v16M18 4v16M6 12h12',
  ol: 'M10 6h10M10 12h10M10 18h10M4 4h1v4M4 8h2M4 14.5a1 1 0 0 1 2 0c0 1-2 1.5-2 3h2',
  todo: 'M4 5a1 1 0 0 1 1-1h14a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1zM8 12l3 3 5-6',
  quote: 'M5 18V12a6 6 0 0 1 4-5.5M5 12h4v6H5M14 18v-6a6 6 0 0 1 4-5.5M14 12h4v6h-4',
  code: 'M8 7l-5 5 5 5M16 7l5 5-5 5',
  divider: 'M4 12h16',
  callout: 'M4 6a1 1 0 0 1 1-1h14a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1zM8 10h.01M11 10h5M8 14h8',
  video: 'M3 7a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2zM10 9v6l5-3z',
  bookmark: 'M6 4h12v17l-6-4-6 4z',
  invite: 'M15 19a6 6 0 0 0-12 0M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM19 8v6M16 11h6',
  install: 'M12 3v12M7 10l5 5 5-5M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2',
  sidebar: 'M4 5a1 1 0 0 1 1-1h14a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1zM9 4v16',
  zap: 'M13 2 4 14h7l-1 8 9-12h-7z',
};
export function icon(name, size = 18, cls = '') {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', size); svg.setAttribute('height', size);
  svg.setAttribute('class', 'ic ' + cls);
  svg.setAttribute('aria-hidden', 'true');
  const p = document.createElementNS(ns, 'path');
  p.setAttribute('d', P[name] || P.notes);
  svg.append(p);
  if (['more', 'grip'].includes(name)) svg.classList.add('ic-dots');
  if (['play', 'pause'].includes(name)) svg.classList.add('ic-fill');
  return svg;
}

export const COLORS = ['gray', 'brown', 'red', 'orange', 'amber', 'green', 'teal', 'blue', 'indigo', 'purple', 'pink'];
export const PRIORITIES = [
  { v: 4, label: 'Urgent', hint: 'Needs attention right now', color: 'red', icon: 'flame' },
  { v: 3, label: 'High', hint: 'Do this soon', color: 'orange', icon: 'flag' },
  { v: 2, label: 'Medium', hint: 'On the radar', color: 'amber', icon: 'flag' },
  { v: 1, label: 'Low', hint: 'Someday / nice to have', color: 'blue', icon: 'flag' },
  { v: 0, label: 'No priority', hint: '', color: 'gray', icon: 'flag' },
];
export const STATUSES = [
  { v: 'idea', label: 'Idea', color: 'purple', emoji: '💡' },
  { v: 'research', label: 'Research', color: 'teal', emoji: '🔎' },
  { v: 'scripting', label: 'Scripting', color: 'blue', emoji: '✍️' },
  { v: 'filming', label: 'Filming', color: 'orange', emoji: '🎥' },
  { v: 'editing', label: 'Editing', color: 'amber', emoji: '✂️' },
  { v: 'scheduled', label: 'Scheduled', color: 'indigo', emoji: '🗓️' },
  { v: 'published', label: 'Published', color: 'green', emoji: '✅' },
];
export const VIDEO_TYPES = [
  { v: 'long', label: 'Long-form video', emoji: '🎬' }, { v: 'short', label: 'Short', emoji: '⚡' },
  { v: 'live', label: 'Livestream', emoji: '🔴' }, { v: 'community', label: 'Community post', emoji: '💬' },
  { v: 'podcast', label: 'Podcast', emoji: '🎙️' },
];
export const EMOJIS = ('🎬 🎥 📹 🎞️ 📺 🎙️ 🎧 🎵 📸 🖼️ 💡 ✨ 🔥 ⚡ 🚀 🎯 📌 📝 ✍️ 📚 📖 🔎 🧪 🧠 💬 📣 📢 💰 💸 🤝 🏆 ⭐ ❤️ 👀 👋 🙌 😂 🤯 😎 🤔 ' +
  '📅 🗓️ ⏰ ✅ ☑️ ❗ ⚠️ 🛑 🟥 🟧 🟨 🟩 🟦 🟪 📁 🗂️ 🏷️ 🔗 🧰 🛠️ 🎮 🍳 ✈️ 🌍 🏋️ 💻 📱 🎨 🧩 🌱 🐶 🍕 ☕ 🎉').split(' ');

export function esc(s) { return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

// Allow only simple inline formatting inside editor blocks.
const ALLOWED = new Set(['B', 'STRONG', 'I', 'EM', 'U', 'S', 'STRIKE', 'CODE', 'A', 'MARK', 'BR']);
export function sanitize(html) {
  const t = document.createElement('template');
  t.innerHTML = String(html || '');
  const walk = (node) => {
    for (const child of [...node.childNodes]) {
      if (child.nodeType === 3) continue;
      if (child.nodeType !== 1) { child.remove(); continue; }
      const tag = child.tagName;
      if (['SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'EMBED', 'TEMPLATE', 'SVG', 'MATH'].includes(tag)) { child.remove(); continue; }
      walk(child);
      if (!ALLOWED.has(tag)) {
        const frag = document.createDocumentFragment();
        if (['DIV', 'P', 'LI'].includes(tag) && child.previousSibling) frag.append(document.createElement('br'));
        frag.append(...child.childNodes);
        child.replaceWith(frag);
        continue;
      }
      const href = tag === 'A' ? child.getAttribute('href') : null;
      for (const a of [...child.attributes]) child.removeAttribute(a.name);
      if (tag === 'A') {
        if (href && /^(https?:|mailto:)/i.test(href.trim())) {
          child.setAttribute('href', href.trim()); child.setAttribute('target', '_blank'); child.setAttribute('rel', 'noopener noreferrer');
        } else child.replaceWith(...child.childNodes);
      }
    }
  };
  walk(t.content);
  return t.innerHTML;
}
export function textOf(html) { const t = document.createElement('template'); t.innerHTML = String(html || '').replace(/<br\s*\/?>/gi, '\n'); return t.content.textContent || ''; }

// ---------- toasts ----------
let toastWrap;
export function toast(msg, { type = 'info', action, timeout = 3500 } = {}) {
  if (!toastWrap) { toastWrap = h('div', { class: 'toasts', role: 'status', 'aria-live': 'polite' }); document.body.append(toastWrap); }
  const t = h('div', { class: `toast toast-${type}` }, h('span', null, msg),
    action && h('button', { class: 'btn btn-ghost btn-sm', onclick: () => { action.run(); t.remove(); } }, action.label));
  toastWrap.append(t);
  setTimeout(() => { t.classList.add('out'); setTimeout(() => t.remove(), 300); }, timeout);
}

// ---------- popovers & menus ----------
let openPops = [];
export function closePopovers() { openPops.forEach((p) => p.close()); openPops = []; }
const isMobile = () => window.matchMedia('(max-width: 720px)').matches;

export function popover(anchor, content, { placement = 'bottom-start', cls = '', sheet = true, onClose, keepOthers = false, point } = {}) {
  if (!keepOthers) closePopovers();
  const asSheet = sheet && isMobile();
  const pop = h('div', { class: `popover ${asSheet ? 'sheet' : ''} ${cls}`, role: 'dialog' }, content);
  const backdrop = asSheet ? h('div', { class: 'sheet-backdrop' }) : null;
  if (backdrop) document.body.append(backdrop);
  document.body.append(pop);
  const place = () => {
    if (asSheet) return;
    const r = point ? { left: point.x, right: point.x, top: point.y, bottom: point.y, width: 0 } : anchor.getBoundingClientRect();
    const pw = pop.offsetWidth; const ph = pop.offsetHeight;
    let left = placement.endsWith('end') ? r.right - pw : r.left;
    let top = placement.startsWith('top') ? r.top - ph - 6 : r.bottom + 6;
    if (placement.startsWith('right')) { left = r.right + 6; top = r.top; }
    if (top + ph > innerHeight - 8) top = Math.max(8, r.top - ph - 6);
    if (top < 8) top = 8;
    left = Math.max(8, Math.min(left, innerWidth - pw - 8));
    pop.style.left = left + 'px'; pop.style.top = top + 'px';
  };
  place();
  requestAnimationFrame(() => pop.classList.add('in'));
  const onDoc = (e) => { if (!pop.contains(e.target) && !(anchor && anchor.contains?.(e.target)) && !e.target.closest?.('.popover')) close(); };
  const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } };
  setTimeout(() => { document.addEventListener('pointerdown', onDoc, true); }, 0);
  document.addEventListener('keydown', onKey, true);
  const ro = new ResizeObserver(place); ro.observe(pop);
  let closed = false;
  function close() {
    if (closed) return; closed = true;
    document.removeEventListener('pointerdown', onDoc, true);
    document.removeEventListener('keydown', onKey, true);
    ro.disconnect(); pop.remove(); backdrop?.remove();
    openPops = openPops.filter((p) => p.close !== close);
    onClose?.();
  }
  backdrop?.addEventListener('click', close);
  const api = { el: pop, close, place };
  openPops.push(api);
  return api;
}

// items: {label, icon, emoji, color, onClick, danger, checked, hint, divider, header, keepOpen}
export function menu(anchor, items, opts = {}) {
  let pop;
  const list = h('div', { class: 'menu', role: 'menu' });
  const filterable = opts.search;
  let input;
  const render = (term = '') => {
    list.replaceChildren();
    const t = term.toLowerCase();
    for (const it of items) {
      if (it.divider) { if (!t) list.append(h('div', { class: 'menu-div' })); continue; }
      if (it.header) { if (!t) list.append(h('div', { class: 'menu-header' }, it.header)); continue; }
      if (t && !it.label.toLowerCase().includes(t)) continue;
      list.append(h('button', {
        class: `menu-item ${it.danger ? 'danger' : ''} ${it.checked ? 'checked' : ''}`, role: 'menuitem', type: 'button',
        onclick: (e) => { e.stopPropagation(); if (!it.keepOpen) pop.close(); it.onClick?.(e); },
      },
      it.color ? h('span', { class: `dot c-${it.color}` }) : null,
      it.emoji ? h('span', { class: 'menu-emoji' }, iconView(it.emoji)) : null,
      it.icon ? icon(it.icon, 16, it.iconColor ? `c-${it.iconColor} tint` : '') : null,
      h('span', { class: 'menu-label' }, it.label),
      it.hint ? h('span', { class: 'menu-hint' }, it.hint) : null,
      it.checked ? icon('check', 15, 'menu-check') : null));
    }
    if (filterable && opts.onCreate && term.trim() && !items.some((i) => i.label?.toLowerCase() === t)) {
      list.append(h('button', { class: 'menu-item', onclick: () => { pop.close(); opts.onCreate(term.trim()); } }, icon('plus', 16), h('span', { class: 'menu-label' }, `Create “${term.trim()}”`)));
    }
  };
  render();
  const wrap = h('div', null);
  if (opts.title) wrap.append(h('div', { class: 'menu-title' }, opts.title));
  if (filterable) {
    input = h('input', { class: 'menu-search', placeholder: opts.placeholder || 'Search…', oninput: () => render(input.value),
      onkeydown: (e) => { if (e.key === 'Enter') { const first = list.querySelector('.menu-item'); first?.click(); } } });
    wrap.append(input);
  }
  wrap.append(list);
  if (opts.footer) wrap.append(opts.footer);
  pop = popover(anchor, wrap, { cls: 'menu-pop', ...opts });
  if (input && !isMobile()) setTimeout(() => input.focus(), 10);
  return pop;
}

// ---------- modal ----------
export function modal({ title, body, actions = [], wide = false, onClose, cls = '' }) {
  const backdrop = h('div', { class: 'modal-backdrop' });
  const box = h('div', { class: `modal ${wide ? 'wide' : ''} ${cls}`, role: 'dialog', 'aria-modal': 'true' },
    title ? h('div', { class: 'modal-head' }, h('h2', null, title), h('button', { class: 'icon-btn', 'aria-label': 'Close', onclick: () => close() }, icon('x'))) : null,
    h('div', { class: 'modal-body' }, body),
    actions.length ? h('div', { class: 'modal-foot' }, actions.map((a) => h('button', {
      class: `btn ${a.primary ? 'btn-primary' : a.danger ? 'btn-danger' : 'btn-ghost'}`, type: 'button',
      onclick: async () => { const r = await a.onClick?.(); if (r !== false) close(); },
    }, a.label))) : null);
  backdrop.append(box);
  document.body.append(backdrop);
  requestAnimationFrame(() => backdrop.classList.add('in'));
  const onKey = (e) => { if (e.key === 'Escape' && !document.querySelector('.popover')) close(); };
  document.addEventListener('keydown', onKey);
  backdrop.addEventListener('pointerdown', (e) => { if (e.target === backdrop) close(); });
  function close() { document.removeEventListener('keydown', onKey); backdrop.remove(); onClose?.(); }
  const first = box.querySelector('input, textarea, select');
  if (first) setTimeout(() => first.focus(), 30);
  return { close, el: box };
}

export function confirmDialog(message, { title = 'Are you sure?', confirm = 'Delete', danger = true } = {}) {
  return new Promise((resolve) => {
    let done = false;
    modal({ title, body: h('p', { class: 'muted' }, message), onClose: () => { if (!done) resolve(false); },
      actions: [{ label: 'Cancel', onClick: () => {} }, { label: confirm, danger, primary: !danger, onClick: () => { done = true; resolve(true); } }] });
  });
}

export function promptDialog(title, { value = '', placeholder = '', confirm = 'Save', type = 'text' } = {}) {
  return new Promise((resolve) => {
    let done = false;
    const input = h('input', { class: 'input', value, placeholder, type });
    const m = modal({ title, body: input, onClose: () => { if (!done) resolve(null); },
      actions: [{ label: 'Cancel' }, { label: confirm, primary: true, onClick: () => { done = true; resolve(input.value.trim()); } }] });
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { done = true; resolve(input.value.trim()); m.close(); } });
    setTimeout(() => input.select(), 40);
  });
}

// ---------- pickers ----------
export function colorPicker(anchor, current, onPick) {
  const grid = h('div', { class: 'color-grid' }, COLORS.map((c) => h('button', {
    class: `swatch c-${c} ${c === current ? 'on' : ''}`, title: c, 'aria-label': c,
    onclick: () => { p.close(); onPick(c); },
  })));
  const p = popover(anchor, h('div', null, h('div', { class: 'menu-title' }, 'Colour'), grid), { keepOthers: true });
  return p;
}
// An icon is an emoji or a small picture.
export const isPicture = (v) => String(v || '').startsWith('data:image/');
export function iconView(v) { return isPicture(v) ? h('img', { class: 'icon-pic', src: v, alt: '' }) : v; }
// Shrinks a chosen picture to a small square. "cover" fills it (faces), "contain" shows all of it (logos).
async function makeIcon(file, fit) {
  const img = new Image(); const url = URL.createObjectURL(file);
  try {
    await new Promise((res, rej) => { img.onload = res; img.onerror = () => rej(new Error('That file could not be opened as a picture')); img.src = url; });
    const size = 128; const c = document.createElement('canvas'); c.width = c.height = size; const g = c.getContext('2d');
    const iw = img.naturalWidth || size; const ih = img.naturalHeight || size;
    const k = fit === 'cover' ? Math.max(size / iw, size / ih) : Math.min(size / iw, size / ih);
    g.imageSmoothingQuality = 'high'; g.drawImage(img, (size - iw * k) / 2, (size - ih * k) / 2, iw * k, ih * k);
    let out = c.toDataURL('image/webp', 0.9); // browsers that can't write WebP give a PNG here
    if (out.length > 60000) { g.globalCompositeOperation = 'destination-over'; g.fillStyle = '#fff'; g.fillRect(0, 0, size, size); out = c.toDataURL('image/jpeg', 0.85); }
    return out;
  } finally { URL.revokeObjectURL(url); }
}
function choosePicture(fit, onPick) {
  const input = h('input', { type: 'file', accept: 'image/*', class: 'icon-file' });
  input.addEventListener('change', async () => {
    const file = input.files[0]; input.remove(); if (!file) return;
    try { await onPick(await makeIcon(file, fit)); } catch (e) { toast(e.message, { type: 'error' }); }
  });
  input.addEventListener('cancel', () => input.remove());
  document.body.append(input); input.click();
}
export function emojiPicker(anchor, onPick, { allowNone = true, picture = null } = {}) {
  const input = h('input', { class: 'menu-search', placeholder: 'Type or paste any emoji…', maxLength: 8 });
  const grid = h('div', { class: 'emoji-grid' }, EMOJIS.map((e) => h('button', { class: 'emoji-btn', onclick: () => { p.close(); onPick(e); } }, e)));
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && input.value.trim()) { p.close(); onPick(input.value.trim()); } });
  const p = popover(anchor, h('div', { class: 'emoji-pop' }, input, grid,
    picture ? h('button', { class: 'btn btn-sm btn-block', onclick: () => { p.close(); choosePicture(picture, onPick); } }, icon('image', 15), 'Use your own picture') : null,
    allowNone ? h('button', { class: 'btn btn-ghost btn-sm btn-block', onclick: () => { p.close(); onPick(''); } }, 'Remove icon') : null), { keepOthers: true });
  return p;
}

// ---------- formatting ----------
export function relTime(ts) {
  const d = (Date.now() - ts) / 1000;
  if (d < 45) return 'just now';
  if (d < 3600) return `${Math.round(d / 60)}m ago`;
  if (d < 86400) return `${Math.round(d / 3600)}h ago`;
  if (d < 86400 * 7) return `${Math.round(d / 86400)}d ago`;
  return new Date(ts).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: new Date(ts).getFullYear() === new Date().getFullYear() ? undefined : 'numeric' });
}
export function todayStr(offset = 0) { const d = new Date(); d.setDate(d.getDate() + offset); return isoDate(d); }
export function isoDate(d) { return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; }
export function fmtDay(s, { weekday = false } = {}) {
  if (!s) return '';
  const [y, m, d] = s.split('-').map(Number);
  const date = new Date(y, m - 1, d);
  const diff = Math.round((date - new Date(new Date().toDateString())) / 864e5);
  if (diff === 0) return 'Today'; if (diff === 1) return 'Tomorrow'; if (diff === -1) return 'Yesterday';
  return date.toLocaleDateString(undefined, { weekday: weekday ? 'short' : undefined, day: 'numeric', month: 'short', year: y === new Date().getFullYear() ? undefined : 'numeric' });
}
export function daysUntil(s) { if (!s) return null; const [y, m, d] = s.split('-').map(Number); return Math.round((new Date(y, m - 1, d) - new Date(new Date().toDateString())) / 864e5); }
export function initials(name) { return String(name || '?').split(/\s+/).map((p) => p[0]).slice(0, 2).join('').toUpperCase(); }
export function avatar(user, size = 22) {
  if (!user) return null;
  if (user.icon) return h('span', { class: `avatar has-icon c-${user.color || 'gray'}`, title: user.name, style: { width: size + 'px', height: size + 'px', fontSize: Math.round(size * 0.58) + 'px' } }, iconView(user.icon));
  return h('span', { class: `avatar c-${user.color || 'gray'}`, title: user.name, style: { width: size + 'px', height: size + 'px', fontSize: Math.round(size * 0.42) + 'px' } }, initials(user.name));
}
export function debounce(fn, ms) { let t; const d = (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; d.flush = (...a) => { clearTimeout(t); fn(...a); }; d.cancel = () => clearTimeout(t); return d; }
export function youtubeId(url) {
  try {
    const u = new URL(url); const host = u.hostname.replace(/^(www\.|m\.|music\.)/, '');
    if (host === 'youtu.be') return u.pathname.slice(1).split('/')[0] || null;
    if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
      if (u.searchParams.get('v')) return u.searchParams.get('v');
      const m = u.pathname.match(/^\/(shorts|embed|live|v)\/([\w-]{6,})/); if (m) return m[2];
    }
  } catch { /* noop */ }
  return null;
}
export function isUrl(s) { return /^https?:\/\/[^\s]+$/i.test(String(s).trim()); }
