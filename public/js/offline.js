// Offline support. Every change to a note is written to this device first and then sent to the server,
// so nothing is lost if the connection drops or the app is closed. Reads use the server when it answers
// and the copy on this device when it doesn't.
import { api, get, post, del } from './api.js';

// The server can also be unreachable while the internet works (NAS switched off behind a tunnel or proxy).
export const isOffline = (e) => e && (e.status === 0 || e.status === 408 || (e.status >= 502 && e.status <= 504) || (e.status >= 520 && e.status <= 530));
export const newId = () => { const b = crypto.getRandomValues(new Uint8Array(9)); return btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_'); };

// ---------------- storage (IndexedDB, or memory when the browser blocks it) ----------------
const STORES = ['kv', 'notes', 'outbox', 'comments'];
function openDb(name) {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(name, 1);
    r.onupgradeneeded = () => { for (const s of STORES) r.result.createObjectStore(s); };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
    r.onblocked = () => reject(new Error('blocked'));
  });
}
function idbStore(db) {
  const run = (store, mode, fn) => new Promise((resolve, reject) => {
    const tx = db.transaction(store, mode); let out;
    tx.oncomplete = () => resolve(out); tx.onerror = () => reject(tx.error); tx.onabort = () => reject(tx.error || new Error('Storage is full'));
    fn(tx.objectStore(store), (v) => { out = v; });
  });
  return {
    persistent: true,
    get: (s, k) => run(s, 'readonly', (o, done) => { const r = o.get(k); r.onsuccess = () => done(r.result); }),
    all: (s) => run(s, 'readonly', (o, done) => { const r = o.getAll(); r.onsuccess = () => done(r.result); }),
    putAll: (s, rows) => run(s, 'readwrite', (o) => { for (const [k, v] of rows) o.put(v, k); }),
    delAll: (s, keys) => run(s, 'readwrite', (o) => { for (const k of keys) o.delete(k); }),
    // Read, change and write one record in a single step, so two tabs can't overwrite each other.
    update: (s, k, fn) => run(s, 'readwrite', (o, done) => { const r = o.get(k); r.onsuccess = () => { const v = fn(r.result); if (v === undefined) o.delete(k); else o.put(v, k); done(v); }; }),
    close: () => db.close(),
  };
}
function memStore() {
  const m = Object.fromEntries(STORES.map((s) => [s, new Map()]));
  const copy = (v) => (v === undefined ? undefined : structuredClone(v));
  return {
    persistent: false,
    get: async (s, k) => copy(m[s].get(k)), all: async (s) => [...m[s].values()].map(copy),
    putAll: async (s, rows) => { for (const [k, v] of rows) m[s].set(k, copy(v)); },
    delAll: async (s, keys) => { for (const k of keys) m[s].delete(k); },
    update: async (s, k, fn) => { const v = fn(copy(m[s].get(k))); if (v === undefined) m[s].delete(k); else m[s].set(k, copy(v)); return v; },
    close: () => {},
  };
}

let store = memStore();
let userId = null;
let pending = new Map(); // noteId -> waiting changes (mirror of the "outbox" store)
let pendingComments = [];
let online = navigator.onLine !== false;
let syncing = null;
const lastOwn = new Map(); // noteId -> { base, version } of our own latest save
const openNotes = new Set(); // notes on screen: ask the person about clashes instead of deciding
const listeners = {};
export const on = (ev, fn) => { (listeners[ev] ||= new Set()).add(fn); return () => listeners[ev].delete(fn); };
const emit = (ev, data) => { for (const fn of listeners[ev] || []) { try { fn(data); } catch (e) { console.error(e); } } };

const DB_NAME = (id) => `studio-notes-${id}`;
const channel = 'BroadcastChannel' in window ? new BroadcastChannel('studio-notes') : null;
channel?.addEventListener('message', async (e) => { if (e.data === userId) { await reloadMirror(); emit('status'); } });
const tellTabs = () => { try { channel?.postMessage(userId); } catch { /* ignore */ } };

