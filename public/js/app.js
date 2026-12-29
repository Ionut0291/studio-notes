import { h, icon, menu, popover, closePopovers, modal, toast, confirmDialog, promptDialog, colorPicker, emojiPicker, iconView, relTime, fmtDay, daysUntil, todayStr, isoDate,
  avatar, debounce, PRIORITIES, STATUSES, VIDEO_TYPES, COLORS } from './ui.js';
import { api, get, post, patch, del, ApiError, sendImport } from './api.js';
import { Editor, toMarkdown, toScript } from './editor.js';
import { TEMPLATES } from './templates.js';
import * as OFF from './offline.js';
import * as PUSH from './notify.js';

// ---------------- state ----------------
const S = {
  config: null, user: null, workspaces: [], wsId: null, ws: null, es: null, cleanup: null, installEvt: null, unread: 0, push: null,
  filters: { priority: null, status: null, category: null, tag: null, assignee: null },
  cal: new Date(new Date().getFullYear(), new Date().getMonth(), 1), calSelected: todayStr(),
  prefs: Object.assign({ theme: 'system', view: 'grid', sort: 'updated', covers: true, collapsed: {}, sidebarHidden: false }, safeJson(localStorage.getItem('sn-prefs'))),
};
function safeJson(s) { try { return JSON.parse(s) || {}; } catch { return {}; } }
function savePrefs() { try { localStorage.setItem('sn-prefs', JSON.stringify(S.prefs)); } catch { /* private mode */ } }

const $app = document.getElementById('app');
const isMobile = () => matchMedia('(max-width: 720px)').matches;
const canEdit = () => S.ws && S.ws.workspace.role !== 'viewer';
const byId = (list, id) => list.find((x) => x.id === id);
const cat = (id) => S.ws && byId(S.ws.categories, id);
const folder = (id) => S.ws && byId(S.ws.folders, id);
const tag = (id) => S.ws && byId(S.ws.tags, id);
const member = (id) => S.ws && byId(S.ws.members, id);
const prio = (v) => PRIORITIES.find((p) => p.v === v) || PRIORITIES[4];
const status = (v) => STATUSES.find((s) => s.v === v);
const live = (n) => !n.trashed_at && !n.archived;

// ---------------- theme ----------------
function applyTheme() {
  const t = S.prefs.theme === 'system' ? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light') : S.prefs.theme;
  document.documentElement.dataset.theme = t;
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', t === 'dark' ? '#191919' : '#ffffff');
}
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applyTheme);
applyTheme();

// ---------------- routing ----------------
function navigate(path, { replace = false } = {}) {
  if (path === location.pathname + location.search) { render(); return; }
  history[replace ? 'replaceState' : 'pushState'](null, '', path);
  render();
}
addEventListener('popstate', () => render());
document.addEventListener('click', (e) => {
  const a = e.target.closest('a[href]');
  if (!a || a.target === '_blank' || e.defaultPrevented || e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
  const href = a.getAttribute('href');
  if (!href.startsWith('/') || href.startsWith('/uploads/') || href.startsWith('/api/')) return;
  e.preventDefault(); closeDrawer(); navigate(href);
});
function parseRoute() {
  const p = location.pathname.replace(/\/+$/, '') || '/';
  const m = (re) => p.match(re);
  let r;
  if (p === '/') r = { name: 'home' };
  else if ((r = m(/^\/n\/([\w-]+)$/))) r = { name: 'note', id: r[1] };
  else if ((r = m(/^\/f\/([\w-]+)$/))) r = { name: 'folder', id: r[1] };
  else if ((r = m(/^\/c\/([\w-]+)$/))) r = { name: 'category', id: r[1] };
  else if ((r = m(/^\/t\/([\w-]+)$/))) r = { name: 'tag', id: r[1] };
  else if ((r = m(/^\/join\/([\w-]+)$/))) r = { name: 'join', code: r[1] };
  else r = { name: { '/notes': 'notes', '/board': 'board', '/calendar': 'calendar', '/attention': 'attention', '/tasks': 'tasks', '/pinned': 'pinned', '/archive': 'archive', '/trash': 'trash' }[p] || 'home' };
  return r;
}

// ---------------- boot ----------------
async function boot() {
  registerSW();
  addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); S.installEvt = e; renderSidebar(); });
  wireOffline();
  addEventListener('auth-expired', () => { if (S.user) { S.user = null; S.es?.close(); showAuth(); } });
  try { S.config = await OFF.loadConfig(); } catch (e) {
    // No connection: open with what is saved on this device.
    const saved = OFF.isOffline(e) ? await OFF.startFromDevice().catch(() => null) : null;
    if (saved?.config?.user && saved.me) { S.config = saved.config; await startSession(saved.me); return; }
    $app.replaceChildren(h('div', { class: 'center-screen' }, h('p', null, e.message), h('button', { class: 'btn', onclick: () => location.reload() }, 'Retry'))); return; }
  if (!S.config.user) { showAuth(); return; }
  await startSession();
}

async function startSession(savedMe) {
  let me = savedMe;
  if (!me) { me = await get('/auth/me'); await OFF.start(me.user); OFF.saveSession(S.config, me); }
  S.user = me.user; S.workspaces = me.workspaces;
  const r = parseRoute();
  if (r.name === 'join') {
    try { const j = await post(`/invite/${r.code}/join`); S.workspaces = await get('/workspaces'); S.prefs.lastWs = j.workspaceId; savePrefs(); toast('You joined the workspace 🎉'); } catch (e) { toast(e.message, { type: 'error' }); }
    history.replaceState(null, '', '/');
  }
  const wsId = S.workspaces.some((w) => w.id === S.prefs.lastWs) ? S.prefs.lastWs : S.workspaces[0]?.id;
  buildShell();
  await switchWorkspace(wsId, { navigateHome: false });
  OFF.sync(); keepDeviceCopy(); loadUnread();
  PUSH.keep().catch(() => {}).then(() => PUSH.state()).then((v) => { S.push = v; if (parseRoute().name === 'home') renderView(); }).catch(() => {});
}

// ---------------- offline & sync ----------------
const keepDeviceCopy = debounce(() => { if (S.user) OFF.download(S.workspaces); }, 2500);
function wireOffline() {
  OFF.on('status', renderSync);
  OFF.on('reconnect', async () => {
    if (!S.user) return;
    await OFF.sync();
    try {
      const me = await get('/auth/me'); S.user = me.user; S.workspaces = me.workspaces; OFF.saveSession(S.config, me);
      if (!S.workspaces.some((w) => w.id === S.wsId)) { await switchWorkspace(S.workspaces[0].id); return; }
      await loadWorkspace(); connectEvents(); renderSidebar();
      if (parseRoute().name !== 'note') renderView(); else S.onReconnect?.();
      keepDeviceCopy();
    } catch { /* offline again */ }
  });
  OFF.on('saved', ({ id, note, copy, by }) => {
    if (copy) {
      upsertNote(copy, { silent: true });
      toast(`${by} also changed “${note.title || 'Untitled'}”. Both versions were kept.`, { action: { label: 'Open yours', run: () => navigate(`/n/${copy.id}`) }, timeout: 12000 });
    }
    if (S.ws && (byId(S.ws.notes, id) || note.workspace_id === S.wsId)) upsertNote(note, { silent: true });
  });
  OFF.on('gone', ({ id, rescued }) => {
    removeNote(id); if (rescued) upsertNote(rescued, { silent: true });
    toast(rescued ? 'That note was deleted by someone else. Your text was saved as a new note.' : 'That note was deleted by someone else.', rescued ? { action: { label: 'Open', run: () => navigate(`/n/${rescued.id}`) }, timeout: 12000 } : {});
    if (parseRoute().id === id) navigate(rescued ? `/n/${rescued.id}` : '/notes');
  });
  OFF.on('problem', ({ message }) => toast(`One change could not be sent: ${message}`, { type: 'error', action: { label: 'Show', run: syncDialog }, timeout: 9000 }));
}
let $sync;
function renderSync() {
  if (!$sync) return;
  const s = OFF.status(); const n = s.waiting; const changes = `${n} change${n === 1 ? '' : 's'}`;
  let label = ''; let cls = '';
  if (s.problems) { label = `${s.problems} change${s.problems === 1 ? ' needs' : 's need'} your attention`; cls = 'bad'; }
  else if (!s.online) { label = n ? `Offline · ${changes} waiting` : 'Offline'; cls = 'off'; }
  else if (n && !s.syncing && OFF.waiting().some((r) => r.clash)) { label = 'Waiting for your choice'; cls = 'off'; }
  $sync.className = `sync-pill ${cls}`; $sync.hidden = !label;
  $sync.replaceChildren(icon(s.online ? 'alert' : 'offline', 14), h('span', null, label));
}
function syncDialog() {
  const s = OFF.status(); const list = OFF.waiting();
  const m = modal({ title: s.online ? 'Changes waiting to be sent' : 'You are offline', body: h('div', { class: 'sync-dialog' },
    h('p', { class: 'muted' }, s.persistent ? 'You can keep reading, writing and adding ideas. Everything is saved on this device and sent when Studio Notes can reach your server again.' : 'This browser does not allow saving on the device (private browsing?). Keep this page open until you are back online, or your changes will be lost.'),
    list.length ? h('div', { class: 'member-list' }, list.map((r) => {
      const n = byId(S.ws?.notes || [], r.id); const name = r.props.title ?? n?.title;
      return h('div', { class: 'member' }, h('div', { class: 'member-info' }, h('b', null, name || 'Untitled'), h('small', { class: r.error ? 'danger-text' : 'muted' }, r.error || (r.create ? 'New note' : r.trash ? 'Moved to trash' : r.content ? 'Text changed' : 'Details changed'))),
        r.error && r.content ? h('button', { class: 'btn btn-sm btn-ghost', onclick: () => download(`${(name || 'note').replace(/[^\w\- ]+/g, '').trim() || 'note'}.md`, toMarkdown(name, r.content)) }, 'Save a copy') : null,
        r.error ? h('button', { class: 'btn btn-sm btn-ghost danger', onclick: async () => { if (!await confirmDialog('Discard this change? It has not been sent to the server.', { confirm: 'Discard' })) return; await OFF.discard(r.id); m.close(); await loadWorkspace(); render(); } }, 'Discard') : null);
    })) : null,
    h('div', { class: 'set-foot' }, h('button', { class: 'btn btn-primary', onclick: async () => { m.close(); for (const r of list) if (r.error) await OFF.retry(r.id); try { await OFF.loadConfig(); await OFF.sync(); } catch { toast('Still offline'); } } }, icon('refresh', 15), 'Try again now'))) });
}

async function switchWorkspace(wsId, { navigateHome = true } = {}) {
  S.cleanup?.(); S.cleanup = null;
  S.wsId = wsId; S.prefs.lastWs = wsId; savePrefs();
  S.filters = { priority: null, status: null, category: null, tag: null, assignee: null };
  await loadWorkspace();
  connectEvents();
  if (navigateHome) navigate('/'); else render();
}
async function loadWorkspace() {
  S.ws = await OFF.loadWorkspaceData(S.wsId);
  const w = S.workspaces.find((x) => x.id === S.wsId);
  if (w) Object.assign(w, { name: S.ws.workspace.name, icon: S.ws.workspace.icon, color: S.ws.workspace.color, role: S.ws.workspace.role });
  document.title = `${S.ws.workspace.name} · ${S.config.appName}`;
}

// ---------------- live updates ----------------
const reloadMeta = debounce(async () => { await loadWorkspace(); renderSidebar(); if (parseRoute().name !== 'note') renderView(); else S.onMeta?.(); }, 250);
function connectEvents() {
  S.es?.close();
  if (!OFF.isOnline()) { S.es = null; return; } // started again when the connection returns
  S.es = new EventSource(`/api/events?ws=${S.wsId}`);
  // After a break, catch up on whatever was missed.
  let broken = false;
  const es = S.es;
  es.onerror = () => {
    broken = true; OFF.check();
    if (es.readyState === EventSource.CLOSED) setTimeout(() => { if (S.es === es && OFF.isOnline()) { connectEvents(); reloadMeta(); S.onReconnect?.(); } }, 5000);
  };
  S.es.onopen = () => { if (broken) { broken = false; reloadMeta(); loadUnread(); S.onReconnect?.(); } };
  S.es.onmessage = (ev) => {
    let m; try { m = JSON.parse(ev.data); } catch { return; }
    if (m.type === 'note') { OFF.remember(m.note); upsertNote(OFF.withPending(m.note), { silent: true }); S.onRemoteNote?.(m); if (m.contentChanged && m.by !== S.user.id) keepDeviceCopy(); }
    else if (m.type === 'note-removed') { OFF.remember({ id: m.id, wsId: S.wsId }, true); removeNote(m.id); }
    else if (m.type === 'meta') reloadMeta();
    else if (m.type === 'notification') {
      setUnread(m.unread);
      if (m.text && parseRoute().id === m.noteId && document.visibilityState === 'visible') { markSeen(m.noteId); toast(m.text, { timeout: 6000 }); }
      else if (m.text && S.push !== 'on') toast(m.text, { timeout: 8000, action: { label: 'Open', run: () => navigate(`/n/${m.noteId}`) } });
    } else if (m.type === 'comment') S.onComment?.(m);
    else if (m.type === 'workspace-deleted') { toast('This workspace was deleted'); get('/workspaces').then((w) => { S.workspaces = w; switchWorkspace(w[0].id); }); }
  };
}
const softRefresh = debounce(() => { renderSidebar(); if (parseRoute().name !== 'note') renderView(); }, 120);
function upsertNote(n, { silent = false } = {}) {
  if (!S.ws || !n) return;
  if (n.workspace_id !== S.wsId) { removeNote(n.id); return; }
  const i = S.ws.notes.findIndex((x) => x.id === n.id);
  if (i >= 0) S.ws.notes[i] = { ...S.ws.notes[i], ...n }; else S.ws.notes.unshift(n);
  if (silent) softRefresh(); else { renderSidebar(); if (parseRoute().name !== 'note') renderView(); }
}
function addNote(n) { if (!S.ws.notes.some((x) => x.id === n.id)) S.ws.notes.unshift(n); }
function removeNote(id) { if (!S.ws) return; S.ws.notes = S.ws.notes.filter((x) => x.id !== id); softRefresh(); }

// ---------------- auth screen ----------------
async function showAuth() {
  S.cleanup?.();
  const r = parseRoute();
  let invite = null;
  if (r.name === 'join') { try { invite = await get(`/invite/${r.code}`); } catch (e) { toast(e.message, { type: 'error' }); } }
  const first = !S.config.hasUsers;
  const canRegister = first || S.config.allowRegistration || invite;
  let mode = first || (invite && canRegister) ? 'register' : 'login';
  const err = h('div', { class: 'form-error' });
  const form = h('form', { class: 'auth-form' });
  const draw = () => {
    err.textContent = '';
    form.replaceChildren(
      mode === 'register' ? field('Your name', h('input', { class: 'input', name: 'name', autocomplete: 'name', required: true })) : null,
      field('Email', h('input', { class: 'input', name: 'email', type: 'email', autocomplete: 'email', required: true })),
      field('Password', h('input', { class: 'input', name: 'password', type: 'password', minLength: mode === 'register' ? 8 : undefined, autocomplete: mode === 'register' ? 'new-password' : 'current-password', required: true })),
      err,
      h('button', { class: 'btn btn-primary btn-block btn-lg', type: 'submit' }, mode === 'register' ? (first ? 'Create admin account' : 'Create account') : 'Sign in'),
      canRegister && !first ? h('p', { class: 'auth-switch' }, mode === 'login' ? 'New here? ' : 'Already have an account? ',
        h('a', { href: '#', onclick: (e) => { e.preventDefault(); mode = mode === 'login' ? 'register' : 'login'; draw(); } }, mode === 'login' ? 'Create an account' : 'Sign in')) : null,
      first ? h('p', { class: 'auth-switch' }, 'Moving from another server? ', h('a', { href: '#', onclick: (e) => { e.preventDefault(); importDialog(true); } }, 'Import your export file')) : null,
      !canRegister ? h('p', { class: 'auth-switch muted' }, 'Sign-ups are closed. Ask the owner for an invite link.') : null,
    );
    form.querySelector('input')?.focus();
  };
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const data = Object.fromEntries(new FormData(form));
    const btn = form.querySelector('button[type=submit]'); btn.disabled = true;
    try {
      const res = await post(mode === 'register' ? '/auth/register' : '/auth/login', { ...data, invite: r.code });
      if (res.joined) { S.prefs.lastWs = res.joined; savePrefs(); }
      if (r.name === 'join' && mode === 'register') history.replaceState(null, '', '/');
      S.config = await get('/config');
      await startSession();
    } catch (ex) { err.textContent = ex.message; btn.disabled = false; }
  });
  draw();
  $app.className = '';
  $app.replaceChildren(h('div', { class: 'auth' },
    h('div', { class: 'auth-card' },
      h('div', { class: 'auth-logo' }, h('img', { src: '/icons/icon.svg', alt: '', width: 48, height: 48 })),
      h('h1', null, invite ? ['Join ', iconView(invite.icon), ` ${invite.name}`] : first ? `Welcome to ${S.config.appName}` : S.config.appName),
      h('p', { class: 'muted' }, invite ? `${invite.owner} invited you to collaborate. Sign in or create an account to join.` : first ? 'Create the first account — it becomes the server admin.' : 'Ideas, scripts and your whole video pipeline in one place.'),
      form),
    h('p', { class: 'auth-foot muted' }, 'Self-hosted · your data stays on your server')));
}
function field(label, input, hint) { return h('label', { class: 'field' }, h('span', { class: 'field-label' }, label), input, hint ? h('span', { class: 'field-hint' }, hint) : null); }

