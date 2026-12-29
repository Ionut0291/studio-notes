// A Notion-style block editor: slash commands, markdown shortcuts, drag to reorder,
// link preview cards, YouTube embeds, image uploads and an inline formatting toolbar.
import { h, icon, esc, sanitize, menu, popover, closePopovers, toast, youtubeId, isUrl, emojiPicker, colorPicker, avatar } from './ui.js';
import { upload, linkPreview } from './api.js';

export const TEXT_TYPES = new Set(['p', 'h1', 'h2', 'h3', 'ul', 'ol', 'todo', 'quote', 'callout', 'code']);
export const BLOCK_DEFS = [
  { type: 'p', label: 'Text', icon: 'text', hint: 'Plain text', keys: 'paragraph plain' },
  { type: 'h1', label: 'Heading 1', icon: 'heading', hint: '#', keys: 'title big' },
  { type: 'h2', label: 'Heading 2', icon: 'heading', hint: '##', keys: 'subtitle section' },
  { type: 'h3', label: 'Heading 3', icon: 'heading', hint: '###', keys: 'small' },
  { type: 'ul', label: 'Bulleted list', icon: 'list', hint: '-', keys: 'bullet unordered' },
  { type: 'ol', label: 'Numbered list', icon: 'ol', hint: '1.', keys: 'ordered number' },
  { type: 'todo', label: 'To-do list', icon: 'todo', hint: '[]', keys: 'checkbox checklist task' },
  { type: 'quote', label: 'Quote', icon: 'quote', hint: '>', keys: 'blockquote' },
  { type: 'callout', label: 'Callout', icon: 'callout', hint: 'Highlighted box', keys: 'note tip warning info' },
  { type: 'code', label: 'Code', icon: 'code', hint: '```', keys: 'snippet' },
  { type: 'divider', label: 'Divider', icon: 'divider', hint: '---', keys: 'line separator hr' },
  { type: 'image', label: 'Image', icon: 'image', hint: 'Upload or link', keys: 'picture photo thumbnail' },
  { type: 'bookmark', label: 'Link preview', icon: 'link', hint: 'Rich card for any link', keys: 'url bookmark web embed' },
  { type: 'video', label: 'YouTube video', icon: 'video', hint: 'Playable embed', keys: 'youtube embed movie' },
];
const PLACEHOLDER = { h1: 'Heading 1', h2: 'Heading 2', h3: 'Heading 3', ul: 'List item', ol: 'List item', todo: 'To-do', quote: 'Quote', callout: 'Write a callout…', code: 'Code' };
const uid = () => Math.random().toString(36).slice(2, 10);
const MOD = /Mac|iPhone|iPad/.test(navigator.platform) ? 'metaKey' : 'ctrlKey';

function clean(html) {
  let out = sanitize(html);
  for (let i = 0; i < 3; i++) out = out.replace(/<(b|strong|i|em|u|s|strike|code|mark|a)(\s[^>]*)?><\/\1>/gi, '');
  return out === '<br>' ? '' : out;
}
function selRange() { const s = getSelection(); return s.rangeCount ? s.getRangeAt(0) : null; }
function caretOffset(el) {
  const r = selRange(); if (!r || !el.contains(r.startContainer)) return 0;
  const pre = document.createRange(); pre.selectNodeContents(el); pre.setEnd(r.startContainer, r.startOffset);
  return pre.toString().length;
}
function setCaret(el, pos) {
  el.focus({ preventScroll: true });
  const sel = getSelection(); const r = document.createRange();
  if (pos === 'start' || pos === 0) { r.setStart(el, 0); r.collapse(true); }
  else if (pos === 'end' || pos == null) { r.selectNodeContents(el); r.collapse(false); }
  else {
    let left = pos; const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let node; let placed = false;
    while ((node = walker.nextNode())) {
      if (left <= node.length) { r.setStart(node, left); placed = true; break; }
      left -= node.length;
    }
    if (!placed) { r.selectNodeContents(el); r.collapse(false); } else r.collapse(true);
  }
  sel.removeAllRanges(); sel.addRange(r);
  const rect = (r.getClientRects()[0] || el.getBoundingClientRect());
  if (rect.bottom > innerHeight - 80 || rect.top < 70) el.scrollIntoView({ block: 'center', behavior: 'smooth' });
}
const atStart = (el) => { const r = selRange(); return r && r.collapsed && caretOffset(el) === 0; };
const atEnd = (el) => { const r = selRange(); return r && r.collapsed && caretOffset(el) === el.textContent.length; };
function caretLine(el, which) {
  const r = selRange(); if (!r || !r.collapsed) return false;
  const rects = r.getClientRects(); const box = el.getBoundingClientRect();
  if (!rects.length) return true;
  const lh = parseFloat(getComputedStyle(el).lineHeight) || 24;
  return which === 'first' ? rects[0].top - box.top < lh * 0.8 : box.bottom - rects[rects.length - 1].bottom < lh * 0.8;
}
function parseLine(line) {
  const m = [
    [/^###\s+/, 'h3'], [/^##\s+/, 'h2'], [/^#\s+/, 'h1'], [/^[-*•]\s+\[\s?\]\s+/, 'todo'], [/^[-*•]\s+\[x\]\s+/i, 'todo', true],
    [/^[-*•]\s+/, 'ul'], [/^\d+[.)]\s+/, 'ol'], [/^>\s+/, 'quote'],
  ];
  for (const [re, type, checked] of m) if (re.test(line)) return { id: uid(), type, text: esc(line.replace(re, '')), checked: !!checked };
  if (isUrl(line.trim())) return youtubeId(line.trim()) ? { id: uid(), type: 'video', url: line.trim() } : { id: uid(), type: 'bookmark', url: line.trim() };
  return { id: uid(), type: 'p', text: esc(line) };
}

export class Editor {
  constructor(root, { blocks, readOnly = false, wsId, onChange, people = () => [], onMention }) {
    this.people = people; this.onMention = onMention;
    this.root = root; this.readOnly = readOnly; this.wsId = wsId; this.onChange = onChange;
    this.blocks = Array.isArray(blocks) && blocks.length ? structuredClone(blocks) : [{ id: uid(), type: 'p', text: '' }];
    this.slash = null; this.toolbar = null; this.currentId = null;
    root.classList.add('editor');
    root.classList.toggle('readonly', readOnly);
    this.bind();
    this.render();
  }