export async function start(user) {
  if (userId !== user.id) {
    store.close(); userId = user.id; pending = new Map(); pendingComments = []; lastOwn.clear();
    try { store = idbStore(await openDb(DB_NAME(user.id))); } catch { store = memStore(); }
  }
  try { localStorage.setItem('sn-user', user.id); } catch { /* private mode */ }
  await reloadMirror();
  for (const r of waiting()) if (r.clash) await release(r.id); // unanswered from last time: both versions are kept
  navigator.storage?.persist?.().catch(() => {});
}
export async function startFromDevice() {
  let id = null; try { id = localStorage.getItem('sn-user'); } catch { /* private mode */ }
  if (!id) return null;
  if (userId !== id) { try { store.close(); store = idbStore(await openDb(DB_NAME(id))); userId = id; } catch { return null; } }
  await reloadMirror();
  return { config: await store.get('kv', 'config'), me: await store.get('kv', 'me') };
}
// Signing out removes everything this person had on the device.
export async function forget() {
  const id = userId; store.close(); store = memStore(); userId = null; pending = new Map(); pendingComments = [];
  try { localStorage.removeItem('sn-user'); } catch { /* ignore */ }
  try { await caches.delete('sn-media'); } catch { /* not available */ }
  if (id) await new Promise((res) => { const r = indexedDB.deleteDatabase(DB_NAME(id)); r.onsuccess = r.onerror = r.onblocked = res; });
}
async function reloadMirror() {
  pending = new Map((await store.all('outbox')).map((r) => [r.id, r]));
  pendingComments = (await store.all('comments')).sort((a, b) => a.created_at - b.created_at);
}

// ---------------- connection state ----------------
export const isOnline = () => online;
function setOnline(v) { if (online !== v) { online = v; emit('status'); if (v) emit('reconnect'); } }
export const waiting = () => [...pending.values()];
export const status = () => ({ online, syncing: !!syncing, waiting: new Set([...pending.keys(), ...pendingComments.map((c) => c.noteId)]).size, problems: waiting().filter((r) => r.error).length, persistent: store.persistent });
const reach = async (fn) => { try { const r = await fn(); setOnline(true); return r; } catch (e) { if (isOffline(e)) setOnline(false); else setOnline(true); throw e; } };

// While offline, answer from the device straight away instead of waiting for a request to give up.
async function read(net, cached) {
  if (!online) { const c = await cached(); if (c) return c; }
  try { return await reach(net); } catch (e) { if (!isOffline(e)) throw e; const c = await cached(); if (c) return c; throw e; }
}
// Keeps the saved copy of the workspace in step with single-note changes.
export function remember(n, removed = false) {
  if (!n?.workspace_id && !removed) return;
  const wsId = removed ? n.wsId : n.workspace_id;
  store.update('kv', `ws:${wsId}`, (d) => {
    if (!d) return d;
    const i = d.notes.findIndex((x) => x.id === n.id);
    if (removed) { if (i >= 0) d.notes.splice(i, 1); } else if (i >= 0) d.notes[i] = { ...d.notes[i], ...n }; else d.notes.unshift(n);
    return d;
  }).catch(() => {});
}