// ---------------- shell ----------------
let $sidebar, $view, $crumbs, $actions, $bottom;
function buildShell() {
  $sidebar = h('aside', { class: 'sidebar', 'aria-label': 'Navigation' });
  $view = h('main', { class: 'view', id: 'view' });
  $crumbs = h('div', { class: 'crumbs' });
  $actions = h('div', { class: 'top-actions' });
  $bottom = h('nav', { class: 'bottom-nav' });
  $app.className = 'layout' + (S.prefs.sidebarHidden ? ' sidebar-hidden' : '');
  $app.replaceChildren($sidebar, h('div', { class: 'scrim', onclick: closeDrawer }),
    h('div', { class: 'main' },
      h('header', { class: 'topbar' },
        h('button', { class: 'icon-btn menu-btn', 'aria-label': 'Menu', onclick: toggleDrawer }, icon('menu')),
        h('button', { class: 'icon-btn sidebar-btn', 'aria-label': 'Toggle sidebar', title: 'Toggle sidebar', onclick: () => { S.prefs.sidebarHidden = !S.prefs.sidebarHidden; savePrefs(); $app.classList.toggle('sidebar-hidden', S.prefs.sidebarHidden); } }, icon('sidebar')),
        $crumbs, $sync = h('button', { class: 'sync-pill', hidden: true, onclick: syncDialog }), $actions),
      $view),
    $bottom);
  renderSync();
}
function toggleDrawer() { $app.classList.toggle('drawer-open'); }
function closeDrawer() { $app.classList.remove('drawer-open'); }

function render() {
  if (!S.user || !S.ws) return;
  S.cleanup?.(); S.cleanup = null; S.onRemoteNote = null; S.onComment = null; S.onMeta = null; S.onReconnect = null;
  closePopovers();
  renderSidebar(); renderBottomNav(); renderView();
  $view.scrollTop = 0; window.scrollTo(0, 0);
}

// ---------------- sidebar ----------------
function renderSidebar() {
  if (!$sidebar || !S.ws) return;
  const r = parseRoute();
  const notes = S.ws.notes.filter(live);
  const attention = notes.filter((n) => n.priority >= 3 && n.status !== 'published').length;
  const todo = notes.filter(isMyTask).length;
  const navItem = (href, ic, label, active, count, cls = '') => h('a', { class: `nav-item ${active ? 'active' : ''} ${cls}`, href }, icon(ic, 17), h('span', { class: 'nav-label' }, label), count ? h('span', { class: 'count' }, count) : null);
  const ws = S.ws.workspace;

  const section = (title, key, onAdd, items) => h('div', { class: 'side-section' },
    h('div', { class: 'side-head' },
      h('button', { class: 'side-title', onclick: () => { S.prefs.collapsed[key] = !S.prefs.collapsed[key]; savePrefs(); renderSidebar(); } }, icon(S.prefs.collapsed[key] ? 'right' : 'down', 13), title),
      canEdit() && onAdd ? h('button', { class: 'icon-btn sm', title: `New ${title.toLowerCase().replace(/s$/, '')}`, onclick: onAdd }, icon('plus', 15)) : null),
    S.prefs.collapsed[key] ? null : items);

  const folderTree = (parentId, depth) => S.ws.folders.filter((f) => (f.parent_id || null) === parentId).flatMap((f) => {
    const kids = S.ws.folders.some((x) => x.parent_id === f.id);
    const open = !S.prefs.collapsed['f:' + f.id];
    const count = notes.filter((n) => n.folder_id === f.id).length;
    const row = h('a', { class: `nav-item folder-item c-${f.color} ${r.name === 'folder' && r.id === f.id ? 'active' : ''}`, href: `/f/${f.id}`, style: { paddingLeft: `${10 + depth * 14}px` } },
      h('span', { class: 'twisty', onclick: (e) => { e.preventDefault(); e.stopPropagation(); if (!kids) return; S.prefs.collapsed['f:' + f.id] = open; savePrefs(); renderSidebar(); } }, kids ? icon(open ? 'down' : 'right', 12) : null),
      h('span', { class: 'f-icon' }, f.icon || '📁'), h('span', { class: 'nav-label' }, f.name), count ? h('span', { class: 'count' }, count) : null,
      canEdit() ? h('button', { class: 'icon-btn sm row-more', 'aria-label': 'Folder options', onclick: (e) => { e.preventDefault(); e.stopPropagation(); folderMenu(f, e.currentTarget); } }, icon('more', 15)) : null);
    dropTarget(row, (noteId) => updateNote(noteId, { folder_id: f.id }, `Moved to ${f.name}`));
    return [row, ...(kids && open ? folderTree(f.id, depth + 1) : [])];
  });

  const wsBtn = h('button', { class: 'ws-switch', onclick: (e) => workspaceMenu(e.currentTarget) },
    h('span', { class: `ws-icon c-${ws.color}` }, iconView(ws.icon) || '🎬'),
    h('span', { class: 'ws-name' }, h('b', null, ws.name), h('small', null, ws.personal ? 'Personal' : `${S.ws.members.length} member${S.ws.members.length === 1 ? '' : 's'} · ${ws.role}`)),
    icon('down', 14));

  $sidebar.replaceChildren(
    h('div', { class: 'side-top' }, wsBtn),
    h('div', { class: 'side-quick' },
      h('button', { class: 'nav-item', onclick: openPalette }, icon('search', 17), h('span', { class: 'nav-label' }, 'Search'), h('kbd', null, navigator.platform.includes('Mac') ? '⌘K' : 'Ctrl K')),
      canEdit() ? h('button', { class: 'nav-item new-note', onclick: () => newNote() }, icon('plus', 17), h('span', { class: 'nav-label' }, 'New note')) : null,
      canEdit() ? h('button', { class: 'nav-item new-task', onclick: () => { closeDrawer(); newTask(); } }, icon('todo', 17), h('span', { class: 'nav-label' }, 'New task')) : null),
    h('nav', { class: 'side-nav' },
      navItem('/', 'home', 'Home', r.name === 'home'),
      navItem('/tasks', 'todo', 'Tasks', r.name === 'tasks', todo, todo ? 'hot' : ''),
      navItem('/notes', 'notes', 'All notes', r.name === 'notes', notes.length),
      navItem('/board', 'board', 'Video pipeline', r.name === 'board'),
      navItem('/calendar', 'calendar', 'Content calendar', r.name === 'calendar'),
      navItem('/attention', 'flame', 'Needs attention', r.name === 'attention', attention, attention ? 'hot' : ''),
      navItem('/pinned', 'star', 'Pinned', r.name === 'pinned', notes.filter((n) => n.pinned).length)),
    h('div', { class: 'side-scroll' },
      section('Folders', 'folders', () => createFolder(null), S.ws.folders.length ? folderTree(null, 0) : h('p', { class: 'side-empty' }, 'Group notes by series, project or channel.')),
      section('Categories', 'categories', () => createThing('categories'), S.ws.categories.map((c) => {
        const row = h('a', { class: `nav-item c-${c.color} ${r.name === 'category' && r.id === c.id ? 'active' : ''}`, href: `/c/${c.id}` },
          c.icon ? h('span', { class: 'f-icon' }, c.icon) : h('span', { class: 'dot' }), h('span', { class: 'nav-label' }, c.name),
          h('span', { class: 'count' }, notes.filter((n) => n.category_id === c.id).length || ''),
          canEdit() ? h('button', { class: 'icon-btn sm row-more', 'aria-label': 'Category options', onclick: (e) => { e.preventDefault(); e.stopPropagation(); thingMenu('categories', c, e.currentTarget); } }, icon('more', 15)) : null);
        dropTarget(row, (noteId) => updateNote(noteId, { category_id: c.id }, `Category set to ${c.name}`));
        return row;
      })),
      section('Tags', 'tags', () => createThing('tags'), h('div', { class: 'tag-cloud' }, S.ws.tags.map((t) => {
        const el = h('a', { class: `tag-pill c-${t.color} ${r.name === 'tag' && r.id === t.id ? 'active' : ''}`, href: `/t/${t.id}`,
          oncontextmenu: (e) => { if (!canEdit()) return; e.preventDefault(); thingMenu('tags', t, e.currentTarget); } }, '#' + t.name);
        dropTarget(el, (noteId) => { const n = byId(S.ws.notes, noteId); if (n && !n.tags.includes(t.id)) updateNote(noteId, { tags: [...n.tags, t.id] }, `Tagged #${t.name}`); });
        return el;
      }), !S.ws.tags.length ? h('p', { class: 'side-empty' }, 'No tags yet') : null))),
    h('div', { class: 'side-bottom' },
      navItem('/archive', 'archive', 'Archive', r.name === 'archive'),
      navItem('/trash', 'trash', 'Trash', r.name === 'trash', S.ws.notes.filter((n) => n.trashed_at).length || null),
      S.installEvt ? h('button', { class: 'nav-item accent', onclick: installApp }, icon('install', 17), h('span', { class: 'nav-label' }, 'Install app')) : null,
      h('div', { class: 'me-row' },
        h('button', { class: 'me', onclick: () => openSettings() }, avatar(S.user, 26), h('span', { class: 'nav-label' }, S.user.name), icon('settings', 16)),
        h('button', { class: 'icon-btn', title: 'Toggle theme', 'aria-label': 'Toggle theme', onclick: () => { S.prefs.theme = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'; savePrefs(); applyTheme(); renderSidebar(); } },
          icon(document.documentElement.dataset.theme === 'dark' ? 'sun' : 'moon', 17)))));
}

function dropTarget(el, onDrop) {
  el.addEventListener('dragover', (e) => { if (e.dataTransfer.types.includes('text/x-note')) { e.preventDefault(); el.classList.add('drop-hover'); } });
  el.addEventListener('dragleave', () => el.classList.remove('drop-hover'));
  el.addEventListener('drop', (e) => { const id = e.dataTransfer.getData('text/x-note'); el.classList.remove('drop-hover'); if (id) { e.preventDefault(); onDrop(id); } });
}

function renderBottomNav() {
  const r = parseRoute().name;
  const b = (href, ic, label, on) => h('a', { class: `bn-item ${on ? 'active' : ''}`, href }, icon(ic, 21), h('span', null, label));
  $bottom.replaceChildren(
    b('/', 'home', 'Home', r === 'home'), b('/notes', 'notes', 'Notes', ['notes', 'folder', 'category', 'tag', 'pinned', 'attention', 'tasks'].includes(r)),
    canEdit() ? h('button', { class: 'bn-new', 'aria-label': 'New note', onclick: () => newNote() }, icon('plus', 24)) : null,
    b('/board', 'board', 'Pipeline', r === 'board'), b('/calendar', 'calendar', 'Calendar', r === 'calendar'));
  $app.classList.toggle('in-note', r === 'note');
}

function workspaceMenu(anchor) {
  const items = [{ header: 'Workspaces' }, ...S.workspaces.map((w) => ({ label: w.name, emoji: w.icon, hint: w.personal ? 'Personal' : `${w.member_count} members`, checked: w.id === S.wsId, onClick: () => { if (w.id !== S.wsId) switchWorkspace(w.id); closeDrawer(); } })),
    { divider: true },
    { label: 'Create team workspace', icon: 'users', onClick: createWorkspaceDialog },
    { label: 'Join with invite link', icon: 'invite', onClick: joinDialog },
    { label: 'Invite people', icon: 'link', onClick: () => openSettings('members') },
    { label: 'Workspace settings', icon: 'settings', onClick: () => openSettings('workspace') }];
  menu(anchor, items, { cls: 'ws-menu' });
}
async function createWorkspaceDialog() {
  const name = await promptDialog('New team workspace', { placeholder: 'e.g. Main channel team', confirm: 'Create' });
  if (!name) return;
  const w = await post('/workspaces', { name, icon: '👥', color: 'indigo' });
  S.workspaces.push(w); await switchWorkspace(w.id);
  toast('Workspace created — invite your team from Settings → Members', { action: { label: 'Invite', run: () => openSettings('members') }, timeout: 6000 });
}
async function joinDialog() {
  const v = await promptDialog('Join a workspace', { placeholder: 'Paste the invite link or code', confirm: 'Join' });
  if (!v) return;
  const code = v.split('/join/').pop().trim();
  try { const j = await post(`/invite/${encodeURIComponent(code)}/join`); S.workspaces = await get('/workspaces'); await switchWorkspace(j.workspaceId); toast('Joined!'); } catch (e) { toast(e.message, { type: 'error' }); }
}

// ---------------- folders / categories / tags ----------------
async function createFolder(parentId) {
  const name = await promptDialog(parentId ? 'New subfolder' : 'New folder', { placeholder: 'e.g. Tech reviews, Season 2, Vlogs', confirm: 'Create' });
  if (!name) return;
  const f = await post(`/workspaces/${S.wsId}/folders`, { name, parent_id: parentId, color: COLORS[2 + Math.floor(Math.random() * 9)], icon: '📁' });
  S.ws.folders.push(f); if (parentId) delete S.prefs.collapsed['f:' + parentId];
  renderSidebar(); navigate(`/f/${f.id}`);
}
async function createThing(kind, presetName) {
  const label = kind === 'tags' ? 'tag' : 'category';
  const name = presetName || await promptDialog(`New ${label}`, { placeholder: kind === 'tags' ? 'e.g. tutorial, gaming, viral' : 'e.g. Behind the scenes', confirm: 'Create' });
  if (!name) return null;
  const row = await post(`/workspaces/${S.wsId}/${kind}`, { name, color: COLORS[1 + Math.floor(Math.random() * 10)] });
  S.ws[kind].push(row); renderSidebar();
  return row;
}
function folderMenu(f, anchor) {
  menu(anchor, [
    { label: 'New note here', icon: 'plus', onClick: () => newNote({ folder_id: f.id }) },
    { label: 'Add subfolder', icon: 'folder', onClick: () => createFolder(f.id) },
    { divider: true },
    { label: 'Rename', icon: 'edit', onClick: async () => { const n = await promptDialog('Rename folder', { value: f.name }); if (n) { await patch(`/folders/${f.id}`, { name: n }); f.name = n; renderSidebar(); renderView(); } } },
    { label: 'Change colour', icon: 'edit', keepOpen: true, onClick: (e) => colorPicker(e.currentTarget, f.color, async (c) => { closePopovers(); f.color = c; await patch(`/folders/${f.id}`, { color: c }); renderSidebar(); renderView(); }) },
    { label: 'Change icon', icon: 'star', keepOpen: true, onClick: (e) => emojiPicker(e.currentTarget, async (em) => { closePopovers(); f.icon = em || '📁'; await patch(`/folders/${f.id}`, { icon: f.icon }); renderSidebar(); renderView(); }) },
    { label: 'Move to top level', icon: 'up', onClick: async () => { await patch(`/folders/${f.id}`, { parent_id: null }); f.parent_id = null; renderSidebar(); } },
    { divider: true },
    { label: 'Delete folder', icon: 'trash', danger: true, onClick: async () => { if (!await confirmDialog(`Delete “${f.name}” and its subfolders? Notes inside are kept and moved out of the folder.`)) return; await del(`/folders/${f.id}`); await loadWorkspace(); if (parseRoute().id === f.id) navigate('/notes'); else render(); } },
  ]);
}
function thingMenu(kind, t, anchor) {
  menu(anchor, [
    { label: 'Rename', icon: 'edit', onClick: async () => { const n = await promptDialog('Rename', { value: t.name }); if (n) { await patch(`/${kind}/${t.id}`, { name: n }); t.name = n; render(); } } },
    { label: 'Change colour', icon: 'edit', keepOpen: true, onClick: (e) => colorPicker(e.currentTarget, t.color, async (c) => { closePopovers(); t.color = c; await patch(`/${kind}/${t.id}`, { color: c }); render(); }) },
    kind === 'categories' ? { label: 'Change icon', icon: 'star', keepOpen: true, onClick: (e) => emojiPicker(e.currentTarget, async (em) => { closePopovers(); t.icon = em; await patch(`/${kind}/${t.id}`, { icon: em }); render(); }) } : null,
    { divider: true },
    { label: 'Delete', icon: 'trash', danger: true, onClick: async () => { if (!await confirmDialog(`Delete “${t.name}”? Notes are kept.`)) return; await del(`/${kind}/${t.id}`); await loadWorkspace(); render(); } },
  ].filter(Boolean));
}

// ---------------- notes: create & update ----------------
function newNote(defaults = {}) {
  if (!canEdit()) return;
  const r = parseRoute();
  if (r.name === 'folder' && !('folder_id' in defaults)) defaults.folder_id = r.id;
  if (r.name === 'category' && !('category_id' in defaults)) defaults.category_id = r.id;
  if (r.name === 'tag' && !defaults.tags) defaults.tags = [r.id];
  const taskTile = h('button', { class: 'tpl', onclick: () => { m.close(); newTask(defaults); } }, h('span', { class: 'tpl-emoji' }, '📋'), h('b', null, 'Task'), h('small', null, 'Give someone a job, with reminders until it is done'));
  const tiles = TEMPLATES.map((t, i) => h('button', { class: 'tpl', autofocus: i === 0, onclick: () => { m.close(); createFromTemplate(t, defaults); } },
    h('span', { class: 'tpl-emoji' }, t.emoji), h('b', null, t.name), h('small', null, t.desc))); tiles.splice(1, 0, taskTile);
  const grid = h('div', { class: 'tpl-grid' }, tiles);
  const m = modal({ title: 'New note', body: grid, wide: true });
  setTimeout(() => grid.querySelector('.tpl')?.focus(), 30);
}
async function createFromTemplate(t, defaults = {}, { open = true } = {}) {
  const body = { title: defaults.title || '', icon: t.icon || '', content: t.blocks(), status: t.status, video_type: t.type, priority: t.priority || 0, ...defaults };
  if (t.category && !('category_id' in defaults)) body.category_id = S.ws.categories.find((c) => c.name.toLowerCase() === t.category.toLowerCase())?.id || null;
  try {
    const n = await OFF.createNote(S.wsId, body);
    if (open) { addNote(n); navigate(`/n/${n.id}?new=1`); } else upsertNote(n);
    return n;
  } catch (e) { toast(e.message, { type: 'error' }); return null; }
}
async function updateNote(id, changes, message) {
  const n = byId(S.ws.notes, id); if (!n) return null;
  const s = await OFF.changeProps(n, changes);
  upsertNote(s);
  if (message) toast(message);
  return s;
}
async function trashNote(id) {
  const n = byId(S.ws.notes, id); if (!n) return;
  upsertNote(await OFF.setTrashed(n, true));
  toast('Moved to trash', { action: { label: 'Undo', run: () => restoreNote(id) } });
}
async function restoreNote(id) { const n = byId(S.ws.notes, id); if (n) upsertNote(await OFF.setTrashed(n, false)); }

// ---------------- tasks ----------------
const isMyTask = (n) => !!n.task_at && !n.task_done_at && n.assignee_id === S.user.id;
const taskChip = (n) => (!n.task_at ? null : n.task_done_at ? chip('Completed', 'green', 'check', 'task') : chip('Task', 'blue', 'todo', 'task'));
const firstName = (p) => p.name.split(' ')[0];
const toldText = (p) => (p.id === S.user.id ? 'Task added. You get a reminder every 24 hours until it is ticked.' : `Task given to ${p.name}. ${OFF.isOnline() ? 'They get a notification now' : 'They get a notification when you are back online'}.`);
// People whose name starts with what was typed after the @.
function matchPeople(term) {
  const t = term.trim().toLowerCase();
  return S.ws.members.filter((p) => p.name.toLowerCase().startsWith(t) || (!/\s$/.test(term) && p.name.toLowerCase().split(/\s+/).some((w) => w.startsWith(t)))).sort((a, b) => (a.id === S.user.id) - (b.id === S.user.id));
}
// Finds "@Name" in a line of text and gives back the person and the text without it.
function findMention(text) {
  const firsts = S.ws.members.map((p) => firstName(p).toLowerCase());
  const names = S.ws.members.flatMap((p) => [[p.name, p], ...(firsts.filter((x) => x === firstName(p).toLowerCase()).length === 1 ? [[firstName(p), p]] : [])]).sort((a, b) => b[0].length - a[0].length);
  for (const [name, person] of names) {
    const m = text.match(new RegExp(`(^|\\s)@${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}])`, 'iu'));
    if (m) return { person, text: (text.slice(0, m.index) + ' ' + text.slice(m.index + m[0].length)).replace(/\s+/g, ' ').trim() };
  }
  return null;
}
// Shows who can be tagged while typing @ in a single-line field.
function mentionInput(el, onPick) {
  let pop = null; let at = null; let items = []; let index = 0;
  const close = () => { const p = pop; pop = null; p?.close(); };
  const pick = (p) => { const m = at; close(); el.focus(); onPick(p, m); el.dispatchEvent(new Event('input')); };
  const draw = () => pop.el.querySelector('.menu').replaceChildren(h('div', { class: 'menu-header' }, 'Give a task to'), ...items.map((p, i) => h('button', { type: 'button', class: `menu-item ${i === index ? 'active' : ''}`, onpointerdown: (e) => e.preventDefault(), onclick: () => pick(p) }, avatar(p, 22), h('span', { class: 'menu-label' }, p.name + (p.id === S.user.id ? ' (you)' : '')))),
    S.ws.members.length < 2 ? h('p', { class: 'muted small menu-note' }, 'To tag other people, switch to a team workspace.') : null);
  el.addEventListener('input', () => {
    const end = el.selectionStart; const m = el.value.slice(0, end).match(/(?:^|\s)@([\p{L}\p{N}'’. -]{0,40})$/u);
    items = m ? matchPeople(m[1]) : [];
    if (!items.length) { close(); return; }
    at = { start: end - m[1].length - 1, end }; index = Math.min(index, items.length - 1);
    if (/\S\s$/.test(m[1])) { close(); return; } // whole name typed
    if (!pop) { index = 0; pop = popover(el, h('div', { class: 'menu mention' }), { sheet: false, cls: 'menu-pop', onClose: () => { pop = null; } }); }
    draw();
  });
  el.addEventListener('keydown', (e) => {
    if (!pop) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); index = (index + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length; draw(); }
    else if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); pick(items[index]); }
  });
  el.addEventListener('blur', () => setTimeout(close, 200));
}
function pickPerson(anchor, onPick) {
  const people = [...S.ws.members].sort((a, b) => (a.id === S.user.id) - (b.id === S.user.id));
  return menu(anchor, people.map((p) => ({ label: p.name + (p.id === S.user.id ? ' (you)' : ''), color: p.color, onClick: () => { closePopovers(); onPick(p); } })), { title: 'Give this task to', keepOthers: true });
}
const save = (n) => (changes) => updateNote(n.id, changes);
async function giveTask(n, person, set = save(n)) {
  if (n.task_at && !n.task_done_at && n.assignee_id === person.id) return; // already theirs
  await set({ task: true, assignee_id: person.id, task_done: false });
  toast(toldText(person), { timeout: 5000 });
}
async function tickTask(n, done, set = save(n)) {
  const by = member(n.task_by);
  await set({ task_done: done });
  if (!done) toast('Task reopened'); else toast(by && by.id !== S.user.id ? `Task completed 🎉 ${by.name} ${OFF.isOnline() ? 'has been told' : 'is told when you are back online'}.` : 'Task completed 🎉');
}
const escapeText = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
async function createTask({ title, person, notes = '', due = null, priority = 0, extra = {} }) {
  const content = notes.split('\n').map((x) => x.trim()).filter(Boolean).map((x) => (/^https?:\/\/\S+$/i.test(x) ? { id: OFF.newId(), type: 'bookmark', url: x } : { id: OFF.newId(), type: 'p', text: escapeText(x) }));
  content.push({ id: OFF.newId(), type: 'p', text: '' });
  try {
    const n = await OFF.createNote(S.wsId, { ...extra, title, icon: '📋', content, priority, due_date: due, assignee_id: person.id, task: true });
    upsertNote(n); toast(toldText(person), { timeout: 6000, action: { label: 'Open', run: () => navigate(`/n/${n.id}`) } });
    return n;
  } catch (e) { toast(e.message, { type: 'error' }); return null; }
}
function newTask(extra = {}) {
  if (!canEdit()) return;
  const others = S.ws.members.filter((p) => p.id !== S.user.id);
  let person = others.length === 1 ? others[0] : others.length ? null : S.ws.members[0];
  const what = h('input', { class: 'input', maxLength: 300, placeholder: 'Search for 5 computers worth buying on eBay' });
  const notes = h('textarea', { class: 'input', rows: 3, placeholder: 'Details or links (optional)' });
  const due = h('input', { class: 'input', type: 'date' });
  const who = h('div', { class: 'who-list' });
  const draw = () => who.replaceChildren(...[...others, S.ws.members.find((p) => p.id === S.user.id)].filter(Boolean).map((p) => h('button', { type: 'button', class: `who ${person?.id === p.id ? 'on' : ''}`, 'aria-pressed': String(person?.id === p.id), onclick: () => { person = p; draw(); } }, avatar(p, 24), p.name + (p.id === S.user.id ? ' (you)' : ''))));
  draw();
  const field = (label, el) => h('label', { class: 'field' }, h('span', { class: 'field-label' }, label), el);
  mentionInput(what, (p, m) => { what.value = (what.value.slice(0, m.start) + what.value.slice(m.end)).replace(/\s+/g, ' '); person = p; draw(); });
  const go = () => {
    const t = findMention(what.value); const title = (t ? t.text : what.value).trim(); if (t) person = t.person;
    if (!title) { what.focus(); toast('Write what needs to be done', { type: 'error' }); return false; }
    if (!person) { toast('Choose who should do it', { type: 'error' }); return false; }
    const { folder_id, category_id, tags } = extra;
    createTask({ title, person, notes: notes.value, due: due.value || null, extra: Object.fromEntries(Object.entries({ folder_id, category_id, tags }).filter(([, v]) => v)) }); return true;
  };
  what.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.defaultPrevented) { e.preventDefault(); if (go()) m.close(); } });
  const m = modal({ title: 'New task', body: h('div', { class: 'stack task-form' }, field('What needs to be done?', what),
    h('div', { class: 'field' }, h('span', { class: 'field-label' }, 'Who should do it?'), who, others.length ? null : h('p', { class: 'muted small' }, 'You are in a workspace with only you in it. Switch to your team workspace to give tasks to others.')),
    field('Notes', notes), field('Due date (optional)', due)), actions: [{ label: 'Cancel' }, { label: 'Give task', primary: true, onClick: go }] });
}