  // ---------- model ----------
  idx(id) { return this.blocks.findIndex((b) => b.id === id); }
  get(id) { return this.blocks.find((b) => b.id === id); }
  textEl(id) { return this.root.querySelector(`.blk[data-id="${id}"] .blk-text`); }
  wrapEl(id) { return this.root.querySelector(`.blk[data-id="${id}"]`); }
  changed() { this.onChange?.(this.getBlocks()); }
  getBlocks() { return this.blocks.map(({ playing, loading, ...b }) => b); }
  setBlocks(blocks) { this.blocks = blocks.length ? structuredClone(blocks) : [{ id: uid(), type: 'p', text: '' }]; this.render(); }
  insertAfter(id, block) { const i = id ? this.idx(id) : this.blocks.length - 1; this.blocks.splice(i + 1, 0, block); return block; }
  remove(id) { const i = this.idx(id); if (i >= 0) this.blocks.splice(i, 1); if (!this.blocks.length) this.blocks.push({ id: uid(), type: 'p', text: '' }); }
  focusBlock(id, pos = 'end') {
    const el = this.textEl(id);
    if (el) setCaret(el, pos);
    else { const w = this.wrapEl(id); w?.focus(); w?.scrollIntoView({ block: 'nearest' }); }
  }
  focusEnd() {
    const last = this.blocks[this.blocks.length - 1];
    if (!TEXT_TYPES.has(last.type) || last.type === 'code' || (last.text && last.text.trim())) {
      const b = this.insertAfter(last.id, { id: uid(), type: 'p', text: '' }); this.render(); this.focusBlock(b.id);
    } else this.focusBlock(last.id);
  }

  // ---------- rendering ----------
  render() {
    const frag = document.createDocumentFragment();
    let counters = [];
    for (const b of this.blocks) {
      const lvl = b.indent || 0;
      let num = 0;
      if (b.type === 'ol') { counters.length = lvl + 1; counters[lvl] = (counters[lvl] || 0) + 1; num = counters[lvl]; } else counters.length = Math.min(counters.length, lvl);
      frag.append(this.renderBlock(b, num));
    }
    this.root.replaceChildren(frag);
  }
  rerenderBlock(b) {
    const old = this.wrapEl(b.id); if (!old) return;
    const num = Number(old.dataset.num || 0);
    old.replaceWith(this.renderBlock(b, num));
  }

  renderBlock(b, num) {
    const wrap = h('div', { class: `blk blk-${b.type} ${b.type === 'todo' && b.checked ? 'done' : ''}`, dataset: { id: b.id, num }, style: { '--indent': b.indent || 0 } });
    if (!TEXT_TYPES.has(b.type)) wrap.tabIndex = -1;
    if (!this.readOnly) {
      wrap.append(h('div', { class: 'blk-gutter', contenteditable: 'false' },
        h('button', { class: 'gutter-btn', title: 'Add block below', tabIndex: -1, onclick: () => this.addBelow(b.id) }, icon('plus', 16)),
        h('button', { class: 'gutter-btn handle', title: 'Drag to move · click for options', draggable: 'true', tabIndex: -1,
          onclick: (e) => this.blockMenu(b, e.currentTarget),
          ondragstart: (e) => { this.dragId = b.id; e.dataTransfer.setData('text/x-block', b.id); e.dataTransfer.effectAllowed = 'move'; wrap.classList.add('dragging'); },
          ondragend: () => { wrap.classList.remove('dragging'); this.clearDrop(); } }, icon('grip', 16))));
    }
    const body = h('div', { class: 'blk-body' });
    wrap.append(body);
    const editable = !this.readOnly;
    const text = () => h('div', { class: 'blk-text', contenteditable: editable ? 'true' : 'false', spellcheck: b.type !== 'code', 'data-ph': PLACEHOLDER[b.type] || '', html: clean(b.text || '') });

    switch (b.type) {
      case 'ul': body.append(h('span', { class: 'bullet', contenteditable: 'false' }, ['•', '◦', '▪'][(b.indent || 0) % 3]), text()); break;
      case 'ol': body.append(h('span', { class: 'bullet num', contenteditable: 'false' }, `${num}.`), text()); break;
      case 'todo': body.append(h('button', { class: `check ${b.checked ? 'on' : ''}`, contenteditable: 'false', disabled: this.readOnly, 'aria-label': 'Toggle done',
        onclick: () => { b.checked = !b.checked; wrap.classList.toggle('done', b.checked); wrap.querySelector('.check').classList.toggle('on', b.checked); this.changed(); } }, icon('check', 14)), text()); break;
      case 'callout': wrap.classList.add(`c-${b.color || 'gray'}`);
        body.append(h('button', { class: 'callout-emoji', contenteditable: 'false', disabled: this.readOnly,
          onclick: (e) => emojiPicker(e.currentTarget, (em) => { b.emoji = em || '💡'; this.rerenderBlock(b); this.changed(); }, { allowNone: false }) }, b.emoji || '💡'), text()); break;
      case 'divider': body.append(h('hr')); break;
      case 'image': body.append(this.renderImage(b)); break;
      case 'bookmark': body.append(this.renderBookmark(b)); break;
      case 'video': body.append(this.renderVideo(b)); break;
      default: body.append(text());
    }
    return wrap;
  }

  renderImage(b) {
    if (b.src) {
      const fig = h('figure', { class: `img-fig size-${b.width || 'full'}` },
        h('img', { src: b.src, alt: b.caption ? b.caption.replace(/<[^>]+>/g, '') : '', loading: 'lazy', onclick: () => window.open(b.src, '_blank', 'noopener') }));
      if (!this.readOnly || b.caption) fig.append(h('figcaption', { class: 'blk-caption', contenteditable: this.readOnly ? 'false' : 'true', 'data-ph': 'Add a caption…', html: clean(b.caption || '') }));
      return fig;
    }
    if (this.readOnly) return h('div', { class: 'empty-embed' }, 'Empty image');
    const urlIn = h('input', { class: 'input input-sm', placeholder: 'or paste an image link…',
      onkeydown: (e) => { if (e.key === 'Enter' && isUrl(urlIn.value)) { b.src = urlIn.value.trim(); this.rerenderBlock(b); this.changed(); } } });
    return h('div', { class: `empty-embed ${b.loading ? 'loading' : ''}` }, icon('image', 22),
      h('button', { class: 'btn btn-sm', onclick: () => this.pickImage(b) }, b.loading ? 'Uploading…' : 'Upload image'), urlIn);
  }
  pickImage(b) {
    const inp = h('input', { type: 'file', accept: 'image/*' });
    inp.onchange = () => inp.files[0] && this.uploadInto(b, inp.files[0]);
    inp.click();
  }
  async uploadInto(b, file) {
    b.loading = true; this.rerenderBlock(b);
    try { const r = await upload(this.wsId, file); b.src = r.url; } catch (e) { toast(e.message, { type: 'error' }); }
    b.loading = false; this.rerenderBlock(b); this.changed();
  }