// ---------------- what a note looks like with the waiting changes on top ----------------
const strip = (h) => String(h || '').replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
export function plainText(blocks) {
  const out = [];
  for (const b of blocks || []) { const t = strip(b.text).trim(); if (t) out.push(t); if (b.caption) out.push(strip(b.caption)); if (b.preview) out.push([b.preview.title, b.preview.description, b.url].filter(Boolean).join(' ')); }
  return out.join('\n');
}
function describe(blocks) {
  const todos = blocks.filter((b) => b.type === 'todo');
  const words = blocks.filter((b) => b.type !== 'code').reduce((n, b) => n + strip(b.text).split(/\s+/).filter(Boolean).length, 0);
  let cover = ''; for (const b of blocks) { if (b.preview?.image) { cover = b.preview.image; break; } if (b.type === 'image' && b.src) { cover = b.src; break; } }
  return { excerpt: plainText(blocks).slice(0, 220), word_count: words, todo_done: todos.filter((b) => b.checked).length, todo_total: todos.length, cover };
}
const EMPTY = { folder_id: null, category_id: null, title: '', icon: '', color: '', priority: 0, status: null, video_type: null, publish_date: null, due_date: null, assignee_id: null, pinned: 0, archived: 0, trashed_at: null, tags: [], task_at: null, task_by: null, task_done_at: null, task_done_by: null, version: 0 };
function overlay(note, r) {
  if (!r) return note;
  const n = { ...(note || { ...EMPTY, id: r.id, workspace_id: r.wsId, created_by: userId, created_at: r.created_at }), ...r.props };
  for (const k of ['pinned', 'archived']) n[k] = n[k] ? 1 : 0;
  const { task, task_done: done } = r.props; delete n.task; delete n.task_done;
  if (task !== undefined) { if (!task) n.task_at = n.task_by = n.task_done_at = n.task_done_by = null; else if (!n.task_at) { n.task_at = r.at; n.task_by = userId; } }
  if (done !== undefined && n.task_at) { if (!done) n.task_done_at = n.task_done_by = null; else if (!n.task_done_at) { n.task_done_at = r.at; n.task_done_by = userId; } }
  if (r.content) Object.assign(n, describe(r.content));
  if (r.trash === true) { n.trashed_at = n.trashed_at || r.at; n.pinned = 0; } else if (r.trash === false) n.trashed_at = null;
  if (!note || r.content || r.at > (n.updated_at || 0)) { n.updated_at = r.at; n.updated_by = userId; }
  n.waiting = true;
  return n;
}
export const withPending = (n) => (n && pending.has(n.id) ? overlay(n, pending.get(n.id)) : n);

// ---------------- reading ----------------
export const loadConfig = () => reach(() => api('/config', { timeout: 7000 }));
export async function saveSession(config, me) { await store.putAll('kv', [['config', config], ['me', me]]).catch(() => {}); }

export async function loadWorkspaceData(wsId) {
  let data = await read(async () => {
    const d = await get(`/workspaces/${wsId}/data`);
    store.putAll('kv', [[`ws:${wsId}`, d]]).catch(() => {});
    return d;
  }, () => store.get('kv', `ws:${wsId}`));
  const have = new Set(data.notes.map((n) => n.id));
  data = { ...data, notes: data.notes.map(withPending) };
  for (const r of pending.values()) if (r.wsId === wsId && r.create && !have.has(r.id)) data.notes.unshift(overlay(null, r));
  return data;
}

export async function loadNote(id) {
  let r = pending.get(id);
  if (r && online && !r.error) { await syncSoon(id, 4000); r = pending.get(id); }
  if (r?.create && r.content) return { ...overlay(null, r), content: r.content };
  let note;
  try {
    note = await read(async () => {
      const n = await get(`/notes/${id}`);
      store.putAll('notes', [[id, { id, wsId: n.workspace_id, version: n.version, content: n.content }]]).catch(() => {});
      const { content, ...summary } = n; remember(summary);
      return n;
    }, async () => {
      const c = await store.get('notes', id);
      const summary = c && (await store.get('kv', `ws:${c.wsId}`))?.notes.find((n) => n.id === id);
      return summary ? { ...summary, content: c.content, version: c.version } : null;
    });
  } catch (e) { if (isOffline(e)) e.message = 'This note is not saved on this device yet. Open it once while you are online.'; throw e; }
  r = pending.get(id); // may have changed while we were waiting
  return r ? { ...overlay(note, r), content: r.content || note.content, version: r.content ? r.base : note.version } : note;
}

export async function loadComments(id) {
  let list;
  try { list = await read(async () => { const l = await get(`/notes/${id}/comments`); store.putAll('kv', [[`c:${id}`, l]]).catch(() => {}); return l; }, () => store.get('kv', `c:${id}`)); } catch { list = []; }
  return [...list, ...pendingComments.filter((c) => c.noteId === id && !list.some((x) => x.id === c.id))];
}

export async function searchDevice(wsId, term) {
  const t = term.toLowerCase(); const out = [];
  const texts = new Map((await store.all('notes')).filter((n) => n.wsId === wsId).map((n) => [n.id, n.content]));
  for (const r of pending.values()) if (r.wsId === wsId && r.content) texts.set(r.id, r.content);
  for (const [id, content] of texts) {
    const text = plainText(content).replace(/\s+/g, ' '); const i = text.toLowerCase().indexOf(t);
    if (i >= 0) out.push({ id, snippet: (i > 50 ? '…' : '') + text.slice(Math.max(0, i - 50), i + t.length + 90) });
  }
  return out.slice(0, 50);
}