// ---------------- notifications ----------------
let $bell;
function setUnread(n) {
  S.unread = n || 0;
  if ($bell) { $bell.classList.toggle('has', S.unread > 0); $bell.lastChild.textContent = S.unread > 9 ? '9+' : S.unread || ''; $bell.setAttribute('aria-label', S.unread ? `Notifications, ${S.unread} new` : 'Notifications'); }
  (S.unread ? navigator.setAppBadge?.(S.unread) : navigator.clearAppBadge?.())?.catch(() => {});
}
const loadUnread = () => get('/notifications').then((r) => setUnread(r.unread)).catch(() => {});
const markSeen = (noteId) => { if (OFF.isOnline() && (S.unread || !noteId)) post('/notifications/read', noteId ? { noteId } : {}).then((r) => setUnread(r.unread)).catch(() => {}); };
async function openBell(anchor) {
  document.querySelectorAll('.toast').forEach((t) => t.remove()); // the list shows the same
  const box = h('div', { class: 'bell-list' }, h('p', { class: 'muted small bell-empty' }, 'Loading…'));
  const p = popover(anchor, box, { placement: 'bottom-end', cls: 'menu-pop' });
  let r; try { r = await get('/notifications'); } catch { box.replaceChildren(h('p', { class: 'muted small bell-empty' }, 'Notifications need a connection.')); return; }
  setUnread(r.unread);
  box.replaceChildren(h('div', { class: 'bell-head' }, h('b', null, 'Notifications'), r.unread ? h('button', { class: 'btn btn-ghost btn-sm', onclick: () => { markSeen(); p.close(); } }, 'Mark all as read') : null),
    ...(r.items.length ? r.items.map((n) => h('a', { class: `bell-item ${n.read_at ? '' : 'new'}`, href: `/n/${n.note_id}`, onclick: () => p.close() }, h('span', null, h('b', null, n.title), h('small', { class: 'muted' }, `${n.text} · ${relTime(n.created_at)}`)))) : [h('p', { class: 'muted small bell-empty' }, 'Nothing yet. You are told here when someone gives you a task or finishes one of yours.')]),
    S.push && S.push !== 'on' ? h('button', { class: 'btn btn-sm bell-setup', onclick: () => { p.close(); openSettings('notifications'); } }, icon('bell', 15), 'Get these on this device') : null);
  p.place();
}
function pushHelp(st) {
  if (st === 'install') return h('div', null, h('p', null, h('b', null, 'One step first on iPhone and iPad: add the app to your Home Screen.')), h('ol', { class: 'steps' }, h('li', null, 'Open this page in Safari and tap Share.'), h('li', null, 'Tap Add to Home Screen, then Add.'), h('li', null, 'Open Studio Notes from its new icon and come back to Settings → Notifications.')), h('p', { class: 'muted small' }, 'Needs iOS 16.4 or newer.'));
  if (st === 'blocked') return h('p', null, h('b', null, 'Notifications are blocked on this device.'), ' On iPhone: Settings → Notifications → your Studio Notes app → Allow Notifications. On a computer: click the icon next to the web address and allow notifications, then reload.');
  if (st === 'insecure') return h('p', null, h('b', null, 'Notifications need the secure address.'), ' You opened the app at an address that starts with http. Open it at its https address and switch them on there.');
  return h('p', null, h('b', null, 'This browser does not support notifications.'), ' Try Chrome, Edge, Firefox or Safari, up to date. You still see everything under the bell in the app.');
}
function pushBanner() {
  if (!['off', 'install'].includes(S.push) || S.prefs.pushAsked || S.ws.members.length < 2) return null;
  const hide = () => { S.prefs.pushAsked = true; savePrefs(); renderView(); };
  return h('div', { class: 'banner push-banner' }, icon('bell', 18), h('span', null, 'Get a notification on this device when someone gives you a task.'),
    h('button', { class: 'btn btn-sm btn-primary', onclick: async () => {
      if (S.push === 'install') { openSettings('notifications'); return; }
      try { await PUSH.enable(); toast('Notifications are on 🔔'); } catch (e) { toast(e.message, { type: 'error', timeout: 7000 }); }
      S.push = await PUSH.state(); renderView();
    } }, S.push === 'install' ? 'Show me how' : 'Turn on'), h('button', { class: 'btn btn-sm btn-ghost', onclick: hide }, 'Not now'));
}

// ---------------- note cards ----------------
function chip(label, color, ic, cls = '') { return h('span', { class: `chip c-${color || 'gray'} ${cls}` }, ic ? (ic.length <= 3 && !/^[a-z]/.test(ic) ? h('span', { class: 'chip-emoji' }, ic) : icon(ic, 12)) : null, label); }
function prioChip(v, short = false) { if (!v) return null; const p = prio(v); return chip(short && v < 4 ? '' : p.label, p.color, p.icon, `prio prio-${v}`); }
function statusChip(v) { const s = status(v); return s ? chip(s.label, s.color, null, 'status') : null; }
function dateChip(n) {
  const d = n.publish_date || n.due_date; if (!d) return null;
  const days = daysUntil(d); const late = days < 0 && n.status !== 'published';
  return chip(fmtDay(d), late ? 'red' : days <= 2 ? 'orange' : 'gray', n.publish_date ? 'calendar' : 'clock', 'date');
}
function noteColor(n) { return n.color || cat(n.category_id)?.color || folder(n.folder_id)?.color || ''; }

function noteCard(n, { compact = false } = {}) {
  const c = cat(n.category_id); const f = folder(n.folder_id); const a = member(n.assignee_id);
  const col = noteColor(n);
  const card = h('a', { class: `card ${compact ? 'compact' : ''} ${col ? 'c-' + col + ' has-color' : ''} ${n.priority === 4 ? 'urgent' : ''}`, href: `/n/${n.id}`, draggable: canEdit() ? 'true' : 'false', dataset: { id: n.id },
    ondragstart: (e) => { e.dataTransfer.setData('text/x-note', n.id); e.dataTransfer.effectAllowed = 'move'; card.classList.add('dragging'); },
    ondragend: () => card.classList.remove('dragging'),
    oncontextmenu: (e) => { if (!canEdit() || n.trashed_at) return; e.preventDefault(); noteMenu(n, null, { x: e.clientX, y: e.clientY }); } },
  !compact && S.prefs.covers && n.cover ? h('div', { class: 'card-cover' }, h('img', { src: n.cover, alt: '', loading: 'lazy', referrerPolicy: 'no-referrer', onerror: (e) => e.target.parentElement.remove() })) : null,
  h('div', { class: 'card-body' },
    h('div', { class: 'card-head' },
      n.icon ? h('span', { class: 'card-icon' }, n.icon) : null,
      h('span', { class: 'card-title' }, n.title || 'Untitled'),
      n.pinned ? icon('star', 14, 'pin-ic') : null,
      canEdit() && !n.trashed_at ? h('button', { class: 'icon-btn sm card-more', 'aria-label': 'Note options', onclick: (e) => { e.preventDefault(); e.stopPropagation(); noteMenu(n, e.currentTarget); } }, icon('more', 15)) : null),
    !compact && n.excerpt ? h('p', { class: 'card-excerpt' }, n.excerpt.replace(/\n/g, ' · ')) : null,
    h('div', { class: 'card-meta' },
      taskChip(n), prioChip(n.priority), statusChip(n.status),
      c ? chip(c.name, c.color, c.icon || null) : null,
      !compact && f ? chip(f.name, f.color, f.icon) : null,
      dateChip(n),
      n.todo_total ? chip(`${n.todo_done}/${n.todo_total}`, n.todo_done === n.todo_total ? 'green' : 'gray', 'todo') : null,
      ...(compact ? [] : n.tags.map(tag).filter(Boolean).map((t) => h('span', { class: `tag-mini c-${t.color}` }, '#' + t.name))),
      h('span', { class: 'spacer' }),
      a ? avatar(a, 20) : null,
      !compact ? h('span', { class: 'card-time' }, relTime(n.updated_at)) : null)));
  return card;
}
function noteRow(n) {
  const c = cat(n.category_id); const a = member(n.assignee_id); const col = noteColor(n);
  return h('a', { class: `row ${col ? 'c-' + col + ' has-color' : ''}`, href: `/n/${n.id}`, draggable: canEdit() ? 'true' : 'false',
    ondragstart: (e) => e.dataTransfer.setData('text/x-note', n.id),
    oncontextmenu: (e) => { if (!canEdit() || n.trashed_at) return; e.preventDefault(); noteMenu(n, null, { x: e.clientX, y: e.clientY }); } },
  h('span', { class: 'row-icon' }, n.icon || '📄'),
  h('span', { class: 'row-title' }, n.title || 'Untitled', n.pinned ? icon('star', 13, 'pin-ic') : null),
  h('span', { class: 'row-meta' }, taskChip(n), prioChip(n.priority, true), statusChip(n.status), c ? chip(c.name, c.color) : null, dateChip(n), a ? avatar(a, 20) : null),
  h('span', { class: 'row-time' }, relTime(n.updated_at)),
  canEdit() && !n.trashed_at ? h('button', { class: 'icon-btn sm', 'aria-label': 'Note options', onclick: (e) => { e.preventDefault(); e.stopPropagation(); noteMenu(n, e.currentTarget); } }, icon('more', 15)) : null);
}

function noteMenu(n, anchor, point) {
  const items = [
    { label: n.pinned ? 'Unpin' : 'Pin to top', icon: 'star', onClick: () => updateNote(n.id, { pinned: !n.pinned }) },
    { label: 'Priority', icon: 'flag', keepOpen: true, onClick: (e) => pickPriority(e.currentTarget, n.priority, (v) => updateNote(n.id, { priority: v })) },
    n.task_at ? { label: n.task_done_at ? 'Reopen task' : 'Mark task completed', icon: 'todo', onClick: () => tickTask(n, !n.task_done_at) }
      : { label: 'Give as a task to…', icon: 'todo', keepOpen: true, onClick: (e) => pickPerson(e.currentTarget, (p) => giveTask(n, p)) },
    { label: 'Pipeline stage', icon: 'board', keepOpen: true, onClick: (e) => pickStatus(e.currentTarget, n.status, (v) => updateNote(n.id, { status: v })) },
    { label: 'Move to folder', icon: 'folder', keepOpen: true, onClick: (e) => pickFolder(e.currentTarget, n.folder_id, (v) => updateNote(n.id, { folder_id: v })) },
    { label: 'Duplicate', icon: 'copy', onClick: async () => { await OFF.sync(); upsertNote(await post(`/notes/${n.id}/duplicate`)); } },
    { label: n.archived ? 'Unarchive' : 'Archive', icon: 'archive', onClick: () => updateNote(n.id, { archived: !n.archived }, n.archived ? 'Unarchived' : 'Archived') },
    { divider: true },
    { label: 'Move to trash', icon: 'trash', danger: true, onClick: () => trashNote(n.id) },
  ];
  menu(anchor, items, { point });
}