  renderBookmark(b) {
    if (!b.url) {
      if (this.readOnly) return h('div', { class: 'empty-embed' }, 'Empty link');
      const inp = h('input', { class: 'input', placeholder: 'Paste a link and press Enter — YouTube, articles, tweets, anything…',
        onkeydown: (e) => {
          if (e.key === 'Enter') { e.preventDefault(); const v = inp.value.trim(); if (!v) return; const url = /^https?:\/\//i.test(v) ? v : 'https://' + v; this.setLink(b, url); }
          if (e.key === 'Backspace' && !inp.value) { e.preventDefault(); const i = this.idx(b.id); this.remove(b.id); this.render(); const p = this.blocks[Math.max(0, i - 1)]; this.focusBlock(p.id); this.changed(); }
        } });
      setTimeout(() => { if (document.activeElement === document.body || this.root.contains(document.activeElement)) inp.focus(); }, 0);
      return h('div', { class: 'link-input' }, icon('link', 18), inp);
    }
    if (!b.preview) { this.loadPreview(b); return h('div', { class: 'bm-card loading' }, h('div', { class: 'bm-text' }, h('div', { class: 'skel w60' }), h('div', { class: 'skel w90' }), h('div', { class: 'skel w40' })), h('div', { class: 'bm-img skel' })); }
    return bookmarkCard(b.url, b.preview);
  }
  setLink(b, url) {
    b.url = url; b.preview = null;
    if (youtubeId(url)) b.type = 'video';
    else if (b.type === 'video') b.type = 'bookmark';
    this.rerenderBlock(b);
    if (this.idx(b.id) === this.blocks.length - 1) { const n = this.insertAfter(b.id, { id: uid(), type: 'p', text: '' }); this.render(); this.focusBlock(n.id); }
    this.changed();
  }
  async loadPreview(b, refresh = false) {
    if (b.loading) return; b.loading = true;
    const p = await linkPreview(b.url, refresh);
    b.loading = false;
    b.preview = { title: p.title || b.url, description: p.description || '', image: p.image || '', siteName: p.siteName || '', favicon: p.favicon || '', author: p.author || '' };
    if (this.get(b.id)) { this.rerenderBlock(b); this.changed(); }
  }

  renderVideo(b) {
    const vid = youtubeId(b.url || '');
    if (!b.url || !vid) return this.renderBookmark(b);
    if (!b.preview) this.loadPreview(b);
    const p = b.preview || {};
    const frame = b.playing
      ? h('iframe', { src: `https://www.youtube-nocookie.com/embed/${vid}?autoplay=1&rel=0`, allow: 'accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture', allowFullscreen: true, title: p.title || 'YouTube video' })
      : h('button', { class: 'yt-thumb', style: { backgroundImage: `url(https://i.ytimg.com/vi/${vid}/hqdefault.jpg)` }, onclick: () => { b.playing = true; this.rerenderBlock(b); }, 'aria-label': 'Play video' },
        h('span', { class: 'yt-play' }, icon('play', 28)));
    return h('div', { class: 'yt' }, h('div', { class: 'yt-frame' }, frame),
      h('a', { class: 'yt-meta', href: b.url, target: '_blank', rel: 'noopener noreferrer' },
        h('img', { src: 'https://www.youtube.com/favicon.ico', alt: '', width: 16, height: 16 }),
        h('span', { class: 'yt-title' }, p.title || 'YouTube video'), p.author ? h('span', { class: 'muted' }, ' · ' + p.author) : null));
  }

  // ---------- events ----------
  bind() {
    const r = this.root;
    r.addEventListener('input', (e) => this.onInput(e));
    r.addEventListener('keydown', (e) => this.onKey(e));
    r.addEventListener('paste', (e) => this.onPaste(e));
    r.addEventListener('focusin', (e) => { const w = e.target.closest('.blk'); if (w) this.currentId = w.dataset.id; });
    r.addEventListener('click', (e) => {
      const a = e.target.closest('a[href]');
      if (a && a.closest('.blk-text')) { e.preventDefault(); if (e[MOD] || this.readOnly) window.open(a.href, '_blank', 'noopener'); else this.linkPopover(a); }
    });
    r.addEventListener('mouseover', (e) => {
      const a = e.target.closest('.blk-text a[href]');
      clearTimeout(this.hoverT);
      if (a && matchMedia('(hover: hover)').matches) this.hoverT = setTimeout(() => this.linkPopover(a), 500);
    });
    r.addEventListener('dragover', (e) => this.onDragOver(e));
    r.addEventListener('drop', (e) => this.onDrop(e));
    r.addEventListener('dragleave', (e) => { if (!r.contains(e.relatedTarget)) this.clearDrop(); });
    this.onSel = () => this.updateToolbar();
    document.addEventListener('selectionchange', this.onSel);
  }
  destroy() { document.removeEventListener('selectionchange', this.onSel); this.closeSlash(); this.toolbar?.remove(); }

  onInput(e) {
    const el = e.target.closest('.blk-text, .blk-caption'); if (!el) return;
    const w = el.closest('.blk'); const b = this.get(w.dataset.id); if (!b) return;
    if (el.innerHTML === '<br>') el.innerHTML = '';
    if (el.classList.contains('blk-caption')) { b.caption = clean(el.innerHTML); this.changed(); return; }
    if (b.type !== 'code' && this.markdownShortcut(b, el)) return;
    b.text = el.innerHTML;
    this.checkSlash(b, el);
    this.changed();
  }

  markdownShortcut(b, el) {
    const t = el.textContent.replace(/ /g, ' ');
    if (t === '---' || t === '***') { b.type = 'divider'; delete b.text; const n = this.insertAfter(b.id, { id: uid(), type: 'p', text: '' }); this.render(); this.focusBlock(n.id); this.changed(); return true; }
    if (b.type !== 'p') return false;
    const rules = [[/^#{3} /, 'h3'], [/^#{2} /, 'h2'], [/^# /, 'h1'], [/^\[ ?\] /, 'todo'], [/^[-*] /, 'ul'], [/^1[.)] /, 'ol'], [/^> /, 'quote'], [/^``` ?/, 'code'], [/^! /, 'callout']];
    for (const [re, type] of rules) {
      const m = t.match(re);
      if (m && caretOffset(el) === m[0].length) {
        // Remove the typed prefix (the browser may have stored the space as &nbsp;).
        const r = document.createRange(); const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        let left = m[0].length; let node; const first = walker.nextNode(); r.setStart(first, 0); node = first;
        while (node && left > node.length) { left -= node.length; node = walker.nextNode(); }
        if (node) { r.setEnd(node, left); r.deleteContents(); }
        b.text = clean(el.innerHTML); b.type = type;
        if (type === 'todo') b.checked = false;
        if (type === 'callout') { b.emoji = '💡'; b.color = 'amber'; }
        this.rerenderBlock(b); this.render(); this.focusBlock(b.id, 'start'); this.changed();
        return true;
      }
    }
    return false;
  }

  onKey(e) {
    const w = e.target.closest('.blk'); if (!w) return;
    const b = this.get(w.dataset.id); if (!b) return;
    const el = e.target.closest('.blk-text');

    // Non-text blocks selected as a whole (image, divider, link card…)
    if (!el && e.target === w) {
      if (e.key === 'Backspace' || e.key === 'Delete') { e.preventDefault(); const i = this.idx(b.id); this.remove(b.id); this.render(); this.focusBlock(this.blocks[Math.max(0, i - 1)].id); this.changed(); }
      else if (e.key === 'Enter') { e.preventDefault(); const n = this.insertAfter(b.id, { id: uid(), type: 'p', text: '' }); this.render(); this.focusBlock(n.id); this.changed(); }
      else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') { e.preventDefault(); this.move(b, e.key === 'ArrowUp' ? -1 : 1); }
      return;
    }
    if (!el) {
      if (e.target.classList.contains('blk-caption') && e.key === 'Enter') { e.preventDefault(); const n = this.insertAfter(b.id, { id: uid(), type: 'p', text: '' }); this.render(); this.focusBlock(n.id); this.changed(); }
      return;
    }
    if (this.slash) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); this.slash.index = (this.slash.index + (e.key === 'ArrowDown' ? 1 : -1) + this.slash.items.length) % this.slash.items.length; this.drawSlash(); return; }
      if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); const it = this.slash.items[this.slash.index]; if (it) this.applySlash(it); else this.closeSlash(); return; }
      if (e.key === 'Escape') { e.preventDefault(); this.closeSlash(); return; }
    }
    const mod = e[MOD];
    if (mod && e.key.toLowerCase() === 'k') { e.preventDefault(); this.promptLink(); return; }
    if (mod && e.key.toLowerCase() === 'e') { e.preventDefault(); this.wrapToggle('CODE'); return; }
    if (mod && e.shiftKey && e.key.toLowerCase() === 'h') { e.preventDefault(); this.wrapToggle('MARK'); return; }
    if (mod && e.key === 'Enter' && b.type === 'todo') { e.preventDefault(); w.querySelector('.check').click(); return; }

    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      if (b.type === 'code' && !mod) { e.preventDefault(); document.execCommand('insertText', false, '\n'); return; }
      e.preventDefault(); this.enter(b, el); return;
    }
    if (e.key === 'Backspace' && atStart(el)) { e.preventDefault(); this.backspace(b, el); return; }
    if (e.key === 'Delete' && atEnd(el)) {
      const next = this.blocks[this.idx(b.id) + 1];
      if (next && TEXT_TYPES.has(next.type)) { e.preventDefault(); const off = el.textContent.length; b.text = clean(el.innerHTML + (next.text || '')); this.remove(next.id); this.render(); this.focusBlock(b.id, off); this.changed(); }
      return;
    }
    if (e.key === 'Tab' && b.type !== 'code') {
      e.preventDefault(); const off = caretOffset(el);
      b.indent = Math.max(0, Math.min(4, (b.indent || 0) + (e.shiftKey ? -1 : 1)));
      b.text = el.innerHTML; this.render(); this.focusBlock(b.id, off); this.changed(); return;
    }
    if (e.key === 'Tab' && b.type === 'code') { e.preventDefault(); document.execCommand('insertText', false, '  '); return; }
    if ((e.key === 'ArrowUp' || e.key === 'ArrowLeft') && !e.shiftKey && (e.key === 'ArrowUp' ? caretLine(el, 'first') : atStart(el))) {
      const prev = this.blocks[this.idx(b.id) - 1];
      if (prev) { e.preventDefault(); this.focusBlock(prev.id, 'end'); }
      return;
    }
    if ((e.key === 'ArrowDown' || e.key === 'ArrowRight') && !e.shiftKey && (e.key === 'ArrowDown' ? caretLine(el, 'last') : atEnd(el))) {
      const next = this.blocks[this.idx(b.id) + 1];
      if (next) { e.preventDefault(); this.focusBlock(next.id, 'start'); }
    }
  }

  enter(b, el) {
    this.closeSlash();
    const listy = ['ul', 'ol', 'todo', 'quote', 'callout'];
    if (!el.textContent.trim() && !el.querySelector('img') && listy.includes(b.type)) {
      if (b.indent) b.indent--; else b.type = 'p';
      this.render(); this.focusBlock(b.id, 'start'); this.changed(); return;
    }
    const nextType = ['ul', 'ol', 'todo'].includes(b.type) ? b.type : 'p';
    if (atStart(el) && el.textContent.length) {
      const nb = { id: uid(), type: nextType, text: '', indent: b.indent || 0 };
      this.blocks.splice(this.idx(b.id), 0, nb);
      this.render(); this.focusBlock(b.id, 'start'); this.changed(); return;
    }
    const r = selRange(); if (!r.collapsed) r.deleteContents();
    const tail = document.createRange(); tail.setStart(r.endContainer, r.endOffset); tail.setEnd(el, el.childNodes.length);
    const holder = h('div'); holder.append(tail.extractContents());
    b.text = clean(el.innerHTML);
    const nb = this.insertAfter(b.id, { id: uid(), type: nextType, text: clean(holder.innerHTML), indent: b.indent || 0, ...(nextType === 'todo' ? { checked: false } : {}) });
    this.render(); this.focusBlock(nb.id, 'start'); this.changed();
  }

  backspace(b, el) {
    this.closeSlash();
    if (b.type !== 'p') { if (b.indent) b.indent--; else { b.type = 'p'; } b.text = el.innerHTML; this.render(); this.focusBlock(b.id, 'start'); this.changed(); return; }
    if (b.indent) { b.indent--; b.text = el.innerHTML; this.render(); this.focusBlock(b.id, 'start'); this.changed(); return; }
    const i = this.idx(b.id); const prev = this.blocks[i - 1];
    if (!prev) return;
    if (TEXT_TYPES.has(prev.type)) {
      const prevEl = this.textEl(prev.id); const off = prevEl ? prevEl.textContent.length : 0;
      prev.text = clean((prev.text || '') + el.innerHTML);
      this.remove(b.id); this.render(); this.focusBlock(prev.id, off); this.changed();
    } else {
      if (!el.textContent.trim()) { this.remove(b.id); this.render(); this.changed(); }
      this.wrapEl(prev.id)?.focus();
    }
  }

  move(b, dir) {
    const i = this.idx(b.id); const j = i + dir;
    if (j < 0 || j >= this.blocks.length) return;
    [this.blocks[i], this.blocks[j]] = [this.blocks[j], this.blocks[i]];
    this.render(); this.focusBlock(b.id); this.changed();
  }

  addBelow(id) {
    const b = this.get(id);
    const el = this.textEl(id);
    let target;
    if (b && b.type === 'p' && el && !el.textContent.trim()) target = b;
    else { target = this.insertAfter(id, { id: uid(), type: 'p', text: '' }); this.render(); }
    this.focusBlock(target.id, 'end');
    document.execCommand('insertText', false, '/');
  }

  // Opens the block-type menu for the focused block (used by the mobile toolbar).
  insertMenu(anchor) {
    const id = this.currentId || this.blocks[this.blocks.length - 1].id;
    const b = this.get(id);
    menu(anchor, BLOCK_DEFS.map((d) => ({ label: d.label, icon: d.icon, hint: d.hint, onClick: () => this.applyType(b, d.type) })), { title: 'Add or turn into', search: true, placeholder: 'Filter blocks…' });
  }

  // ---------- slash menu ----------
  checkSlash(b, el) {
    if (this.tagging) return;
    const r = selRange(); if (!r || !r.collapsed) return this.closeSlash();
    const pre = document.createRange(); pre.selectNodeContents(el); pre.setEnd(r.endContainer, r.endOffset);
    const before = pre.toString();
    // A name that was already tagged stays as it is.
    const last = [...pre.cloneContents().querySelectorAll('b')].pop()?.textContent || '';
    const at = this.onMention && !(last.startsWith('@') && before.trimEnd().endsWith(last)) && before.match(/(?:^|\s)@([\p{L}\p{N}'’.\s-]{0,40})$/u);
    const m = at || before.match(/(?:^|[\s ])\/([\w ]{0,20})$/);
    if (!m) return this.closeSlash();
    const term = m[1].toLowerCase();
    const items = at ? this.people(m[1]).map((p) => ({ person: p, label: p.name, hint: 'Give them this note as a task' })) : BLOCK_DEFS.filter((d) => !term || d.label.toLowerCase().includes(term) || d.keys?.includes(term) || d.type === term);
    if (!items.length && (at || term.length > 3)) return this.closeSlash();
    // The whole name and a space: that's them, no need to pick from the list.
    if (at && items.length === 1 && /\s$/.test(m[1]) && [items[0].person.name, items[0].person.name.split(' ')[0]].some((x) => x.toLowerCase() === term.trim())) { this.closeSlash(); this.tagPerson(b, el, m[1].length, items[0].person); return; }
    const rect = r.getClientRects()[0] || el.getBoundingClientRect();
    if (!this.slash) {
      this.slash = { block: b, el, index: 0 };
      this.slash.pop = popover(null, h('div', { class: 'menu slash' }), { point: { x: rect.left, y: rect.bottom }, sheet: false, cls: 'menu-pop', onClose: () => { this.slash = null; } });
    }
    Object.assign(this.slash, { block: b, el, term, items, index: Math.min(this.slash.index, Math.max(0, items.length - 1)) });
    this.drawSlash();
  }
  drawSlash() {
    const s = this.slash; if (!s) return;
    const list = s.pop.el.querySelector('.slash');
    list.replaceChildren(h('div', { class: 'menu-header' }, s.items[0]?.person ? 'Give a task to' : s.items.length ? 'Blocks' : 'No matches'),
      ...s.items.map((d, i) => h('button', { class: `menu-item ${i === s.index ? 'active' : ''}`, type: 'button',
        onmousedown: (e) => { e.preventDefault(); this.applySlash(d); }, onmouseenter: () => { s.index = i; list.querySelectorAll('.menu-item').forEach((x, j) => x.classList.toggle('active', j === i)); } },
      h('span', { class: 'slash-ic' }, d.person ? avatar(d.person, 22) : icon(d.icon, 18)), h('span', { class: 'menu-label' }, d.label, h('small', null, d.hint)))));
    list.querySelector('.active')?.scrollIntoView({ block: 'nearest' });
  }
  closeSlash() { if (this.slash) { const p = this.slash.pop; this.slash = null; p.close(); } }
  applySlash(def) {
    const { block: b, el, term } = this.slash;
    this.closeSlash();
    if (def.person) { this.tagPerson(b, el, term.length, def.person); return; }
    el.focus();
    const sel = getSelection();
    for (let i = 0; i < (term || '').length + 1; i++) sel.modify('extend', 'backward', 'character');
    if (!sel.isCollapsed) sel.getRangeAt(0).deleteContents();
    b.text = clean(el.innerHTML);
    this.applyType(b, def.type);
  }
  tagPerson(b, el, typed, person) {
    el.focus();
    const sel = getSelection();
    for (let i = 0; i < typed + 1; i++) sel.modify('extend', 'backward', 'character');
    this.tagging = true; // our own change, not typing
    document.execCommand('insertHTML', false, `<b>@${esc(person.name)}</b>&nbsp;`);
    if (document.queryCommandState('bold')) document.execCommand('bold');
    this.tagging = false;
    b.text = clean(el.innerHTML); this.changed();
    this.onMention(person);
  }
  applyType(b, type) {
    if (!b) return;
    const el = this.textEl(b.id);
    if (el) b.text = clean(el.innerHTML);
    const empty = !TEXT_TYPES.has(b.type) ? false : !(b.text || '').replace(/<br>/g, '').trim();
    let target = b;
    if (TEXT_TYPES.has(type)) {
      if (!TEXT_TYPES.has(b.type)) target = this.insertAfter(b.id, { id: uid(), type, text: '' });
      else target.type = type;
    } else if (!empty) target = this.insertAfter(b.id, { id: uid(), type });
    else { target.type = type; delete target.text; }
    if (type === 'todo') target.checked = !!target.checked;
    if (type === 'callout') { target.emoji = target.emoji || '💡'; target.color = target.color || 'amber'; }
    if (type === 'divider' && this.idx(target.id) === this.blocks.length - 1) this.insertAfter(target.id, { id: uid(), type: 'p', text: '' });
    this.render();
    if (type === 'divider') this.focusBlock(this.blocks[this.idx(target.id) + 1].id, 'start');
    else if (type === 'image') { this.pickImage(target); }
    else if (type === 'bookmark' || type === 'video') this.wrapEl(target.id)?.querySelector('input')?.focus();
    else this.focusBlock(target.id, 'end');
    this.changed();
  }

  // ---------- block menu ----------
  blockMenu(b, anchor) {
    const isText = TEXT_TYPES.has(b.type);
    const items = [];
    if (isText) {
      items.push({ header: 'Turn into' });
      for (const d of BLOCK_DEFS.filter((x) => TEXT_TYPES.has(x.type))) items.push({ label: d.label, icon: d.icon, checked: d.type === b.type, onClick: () => { const el = this.textEl(b.id); b.text = el ? clean(el.innerHTML) : b.text; b.type = d.type; if (d.type === 'callout') { b.emoji ||= '💡'; b.color ||= 'amber'; } this.render(); this.focusBlock(b.id); this.changed(); } });
      items.push({ divider: true });
    }
    if (b.type === 'callout') items.push({ label: 'Colour', icon: 'edit', keepOpen: true, onClick: (e) => colorPicker(e.currentTarget, b.color, (c) => { b.color = c; this.rerenderBlock(b); this.changed(); closePopovers(); }) });
    if (b.type === 'image' && b.src) {
      for (const [w, l] of [['sm', 'Small'], ['md', 'Medium'], ['full', 'Full width']]) items.push({ label: `Size: ${l}`, icon: 'image', checked: (b.width || 'full') === w, onClick: () => { b.width = w; this.rerenderBlock(b); this.changed(); } });
      items.push({ label: 'Replace image', icon: 'upload', onClick: () => this.pickImage(b) });
    }
    if ((b.type === 'bookmark' || b.type === 'video') && b.url) {
      items.push({ label: 'Refresh preview', icon: 'refresh', onClick: () => { b.preview = null; this.rerenderBlock(b); this.loadPreview(b, true); } });
      items.push({ label: 'Copy link', icon: 'copy', onClick: () => navigator.clipboard?.writeText(b.url).then(() => toast('Link copied')) });
      items.push({ label: b.type === 'video' ? 'Show as link card' : 'Change link', icon: 'link', onClick: () => { if (b.type === 'video') { b.type = 'bookmark'; } else { b.url = ''; b.preview = null; } this.rerenderBlock(b); this.changed(); } });
    }
    items.push(
      { label: 'Duplicate', icon: 'copy', onClick: () => { const c = { ...structuredClone(this.get(b.id)), id: uid() }; delete c.playing; this.insertAfter(b.id, c); this.render(); this.changed(); } },
      { label: 'Move up', icon: 'up', onClick: () => this.move(b, -1) },
      { label: 'Move down', icon: 'down', onClick: () => this.move(b, 1) },
      { divider: true },
      { label: 'Delete', icon: 'trash', danger: true, onClick: () => { const i = this.idx(b.id); this.remove(b.id); this.render(); this.focusBlock(this.blocks[Math.max(0, i - 1)].id); this.changed(); } },
    );
    menu(anchor, items);
  }

  // ---------- drag & drop ----------
  onDragOver(e) {
    const types = [...e.dataTransfer.types];
    if (!types.includes('text/x-block') && !types.includes('Files')) return;
    e.preventDefault();
    const w = e.target.closest('.blk'); this.clearDrop();
    if (!w) return;
    const r = w.getBoundingClientRect();
    w.classList.add(e.clientY < r.top + r.height / 2 ? 'drop-before' : 'drop-after');
  }
  clearDrop() { this.root.querySelectorAll('.drop-before, .drop-after').forEach((x) => x.classList.remove('drop-before', 'drop-after')); }
  onDrop(e) {
    const w = e.target.closest('.blk');
    const before = w?.classList.contains('drop-before');
    this.clearDrop();
    if (e.dataTransfer.types.includes('text/x-block')) {
      e.preventDefault();
      const id = this.dragId; this.dragId = null;
      if (!w || !id || w.dataset.id === id) return;
      const [moved] = this.blocks.splice(this.idx(id), 1);
      let to = this.idx(w.dataset.id); if (!before) to++;
      this.blocks.splice(to, 0, moved); this.render(); this.changed();
      return;
    }
    const files = [...e.dataTransfer.files].filter((f) => f.type.startsWith('image/'));
    if (files.length && !this.readOnly) {
      e.preventDefault();
      let after = w ? (before ? this.blocks[this.idx(w.dataset.id) - 1]?.id : w.dataset.id) : null;
      for (const f of files) { const nb = this.insertAfter(after, { id: uid(), type: 'image' }); after = nb.id; this.render(); this.uploadInto(nb, f); }
    }
  }

  // ---------- paste ----------
  onPaste(e) {
    const el = e.target.closest('.blk-text, .blk-caption'); if (!el) return;
    const w = el.closest('.blk'); const b = this.get(w.dataset.id);
    e.preventDefault();
    const cd = e.clipboardData;
    const files = [...cd.files].filter((f) => f.type.startsWith('image/'));
    if (files.length && el.classList.contains('blk-text')) {
      let after = b.id; let replace = b.type === 'p' && !el.textContent.trim();
      for (const f of files) {
        let nb;
        if (replace) { b.type = 'image'; delete b.text; nb = b; replace = false; } else nb = this.insertAfter(after, { id: uid(), type: 'image' });
        after = nb.id; this.render(); this.uploadInto(nb, f);
      }
      return;
    }
    let text = cd.getData('text/plain'); if (!text) return;
    if (el.classList.contains('blk-caption') || b.type === 'code') { document.execCommand('insertText', false, text); return; }
    const trimmed = text.trim();
    if (isUrl(trimmed)) {
      const sel = getSelection();
      if (!sel.isCollapsed) { document.execCommand('createLink', false, trimmed); b.text = clean(el.innerHTML); this.changed(); return; }
      if (b.type === 'p' && !el.textContent.trim()) { b.type = youtubeId(trimmed) ? 'video' : 'bookmark'; delete b.text; this.setLink(b, trimmed); return; }
      document.execCommand('insertHTML', false, `<a href="${esc(trimmed)}">${esc(trimmed)}</a> `);
      b.text = clean(el.innerHTML); this.changed();
      return;
    }
    const lines = text.replace(/\r\n?/g, '\n').split('\n');
    if (lines.length === 1) { document.execCommand('insertText', false, text); return; }
    while (lines.length > 1 && !lines[lines.length - 1].trim()) lines.pop();
    document.execCommand('insertText', false, lines[0]);
    const r = selRange();
    const tail = document.createRange(); tail.setStart(r.endContainer, r.endOffset); tail.setEnd(el, el.childNodes.length);
    const holder = h('div'); holder.append(tail.extractContents());
    b.text = clean(el.innerHTML);
    let after = b.id; let last;
    for (const line of lines.slice(1)) { last = parseLine(line); this.insertAfter(after, last); after = last.id; }
    const lastLen = (last.text ? last.text.replace(/<[^>]+>/g, '') : '').length;
    if (TEXT_TYPES.has(last.type)) last.text = clean((last.text || '') + holder.innerHTML);
    this.render();
    if (TEXT_TYPES.has(last.type)) this.focusBlock(last.id, lastLen); else this.focusEnd();
    this.changed();
  }

  // ---------- inline toolbar ----------
  updateToolbar() {
    if (this.readOnly) return;
    const sel = getSelection();
    const r = sel.rangeCount ? sel.getRangeAt(0) : null;
    const el = r && !sel.isCollapsed && r.commonAncestorContainer && (r.commonAncestorContainer.nodeType === 1 ? r.commonAncestorContainer : r.commonAncestorContainer.parentElement)?.closest('.blk-text');
    if (!el || !this.root.contains(el) || el.closest('.blk-code') || this.linkEditing) { if (!this.linkEditing) this.hideToolbar(); return; }
    if (!this.toolbar) {
      const btn = (label, title, fn, cls = '') => h('button', { class: `tb-btn ${cls}`, title, type: 'button', onmousedown: (e) => { e.preventDefault(); fn(); } }, label);
      this.toolbar = h('div', { class: 'fmt-toolbar' },
        btn(h('b', null, 'B'), 'Bold (Ctrl+B)', () => this.exec('bold')),
        btn(h('i', null, 'I'), 'Italic (Ctrl+I)', () => this.exec('italic')),
        btn(h('u', null, 'U'), 'Underline (Ctrl+U)', () => this.exec('underline')),
        btn(h('s', null, 'S'), 'Strikethrough', () => this.exec('strikeThrough')),
        btn(icon('code', 15), 'Inline code (Ctrl+E)', () => this.wrapToggle('CODE')),
        btn(h('span', { class: 'tb-mark' }, 'H'), 'Highlight (Ctrl+Shift+H)', () => this.wrapToggle('MARK')),
        btn(icon('link', 15), 'Link (Ctrl+K)', () => this.promptLink()));
      document.body.append(this.toolbar);
    }
    const rect = r.getBoundingClientRect();
    const tw = this.toolbar.offsetWidth || 260;
    this.toolbar.style.left = Math.max(8, Math.min(innerWidth - tw - 8, rect.left + rect.width / 2 - tw / 2)) + 'px';
    this.toolbar.style.top = Math.max(8, rect.top - 44) + 'px';
    this.toolbar.classList.add('in');
  }
  hideToolbar() { this.toolbar?.classList.remove('in'); }
  syncFromSelection() {
    const r = selRange(); if (!r) return;
    const node = r.commonAncestorContainer.nodeType === 1 ? r.commonAncestorContainer : r.commonAncestorContainer.parentElement;
    const el = node?.closest('.blk-text'); if (!el) return;
    const b = this.get(el.closest('.blk').dataset.id); b.text = clean(el.innerHTML); this.changed();
  }
  exec(cmd) { document.execCommand(cmd); this.syncFromSelection(); }
  wrapToggle(tag) {
    const r = selRange(); if (!r || r.collapsed) return;
    let node = r.commonAncestorContainer.nodeType === 1 ? r.commonAncestorContainer : r.commonAncestorContainer.parentElement;
    const existing = node.closest(tag.toLowerCase());
    if (existing && existing.closest('.blk-text')) { existing.replaceWith(...existing.childNodes); }
    else {
      const wrap = document.createElement(tag.toLowerCase());
      wrap.append(r.extractContents()); r.insertNode(wrap);
      const s = getSelection(); const nr = document.createRange(); nr.selectNodeContents(wrap); s.removeAllRanges(); s.addRange(nr);
    }
    this.syncFromSelection();
  }
  promptLink() {
    const r = selRange(); if (!r) return;
    const node = r.commonAncestorContainer.nodeType === 1 ? r.commonAncestorContainer : r.commonAncestorContainer.parentElement;
    const existing = node.closest('a');
    if (existing) { const s = getSelection(); const nr = document.createRange(); nr.selectNodeContents(existing); s.removeAllRanges(); s.addRange(nr); document.execCommand('unlink'); this.syncFromSelection(); return; }
    if (r.collapsed) { toast('Select some text first, or paste a link on an empty line for a preview card'); return; }
    const saved = r.cloneRange();
    this.linkEditing = true;
    const input = h('input', { class: 'input input-sm', placeholder: 'Paste a link…', style: { width: '240px' } });
    const anchorRect = r.getBoundingClientRect();
    const pop = popover(null, h('div', { class: 'link-pop' }, input), { point: { x: anchorRect.left, y: anchorRect.bottom }, sheet: false, onClose: () => { this.linkEditing = false; } });
    this.hideToolbar();
    input.focus();
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault(); let v = input.value.trim(); if (!v) return pop.close();
        if (!/^(https?:|mailto:)/i.test(v)) v = 'https://' + v;
        pop.close(); const s = getSelection(); s.removeAllRanges(); s.addRange(saved);
        document.execCommand('createLink', false, v); this.syncFromSelection();
      }
    });
  }

  async linkPopover(a) {
    const url = a.href;
    const body = h('div', { class: 'link-hover' }, h('div', { class: 'bm-card loading small' }, h('div', { class: 'bm-text' }, h('div', { class: 'skel w60' }), h('div', { class: 'skel w90' }))));
    const pop = popover(a, body, { sheet: false, cls: 'hover-pop' });
    const leave = () => { this.leaveT = setTimeout(() => pop.close(), 350); };
    const enter = () => clearTimeout(this.leaveT);
    a.addEventListener('mouseleave', leave, { once: true });
    pop.el.addEventListener('mouseleave', leave); pop.el.addEventListener('mouseenter', enter);
    const p = await linkPreview(url);
    const blk = a.closest('.blk');
    body.replaceChildren(bookmarkCard(url, p, true), h('div', { class: 'link-actions' },
      h('a', { class: 'btn btn-sm btn-ghost', href: url, target: '_blank', rel: 'noopener noreferrer' }, icon('external', 14), 'Open'),
      !this.readOnly && blk ? h('button', { class: 'btn btn-sm btn-ghost', onclick: () => {
        pop.close(); const isYt = !!youtubeId(url);
        const nb = this.insertAfter(blk.dataset.id, { id: uid(), type: isYt ? 'video' : 'bookmark', url, preview: { title: p.title, description: p.description, image: p.image, siteName: p.siteName, favicon: p.favicon, author: p.author } });
        this.render(); this.wrapEl(nb.id)?.focus(); this.changed();
      } }, icon('bookmark', 14), 'Show as card') : null,
      !this.readOnly ? h('button', { class: 'btn btn-sm btn-ghost', onclick: () => { pop.close(); const el = a.closest('.blk-text'); a.replaceWith(...a.childNodes); const b = this.get(el.closest('.blk').dataset.id); b.text = clean(el.innerHTML); this.changed(); } }, 'Remove link') : null));
    pop.place();
  }
}