// Keeps the text of every note in every workspace on the device.
let downloading = false;
export async function download(workspaces) {
  if (downloading || !online || !store.persistent) return;
  downloading = true;
  try {
    const mine = userId;
    const local = new Map((await store.all('notes')).map((n) => [n.id, n]));
    const keep = new Set(); const pictures = new Set();
    for (const w of workspaces) {
      const data = await reach(() => get(`/workspaces/${w.id}/data`));
      if (userId !== mine) return;
      await store.putAll('kv', [[`ws:${w.id}`, data]]);
      data.notes.forEach((n) => keep.add(n.id));
      const need = data.notes.filter((n) => local.get(n.id)?.version !== n.version || local.get(n.id)?.wsId !== w.id).map((n) => n.id);
      for (let i = 0; i < need.length; i += 50) {
        const rows = await reach(() => post(`/workspaces/${w.id}/contents`, { ids: need.slice(i, i + 50) }));
        if (userId !== mine) return;
        await store.putAll('notes', rows.map((n) => [n.id, { ...n, wsId: w.id }]));
        rows.forEach((n) => local.set(n.id, n));
      }
      for (const n of data.notes) for (const b of local.get(n.id)?.content || []) if (b.type === 'image' && String(b.src).startsWith('/uploads/')) pictures.add(b.src);
    }
    // Forget notes that were deleted, and workspaces this person has left.
    await store.delAll('notes', [...local.keys()].filter((id) => !keep.has(id)));
    const known = new Set(workspaces.map((w) => w.id));
    for (const n of local.values()) if (n.wsId && !known.has(n.wsId)) await store.delAll('kv', [`ws:${n.wsId}`]);
    if ('caches' in window) {
      const c = await caches.open('sn-media');
      for (const url of pictures) if (!await c.match(url)) { const res = await fetch(url).catch(() => null); if (userId !== mine) return; if (res?.ok) await c.put(url, res).catch(() => {}); }
    }
    emit('downloaded');
  } catch { /* offline again, or storage full: try later */ } finally { downloading = false; }
}

// ---------------- writing: device first, server next ----------------
async function change(id, wsId, fn) {
  const r = await store.update('outbox', id, (old) => {
    const rec = old || { id, wsId, props: {}, propRev: {}, rev: 0, created_at: Date.now() };
    rec.rev++; rec.at = Date.now(); delete rec.error;
    fn(rec); return rec;
  });
  pending.set(id, r); tellTabs(); emit('status');
  return r;
}
export async function createNote(wsId, body) {
  const { content = [], ...props } = body; const id = newId();
  const r = await change(id, wsId, (rec) => { rec.create = true; rec.props = props; rec.content = content; rec.contentRev = rec.rev; rec.base = 0; });
  sync(); return overlay(null, r);
}
export async function changeProps(note, changes) {
  const r = await change(note.id, note.workspace_id, (rec) => { for (const [k, v] of Object.entries(changes)) { rec.props[k] = v; rec.propRev[k] = rec.rev; } });
  sync(); return overlay(note, r);
}
export async function changeContent(note, blocks, base) {
  const own = lastOwn.get(note.id); // our own save may have finished a moment ago
  const from = own && own.base === base ? own.version : base;
  const r = await change(note.id, note.workspace_id, (rec) => { if (!rec.content) rec.base = from; rec.content = blocks; rec.contentRev = rec.rev; });
  sync(); return overlay(note, r);
}
export async function setTrashed(note, trashed) {
  const r = await change(note.id, note.workspace_id, (rec) => { rec.trash = trashed; rec.trashRev = rec.rev; });
  sync(); return overlay(note, r);
}
export async function addComment(noteId, body, user) {
  const c = { id: newId(), noteId, body, created_at: Date.now(), user_id: user.id, name: user.name, color: user.color, icon: user.icon, waiting: true };
  await store.putAll('comments', [[c.id, c]]); pendingComments.push(c); tellTabs(); emit('status'); sync();
}
export const pendingFor = (id) => pending.get(id);
export function noteOpen(id) { openNotes.add(id); return async () => { openNotes.delete(id); const r = pending.get(id); if (r?.clash) { await release(id); sync(); } }; }
const release = async (id, extra = () => {}) => { const r = await store.update('outbox', id, (rec) => { if (rec) { delete rec.clash; delete rec.error; extra(rec); } return rec; }); if (r) pending.set(id, r); else pending.delete(id); emit('status'); return r; };