// ---------------- property pickers ----------------
function pickPriority(anchor, current, onPick) {
  return menu(anchor, PRIORITIES.map((p) => ({ label: p.label, hint: p.hint, icon: p.icon, iconColor: p.color, checked: p.v === (current || 0), onClick: () => onPick(p.v) })), { title: 'Priority', keepOthers: true });
}
function pickStatus(anchor, current, onPick) {
  return menu(anchor, [...STATUSES.map((s) => ({ label: s.label, emoji: s.emoji, checked: s.v === current, onClick: () => onPick(s.v) })), { divider: true }, { label: 'Not in pipeline', icon: 'x', checked: !current, onClick: () => onPick(null) }], { title: 'Pipeline stage', keepOthers: true });
}
function folderOptions(parentId = null, depth = 0) {
  return S.ws.folders.filter((f) => (f.parent_id || null) === parentId).flatMap((f) => [{ f, depth }, ...folderOptions(f.id, depth + 1)]);
}
function pickFolder(anchor, current, onPick) {
  return menu(anchor, [{ label: 'No folder', icon: 'x', checked: !current, onClick: () => onPick(null) },
    ...folderOptions().map(({ f, depth }) => ({ label: `${' '.repeat(depth)}${f.name}`, emoji: f.icon, checked: f.id === current, onClick: () => onPick(f.id) }))],
  { title: 'Folder', search: true, keepOthers: true, placeholder: 'Find or create a folder…', onCreate: async (name) => { const f = await post(`/workspaces/${S.wsId}/folders`, { name, color: COLORS[2 + Math.floor(Math.random() * 9)] }); S.ws.folders.push(f); renderSidebar(); onPick(f.id); } });
}
function pickCategory(anchor, current, onPick) {
  return menu(anchor, [{ label: 'No category', icon: 'x', checked: !current, onClick: () => onPick(null) },
    ...S.ws.categories.map((c) => ({ label: c.name, emoji: c.icon || null, color: c.icon ? null : c.color, checked: c.id === current, onClick: () => onPick(c.id) }))],
  { title: 'Category', search: true, keepOthers: true, placeholder: 'Find or create…', onCreate: async (name) => { const c = await createThing('categories', name); if (c) onPick(c.id); } });
}
function pickTags(anchor, current, onChange) {
  const sel = new Set(current);
  const build = () => S.ws.tags.map((t) => ({ label: '#' + t.name, color: t.color, checked: sel.has(t.id), keepOpen: true, onClick: (e) => {
    if (sel.has(t.id)) sel.delete(t.id); else sel.add(t.id);
    e.currentTarget.classList.toggle('checked', sel.has(t.id));
    const ck = e.currentTarget.querySelector('.menu-check'); if (sel.has(t.id) && !ck) e.currentTarget.append(icon('check', 15, 'menu-check')); else if (!sel.has(t.id)) ck?.remove();
    onChange([...sel]);
  } }));
  return menu(anchor, build(), { title: 'Tags', search: true, keepOthers: true, placeholder: 'Find or create a tag…', onCreate: async (name) => { const t = await createThing('tags', name.replace(/^#/, '')); if (t) { sel.add(t.id); onChange([...sel]); } } });
}
function pickType(anchor, current, onPick) {
  return menu(anchor, [...VIDEO_TYPES.map((t) => ({ label: t.label, emoji: t.emoji, checked: t.v === current, onClick: () => onPick(t.v) })), { divider: true }, { label: 'None', icon: 'x', checked: !current, onClick: () => onPick(null) }], { title: 'Format', keepOthers: true });
}
function pickMember(anchor, current, onPick) {
  return menu(anchor, [{ label: 'Unassigned', icon: 'user', checked: !current, onClick: () => onPick(null) },
    ...S.ws.members.map((m) => ({ label: m.name + (m.id === S.user.id ? ' (you)' : ''), color: m.color, checked: m.id === current, onClick: () => onPick(m.id) }))], { title: 'Assign to', keepOthers: true });
}
function pickDate(anchor, current, onPick, title) {
  const input = h('input', { type: 'date', class: 'input', value: current || '' });
  const quick = (label, v) => h('button', { class: 'btn btn-sm btn-ghost', onclick: () => { p.close(); onPick(v); } }, label);
  const p = popover(anchor, h('div', { class: 'date-pop' }, h('div', { class: 'menu-title' }, title), input,
    h('div', { class: 'date-quick' }, quick('Today', todayStr()), quick('Tomorrow', todayStr(1)), quick('Next week', todayStr(7)), current ? quick('Clear', null) : null)), { keepOthers: true });
  input.addEventListener('change', () => { if (input.value) { p.close(); onPick(input.value); } });
  if (!isMobile()) setTimeout(() => input.focus(), 20);
}

// ---------------- views ----------------
function setTop(crumbs, actions = []) {
  $crumbs.replaceChildren(...[].concat(crumbs).filter(Boolean));
  $actions.replaceChildren(...actions.filter(Boolean),
    $bell = h('button', { class: 'icon-btn bell', title: 'Notifications', onclick: (e) => openBell(e.currentTarget) }, icon('bell'), h('span', { class: 'bell-count' })),
    h('button', { class: 'icon-btn top-search', 'aria-label': 'Search', title: 'Search', onclick: openPalette }, icon('search')));
  setUnread(S.unread);
}
function renderView() {
  if (!$view) return;
  const r = parseRoute();
  const views = { home: viewHome, notes: viewList, folder: viewList, category: viewList, tag: viewList, attention: viewList, tasks: viewTasks, pinned: viewList, archive: viewList, trash: viewList, board: viewBoard, calendar: viewCalendar, note: viewNote };
  const scroll = $view.scrollTop;
  const out = (views[r.name] || viewHome)(r);
  if (out instanceof Node) { $view.replaceChildren(out); $view.scrollTop = scroll; }
}
function emptyState(emoji, title, text, action) {
  return h('div', { class: 'empty' }, h('div', { class: 'empty-emoji' }, emoji), h('h3', null, title), h('p', { class: 'muted' }, text), action || null);
}

// ----- Home -----
function viewHome() {
  setTop(h('span', { class: 'crumb' }, 'Home'), [canEdit() ? h('button', { class: 'btn btn-primary btn-sm hide-mobile', onclick: () => newNote() }, icon('plus', 15), 'New note') : null]);
  const notes = S.ws.notes.filter(live);
  const hr = new Date().getHours();
  const greet = hr < 12 ? 'Good morning' : hr < 18 ? 'Good afternoon' : 'Good evening';
  const capture = h('input', { class: 'capture-input', placeholder: S.ws.members.length > 1 ? (isMobile() ? 'Idea, or @ for a task…' : 'Capture an idea, or type @ to give someone a task…') : 'Capture a video idea… press Enter to save', maxLength: 300 });
  const captureForm = h('form', { class: 'capture', onsubmit: async (e) => {
    e.preventDefault(); const title = capture.value.trim(); if (!title) return;
    const tagged = findMention(title);
    if (tagged && !tagged.text) return; // only a name so far
    capture.value = '';
    if (tagged) { await createTask({ title: tagged.text, person: tagged.person, priority: Number(captureForm.dataset.prio || 0) }); captureForm.dataset.prio = 0; prioBtn.replaceChildren(icon('flag', 16)); return; }
    const n = await createFromTemplate(TEMPLATES.find((t) => t.id === 'idea'), { title, priority: Number(captureForm.dataset.prio || 0) }, { open: false });
    if (n) toast('Idea saved 💡', { action: { label: 'Open', run: () => navigate(`/n/${n.id}`) } });
    captureForm.dataset.prio = 0; prioBtn.replaceChildren(icon('flag', 16));
  } }, icon('bulb', 20), capture);
  mentionInput(capture, (p, m) => { capture.setRangeText(`@${p.name} `, m.start, m.end, 'end'); });
  const prioBtn = h('button', { type: 'button', class: 'icon-btn', title: 'Set priority', onclick: (e) => pickPriority(e.currentTarget, Number(captureForm.dataset.prio || 0), (v) => { captureForm.dataset.prio = v; prioBtn.replaceChildren(v ? prioChip(v) : icon('flag', 16)); }) }, icon('flag', 16));
  captureForm.append(prioBtn, h('button', { class: 'btn btn-primary btn-sm', type: 'submit' }, 'Save'));

  const inProd = notes.filter((n) => ['research', 'scripting', 'filming', 'editing'].includes(n.status));
  const month = todayStr().slice(0, 7);
  const stats = [
    { label: 'Ideas in backlog', v: notes.filter((n) => n.status === 'idea').length, href: '/board', ic: 'bulb', color: 'purple' },
    { label: 'In production', v: inProd.length, href: '/board', ic: 'video', color: 'orange' },
    { label: 'Scheduled', v: notes.filter((n) => n.status === 'scheduled').length, href: '/calendar', ic: 'calendar', color: 'indigo' },
    { label: 'Published this month', v: notes.filter((n) => n.status === 'published' && (n.publish_date || '').startsWith(month)).length, href: '/calendar', ic: 'check', color: 'green' },
  ];
  const attention = notes.filter((n) => n.priority >= 3 && n.status !== 'published').sort((a, b) => b.priority - a.priority || (a.due_date || a.publish_date || '9').localeCompare(b.due_date || b.publish_date || '9'));
  const upcoming = notes.filter((n) => { const d = n.publish_date || n.due_date; const x = daysUntil(d); return d && x >= -3 && x <= 21 && n.status !== 'published'; })
    .sort((a, b) => (a.publish_date || a.due_date).localeCompare(b.publish_date || b.due_date));
  const recent = [...notes].sort((a, b) => b.updated_at - a.updated_at).slice(0, 6);
  const pinned = notes.filter((n) => n.pinned);
  const mine = notes.filter((n) => (n.task_at ? isMyTask(n) : n.assignee_id === S.user.id && n.status !== 'published')).sort((a, b) => !!b.task_at - !!a.task_at || b.updated_at - a.updated_at);

  const listBlock = (title, ic, items, empty, href) => h('section', { class: 'panel' },
    h('div', { class: 'panel-head' }, icon(ic, 17), h('h3', null, title), items.length ? h('span', { class: 'count' }, items.length) : null, href ? h('a', { class: 'panel-link', href }, 'View all') : null),
    items.length ? h('div', { class: 'mini-list' }, items.slice(0, 6).map((n) => h('a', { class: 'mini', href: `/n/${n.id}` },
      h('span', { class: 'mini-icon' }, n.icon || '📄'), h('span', { class: 'mini-title' }, n.title || 'Untitled'),
      h('span', { class: 'mini-meta' }, taskChip(n), prioChip(n.priority, true), statusChip(n.status), dateChip(n))))) : h('p', { class: 'muted panel-empty' }, empty));

  const forYou = listBlock('For you to do', 'todo', mine, 'Nothing for you to do right now.', '/tasks');
  return h('div', { class: 'page home' },
    h('div', { class: 'home-hero' },
      h('div', null, h('h1', null, `${greet}, ${S.user.name.split(' ')[0]}`), h('p', { class: 'muted' }, new Date().toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' }))),
    ),
    pushBanner(),
    canEdit() ? captureForm : null,
    h('div', { class: 'stats' }, stats.map((s) => h('a', { class: `stat c-${s.color}`, href: s.href }, h('span', { class: 'stat-ic' }, icon(s.ic, 18)), h('b', null, s.v), h('span', null, s.label)))),
    h('div', { class: 'home-grid' },
      mine.length ? forYou : null,
      listBlock('Needs attention', 'flame', attention, 'Nothing urgent. Mark ideas as Urgent or High priority and they appear here.', '/attention'),
      listBlock('Coming up', 'calendar', upcoming, 'No publish or due dates in the next 3 weeks.', '/calendar'),
      !mine.length && S.ws.members.length > 1 ? forYou : null,
      pinned.length ? listBlock('Pinned', 'star', pinned, '', '/pinned') : null),
    h('div', { class: 'section-head' }, h('h2', null, 'Recently edited'), h('a', { class: 'panel-link', href: '/notes' }, 'All notes')),
    recent.length ? h('div', { class: 'cards' }, recent.map((n) => noteCard(n))) : emptyState('🎬', 'No notes yet', 'Create your first note or capture an idea above.'));
}

// ----- List views -----
function listContext(r) {
  const all = S.ws.notes;
  const descendants = (id) => [id, ...S.ws.folders.filter((f) => f.parent_id === id).flatMap((f) => descendants(f.id))];
  switch (r.name) {
    case 'folder': { const f = folder(r.id); if (!f) return null; const ids = descendants(f.id); return { title: f.name, emoji: f.icon, color: f.color, notes: all.filter((n) => live(n) && ids.includes(n.folder_id)), kind: 'folder', obj: f }; }
    case 'category': { const c = cat(r.id); if (!c) return null; return { title: c.name, emoji: c.icon, color: c.color, notes: all.filter((n) => live(n) && n.category_id === c.id), kind: 'categories', obj: c }; }
    case 'tag': { const t = tag(r.id); if (!t) return null; return { title: '#' + t.name, color: t.color, notes: all.filter((n) => live(n) && n.tags.includes(t.id)), kind: 'tags', obj: t }; }
    case 'attention': return { title: 'Needs attention', ic: 'flame', color: 'red', sub: 'Urgent and high-priority notes that are not published yet', notes: all.filter((n) => live(n) && n.priority >= 3 && n.status !== 'published') };
    case 'pinned': return { title: 'Pinned', ic: 'star', notes: all.filter((n) => live(n) && n.pinned) };
    case 'archive': return { title: 'Archive', ic: 'archive', sub: 'Archived notes are hidden everywhere else', notes: all.filter((n) => !n.trashed_at && n.archived) };
    case 'trash': return { title: 'Trash', ic: 'trash', sub: 'Notes are deleted forever after 30 days', notes: all.filter((n) => n.trashed_at), trash: true };
    default: return { title: 'All notes', ic: 'notes', notes: all.filter(live) };
  }
}
const SORTS = { updated: ['Last edited', (a, b) => b.updated_at - a.updated_at], created: ['Created', (a, b) => b.created_at - a.created_at],
  priority: ['Priority', (a, b) => b.priority - a.priority || b.updated_at - a.updated_at],
  publish: ['Publish date', (a, b) => (a.publish_date || '9999').localeCompare(b.publish_date || '9999')], title: ['Title', (a, b) => (a.title || '').localeCompare(b.title || '')] };

function viewList(r) {
  const ctx = listContext(r);
  if (!ctx) { navigate('/notes', { replace: true }); return null; }
  const F = S.filters;
  let notes = ctx.notes.filter((n) => (F.priority == null || n.priority === F.priority) && (!F.status || n.status === F.status) && (!F.category || n.category_id === F.category) && (!F.tag || n.tags.includes(F.tag)) && (!F.assignee || n.assignee_id === F.assignee));
  notes.sort(SORTS[S.prefs.sort]?.[1] || SORTS.updated[1]);
  if (!ctx.trash) notes.sort((a, b) => b.pinned - a.pinned);

  const filterBtn = (label, key, active, pick, display) => h('button', { class: `filter ${active != null ? 'on' : ''}`, onclick: (e) => pick(e.currentTarget, F[key], (v) => { F[key] = v; renderView(); }) },
    active != null ? display : label, active != null ? h('span', { class: 'filter-x', onclick: (e) => { e.stopPropagation(); F[key] = null; renderView(); } }, icon('x', 12)) : icon('down', 12));
  const filters = h('div', { class: 'toolbar' },
    h('div', { class: 'filters' },
      filterBtn('Priority', 'priority', F.priority, pickPriority, F.priority != null ? prio(F.priority).label : ''),
      filterBtn('Stage', 'status', F.status, pickStatus, status(F.status)?.label),
      r.name !== 'category' ? filterBtn('Category', 'category', F.category, pickCategory, cat(F.category)?.name) : null,
      r.name !== 'tag' ? filterBtn('Tag', 'tag', F.tag, (a, c, cb) => menu(a, S.ws.tags.map((t) => ({ label: '#' + t.name, color: t.color, checked: t.id === c, onClick: () => cb(t.id) })), { search: true }), tag(F.tag) ? '#' + tag(F.tag).name : '') : null,
      S.ws.members.length > 1 ? filterBtn('Assignee', 'assignee', F.assignee, pickMember, member(F.assignee)?.name) : null),
    h('div', { class: 'view-opts' },
      h('button', { class: 'btn btn-ghost btn-sm', onclick: (e) => menu(e.currentTarget, Object.entries(SORTS).map(([k, [l]]) => ({ label: l, checked: S.prefs.sort === k, onClick: () => { S.prefs.sort = k; savePrefs(); renderView(); } })), { title: 'Sort by' }) }, icon('filter', 14), SORTS[S.prefs.sort]?.[0]),
      h('div', { class: 'seg' },
        h('button', { class: S.prefs.view === 'grid' ? 'on' : '', 'aria-label': 'Grid view', onclick: () => { S.prefs.view = 'grid'; savePrefs(); renderView(); } }, icon('grid', 15)),
        h('button', { class: S.prefs.view === 'list' ? 'on' : '', 'aria-label': 'List view', onclick: () => { S.prefs.view = 'list'; savePrefs(); renderView(); } }, icon('list', 15)))));

  const titleIcon = ctx.emoji ? h('span', { class: 'page-emoji' }, ctx.emoji) : ctx.ic ? h('span', { class: `page-ic ${ctx.color ? 'c-' + ctx.color : ''}` }, icon(ctx.ic, 22)) : h('span', { class: `page-dot c-${ctx.color}` });
  setTop(h('span', { class: 'crumb' }, ctx.title), [
    ctx.trash && notes.length && canEdit() ? h('button', { class: 'btn btn-danger btn-sm', onclick: async () => { if (await confirmDialog('Permanently delete everything in the trash?', { confirm: 'Empty trash' })) { await del(`/workspaces/${S.wsId}/trash`); S.ws.notes = S.ws.notes.filter((n) => !n.trashed_at); render(); } } }, 'Empty trash') : null,
    !ctx.trash && canEdit() ? h('button', { class: 'btn btn-primary btn-sm hide-mobile', onclick: () => newNote() }, icon('plus', 15), 'New note') : null]);

  const head = h('div', { class: `page-head ${ctx.color ? 'c-' + ctx.color : ''}` }, titleIcon,
    h('div', null, h('h1', null, ctx.title), h('p', { class: 'muted' }, ctx.sub || `${notes.length} note${notes.length === 1 ? '' : 's'}`)),
    ctx.obj && canEdit() ? h('button', { class: 'icon-btn', 'aria-label': 'Options', onclick: (e) => ctx.kind === 'folder' ? folderMenu(ctx.obj, e.currentTarget) : thingMenu(ctx.kind, ctx.obj, e.currentTarget) }, icon('more')) : null);

  const content = !notes.length
    ? (ctx.trash ? emptyState('🗑️', 'Trash is empty', 'Deleted notes stay here for 30 days.') : emptyState('📝', 'Nothing here yet', Object.values(F).some((v) => v != null) ? 'No notes match these filters.' : 'Create a note to get started.', canEdit() && !ctx.trash ? h('button', { class: 'btn btn-primary', onclick: () => newNote() }, icon('plus', 15), 'New note') : null))
    : ctx.trash ? h('div', { class: 'rows' }, notes.map((n) => h('div', { class: 'row trash-row' }, h('span', { class: 'row-icon' }, n.icon || '📄'), h('span', { class: 'row-title' }, n.title || 'Untitled'), h('span', { class: 'row-time' }, 'Deleted ' + relTime(n.trashed_at)),
      canEdit() ? h('button', { class: 'btn btn-sm btn-ghost', onclick: async () => { await restoreNote(n.id); toast('Restored'); } }, 'Restore') : null,
      canEdit() ? h('button', { class: 'btn btn-sm btn-ghost danger', onclick: async () => { if (await confirmDialog('Delete this note forever?')) { await api(`/notes/${n.id}?permanent=1`, { method: 'DELETE', body: {} }); removeNote(n.id); } } }, 'Delete forever') : null)))
      : S.prefs.view === 'list' ? h('div', { class: 'rows' }, notes.map(noteRow)) : h('div', { class: 'cards' }, notes.map((n) => noteCard(n)));
  return h('div', { class: 'page' }, head, ctx.trash ? null : filters, content);
}

// ----- Tasks -----
function viewTasks() {
  const all = S.ws.notes.filter((n) => live(n) && n.task_at); const F = S.taskTab || 'me'; const me = S.user.id;
  const tabs = [['me', 'For me', (n) => n.assignee_id === me], ['given', 'Given by me', (n) => n.task_by === me && n.assignee_id !== me], ['all', 'Everyone', () => true]];
  const list = all.filter(tabs.find((t) => t[0] === F)[2]);
  const open = list.filter((n) => !n.task_done_at).sort((a, b) => (a.due_date || '9').localeCompare(b.due_date || '9') || b.priority - a.priority || b.task_at - a.task_at);
  const done = list.filter((n) => n.task_done_at).sort((a, b) => b.task_done_at - a.task_done_at);
  setTop(h('span', { class: 'crumb' }, 'Tasks'), [canEdit() ? h('button', { class: 'btn btn-primary btn-sm', onclick: () => newTask() }, icon('plus', 15), 'New task') : null]);
  const line = (n) => {
    const who = member(n.assignee_id); const by = member(n.task_by); const isDone = !!n.task_done_at;
    return h('a', { class: `row task-row ${isDone ? 'is-done' : ''}`, href: `/n/${n.id}` },
      h('button', { class: 'tick-box sm', role: 'checkbox', 'aria-checked': String(isDone), 'aria-label': `Completed: ${n.title || 'Untitled'}`, disabled: !canEdit() && n.assignee_id !== me, onclick: (e) => { e.preventDefault(); e.stopPropagation(); tickTask(n, !isDone); } }, isDone ? icon('check', 15) : null),
      h('span', { class: 'task-main' }, h('span', { class: 'row-title' }, n.title || 'Untitled'),
        h('small', { class: 'muted' }, isDone ? `Completed${member(n.task_done_by) ? ' by ' + member(n.task_done_by).name : ''} ${relTime(n.task_done_at)}` : [F !== 'me' && who ? `For ${who.name}` : '', by && by.id !== n.assignee_id ? `from ${by.id === me ? 'you' : by.name}` : '', relTime(n.task_at)].filter(Boolean).join(' · '))),
      h('span', { class: 'row-meta' }, isDone ? null : prioChip(n.priority, true), isDone ? null : dateChip(n)), who ? avatar(who, 24) : null);
  };
  const empty = { me: ['🎉', 'Nothing to do', 'Tasks people give you appear here.'], given: ['📋', 'No open tasks', 'Tap New task, or type @ and a name on the Home screen.'], all: ['📋', 'No open tasks', 'Tap New task to give someone a job.'] }[F];
  return h('div', { class: 'page' }, h('div', { class: 'page-head' }, h('span', { class: 'page-ic c-blue' }, icon('todo', 22)), h('div', null, h('h1', null, 'Tasks'), h('p', { class: 'muted' }, `${open.length} open`))),
    h('div', { class: 'toolbar' }, h('div', { class: 'seg seg-text' }, tabs.map(([k, l]) => h('button', { class: k === F ? 'on' : '', onclick: () => { S.taskTab = k; renderView(); } }, l)))),
    open.length ? h('div', { class: 'rows' }, open.map(line)) : emptyState(...empty),
    done.length ? h('div', null, h('div', { class: 'section-head' }, h('h2', null, 'Completed')), h('div', { class: 'rows' }, done.slice(0, 50).map(line))) : null);
}

// ----- Board -----
function viewBoard() {
  setTop(h('span', { class: 'crumb' }, 'Video pipeline'), [canEdit() ? h('button', { class: 'btn btn-primary btn-sm hide-mobile', onclick: () => newNote({ status: 'idea' }) }, icon('plus', 15), 'New video') : null]);
  const F = S.filters;
  const notes = S.ws.notes.filter((n) => live(n) && n.status && (!F.category || n.category_id === F.category) && (!F.assignee || n.assignee_id === F.assignee) && (F.priority == null || n.priority === F.priority));
  const filters = h('div', { class: 'filters board-filters' },
    h('button', { class: `filter ${F.category ? 'on' : ''}`, onclick: (e) => pickCategory(e.currentTarget, F.category, (v) => { F.category = v; renderView(); }) }, cat(F.category)?.name || 'Category', icon('down', 12)),
    h('button', { class: `filter ${F.priority != null ? 'on' : ''}`, onclick: (e) => pickPriority(e.currentTarget, F.priority, (v) => { F.priority = v; renderView(); }) }, F.priority != null ? prio(F.priority).label : 'Priority', icon('down', 12)),
    S.ws.members.length > 1 ? h('button', { class: `filter ${F.assignee ? 'on' : ''}`, onclick: (e) => pickMember(e.currentTarget, F.assignee, (v) => { F.assignee = v; renderView(); }) }, member(F.assignee)?.name || 'Assignee', icon('down', 12)) : null,
    Object.values(F).some((v) => v != null) ? h('button', { class: 'btn btn-ghost btn-sm', onclick: () => { S.filters = { priority: null, status: null, category: null, tag: null, assignee: null }; renderView(); } }, 'Clear') : null);
  const cols = STATUSES.map((s) => {
    const items = notes.filter((n) => n.status === s.v).sort((a, b) => b.priority - a.priority || (a.publish_date || '9').localeCompare(b.publish_date || '9'));
    const add = canEdit() ? h('form', { class: 'col-add', onsubmit: async (e) => {
      e.preventDefault(); const inp = e.currentTarget.querySelector('input'); const title = inp.value.trim(); if (!title) return; inp.value = '';
      const tpl = s.v === 'idea' ? TEMPLATES.find((t) => t.id === 'idea') : TEMPLATES[0];
      await createFromTemplate(tpl, { title, status: s.v }, { open: false });
    } }, h('input', { class: 'input input-sm', placeholder: '+ Add a video' })) : null;
    const col = h('section', { class: `col c-${s.color}` },
      h('div', { class: 'col-head' }, h('span', { class: 'col-emoji' }, s.emoji), h('b', null, s.label), h('span', { class: 'count' }, items.length)),
      h('div', { class: 'col-body' }, items.map((n) => noteCard(n, { compact: true }))), add);
    col.addEventListener('dragover', (e) => { if (e.dataTransfer.types.includes('text/x-note')) { e.preventDefault(); col.classList.add('drop-hover'); } });
    col.addEventListener('dragleave', (e) => { if (!col.contains(e.relatedTarget)) col.classList.remove('drop-hover'); });
    col.addEventListener('drop', (e) => { col.classList.remove('drop-hover'); const id = e.dataTransfer.getData('text/x-note'); if (id) { e.preventDefault(); const n = byId(S.ws.notes, id); if (n && n.status !== s.v) updateNote(id, { status: s.v }); } });
    return col;
  });
  const unstaged = S.ws.notes.filter((n) => live(n) && !n.status).length;
  return h('div', { class: 'page page-wide' },
    h('div', { class: 'page-head' }, h('span', { class: 'page-ic c-red' }, icon('board', 22)), h('div', null, h('h1', null, 'Video pipeline'), h('p', { class: 'muted' }, 'Drag videos between stages. On mobile use ⋯ → Pipeline stage.'))),
    filters, h('div', { class: 'board' }, cols),
    unstaged ? h('p', { class: 'muted board-hint' }, `${unstaged} note${unstaged === 1 ? ' is' : 's are'} not in the pipeline. Set a pipeline stage on a note to add it here.`) : null);
}

// ----- Calendar -----
function viewCalendar() {
  setTop(h('span', { class: 'crumb' }, 'Content calendar'), []);
  const first = S.cal; const y = first.getFullYear(); const m = first.getMonth();
  const start = new Date(y, m, 1 - ((first.getDay() + 6) % 7)); // weeks start Monday
  const notes = S.ws.notes.filter((n) => live(n) && (n.publish_date || n.due_date));
  const byDay = {};
  for (const n of notes) {
    if (n.publish_date) (byDay[n.publish_date] ||= []).push({ n, kind: 'publish' });
    if (n.due_date && n.due_date !== n.publish_date) (byDay[n.due_date] ||= []).push({ n, kind: 'due' });
  }
  const today = todayStr();
  const cells = [];
  for (let i = 0; i < 42; i++) {
    const d = new Date(start); d.setDate(start.getDate() + i);
    const ds = isoDate(d);
    const items = byDay[ds] || [];
    const cell = h('div', { class: `cal-cell ${d.getMonth() !== m ? 'other' : ''} ${ds === today ? 'today' : ''} ${ds === S.calSelected ? 'selected' : ''}`, dataset: { date: ds },
      onclick: (e) => { if (e.target.closest('.cal-chip')) return; if (isMobile()) { S.calSelected = ds; renderView(); } else if (canEdit()) quickDated(ds); } },
    h('span', { class: 'cal-num' }, d.getDate()),
    h('div', { class: 'cal-items' }, items.map(({ n, kind }) => {
      const s = status(n.status);
      return h('a', { class: `cal-chip ${kind} c-${s?.color || noteColor(n) || 'gray'}`, href: `/n/${n.id}`, draggable: canEdit() ? 'true' : 'false', title: `${kind === 'due' ? 'Due: ' : ''}${n.title || 'Untitled'}`,
        ondragstart: (e) => { e.dataTransfer.setData('text/x-note', n.id); e.dataTransfer.setData('text/x-kind', kind); } },
      kind === 'due' ? icon('clock', 11) : null, n.priority >= 3 ? icon('flame', 11) : null, h('span', null, n.title || 'Untitled'));
    })));
    cell.addEventListener('dragover', (e) => { if (e.dataTransfer.types.includes('text/x-note')) { e.preventDefault(); cell.classList.add('drop-hover'); } });
    cell.addEventListener('dragleave', () => cell.classList.remove('drop-hover'));
    cell.addEventListener('drop', (e) => { cell.classList.remove('drop-hover'); const id = e.dataTransfer.getData('text/x-note'); const kind = e.dataTransfer.getData('text/x-kind') || 'publish'; if (id) { e.preventDefault(); updateNote(id, kind === 'due' ? { due_date: ds } : { publish_date: ds }); } });
    cells.push(cell);
  }
  const unscheduled = S.ws.notes.filter((n) => live(n) && n.status && n.status !== 'published' && !n.publish_date).sort((a, b) => b.priority - a.priority);
  const sel = byDay[S.calSelected] || [];
  return h('div', { class: 'page page-wide' },
    h('div', { class: 'page-head cal-head' }, h('span', { class: 'page-ic c-indigo' }, icon('calendar', 22)),
      h('div', null, h('h1', null, first.toLocaleDateString(undefined, { month: 'long', year: 'numeric' })), h('p', { class: 'muted hide-mobile' }, 'Click a day to plan a video · drag videos to reschedule')),
      h('div', { class: 'cal-nav' },
        h('button', { class: 'icon-btn', 'aria-label': 'Previous month', onclick: () => { S.cal = new Date(y, m - 1, 1); renderView(); } }, icon('left')),
        h('button', { class: 'btn btn-ghost btn-sm', onclick: () => { S.cal = new Date(new Date().getFullYear(), new Date().getMonth(), 1); S.calSelected = today; renderView(); } }, 'Today'),
        h('button', { class: 'icon-btn', 'aria-label': 'Next month', onclick: () => { S.cal = new Date(y, m + 1, 1); renderView(); } }, icon('right')))),
    h('div', { class: 'cal-layout' },
      h('div', { class: 'cal' }, h('div', { class: 'cal-dow' }, ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((d) => h('span', null, d))), h('div', { class: 'cal-grid' }, cells)),
      h('aside', { class: 'cal-side' },
        h('div', { class: 'cal-day-list show-mobile' },
          h('div', { class: 'panel-head' }, h('h3', null, fmtDay(S.calSelected, { weekday: true })), canEdit() ? h('button', { class: 'btn btn-sm btn-ghost', onclick: () => quickDated(S.calSelected) }, icon('plus', 14), 'Plan video') : null),
          sel.length ? sel.map(({ n, kind }) => h('a', { class: 'mini', href: `/n/${n.id}` }, h('span', { class: 'mini-icon' }, n.icon || '📄'), h('span', { class: 'mini-title' }, n.title || 'Untitled'), h('span', { class: 'mini-meta' }, kind === 'due' ? chip('Due', 'orange', 'clock') : statusChip(n.status)))) : h('p', { class: 'muted' }, 'Nothing planned.')),
        h('div', { class: 'panel-head' }, icon('clock', 16), h('h3', null, 'Unscheduled'), h('span', { class: 'count' }, unscheduled.length)),
        h('p', { class: 'muted small' }, 'Videos in the pipeline without a publish date. Drag one onto a day.'),
        h('div', { class: 'unsched' }, unscheduled.map((n) => noteCard(n, { compact: true }))))));
}
async function quickDated(ds) {
  const title = await promptDialog(`Plan a video for ${fmtDay(ds, { weekday: true })}`, { placeholder: 'Video title', confirm: 'Add to calendar' });
  if (title == null) return;
  await createFromTemplate(TEMPLATES.find((t) => t.id === 'idea'), { title, publish_date: ds, status: 'scheduled' }, { open: false });
}

// ----- Note editor view -----
function viewNote(r) {
  const page = h('div', { class: 'page note-page' }, h('div', { class: 'note-loading' }, h('div', { class: 'skel w40 big' }), h('div', { class: 'skel w90' }), h('div', { class: 'skel w60' })));
  setTop(h('span', { class: 'crumb' }, ''), []);
  openNote(r.id, page);
  return page;
}

async function openNote(id, page) {
  let note;
  try { note = await OFF.loadNote(id); } catch (e) {
    page.replaceChildren(emptyState(OFF.isOffline(e) ? '📴' : '🔍', OFF.isOffline(e) ? 'Not available offline' : 'Note not found', e.status === 404 ? 'It may have been deleted, or you do not have access.' : e.message, h('a', { class: 'btn', href: '/' }, 'Go home'))); return;
  }
  if (parseRoute().id !== id) return;
  if (note.workspace_id !== S.wsId) {
    if (!S.workspaces.some((w) => w.id === note.workspace_id)) { page.replaceChildren(emptyState('🔒', 'No access', 'This note belongs to a workspace you are not in.')); return; }
    S.wsId = note.workspace_id; S.prefs.lastWs = S.wsId; savePrefs(); await loadWorkspace(); connectEvents(); renderSidebar(); renderBottomNav();
  }
  const isNew = new URLSearchParams(location.search).has('new');
  if (isNew) history.replaceState(null, '', `/n/${id}`);
  const readOnly = !canEdit() || !!note.trashed_at;
  let baseVersion = note.version; let dirty = false; let current = note;
  markSeen(id);
  const closeNote = readOnly ? () => {} : OFF.noteOpen(id);

  // --- header & title ---
  const iconBtn = h('button', { class: `note-icon ${note.icon ? '' : 'no-icon'}`, disabled: readOnly, title: 'Change icon', onclick: (e) => emojiPicker(e.currentTarget, (em) => { setProp({ icon: em }); iconBtn.textContent = em || '＋'; iconBtn.classList.toggle('no-icon', !em); }) }, note.icon || '＋');
  const title = h('textarea', { class: 'note-title', rows: 1, placeholder: 'Untitled', readOnly, value: note.title, maxLength: 300, spellcheck: true });
  const fit = () => { title.style.height = 'auto'; title.style.height = title.scrollHeight + 'px'; };
  const saveTitle = debounce(() => { if (title.value !== current.title) setProp({ title: title.value }); }, 500);
  title.addEventListener('input', () => { fit(); saveTitle(); $crumbs.querySelector('.crumb-title').textContent = title.value || 'Untitled'; });
  if (!readOnly) {
    const tagTitle = (p, text) => { title.value = text; fit(); saveTitle.flush(); giveTask(current, p, setProp); };
    mentionInput(title, (p, m) => tagTitle(p, (title.value.slice(0, m.start) + title.value.slice(m.end)).replace(/\s+/g, ' ').trim()));
    title.addEventListener('change', () => { const t = findMention(title.value); if (t) tagTitle(t.person, t.text); });
  }
  title.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.defaultPrevented) { e.preventDefault(); saveTitle.flush(); editor.focusBlock(editor.blocks[0].id, 'start'); } });

  const saveState = h('span', { class: 'save-state' });
  const setStatus = (t, cls = '') => { saveState.textContent = t; saveState.className = `save-state ${cls}`; };
  const banner = h('div', { class: 'banner-slot' });

  async function setProp(changes) {
    const { task, task_done: done, ...plain } = changes; Object.assign(current, plain);
    const s = await OFF.changeProps(current, changes);
    current = { ...current, ...s, content: current.content }; upsertNote(s); renderProps();
  }

  // --- properties ---
  const props = h('div', { class: 'props' });
  function renderProps() {
    const n = current; const c = cat(n.category_id); const f = folder(n.folder_id); const a = member(n.assignee_id);
    const prop = (label, ic, value, onClick, empty = 'Empty') => h('button', { class: `prop ${value ? '' : 'is-empty'}`, disabled: readOnly, onclick: (e) => onClick(e.currentTarget) },
      h('span', { class: 'prop-label' }, icon(ic, 14), label), h('span', { class: 'prop-value' }, value || empty));
    const tags = n.tags.map(tag).filter(Boolean);
    props.replaceChildren(
      prop('Priority', 'flag', n.priority ? prioChip(n.priority) : null, (el) => pickPriority(el, n.priority, (v) => setProp({ priority: v })), 'Set priority'),
      prop('Stage', 'board', n.status ? statusChip(n.status) : null, (el) => pickStatus(el, n.status, (v) => setProp({ status: v })), 'Not in pipeline'),
      prop('Category', 'category', c ? chip(c.name, c.color, c.icon || null) : null, (el) => pickCategory(el, n.category_id, (v) => setProp({ category_id: v }))),
      prop('Folder', 'folder', f ? chip(f.name, f.color, f.icon) : null, (el) => pickFolder(el, n.folder_id, (v) => setProp({ folder_id: v }))),
      prop('Tags', 'tag', tags.length ? h('span', { class: 'tag-list' }, tags.map((t) => h('span', { class: `tag-mini c-${t.color}` }, '#' + t.name))) : null, (el) => pickTags(el, n.tags, debounce((v) => setProp({ tags: v }), 400))),
      prop('Format', 'video', n.video_type ? (VIDEO_TYPES.find((t) => t.v === n.video_type)?.emoji + ' ' + VIDEO_TYPES.find((t) => t.v === n.video_type)?.label) : null, (el) => pickType(el, n.video_type, (v) => setProp({ video_type: v }))),
      prop('Publish date', 'calendar', n.publish_date ? fmtDay(n.publish_date, { weekday: true }) : null, (el) => pickDate(el, n.publish_date, (v) => setProp({ publish_date: v }), 'Publish date')),
      prop('Due date', 'clock', n.due_date ? dateChip({ due_date: n.due_date, status: n.status }) : null, (el) => pickDate(el, n.due_date, (v) => setProp({ due_date: v }), 'Due date')),
      S.ws.members.length > 1 || n.assignee_id ? prop('Assignee', 'user', a ? h('span', { class: 'assignee' }, avatar(a, 18), a.name) : null, (el) => pickMember(el, n.assignee_id, (v) => assign(v)), 'Unassigned') : null,
    );
    renderTask();
    const col = noteColor(n);
    if (parseRoute().id !== id) return; // already on another screen
    page.className = `page note-page ${col ? 'c-' + col + ' has-color' : ''} ${n.priority === 4 ? 'is-urgent' : ''}`;
    renderCrumbs();
  }

  // --- task ---
  const taskBox = h('div', { class: 'task-slot' });
  async function assign(v) {
    await setProp({ assignee_id: v });
    if (v && !current.task_at) toast(`Assigned to ${member(v)?.name}`, { timeout: 6000, action: { label: 'Make it a task', run: () => giveTask(current, member(v), setProp) } });
    else if (v && !current.task_done_at) toast(toldText(member(v)));
  }
  async function tick(done) {
    if (!readOnly) await saveNow(); // the links and notes go first
    await tickTask(current, done, setProp);
  }
  function renderTask() {
    const n = current; const who = member(n.assignee_id); const by = member(n.task_by);
    if (!n.task_at) {
      taskBox.replaceChildren(...(readOnly ? [] : [h('button', { class: 'task-make', onclick: (e) => pickPerson(e.currentTarget, (p) => giveTask(current, p, setProp)) }, icon('todo', 16), 'Give this note to someone as a task')]));
      return;
    }
    const done = !!n.task_done_at; const mayTick = !n.trashed_at && (canEdit() || n.assignee_id === S.user.id);
    const people = by && who && by.id !== who.id ? [avatar(by, 20), h('b', null, by.name), icon('right', 12), avatar(who, 20), h('b', null, who.name)] : who ? [avatar(who, 20), h('b', null, who.name)] : [h('span', null, 'Not given to anyone')];
    taskBox.replaceChildren(h('section', { class: `task-panel ${done ? 'done' : ''}`, 'aria-label': 'Task' },
      h('div', { class: 'task-who' }, ...people, !readOnly && !done ? h('button', { class: 'btn btn-ghost btn-sm task-change', onclick: (e) => menu(e.currentTarget, [
        { label: 'Give to someone else', icon: 'users', keepOpen: true, onClick: (ev) => pickPerson(ev.currentTarget, (p) => giveTask(current, p, setProp)) },
        { label: 'Not a task any more', icon: 'x', onClick: () => setProp({ task: false }) }]) }, 'Change') : null),
      h('button', { class: 'task-tick', role: 'checkbox', 'aria-checked': String(done), disabled: !mayTick, onclick: () => tick(!done) }, h('span', { class: 'tick-box' }, done ? icon('check', 22) : null), h('span', null, 'TASK COMPLETED')),
      h('p', { class: 'muted small' }, done ? `Completed${member(n.task_done_by) ? ' by ' + member(n.task_done_by).name : ''} ${relTime(n.task_done_at)}. Tap the tick again to reopen it.`
        : !who ? 'Choose who should do it so they get reminders.'
          : `${who.id === S.user.id ? 'You get' : who.name + ' gets'} a reminder every 24 hours until this is ticked.${by && by.id !== who.id ? ` Then ${by.id === S.user.id ? 'you are' : by.name + ' is'} told it is done.` : ''}`)));
  }

  // --- stats ---
  const stats = h('div', { class: 'note-stats' });
  function renderStats(blocks) {
    const words = blocks ? blocks.filter((b) => b.text && b.type !== 'code').reduce((s, b) => s + b.text.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').split(/\s+/).filter(Boolean).length, 0) : current.word_count;
    const todos = blocks ? blocks.filter((b) => b.type === 'todo') : null;
    const done = todos ? todos.filter((b) => b.checked).length : current.todo_done; const total = todos ? todos.length : current.todo_total;
    const mins = words / 150;
    const editor = member(current.updated_by);
    stats.replaceChildren(
      h('span', null, `${words.toLocaleString()} words`),
      words > 30 ? h('span', { title: 'Estimated speaking time at 150 words per minute' }, icon('clock', 13), mins < 1 ? `~${Math.round(mins * 60)}s spoken` : `~${Math.floor(mins)}m ${Math.round((mins % 1) * 60)}s spoken`) : null,
      total ? h('span', { class: done === total ? 'ok' : '' }, icon('todo', 13), `${done}/${total} done`) : null,
      h('span', { class: 'hide-mobile' }, `Edited ${relTime(current.updated_at)}${editor && S.ws.members.length > 1 ? ' by ' + editor.name : ''}`),
      saveState);
  }

  // --- editor ---
  const edRoot = h('div', { class: 'editor-root' });
  const showSaved = () => { const r = OFF.pendingFor(id); if (r?.clash) return; if (!r) setStatus('Saved', 'saved'); else if (OFF.isOnline()) setStatus('Saving…', 'saving'); else setStatus('Saved on this device', 'saved'); };
  const saveContent = debounce(async () => {
    if (!dirty) return;
    dirty = false;
    try { const s = await OFF.changeContent(current, editor.getBlocks(), baseVersion); current = { ...current, ...s, content: undefined }; showSaved(); }
    catch (e) { dirty = true; setStatus('Not saved', 'error'); toast(`Could not save on this device: ${e.message}`, { type: 'error' }); }
  }, 700);
  const offs = [
    OFF.on('saved', (m) => {
      if (m.id !== id) return;
      if (m.copy) { loadLatest(); return; }
      if (m.sentContent) { baseVersion = m.version; banner.replaceChildren(); }
      current = { ...current, ...m.note }; if (!dirty) showSaved();
    }),
    OFF.on('clash', (m) => { if (m.id === id) showConflict(m.message); }),
    OFF.on('status', () => { if (!dirty && OFF.pendingFor(id)) showSaved(); }),
  ];
  const editor = new Editor(edRoot, { blocks: note.content, readOnly, wsId: S.wsId, people: matchPeople, onMention: (p) => giveTask(current, p, setProp), onChange: (blocks) => { dirty = true; setStatus('Editing…'); renderStats(blocks); saveContent(); } });

  function showConflict(msg) {
    setStatus('Waiting for your choice', 'error');
    const pick = (choice, done) => async (e) => {
      const btns = banner.querySelectorAll('button'); btns.forEach((b) => { b.disabled = true; });
      try { if (dirty) { saveContent.cancel(); dirty = false; await OFF.changeContent(current, editor.getBlocks(), baseVersion); } await OFF.resolveClash(id, choice, title.value); banner.replaceChildren(); if (choice === 'theirs') await loadLatest(); if (done) toast(done); }
      catch (ex) { btns.forEach((b) => { b.disabled = false; }); toast(ex.message, { type: 'error' }); }
    };
    banner.replaceChildren(h('div', { class: 'banner warn clash' }, icon('alert', 16), h('span', null, `${msg}. Nothing is lost: whichever you choose, the other version can still be found.`),
      h('button', { class: 'btn btn-sm btn-primary', onclick: pick('both') }, 'Keep both'),
      h('button', { class: 'btn btn-sm', onclick: pick('theirs', 'Using their version. Yours is in Version history.') }, 'Use theirs'),
      h('button', { class: 'btn btn-sm', onclick: pick('mine', 'Using your version. Theirs is in Version history.') }, 'Use mine')));
  }
  async function loadLatest() {
    const fresh = await OFF.loadNote(id);
    baseVersion = fresh.version; dirty = false; current = fresh; editor.setBlocks(fresh.content); title.value = fresh.title; fit(); renderProps(); renderStats(fresh.content);
    banner.replaceChildren(); setStatus('Up to date', 'saved');
  }
  const hasMine = () => dirty || !!OFF.pendingFor(id)?.content;
  // Back online: show newer text if someone else changed it and we have nothing of our own waiting.
  S.onReconnect = async () => { if (hasMine()) return; try { const n = await OFF.loadNote(id); if (n.version > baseVersion && !hasMine() && parseRoute().id === id) { await loadLatest(); toast('This note was updated'); } } catch { /* offline again */ } };
  S.onRemoteNote = (m) => {
    if (m.note.id !== id) return;
    if (m.by === S.user.id && OFF.status().syncing) return; // our own save coming back
    const n = OFF.withPending(m.note);
    current = { ...current, ...n, tags: n.tags };
    if (document.activeElement !== title) { title.value = n.title; fit(); }
    renderProps();
    if (m.contentChanged && m.note.version > baseVersion && !OFF.pendingFor(id)?.clash) {
      const who = member(m.by)?.name || 'Someone';
      if (!hasMine() && !edRoot.contains(document.activeElement)) { loadLatest(); toast(`${who} updated this note`); }
      else banner.replaceChildren(h('div', { class: 'banner' }, icon('users', 16), h('span', null, `${who} just edited this note.`), h('button', { class: 'btn btn-sm', onclick: async () => { if (hasMine()) { saveContent.flush(); await OFF.sync(); } else loadLatest(); } }, 'Load latest')));
    }
  };
  S.onMeta = () => renderProps();

  // --- comments ---
  const commentsBox = h('section', { class: 'comments' });
  async function loadComments() {
    const list = await OFF.loadComments(id);
    const input = h('textarea', { class: 'input', rows: 2, placeholder: S.ws.members.length > 1 ? 'Leave a comment for the team…' : 'Add a comment or reminder…' });
    const send = async () => { const body = input.value.trim(); if (!body) return; input.value = ''; await OFF.addComment(id, body, S.user); loadComments(); };
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) send(); });
    commentsBox.replaceChildren(h('h3', null, icon('comment', 16), 'Comments', list.length ? h('span', { class: 'count' }, list.length) : null),
      ...list.map((c) => h('div', { class: 'comment' }, avatar({ name: c.name || 'Deleted user', color: c.color, icon: c.icon }, 28),
        h('div', { class: 'comment-body' }, h('div', { class: 'comment-meta' }, h('b', null, c.name || 'Deleted user'), h('span', { class: 'muted' }, c.waiting ? 'waiting to be sent' : relTime(c.created_at)),
          c.waiting ? null : c.user_id === S.user.id || S.ws.workspace.role === 'owner' ? h('button', { class: 'icon-btn sm', 'aria-label': 'Delete comment', onclick: async () => { await del(`/comments/${c.id}`); loadComments(); } }, icon('x', 13)) : null),
        h('p', null, c.body)))),
      h('div', { class: 'comment-new' }, avatar(S.user, 28), input, h('button', { class: 'btn btn-primary btn-sm', onclick: send }, 'Send')));
  }
  S.onComment = (m) => { if (m.noteId === id) loadComments(); };
  offs.push(OFF.on('comment-sent', (c) => { if (c.noteId === id) loadComments(); }));
  loadComments();

  // --- top bar ---
  function renderCrumbs() {
    const f = folder(current.folder_id);
    const trail = []; let p = f; while (p) { trail.unshift(p); p = folder(p.parent_id); }
    $crumbs.replaceChildren(
      h('a', { class: 'crumb muted hide-mobile', href: '/notes' }, S.ws.workspace.name),
      ...trail.flatMap((x) => [h('span', { class: 'crumb-sep hide-mobile' }, '/'), h('a', { class: 'crumb muted hide-mobile', href: `/f/${x.id}` }, x.icon + ' ' + x.name)]),
      h('span', { class: 'crumb-sep hide-mobile' }, '/'),
      h('span', { class: 'crumb crumb-title' }, current.title || 'Untitled'));
  }
  const pinBtn = () => h('button', { class: `icon-btn ${current.pinned ? 'on' : ''}`, title: current.pinned ? 'Unpin' : 'Pin', 'aria-label': 'Pin', onclick: async (e) => { const b = e.currentTarget; await setProp({ pinned: !current.pinned }); b.classList.toggle('on', !!current.pinned); } }, icon('star'));
  setTop([], [
    h('button', { class: 'btn btn-ghost btn-sm', title: 'Teleprompter', onclick: () => openPrompter(current.title, editor.getBlocks()) }, icon('prompter', 16), h('span', { class: 'hide-mobile' }, 'Teleprompter')),
    !readOnly ? pinBtn() : null,
    h('button', { class: 'icon-btn', 'aria-label': 'More', onclick: (e) => noteActions(e.currentTarget) }, icon('more'))]);
  renderCrumbs();

  const saveNow = async () => { saveTitle.cancel(); saveContent.cancel(); if (title.value !== current.title) await setProp({ title: title.value }); if (dirty) { dirty = false; await OFF.changeContent(current, editor.getBlocks(), baseVersion); } };
  const settle = async () => { await saveNow(); await OFF.sync(); };
  function noteActions(anchor) {
    const others = S.workspaces.filter((w) => w.id !== S.wsId && w.role !== 'viewer');
    menu(anchor, [
      !readOnly ? { label: 'Note colour', icon: 'edit', keepOpen: true, onClick: (e) => colorPicker(e.currentTarget, current.color, (c) => { closePopovers(); setProp({ color: c === 'gray' && current.color === 'gray' ? '' : c }); }) } : null,
      !readOnly && current.color ? { label: 'Remove colour', icon: 'x', onClick: () => setProp({ color: '' }) } : null,
      { label: 'Copy link', icon: 'link', onClick: () => navigator.clipboard?.writeText(location.href).then(() => toast('Link copied — teammates can open it after signing in')) },
      { label: 'Export as Markdown', icon: 'download', onClick: () => download(`${(current.title || 'note').replace(/[^\w\- ]+/g, '').trim() || 'note'}.md`, toMarkdown(current.title, editor.getBlocks())) },
      { label: 'Copy as plain text', icon: 'copy', onClick: () => navigator.clipboard?.writeText(toScript(editor.getBlocks()).map((b) => b.text).join('\n\n')).then(() => toast('Copied')) },
      !readOnly ? { label: 'Version history', icon: 'clock', onClick: async () => { await settle(); historyDialog(current, loadLatest); } } : null,
      !readOnly ? { label: 'Duplicate', icon: 'copy', onClick: async () => { await settle(); const s = await post(`/notes/${id}/duplicate`); addNote(s); navigate(`/n/${s.id}`); } } : null,
      !readOnly && others.length ? { label: 'Move to workspace…', icon: 'users', keepOpen: true, onClick: (e) => menu(e.currentTarget, others.map((w) => ({ label: w.name, emoji: w.icon, onClick: async () => {
        await settle(); if (OFF.pendingFor(id)) { toast('Some changes to this note are still waiting to be sent. Try again when they are.', { type: 'error' }); return; } await patch(`/notes/${id}`, { workspace_id: w.id }); toast(`Moved to ${w.name}`); await switchWorkspace(w.id, { navigateHome: false }); navigate(`/n/${id}`);
      } })), { keepOthers: true }) } : null,
      !readOnly ? { label: current.archived ? 'Unarchive' : 'Archive', icon: 'archive', onClick: () => setProp({ archived: !current.archived }).then(() => toast(current.archived ? 'Archived' : 'Unarchived')) } : null,
      { divider: true },
      !readOnly ? { label: 'Move to trash', icon: 'trash', danger: true, onClick: async () => { await saveNow(); await trashNote(id); navigate('/notes'); } } : null,
    ].filter(Boolean));
  }

  // --- mobile formatting bar ---
  const mbar = readOnly ? null : h('div', { class: 'mobile-bar' },
    h('button', { onmousedown: (e) => e.preventDefault(), onclick: (e) => editor.insertMenu(e.currentTarget) }, icon('plus', 20)),
    ...[['todo', 'todo'], ['ul', 'list'], ['h2', 'heading'], ['bookmark', 'link'], ['image', 'image']].map(([t, ic]) => h('button', { onmousedown: (e) => e.preventDefault(), onclick: () => editor.applyType(editor.get(editor.currentId), t) }, icon(ic, 20))),
    h('button', { onmousedown: (e) => e.preventDefault(), onclick: () => { const b = editor.get(editor.currentId); if (b) { b.indent = Math.min(4, (b.indent || 0) + 1); editor.render(); editor.focusBlock(b.id); editor.changed(); } } }, '⇥'),
    h('button', { onmousedown: (e) => e.preventDefault(), onclick: () => { const b = editor.get(editor.currentId); if (b) { b.indent = Math.max(0, (b.indent || 0) - 1); editor.render(); editor.focusBlock(b.id); editor.changed(); } } }, '⇤'),
    h('button', { class: 'done', onclick: () => document.activeElement?.blur() }, 'Done'));
  const vv = window.visualViewport;
  const placeBar = () => { if (!mbar || !vv) return; const off = innerHeight - vv.height - vv.offsetTop; mbar.style.transform = `translateY(${-Math.max(0, off)}px)`; };
  const onFocus = () => { if (mbar && isMobile()) { mbar.classList.add('in'); placeBar(); } };
  const onBlur = () => setTimeout(() => { if (mbar && !edRoot.contains(document.activeElement)) mbar.classList.remove('in'); }, 120);
  edRoot.addEventListener('focusin', onFocus); edRoot.addEventListener('focusout', onBlur);
  vv?.addEventListener('resize', placeBar); vv?.addEventListener('scroll', placeBar);
  if (mbar) document.body.append(mbar);

  const onHide = () => { if (document.visibilityState === 'hidden' && !readOnly) saveNow(); };
  document.addEventListener('visibilitychange', onHide);
  S.cleanup = () => {
    if (!readOnly) saveNow().finally(closeNote);
    offs.forEach((f) => f()); S.onReconnect = null;
    editor.destroy(); mbar?.remove();
    document.removeEventListener('visibilitychange', onHide);
    vv?.removeEventListener('resize', placeBar); vv?.removeEventListener('scroll', placeBar);
  };

  page.replaceChildren(
    note.trashed_at ? h('div', { class: 'banner warn' }, icon('trash', 16), h('span', null, 'This note is in the trash.'),
      canEdit() ? h('button', { class: 'btn btn-sm', onclick: async () => { await restoreNote(id); await OFF.sync(); render(); } }, 'Restore') : null) : null,
    !canEdit() ? h('div', { class: 'banner' }, icon('user', 16), h('span', null, 'You have view-only access to this workspace. You can still comment.')) : null,
    banner,
    h('div', { class: 'note-head' }, iconBtn, title),
    props, stats, edRoot,
    !readOnly ? h('div', { class: 'editor-tail', onclick: () => editor.focusEnd() }) : null,
    taskBox,
    commentsBox);
  renderProps(); renderStats(); fit();
  if (note.waiting) showSaved();
  if (OFF.pendingFor(id)?.clash) showConflict(OFF.pendingFor(id).clash);
  requestAnimationFrame(fit);
  if (isNew) title.focus();
}

// ---------------- import ----------------
function importDialog(fresh = false) {
  const input = h('input', { type: 'file', class: 'icon-file', accept: '.gz,.tgz,.db,application/gzip,application/x-gzip,application/octet-stream' });
  const state = h('p', { class: 'muted' }, 'Choose a studio-notes-export file. A daily backup (.db) works too, but it has no pictures in it.');
  const pick = h('button', { class: 'btn btn-primary', onclick: () => input.click() }, icon('install', 15), 'Choose file');
  input.addEventListener('change', async () => {
    const file = input.files[0]; if (!file) return;
    if (!fresh && !await confirmDialog(`This replaces every note, account and workspace on this server with the ones in “${file.name}”. A copy of what is here now is saved in Backups first.`, { title: 'Replace everything?', confirm: 'Replace everything' })) { input.value = ''; return; }
    pick.disabled = true;
    try {
      const r = await sendImport(file, (p) => { state.textContent = p < 100 ? `Uploading ${p}%…` : 'Checking and importing… please keep this page open.'; });
      if (S.user) await OFF.forget(); // the copy on this device belongs to the old notes
      state.textContent = `Done: ${r.notes} notes, ${r.pictures} pictures, ${r.users} ${r.users === 1 ? 'person' : 'people'}. Sign in with the email and password you used on the old server.`;
      pick.replaceWith(h('button', { class: 'btn btn-primary', onclick: () => { location.href = '/'; } }, 'Go to sign in'));
    } catch (e) { state.textContent = e.message; state.className = 'danger-text'; pick.disabled = false; input.value = ''; }
  });
  modal({ title: 'Import', body: h('div', { class: 'stack' }, state, input, h('div', null, pick)) });
}

// ---------------- version history ----------------
async function historyDialog(note, onRestored) {
  let list; try { list = await get(`/notes/${note.id}/history`); } catch (e) { toast(OFF.isOffline(e) ? 'Version history needs a connection' : e.message, { type: 'error' }); return; }
  if (!list.length) { toast('No older versions yet. They are saved as you write.'); return; }
  const when = (t) => new Date(t).toLocaleString(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  const side = h('div', { class: 'hist-list' }); const view = h('div', { class: 'hist-view' });
  let shown = null;
  const show = async (v) => {
    side.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.id === v.id));
    let full; try { full = await get(`/notes/${note.id}/history/${v.id}`); } catch (e) { toast(e.message, { type: 'error' }); return; }
    shown?.destroy(); const root = h('div', { class: 'editor-root' });
    shown = new Editor(root, { blocks: full.content, readOnly: true, wsId: S.wsId, onChange: () => {} });
    view.replaceChildren(h('div', { class: 'hist-head' }, h('h2', null, full.title || 'Untitled'),
      h('button', { class: 'btn btn-primary btn-sm', onclick: async (e) => { e.currentTarget.disabled = true; try { await post(`/notes/${note.id}/history/${v.id}/restore`); m.close(); await onRestored(); toast('Version restored. The text you had before is in the history too.'); } catch (ex) { toast(ex.message, { type: 'error' }); e.target.disabled = false; } } }, icon('refresh', 14), 'Restore this version')), root);
  };
  side.replaceChildren(...list.map((v) => h('button', { dataset: { id: v.id }, onclick: () => show(v) }, h('b', null, when(v.written_at)),
    h('small', { class: 'muted' }, `${v.name || 'Someone'} · ${v.word_count.toLocaleString()} words${v.reason === 'set-aside' ? ' · set aside' : ''}`))));
  const m = modal({ title: 'Version history', body: h('div', { class: 'history' }, side, view), wide: true, cls: 'history-modal' });
  show(list[0]);
}

function download(name, text) {
  const a = h('a', { href: URL.createObjectURL(new Blob([text], { type: 'text/markdown' })), download: name });
  document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// ---------------- teleprompter ----------------
function openPrompter(titleText, blocks) {
  const script = toScript(blocks);
  if (!script.length) { toast('Write some script text first'); return; }
  const P = Object.assign({ speed: 3, size: 44, mirror: false }, S.prefs.prompter);
  const text = h('div', { class: 'prompter-text' }, h('h1', null, titleText || 'Untitled'),
    script.map((b) => h(['h1', 'h2', 'h3'].includes(b.type) ? 'h2' : 'p', { class: b.type }, b.type === 'ul' || b.type === 'ol' ? '• ' + b.text : b.type === 'todo' ? '☐ ' + b.text : b.text)), h('div', { class: 'prompter-end' }, '— END —'));
  const scroller = h('div', { class: 'prompter-scroll' }, h('div', { class: 'prompter-pad' }), text, h('div', { class: 'prompter-pad' }));
  let playing = false; let raf; let last; let acc = 0;
  const playBtn = h('button', { class: 'pr-play', 'aria-label': 'Play / pause' }, icon('play', 26));
  const speed = h('input', { type: 'range', min: 1, max: 10, step: 0.5, value: P.speed });
  const size = h('input', { type: 'range', min: 24, max: 96, step: 2, value: P.size });
  const mirror = h('button', { class: `btn btn-sm ${P.mirror ? 'on' : ''}` }, 'Mirror');
  const apply = () => { text.style.fontSize = size.value + 'px'; scroller.classList.toggle('mirror', P.mirror); mirror.classList.toggle('on', P.mirror); S.prefs.prompter = { speed: Number(speed.value), size: Number(size.value), mirror: P.mirror }; savePrefs(); };
  const tick = (t) => { if (!playing) return; if (last) { acc += ((t - last) / 1000) * Number(speed.value) * 18; const px = Math.floor(acc); if (px) { scroller.scrollTop += px; acc -= px; } } last = t; raf = requestAnimationFrame(tick); };
  const toggle = () => { playing = !playing; last = null; playBtn.replaceChildren(icon(playing ? 'pause' : 'play', 26)); wrap.classList.toggle('playing', playing); if (playing) raf = requestAnimationFrame(tick); else cancelAnimationFrame(raf); };
  playBtn.onclick = toggle;
  speed.oninput = apply; size.oninput = apply; mirror.onclick = () => { P.mirror = !P.mirror; apply(); };
  const close = () => { playing = false; cancelAnimationFrame(raf); wrap.remove(); document.removeEventListener('keydown', onKey); document.exitFullscreen?.().catch(() => {}); };
  const onKey = (e) => {
    if (e.key === ' ') { e.preventDefault(); toggle(); }
    else if (e.key === 'Escape') close();
    else if (e.key === 'ArrowUp') { e.preventDefault(); speed.value = Math.min(10, Number(speed.value) + 0.5); apply(); }
    else if (e.key === 'ArrowDown') { e.preventDefault(); speed.value = Math.max(1, Number(speed.value) - 0.5); apply(); }
  };
  const wrap = h('div', { class: 'prompter' }, scroller, h('div', { class: 'prompter-guide' }),
    h('div', { class: 'prompter-bar' },
      h('button', { class: 'icon-btn', 'aria-label': 'Close', onclick: close }, icon('x')),
      h('button', { class: 'icon-btn', 'aria-label': 'Back to top', onclick: () => { scroller.scrollTop = 0; } }, icon('up')),
      playBtn,
      h('label', null, h('span', null, 'Speed'), speed), h('label', { class: 'hide-mobile' }, h('span', null, 'Size'), size), mirror,
      h('button', { class: 'icon-btn hide-mobile', 'aria-label': 'Fullscreen', title: 'Fullscreen', onclick: () => wrap.requestFullscreen?.() }, icon('external'))));
  scroller.addEventListener('click', toggle);
  document.body.append(wrap); document.addEventListener('keydown', onKey);
  apply();
}

// ---------------- command palette ----------------
function openPalette() {
  closeDrawer();
  const input = h('input', { class: 'palette-input', placeholder: 'Search notes or jump to…', autocomplete: 'off' });
  const list = h('div', { class: 'palette-list' });
  let items = []; let idx = 0; let serverHits = [];
  const actions = [
    { label: 'New note', ic: 'plus', run: () => newNote() }, { label: 'Go to Home', ic: 'home', run: () => navigate('/') },
    { label: 'Video pipeline', ic: 'board', run: () => navigate('/board') }, { label: 'Content calendar', ic: 'calendar', run: () => navigate('/calendar') },
    { label: 'Needs attention', ic: 'flame', run: () => navigate('/attention') }, { label: 'Settings', ic: 'settings', run: () => openSettings() },
    { label: 'Invite teammates', ic: 'invite', run: () => openSettings('members') }, { label: 'Toggle dark mode', ic: 'moon', run: () => { S.prefs.theme = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'; savePrefs(); applyTheme(); renderSidebar(); } },
  ];
  const draw = () => {
    const t = input.value.trim().toLowerCase();
    const notes = S.ws.notes.filter((n) => !n.trashed_at);
    const titleHits = t ? notes.filter((n) => (n.title || 'untitled').toLowerCase().includes(t)).slice(0, 8) : [...notes].sort((a, b) => b.updated_at - a.updated_at).slice(0, 6);
    const contentHits = serverHits.filter((s) => !titleHits.some((n) => n.id === s.id)).map((s) => ({ n: byId(S.ws.notes, s.id), snippet: s.snippet })).filter((x) => x.n).slice(0, 8);
    const acts = actions.filter((a) => !t || a.label.toLowerCase().includes(t));
    items = [];
    const groups = [];
    if (titleHits.length) groups.push([t ? 'Notes' : 'Recent', titleHits.map((n) => ({ el: [h('span', { class: 'mini-icon' }, n.icon || '📄'), h('span', { class: 'mini-title' }, n.title || 'Untitled'), prioChip(n.priority, true), statusChip(n.status)], run: () => navigate(`/n/${n.id}`) }))]);
    if (contentHits.length) groups.push(['Found in content', contentHits.map(({ n, snippet }) => ({ el: [h('span', { class: 'mini-icon' }, n.icon || '📄'), h('span', { class: 'pal-two' }, h('span', { class: 'mini-title' }, n.title || 'Untitled'), h('small', { class: 'muted' }, snippet))], run: () => navigate(`/n/${n.id}`) }))]);
    if (acts.length) groups.push(['Actions', acts.map((a) => ({ el: [icon(a.ic, 16), h('span', { class: 'mini-title' }, a.label)], run: a.run }))]);
    list.replaceChildren(...groups.flatMap(([g, its]) => [h('div', { class: 'menu-header' }, g), ...its.map((it) => { const i = items.push(it) - 1; return h('button', { class: `pal-item ${i === idx ? 'active' : ''}`, onclick: () => { m.close(); it.run(); } }, it.el); })]));
    if (!items.length) list.replaceChildren(h('p', { class: 'muted pal-empty' }, 'No results'));
    list.querySelector('.active')?.scrollIntoView({ block: 'nearest' });
  };
  const search = debounce(async () => { const t = input.value.trim(); if (t.length < 2) { serverHits = []; draw(); return; } try { serverHits = OFF.isOnline() ? await get(`/workspaces/${S.wsId}/search?q=${encodeURIComponent(t)}`) : await OFF.searchDevice(S.wsId, t); } catch { serverHits = await OFF.searchDevice(S.wsId, t).catch(() => []); } draw(); }, 200);
  input.addEventListener('input', () => { idx = 0; draw(); search(); });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); idx = Math.min(items.length - 1, idx + 1); draw(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); idx = Math.max(0, idx - 1); draw(); }
    else if (e.key === 'Enter') { e.preventDefault(); const it = items[idx]; if (it) { m.close(); it.run(); } }
  });
  const m = modal({ body: h('div', { class: 'palette' }, h('div', { class: 'palette-top' }, icon('search', 18), input), list), cls: 'palette-modal' });
  input.focus();
  draw();
}
document.addEventListener('keydown', (e) => {
  if (!S.ws) return;
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k' && !e.target.closest?.('.blk-text')) { e.preventDefault(); if (!document.querySelector('.palette')) openPalette(); }
  if (e.altKey && e.key.toLowerCase() === 'n') { e.preventDefault(); newNote(); }
});