export function bookmarkCard(url, p, compact = false) {
  let host = ''; try { host = new URL(url).hostname.replace(/^www\./, ''); } catch { /* noop */ }
  const img = p.image ? h('div', { class: 'bm-img' }, h('img', { src: p.image, alt: '', loading: 'lazy', referrerPolicy: 'no-referrer', onerror: (e) => e.target.parentElement.remove() })) : null;
  return h('a', { class: `bm-card ${compact ? 'small' : ''}`, href: url, target: '_blank', rel: 'noopener noreferrer' },
    h('div', { class: 'bm-text' },
      h('div', { class: 'bm-title' }, p.title || url),
      p.description ? h('div', { class: 'bm-desc' }, p.description) : null,
      h('div', { class: 'bm-url' }, p.favicon ? h('img', { src: p.favicon, alt: '', width: 14, height: 14, referrerPolicy: 'no-referrer', onerror: (e) => e.target.remove() }) : icon('link', 13), h('span', null, p.siteName && p.siteName !== host ? `${p.siteName} · ${host}` : host || url))),
    img);
}

// Markdown export used by the note view.
export function toMarkdown(title, blocks) {
  const md = (html) => String(html || '')
    .replace(/<br\s*\/?>/gi, '  \n').replace(/<(b|strong)>(.*?)<\/\1>/gi, '**$2**').replace(/<(i|em)>(.*?)<\/\1>/gi, '*$2*')
    .replace(/<(s|strike)>(.*?)<\/\1>/gi, '~~$2~~').replace(/<code>(.*?)<\/code>/gi, '`$1`').replace(/<mark>(.*?)<\/mark>/gi, '==$1==')
    .replace(/<a [^>]*href="([^"]+)"[^>]*>(.*?)<\/a>/gi, '[$2]($1)').replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
  const out = [`# ${title || 'Untitled'}`, ''];
  let n = 0;
  for (const b of blocks) {
    const pad = '  '.repeat(b.indent || 0);
    n = b.type === 'ol' ? n + 1 : 0;
    switch (b.type) {
      case 'h1': out.push(`## ${md(b.text)}`); break;
      case 'h2': out.push(`### ${md(b.text)}`); break;
      case 'h3': out.push(`#### ${md(b.text)}`); break;
      case 'ul': out.push(`${pad}- ${md(b.text)}`); break;
      case 'ol': out.push(`${pad}${n}. ${md(b.text)}`); break;
      case 'todo': out.push(`${pad}- [${b.checked ? 'x' : ' '}] ${md(b.text)}`); break;
      case 'quote': out.push(`> ${md(b.text)}`); break;
      case 'callout': out.push(`> ${b.emoji || '💡'} ${md(b.text)}`); break;
      case 'code': out.push('```', md(b.text).replace(/ {2}\n/g, '\n'), '```'); break;
      case 'divider': out.push('---'); break;
      case 'image': if (b.src) out.push(`![${md(b.caption)}](${new URL(b.src, location.href).href})`); break;
      case 'bookmark': case 'video': if (b.url) out.push(`[${b.preview?.title || b.url}](${b.url})`); break;
      default: out.push(md(b.text));
    }
    if (!['ul', 'ol', 'todo'].includes(b.type)) out.push('');
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n');
}

// Plain script text for the teleprompter.
export function toScript(blocks) {
  return blocks.filter((b) => TEXT_TYPES.has(b.type) && b.type !== 'code').map((b) => ({ type: b.type, text: (b.text || '').replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'") })).filter((b) => b.text.trim());
}