// The three answers to "you both changed this note".
export async function resolveClash(id, choice, title) {
  const r = pending.get(id); if (!r) return;
  if (choice === 'theirs') {
    // Yours goes into the version history first, so it can still be brought back.
    await reach(() => post(`/notes/${id}/history`, { content: r.content, title }));
    await store.update('outbox', id, (rec) => { if (!rec) return rec; delete rec.content; delete rec.contentRev; delete rec.clash; return tidy(rec); });
    await reloadMirror(); tellTabs(); emit('status');
  } else { await release(id, (rec) => { if (choice === 'mine') rec.force = true; else rec.keepBoth = true; }); }
  await sync();
}
export async function retry(id) { await release(id); await sync(); }
export async function discard(id) { await store.delAll('outbox', [id]); pending.delete(id); tellTabs(); emit('status'); }

// ---------------- sending ----------------
const tidy = (rec) => (rec.create || rec.content || rec.trash !== undefined || Object.keys(rec.props).length ? rec : undefined);
let again = false;
export function sync() {
  if (syncing) { again = true; return syncing; }
  if (!pending.size && !pendingComments.length) return Promise.resolve();
  const work = async () => {
    do { again = false; await reloadMirror(); await sendAll(); } while (again && online);
  };
  // One tab sends at a time.
  const locked = navigator.locks ? navigator.locks.request('studio-notes-sync', work) : work();
  syncing = Promise.resolve(locked).catch((e) => console.error('Sync', e)).finally(() => { syncing = null; tellTabs(); emit('status'); if (again && online) sync(); });
  emit('status');
  return syncing;
}
const syncSoon = (id, ms) => Promise.race([sync(), new Promise((r) => { setTimeout(r, ms); })]);

async function sendAll() {
  for (const r of [...pending.values()].sort((a, b) => a.created_at - b.created_at)) {
    if (r.error || r.clash) continue;
    try { await sendNote(r); } catch (e) {
      if (isOffline(e)) { setOnline(false); return; }
      if (e.status === 401) return; // signed out: everything stays here until they sign in again
      if (e.status === 429 || e.status === 500) { console.warn('Will retry', e.message); return; }
      const rec = await store.update('outbox', r.id, (x) => { if (x) x.error = e.message; return x; });
      if (rec) pending.set(r.id, rec);
      emit('problem', { id: r.id, message: e.message });
    }
  }
  for (const c of [...pendingComments]) {
    if (pending.get(c.noteId)?.create) continue;
    try { await reach(() => post(`/notes/${c.noteId}/comments`, { id: c.id, body: c.body })); } catch (e) {
      if (isOffline(e) || e.status === 401 || e.status >= 500) return;
      emit('problem', { id: c.noteId, message: `Your comment “${c.body.slice(0, 60)}” could not be added: ${e.message}` });
    }
    await store.delAll('comments', [c.id]); pendingComments = pendingComments.filter((x) => x.id !== c.id); emit('comment-sent', c);
  }
}