// ---------------- settings ----------------
function openSettings(tab = 'profile') {
  closeDrawer();
  const isOwner = S.ws.workspace.role === 'owner';
  const tabs = [['profile', 'Profile', 'user'], ['appearance', 'Appearance', 'sun'], ['workspace', 'Workspace', 'settings'], ['notifications', 'Notifications', 'bell'], ['members', 'Members', 'users'], ['organize', 'Categories & tags', 'tag'], ['connections', 'Connected apps', 'link'], ['app', 'Install app', 'install'], S.user.isAdmin ? ['admin', 'Server admin', 'alert'] : null].filter(Boolean);
  const body = h('div', { class: 'settings-body' });
  const nav = h('nav', { class: 'settings-nav' });
  const show = (t) => { tab = t; nav.replaceChildren(...tabs.map(([k, l, ic]) => h('button', { class: k === t ? 'on' : '', onclick: () => show(k) }, icon(ic, 16), l))); body.replaceChildren(); panes[t](body); requestAnimationFrame(() => nav.querySelector('.on')?.scrollIntoView({ block: 'nearest', inline: 'center' })); };
  const row = (label, control, hint) => h('div', { class: 'set-row' }, h('div', null, h('b', null, label), hint ? h('p', { class: 'muted small' }, hint) : null), control);

  const panes = {
    profile(el) {
      const name = h('input', { class: 'input', value: S.user.name });
      const cur = h('input', { class: 'input', type: 'password', placeholder: 'Current password', autocomplete: 'current-password' });
      const nw = h('input', { class: 'input', type: 'password', placeholder: 'New password (8+ characters)', autocomplete: 'new-password' });
      el.append(h('h3', null, 'Profile'),
        row('Name', h('div', { class: 'inline' }, name, h('button', { class: 'btn btn-sm', onclick: async () => { const r = await patch('/auth/me', { name: name.value }); S.user = r.user; toast('Saved'); renderSidebar(); } }, 'Save'))),
        row('Your icon', h('div', { class: 'inline' }, avatar(S.user, 40), h('button', { class: 'btn btn-sm', onclick: (e) => emojiPicker(e.currentTarget, async (v) => {
          try { const r = await patch('/auth/me', { icon: v }); S.user = r.user; await loadWorkspace(); renderSidebar(); show('profile'); toast(v ? 'Icon saved' : 'Icon removed'); } catch (ex) { toast(ex.message, { type: 'error' }); }
        }, { allowNone: !!S.user.icon, picture: 'cover' }) }, S.user.icon ? 'Change icon' : 'Choose icon')), 'An emoji or your own picture. People in your workspaces see it.'),
        row('Avatar colour', h('div', { class: 'color-grid inline-grid' }, COLORS.map((c) => h('button', { class: `swatch c-${c} ${S.user.color === c ? 'on' : ''}`, 'aria-label': c, onclick: async () => { const r = await patch('/auth/me', { color: c }); S.user = r.user; show('profile'); renderSidebar(); } })))),
        row('Email', h('span', { class: 'muted' }, S.user.email)),
        h('h3', null, 'Change password'), h('div', { class: 'stack' }, cur, nw, h('button', { class: 'btn btn-sm', onclick: async () => { try { await patch('/auth/me', { currentPassword: cur.value, newPassword: nw.value }); cur.value = nw.value = ''; toast('Password changed'); } catch (e) { toast(e.message, { type: 'error' }); } } }, 'Update password')),
        h('div', { class: 'set-foot' }, h('button', { class: 'btn btn-ghost', onclick: async () => {
          await OFF.sync(); const n = OFF.status().waiting;
          if (n && !await confirmDialog(`${n} change${n === 1 ? ' has' : 's have'} not been sent to the server yet and will be lost if you sign out now.`, { confirm: 'Sign out anyway' })) return;
          await PUSH.disable().catch(() => {}); navigator.clearAppBadge?.().catch(() => {});
          await post('/auth/logout'); await OFF.forget(); location.href = '/';
        } }, icon('logout', 16), 'Sign out')));
    },
    appearance(el) {
      const seg = (key, opts) => h('div', { class: 'seg seg-text' }, opts.map(([v, l]) => h('button', { class: S.prefs[key] === v ? 'on' : '', onclick: () => { S.prefs[key] = v; savePrefs(); applyTheme(); render(); show('appearance'); } }, l)));
      el.append(h('h3', null, 'Appearance'),
        row('Theme', seg('theme', [['system', 'System'], ['light', 'Light'], ['dark', 'Dark']])),
        row('Show covers on cards', seg('covers', [[true, 'On'], [false, 'Off']]), 'Uses the first image or link preview in a note'),
        row('Default view', seg('view', [['grid', 'Cards'], ['list', 'List']])));
    },
    workspace(el) {
      const ws = S.ws.workspace;
      const name = h('input', { class: 'input', value: ws.name, disabled: !isOwner });
      el.append(h('h3', null, 'Workspace'),
        row('Name', h('div', { class: 'inline' }, name, isOwner ? h('button', { class: 'btn btn-sm', onclick: async () => { await patch(`/workspaces/${S.wsId}`, { name: name.value }); await loadWorkspace(); renderSidebar(); toast('Saved'); } }, 'Save') : null)),
        row('Icon & colour', h('div', { class: 'inline' },
          h('button', { class: 'btn', disabled: !isOwner, onclick: (e) => emojiPicker(e.currentTarget, async (em) => { await patch(`/workspaces/${S.wsId}`, { icon: em || '🎬' }); await loadWorkspace(); renderSidebar(); show('workspace'); }, { allowNone: false, picture: 'contain' }) }, iconView(ws.icon), 'Change icon'),
          h('button', { class: `btn swatch-btn c-${ws.color}`, disabled: !isOwner, onclick: (e) => colorPicker(e.currentTarget, ws.color, async (c) => { await patch(`/workspaces/${S.wsId}`, { color: c }); await loadWorkspace(); renderSidebar(); show('workspace'); }) }, h('span', { class: 'dot' }), 'Colour'))),
        row('Your role', h('span', { class: 'chip c-blue' }, ws.role)),
        !isOwner ? h('p', { class: 'muted small' }, 'Only owners can change workspace settings.') : null,
        h('div', { class: 'set-foot' },
          !ws.personal && !isOwner ? h('button', { class: 'btn btn-danger', onclick: async () => { if (await confirmDialog(`Leave “${ws.name}”?`, { confirm: 'Leave' })) { await del(`/workspaces/${S.wsId}/members/${S.user.id}`); S.workspaces = await get('/workspaces'); m.close(); switchWorkspace(S.workspaces[0].id); } } }, 'Leave workspace') : null,
          !ws.personal && isOwner ? h('button', { class: 'btn btn-danger', onclick: async () => { if (await confirmDialog(`Delete “${ws.name}” and ALL of its notes for everyone? This cannot be undone.`, { confirm: 'Delete workspace' })) { await del(`/workspaces/${S.wsId}`); S.workspaces = await get('/workspaces'); m.close(); switchWorkspace(S.workspaces[0].id); } } }, 'Delete workspace') : null));
    },
    async notifications(el) {
      const st = await PUSH.state(); S.push = st;
      const again = () => { if (tab === 'notifications') show('notifications'); };
      const act = (fn, done) => async (e) => { const b = e.currentTarget; b.disabled = true; try { await fn(); if (done) toast(done); } catch (ex) { toast(ex.message, { type: 'error', timeout: 7000 }); } b.disabled = false; again(); };
      const btn = (label, cls, fn, done) => h('button', { class: `btn btn-sm ${cls}`, onclick: act(fn, done) }, label);
      el.append(h('h3', null, 'Notifications'),
        h('p', { class: 'muted' }, 'You are told when someone gives you a task, every 24 hours until you tick it, and when a task you gave is completed. Switch this on once on each phone and computer you use.'),
        st === 'on' ? row('This device', h('div', { class: 'inline' }, h('span', { class: 'chip c-green' }, 'On'), btn('Send a test', '', () => PUSH.test(), 'Test sent. It should appear in a few seconds.'), btn('Turn off', 'btn-ghost', () => PUSH.disable(), 'Notifications are off on this device')), 'Even when the app is closed')
          : st === 'off' ? row('This device', btn('Turn on notifications', 'btn-primary', () => PUSH.enable(), 'Notifications are on 🔔'), 'Your device asks for permission. Choose Allow.')
            : h('div', { class: 'callout-box' }, pushHelp(st)));
    },
    async members(el) {
      const ws = S.ws.workspace;
      el.append(h('h3', null, 'Members'));
      if (ws.personal) {
        el.append(h('div', { class: 'callout-box' }, h('p', null, h('b', null, 'This is your personal workspace.'), ' To work with editors, managers or co-hosts, create a team workspace and invite them. You can move notes between workspaces from a note’s ⋯ menu.'),
          h('button', { class: 'btn btn-primary btn-sm', onclick: () => { m.close(); createWorkspaceDialog(); } }, icon('users', 15), 'Create team workspace')));
        if (S.ws.members.length < 2) return;
      }
      if (isOwner) {
        const { code } = await get(`/workspaces/${S.wsId}/invite`);
        const link = `${location.origin}/join/${code}`;
        const inp = h('input', { class: 'input', value: link, readOnly: true, onclick: (e) => e.target.select() });
        el.append(h('div', { class: 'invite-box' }, h('b', null, 'Invite link'), h('p', { class: 'muted small' }, 'Anyone with this link can create an account (even if sign-ups are closed) and join as an Editor.'),
          h('div', { class: 'inline' }, inp, h('button', { class: 'btn btn-sm btn-primary', onclick: () => { navigator.clipboard?.writeText(link); inp.select(); toast('Invite link copied'); } }, icon('copy', 14), 'Copy'),
            h('button', { class: 'btn btn-sm btn-ghost', title: 'Create a new link and disable the old one', onclick: async () => { await post(`/workspaces/${S.wsId}/invite/reset`); show('members'); toast('New invite link created'); } }, icon('refresh', 14), 'Reset'))));
      }
      el.append(h('div', { class: 'member-list' }, S.ws.members.map((mb) => h('div', { class: 'member' }, avatar(mb, 32), h('div', { class: 'member-info' }, h('b', null, mb.name + (mb.id === S.user.id ? ' (you)' : '')), h('small', { class: 'muted' }, mb.email)),
        isOwner && !ws.personal ? h('select', { class: 'input input-sm', onchange: async (e) => { try { await patch(`/workspaces/${S.wsId}/members/${mb.id}`, { role: e.target.value }); await loadWorkspace(); toast('Role updated'); } catch (ex) { toast(ex.message, { type: 'error' }); show('members'); } } },
          ['owner', 'editor', 'viewer'].map((r) => h('option', { value: r, selected: mb.role === r }, r[0].toUpperCase() + r.slice(1)))) : h('span', { class: 'chip' }, mb.role),
        isOwner && mb.id !== S.user.id && !ws.personal ? h('button', { class: 'icon-btn', title: 'Remove', 'aria-label': 'Remove member', onclick: async () => { if (await confirmDialog(`Remove ${mb.name} from this workspace?`, { confirm: 'Remove' })) { await del(`/workspaces/${S.wsId}/members/${mb.id}`); await loadWorkspace(); show('members'); } } }, icon('x', 16)) : null))),
      h('p', { class: 'muted small' }, 'Owners manage settings and members · Editors create and edit notes · Viewers can read and comment.'));
    },
    organize(el) {
      const list = (kind, label) => h('div', { class: 'org-list' }, h('div', { class: 'org-head' }, h('h3', null, label), canEdit() ? h('button', { class: 'btn btn-sm btn-ghost', onclick: async () => { await createThing(kind); show('organize'); } }, icon('plus', 14), 'Add') : null),
        S.ws[kind].map((t) => h('div', { class: 'org-row' },
          h('button', { class: `swatch c-${t.color}`, disabled: !canEdit(), 'aria-label': 'Colour', onclick: (e) => colorPicker(e.currentTarget, t.color, async (c) => { await patch(`/${kind}/${t.id}`, { color: c }); t.color = c; renderSidebar(); show('organize'); }) }),
          kind === 'categories' ? h('button', { class: 'emoji-mini', disabled: !canEdit(), onclick: (e) => emojiPicker(e.currentTarget, async (em) => { await patch(`/${kind}/${t.id}`, { icon: em }); t.icon = em; renderSidebar(); show('organize'); }) }, t.icon || '＋') : null,
          h('input', { class: 'input input-sm', value: t.name, disabled: !canEdit(), onchange: async (e) => { await patch(`/${kind}/${t.id}`, { name: e.target.value }); t.name = e.target.value; renderSidebar(); } }),
          canEdit() ? h('button', { class: 'icon-btn', 'aria-label': 'Delete', onclick: async () => { if (await confirmDialog(`Delete “${t.name}”? Notes are kept.`)) { await del(`/${kind}/${t.id}`); await loadWorkspace(); renderSidebar(); show('organize'); } } }, icon('trash', 15)) : null)));
      el.append(list('categories', 'Categories'), list('tags', 'Tags'), h('p', { class: 'muted small' }, 'Folders are managed from the sidebar — hover a folder and click ⋯ to rename, recolour, add subfolders or delete.'));
    },
    async connections(el) {
      const mcpUrl = `${location.origin}/mcp`;
      const field = h('input', { class: 'input', value: mcpUrl, readOnly: true, onclick: (e) => e.target.select() });
      el.append(h('h3', null, 'Connect Claude'),
        h('p', { class: 'muted small' }, 'Let Claude read and write your notes from any chat, including on your phone. In Claude, open Settings → Connectors → Add custom connector, and paste this address:'),
        h('div', { class: 'inline' }, field, h('button', { class: 'btn btn-sm', onclick: async () => { try { await navigator.clipboard.writeText(mcpUrl); toast('Copied'); } catch { field.select(); toast('Press Ctrl/Cmd+C to copy'); } } }, 'Copy')),
        h('p', { class: 'muted small' }, 'Claude then asks you to sign in here and press Allow. It can read, create and edit notes, comment and move notes to the bin. It cannot permanently delete anything.'),
        !window.isSecureContext ? h('div', { class: 'banner warn' }, icon('alert', 16), h('span', null, 'Claude can only connect over HTTPS. Open Studio Notes through your public HTTPS address (for example a Cloudflare Tunnel) and copy the address from there.')) : null,
        h('h3', null, 'Connected apps'));
      const list = await get('/connections');
      el.append(list.length
        ? h('div', { class: 'member-list' }, list.map((c) => h('div', { class: 'member' },
          h('div', { class: 'member-info' }, h('b', null, c.client_name || 'Claude'), h('small', { class: 'muted' }, `Connected ${relTime(c.created_at)} · last used ${c.last_used_at ? relTime(c.last_used_at) : 'never'}`)),
          h('button', { class: 'btn btn-sm btn-danger', onclick: async () => { if (await confirmDialog(`Disconnect ${c.client_name || 'Claude'}? It loses access until you connect it again.`, { confirm: 'Disconnect' })) { await del(`/connections/${c.id}`); toast('Disconnected'); show('connections'); } } }, 'Disconnect'))))
        : h('p', { class: 'muted small' }, 'Nothing is connected yet.'));
    },
    app(el) {
      const ios = /iPhone|iPad|iPod/.test(navigator.userAgent);
      const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone;
      el.append(h('h3', null, 'Install as an app'),
        standalone ? h('p', null, '✅ You are using the installed app.') : null,
        S.installEvt ? h('button', { class: 'btn btn-primary', onclick: installApp }, icon('install', 16), 'Install Studio Notes') : null,
        h('div', { class: 'install-steps' },
          h('div', null, h('b', null, '💻 Desktop (Chrome, Edge, Brave)'), h('p', { class: 'muted small' }, 'Click the install icon at the right of the address bar, or the browser menu → “Install Studio Notes…”.')),
          h('div', null, h('b', null, '🍎 iPhone / iPad (Safari)'), h('p', { class: 'muted small' }, 'Tap the Share button → “Add to Home Screen”.')),
          h('div', null, h('b', null, '🤖 Android (Chrome)'), h('p', { class: 'muted small' }, 'Tap ⋮ → “Install app” or “Add to Home screen”.'))),
        !window.isSecureContext ? h('div', { class: 'banner warn' }, icon('alert', 16), h('span', null, 'Installing needs HTTPS. Put the server behind a reverse proxy with a certificate (e.g. Nginx Proxy Manager, SWAG, Cloudflare Tunnel or Tailscale) — see the README.')) : null,
        ios && !standalone ? h('p', { class: 'muted small' }, 'Tip: on iPhone the app opens full-screen without browser bars once added to the Home Screen.') : null);
    },
    async admin(el) {
      const box = h('div', { class: 'backup-box' });
      const drawBackups = (b) => {
        const last = b.backups[0]; const size = (n) => (n > 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.ceil(n / 1024)} KB`);
        box.replaceChildren(h('h3', null, 'Backups'),
          h('p', { class: 'muted small' }, b.enabled ? `A copy of all notes and pictures is saved every day in ${b.dir}. The last ${b.keep} are kept.` : 'Daily backups are switched off (BACKUPS=false).'),
          b.lastError ? h('div', { class: 'banner warn' }, icon('alert', 16), h('span', null, `The last backup failed: ${b.lastError.message}`)) : null,
          h('div', { class: 'inline' }, h('span', null, last ? `Last backup: ${relTime(last.created_at)}` : 'No backup yet. The first one is made shortly after the server starts.'),
            h('button', { class: 'btn btn-sm', onclick: async (e) => { e.currentTarget.disabled = true; try { drawBackups(await post('/admin/backups')); toast('Backup saved'); } catch (ex) { toast(ex.message, { type: 'error' }); drawBackups(await get('/admin/backups')); } } }, 'Back up now')),
          b.backups.length ? h('div', { class: 'backup-list' }, b.backups.map((x) => h('a', { href: `/api/admin/backups/${x.name}`, download: x.name }, icon('download', 14), h('span', null, x.name), h('small', { class: 'muted' }, size(x.size))))) : null,
          h('h3', null, 'Move to another server'),
          h('p', { class: 'muted small' }, 'Export saves everything in one file: notes, pictures, accounts and workspaces. Import it on the new server, on its first screen or here.'),
          h('div', { class: 'inline start' }, h('a', { class: 'btn btn-sm', href: '/api/admin/export', download: '' }, icon('download', 14), 'Export everything'),
            h('button', { class: 'btn btn-sm btn-ghost', onclick: () => importDialog() }, icon('install', 14), 'Import…')),
          h('p', { class: 'muted small' }, 'These files contain every note and account on this server, so store them somewhere private.'));
      };
      el.append(box); drawBackups(await get('/admin/backups'));
      el.append(h('h3', null, 'Users on this server'), h('p', { class: 'muted small' }, 'Sign-ups are ' + (S.config.allowRegistration ? 'open (set ALLOW_REGISTRATION=false to close them; invite links still work).' : 'closed. People can still join with an invite link.')));
      const users = await get('/admin/users');
      el.append(h('div', { class: 'member-list' }, users.map((u) => h('div', { class: 'member' }, avatar(u, 32),
        h('div', { class: 'member-info' }, h('b', null, u.name, u.isAdmin ? h('span', { class: 'chip c-red' }, 'admin') : null), h('small', { class: 'muted' }, `${u.email} · ${u.notes} notes · joined ${relTime(u.createdAt)}`)),
        u.id !== S.user.id ? h('button', { class: 'icon-btn', 'aria-label': 'User options', onclick: (e) => menu(e.currentTarget, [
          { label: u.isAdmin ? 'Remove admin' : 'Make admin', icon: 'alert', onClick: async () => { await patch(`/admin/users/${u.id}`, { isAdmin: !u.isAdmin }); show('admin'); } },
          { label: 'Set new password', icon: 'edit', onClick: async () => { const pw = await promptDialog(`New password for ${u.name}`, { type: 'password', placeholder: '8+ characters' }); if (pw) { try { await post(`/admin/users/${u.id}/password`, { password: pw }); toast('Password updated — they have been signed out'); } catch (ex) { toast(ex.message, { type: 'error' }); } } } },
          { label: 'Delete user', icon: 'trash', danger: true, onClick: async () => { if (await confirmDialog(`Delete ${u.name}? Their personal workspace and notes are deleted. Team workspaces they own pass to another member.`)) { await del(`/admin/users/${u.id}`); show('admin'); } } },
        ]) }, icon('more', 16)) : null))));
    },
  };
  const m = modal({ title: 'Settings', body: h('div', { class: 'settings' }, nav, body), wide: true, cls: 'settings-modal' });
  show(tab);
}

async function installApp() {
  if (!S.installEvt) { openSettings('app'); return; }
  S.installEvt.prompt();
  await S.installEvt.userChoice.catch(() => null);
  S.installEvt = null; renderSidebar();
}
function registerSW() {
  navigator.serviceWorker?.addEventListener('message', (e) => { if (e.data?.type === 'open') { closeDrawer(); navigate(new URL(e.data.url).pathname); } });
  if ('serviceWorker' in navigator && window.isSecureContext) navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' }).catch(() => {});
}

addEventListener('error', (e) => { if (e.error instanceof ApiError) toast(e.error.message, { type: 'error' }); });
addEventListener('unhandledrejection', (e) => { if (e.reason instanceof ApiError) { e.preventDefault(); toast(e.reason.message, { type: 'error' }); } });

boot();