const quiet = (body) => ({ body, keepalive: document.visibilityState === 'hidden' && JSON.stringify(body).length < 60000 });
async function sendNote(r) {
  const { id, rev } = r; let s; let copy = null;
  if (r.create) {
    s = await sendCreate(r);
  } else if (r.content || Object.keys(r.props).length) {
    const body = { ...r.props };
    const interactive = r.content && openNotes.has(id) && !r.keepBoth && !r.force;
    if (r.content) {
      body.content = r.content; body.baseVersion = r.base;
      if (r.force) body.force = true;
      else if (!interactive) {
        // The id is saved before sending, so repeating this after a lost connection can't make two copies.
        if (!r.copyId) { r.copyId = newId(); await store.update('outbox', id, (x) => { if (x) x.copyId = r.copyId; return x; }); }
        body.onConflict = 'copy'; body.copyId = r.copyId;
      }
    }
    try { s = await sendPatch(r, body); } catch (e) {
      if (e.status === 409 && interactive) {
        const rec = await store.update('outbox', id, (x) => { if (x) x.clash = e.message; return x; }); if (rec) pending.set(id, rec);
        emit('clash', { id, message: e.message }); return;
      }
      if (e.status === 404 && r.content) return rescue(r);
      if (e.status === 404) { await discard(id); emit('gone', { id }); return; }
      throw e;
    }
    copy = s.conflictCopy || null;
    if (r.content) lastOwn.set(id, { base: r.base, version: s.version });
  }
  if (r.trash !== undefined) {
    try { s = r.trash ? await reach(() => del(`/notes/${id}`)) : await reach(() => post(`/notes/${id}/restore`)); } catch (e) { if (e.status !== 404) throw e; await discard(id); emit('gone', { id }); return; }
  }
  // Keep only what was changed while we were sending.
  const sentCreate = r.create;
  const left = await store.update('outbox', id, (x) => {
    if (!x || x.rev === rev) return undefined;
    for (const k of Object.keys(x.props)) if ((x.propRev[k] || 0) <= rev) { delete x.props[k]; delete x.propRev[k]; }
    if (x.content && x.contentRev <= rev) { delete x.content; delete x.contentRev; } else if (x.content) x.base = s.version;
    if (x.trashRev <= rev) { delete x.trash; delete x.trashRev; }
    if (sentCreate) delete x.create;
    delete x.force; delete x.keepBoth; delete x.copyId;
    return tidy(x);
  });
  if (left) { pending.set(id, left); again = true; } else pending.delete(id);
  if (r.content && !copy) store.putAll('notes', [[id, { id, wsId: s.workspace_id, version: s.version, content: r.content }]]).catch(() => {});
  remember(s); if (copy) remember(copy);
  emit('saved', { id, note: withPending(s), version: s.version, sentContent: !!r.content, copy, by: s.conflictWith });
}
// A folder, category, tag or person may have been removed in the meantime. Save the note without it.
const loosen = (props) => { const { folder_id, category_id, assignee_id, tags, ...rest } = props; return rest; };
async function sendCreate(r) {
  const body = { id: r.id, ...r.props, content: r.content || [] };
  const send = (b) => reach(() => api(`/workspaces/${r.wsId}/notes`, { method: 'POST', ...quiet(b) }));
  let s; try { s = await send(body); } catch (e) { if (e.status !== 400) throw e; s = await send({ id: r.id, ...loosen(r.props), content: r.content || [] }); }
  lastOwn.set(r.id, { base: 0, version: s.version });
  if (!s.alreadyExisted) return s;
  // The server already had an earlier copy, from a try whose answer got lost. Bring it up to date.
  return sendPatch({ ...r }, { ...r.props, content: r.content || [], baseVersion: s.version }).catch((e) => { if (e.status === 400) return s; throw e; });
}
async function sendPatch(r, body) {
  const send = (b) => reach(() => api(`/notes/${r.id}`, { method: 'PATCH', ...quiet(b) }));
  try { return await send(body); } catch (e) { if (e.status !== 400) throw e; return send(loosen(body)); }
}
// The note was deleted for good while we were changing it: keep the writing as a new note.
async function rescue(r) {
  const s = await reach(() => post(`/workspaces/${r.wsId}/notes`, { id: r.copyId || newId(), ...loosen(r.props), title: `${r.props.title || 'Recovered note'} (recovered)`, content: r.content }));
  await discard(r.id); emit('gone', { id: r.id, rescued: s });
}

// ---------------- when to try again ----------------
export const check = () => knock();
async function knock() { if (!userId) return; try { await reach(() => get('/config')); } catch { /* still offline */ } if (online) sync(); }
addEventListener('online', knock);
addEventListener('offline', () => setOnline(false));
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') knock(); });
setInterval(() => { if (document.visibilityState === 'visible' && (!online || waiting().some((r) => !r.error && !r.clash) || pendingComments.length)) knock(); }, 10000);
on('reconnect', () => sync());
