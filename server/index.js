'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const database = require('./db');
const { q, DATA_DIR } = database;
const { createBackups, snapshot, backupDir } = require('./backup');
const backups = createBackups({ database, dataDir: DATA_DIR });
const { getPreview } = require('./preview');

const PORT = Number(process.env.PORT || 3000);
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const ALLOW_REGISTRATION = !/^(0|false|no)$/i.test(process.env.ALLOW_REGISTRATION || 'true');
const UPLOAD_LIMIT = Number(process.env.UPLOAD_LIMIT_MB || 25) * 1024 * 1024;
const SESSION_DAYS = Number(process.env.SESSION_DAYS || 30);
const APP_NAME = process.env.APP_NAME || 'Studio Notes';
const VERSION = require('../package.json').version;

const COLORS = ['gray', 'brown', 'red', 'orange', 'amber', 'green', 'teal', 'blue', 'indigo', 'purple', 'pink'];
const STATUSES = ['idea', 'research', 'scripting', 'filming', 'editing', 'scheduled', 'published'];
const VIDEO_TYPES = ['long', 'short', 'live', 'community', 'podcast'];
const ROLES = ['owner', 'editor', 'viewer'];

// ---------- utilities ----------
const id = (n = 9) => crypto.randomBytes(n).toString('base64url');
const now = () => Date.now();

class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const bad = (msg) => { throw new HttpError(400, msg); };
const notFound = (msg = 'Not found') => { throw new HttpError(404, msg); };
const forbidden = (msg = 'You do not have access to that') => { throw new HttpError(403, msg); };

function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(pw, salt, 64);
  return `scrypt$${salt.toString('base64')}$${hash.toString('base64')}`;
}
function verifyPassword(pw, stored) {
  const [, s, h] = String(stored).split('$');
  if (!s || !h) return false;
  const hash = crypto.scryptSync(pw, Buffer.from(s, 'base64'), 64);
  const expected = Buffer.from(h, 'base64');
  return expected.length === hash.length && crypto.timingSafeEqual(hash, expected);
}

const str = (v, max = 200) => (v == null ? '' : String(v)).slice(0, max);
const color = (v, fallback = 'gray') => (COLORS.includes(v) ? v : fallback);
// An emoji, or a small picture made by the app and stored right here, so it shows offline and to everyone in the workspace.
const ICON_PICTURE = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/;
const iconValue = (v) => {
  const s = String(v ?? '');
  if (!s.startsWith('data:')) return str(s, 16);
  if (s.length > 60000 || !ICON_PICTURE.test(s)) bad('That picture cannot be used as an icon');
  return s;
};
const dateStr = (v) => (v == null || v === '' ? null : /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : bad('Dates must look like 2026-01-31'));

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function send(res, status, data, headers = {}) {
  const body = data === undefined ? '' : JSON.stringify(data);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
  res.end(body);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new HttpError(413, 'That is too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
async function readJson(req) {
  const buf = await readBody(req, 8 * 1024 * 1024);
  if (!buf.length) return {};
  try { return JSON.parse(buf.toString('utf8')); } catch { bad('Invalid JSON'); }
}

// Simple in-memory rate limiter for auth endpoints.
const attempts = new Map();
function rateLimit(key, max = 10, windowMs = 10 * 60 * 1000) {
  const t = now();
  const list = (attempts.get(key) || []).filter((x) => t - x < windowMs);
  if (list.length >= max) throw new HttpError(429, 'Too many attempts. Try again in a few minutes.');
  list.push(t); attempts.set(key, list);
}
function clientIp(req) {
  return String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '';
}

// ---------- live updates (Server-Sent Events) ----------
const streams = new Map(); // workspaceId -> Set<{res,userId}>
function broadcast(wsId, payload) {
  const set = streams.get(wsId);
  if (!set) return;
  const msg = `data: ${JSON.stringify(payload)}\n\n`;
  for (const c of set) c.res.write(msg);
}
function sendToUser(userId, payload) {
  const msg = `data: ${JSON.stringify(payload)}\n\n`;
  for (const set of streams.values()) for (const c of set) if (c.userId === userId) c.res.write(msg);
}
setInterval(() => { for (const set of streams.values()) for (const c of set) c.res.write(': ping\n\n'); }, 25000).unref();

// ---------- auth / permissions ----------
function currentUser(req) {
  const token = parseCookies(req.headers.cookie).sn_session;
  if (!token) return null;
  const row = q.get(`SELECT u.id, u.email, u.name, u.color, u.icon, u.is_admin, s.expires_at FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ?`, token);
  if (!row || row.expires_at < now()) return null;
  return row;
}
function sessionCookie(req, token, maxAge) {
  const secure = req.headers['x-forwarded-proto'] === 'https' || req.socket.encrypted;
  return `sn_session=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
}
function createSession(req, userId) {
  const token = id(32);
  q.run('INSERT INTO sessions (token, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)', token, userId, now(), now() + SESSION_DAYS * 864e5);
  return sessionCookie(req, token, SESSION_DAYS * 86400);
}
function roleIn(wsId, userId) {
  return q.get('SELECT role FROM members WHERE workspace_id = ? AND user_id = ?', wsId, userId)?.role || null;
}
function requireRole(wsId, user, need = 'viewer') {
  const role = roleIn(wsId, user.id);
  if (!role) notFound('Workspace not found');
  if (need === 'editor' && role === 'viewer') forbidden('Viewers cannot make changes');
  if (need === 'owner' && role !== 'owner') forbidden('Only workspace owners can do that');
  return role;
}

// ---------- domain helpers ----------
function publicUser(u) { return u && { id: u.id, email: u.email, name: u.name, color: u.color, icon: u.icon || '', isAdmin: !!u.is_admin }; }

const DEFAULT_CATEGORIES = [
  ['Video idea', 'red', '💡'], ['Script', 'blue', '📝'], ['Research', 'teal', '🔎'],
  ['Sponsorship', 'green', '💰'], ['Thumbnail', 'orange', '🖼️'], ['Shorts', 'pink', '⚡'],
];
const DEFAULT_TAGS = [['evergreen', 'green'], ['trending', 'orange'], ['collab', 'purple'], ['series', 'blue']];

function seedWorkspace(wsId) {
  DEFAULT_CATEGORIES.forEach(([name, c, icon], i) => q.run('INSERT INTO categories (id, workspace_id, name, color, icon, position) VALUES (?, ?, ?, ?, ?, ?)', id(), wsId, name, c, icon, i));
  DEFAULT_TAGS.forEach(([name, c]) => q.run('INSERT INTO tags (id, workspace_id, name, color) VALUES (?, ?, ?, ?)', id(), wsId, name, c));
}

function createWorkspace(userId, name, { personal = false, icon = '🎬', col = 'red' } = {}) {
  const wsId = id();
  q.run('INSERT INTO workspaces (id, name, icon, color, owner_id, invite_code, personal, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    wsId, name, icon, col, userId, id(8), personal ? 1 : 0, now());
  q.run('INSERT INTO members (workspace_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)', wsId, userId, 'owner', now());
  seedWorkspace(wsId);
  return wsId;
}

const stripTags = (h) => String(h || '').replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");

function derive(blocks) {
  const texts = []; let words = 0; let done = 0; let total = 0; let cover = '';
  const walk = (list) => {
    for (const b of list) {
      if (!b || typeof b !== 'object') continue;
      const t = stripTags(b.text).trim();
      if (t) { texts.push(t); if (b.type !== 'code') words += t.split(/\s+/).filter(Boolean).length; }
      if (b.caption) texts.push(stripTags(b.caption));
      if (b.type === 'todo') { total++; if (b.checked) done++; }
      if ((b.type === 'bookmark' || b.type === 'video') && b.preview) {
        texts.push([b.preview.title, b.preview.description, b.url].filter(Boolean).join(' '));
        if (!cover && b.preview.image) cover = b.preview.image;
      }
      if (b.type === 'image' && b.src && !cover) cover = b.src;
      if (Array.isArray(b.children)) walk(b.children);
    }
  };
  walk(blocks);
  return { plain: texts.join('\n').slice(0, 200000), words, done, total, cover: str(cover, 1000) };
}

const NOTE_COLS = `n.id, n.workspace_id, n.folder_id, n.category_id, n.title, n.icon, n.color, n.priority, n.status, n.video_type,
  n.publish_date, n.due_date, n.assignee_id, n.pinned, n.archived, n.trashed_at, n.created_by, n.updated_by, n.created_at, n.updated_at,
  n.task_at, n.task_by, n.task_done_at, n.task_done_by, n.version, n.word_count, n.todo_done, n.todo_total, n.cover, substr(n.plain_text, 1, 220) AS excerpt`;

function attachTags(notes) {
  if (!notes.length) return notes;
  const byId = new Map(notes.map((n) => [n.id, n]));
  notes.forEach((n) => { n.tags = []; });
  const ph = notes.map(() => '?').join(',');
  for (const r of q.all(`SELECT note_id, tag_id FROM note_tags WHERE note_id IN (${ph})`, ...notes.map((n) => n.id))) byId.get(r.note_id)?.tags.push(r.tag_id);
  return notes;
}
function noteSummary(noteId) {
  const n = q.get(`SELECT ${NOTE_COLS} FROM notes n WHERE n.id = ?`, noteId);
  return n ? attachTags([n])[0] : null;
}
function loadNote(noteId, user, need = 'viewer') {
  const n = q.get('SELECT workspace_id FROM notes WHERE id = ?', noteId);
  if (!n) notFound('Note not found');
  const role = requireRole(n.workspace_id, user, need);
  return { wsId: n.workspace_id, role };
}
function belongs(table, rowId, wsId) {
  if (rowId == null || rowId === '') return null;
  const r = q.get(`SELECT id FROM ${table} WHERE id = ? AND workspace_id = ?`, rowId, wsId);
  if (!r) bad(`Unknown ${table.replace(/s$/, '').replace(/ie$/, 'y')}`);
  return rowId;
}

// ---------- tasks and notifications ----------
const push = require('./push').createPush({ q, id, now });
const tasks = require('./tasks').createTasks({ q, id, now, push, sendToUser, roleIn });
const saveTask = (noteId, p) => { const cols = Object.keys(p.set); if (cols.length) q.run(`UPDATE notes SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`, ...Object.values(p.set), noteId); };

// ---------- version history ----------
const HISTORY_GAP = 10 * 60 * 1000; // while one person keeps typing, keep one version per 10 minutes
const HISTORY_KEEP = 100; // per note
function keepVersion(noteId, { reason = '', user = null, title, content, words } = {}) {
  const n = q.get('SELECT workspace_id, title, content, plain_text, cover, word_count, content_at, content_by, updated_at FROM notes WHERE id = ?', noteId);
  const text = content ?? n.content;
  if (content === undefined && !n.plain_text && !n.cover) return null; // nothing written yet
  const last = q.get('SELECT id, content FROM note_versions WHERE note_id = ? AND workspace_id = ? ORDER BY saved_at DESC, rowid DESC LIMIT 1', noteId, n.workspace_id);
  if (last && last.content === text) return last.id;
  const vid = id();
  q.run('INSERT INTO note_versions (id, note_id, workspace_id, title, content, word_count, reason, user_id, written_at, saved_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    vid, noteId, n.workspace_id, title ?? n.title, text, words ?? n.word_count, reason,
    content === undefined ? (q.get('SELECT id FROM users WHERE id = ?', n.content_by || '')?.id ?? null) : user, content === undefined ? (n.content_at || n.updated_at) : now(), now());
  q.run('DELETE FROM note_versions WHERE note_id = ? AND id NOT IN (SELECT id FROM note_versions WHERE note_id = ? ORDER BY saved_at DESC, rowid DESC LIMIT ?)', noteId, noteId, HISTORY_KEEP);
  return vid;
}
// Called just before a note's text is replaced: decides whether the old text deserves its own entry.
function keepVersionIfDue(noteId, userId, next, always) {
  const n = q.get('SELECT content_by, word_count FROM notes WHERE id = ?', noteId);
  const last = q.get('SELECT MAX(saved_at) AS t FROM note_versions WHERE note_id = ?', noteId).t || 0;
  const bigCut = n.word_count >= 20 && next.words < n.word_count / 2;
  if (always || bigCut || n.content_by !== userId || now() - last >= HISTORY_GAP) keepVersion(noteId);
}

// Pictures belong to a workspace. When a note moves or is copied elsewhere, its pictures must open there too.
function shareUploads(content, wsId, user) {
  for (const fid of new Set([...String(content).matchAll(/\/uploads\/([\w.-]+)/g)].map((m) => m[1]))) {
    const up = q.get('SELECT workspace_id FROM uploads WHERE id = ?', fid);
    if (up && up.workspace_id !== wsId && canSeeUpload(fid, up.workspace_id, user.id)) q.run('INSERT OR IGNORE INTO upload_shares (upload_id, workspace_id) VALUES (?, ?)', fid, wsId);
  }
}
function canSeeUpload(fid, homeWs, userId) {
  return !!roleIn(homeWs, userId) || !!q.get('SELECT 1 AS x FROM upload_shares s JOIN members m ON m.workspace_id = s.workspace_id AND m.user_id = ? WHERE s.upload_id = ? LIMIT 1', userId, fid);
}

// Apps create ids themselves, so a note made offline can be sent twice without becoming two notes.
const clientId = (v) => { if (v == null) return null; if (!/^[\w-]{12}$/.test(String(v))) bad('Bad id'); return String(v); };

function welcomeContent() {
  const b = (type, text, extra = {}) => ({ id: id(6), type, text, ...extra });
  return [
    b('callout', '👋 Welcome to <b>Studio Notes</b> — your channel\'s second brain. This note shows what you can do. Delete it whenever you like.', { emoji: '🎬', color: 'red' }),
    b('h2', 'Writing'),
    b('p', 'Type <code>/</code> on an empty line to add headings, checklists, callouts, images, link previews and YouTube embeds. Markdown shortcuts work too: <code>#</code>, <code>-</code>, <code>[]</code>, <code>&gt;</code>.'),
    b('todo', 'Paste any link on an empty line — it turns into a rich preview card', { checked: false }),
    b('todo', 'Set a <b>priority</b> (Urgent → Low) so important ideas surface on Home', { checked: false }),
    b('todo', 'Give folders, categories and tags their own colours from the sidebar', { checked: false }),
    b('todo', 'Move a video through the <b>Pipeline</b> board from Idea to Published', { checked: false }),
    b('h2', 'Made for creators'),
    b('ul', '<b>Pipeline</b> board and <b>Calendar</b> for publish dates'),
    b('ul', '<b>Teleprompter</b> for scripts, with word count and estimated runtime'),
    b('ul', 'Templates for scripts, sponsor deals, Shorts and upload checklists'),
    b('ul', 'Team workspaces with invite links, roles, assignees and comments'),
  ];
}

// ---------- routes ----------
const routes = [];
const route = (method, pattern, handler, opts = {}) => {
  const keys = [];
  const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
  routes.push({ method, re, keys, handler, auth: opts.auth !== false, rawBody: !!opts.rawBody });
};

route('GET', '/api/config', ({ user }) => ({ appName: APP_NAME, version: VERSION, allowRegistration: ALLOW_REGISTRATION, hasUsers: !!q.get('SELECT 1 AS x FROM users LIMIT 1'), user: publicUser(user) }), { auth: false });

route('POST', '/api/auth/register', async ({ req, body }) => {
  rateLimit('reg:' + clientIp(req), 20);
  const name = str(body.name, 80).trim();
  const email = str(body.email, 200).trim().toLowerCase();
  const password = String(body.password || '');
  const invite = str(body.invite, 40).trim();
  const first = !q.get('SELECT 1 AS x FROM users LIMIT 1');
  const inviteWs = invite ? q.get('SELECT id FROM workspaces WHERE invite_code = ?', invite) : null;
  if (!first && !ALLOW_REGISTRATION && !inviteWs) forbidden('Sign-ups are closed on this server. Ask the owner for an invite link.');
  if (!name) bad('Please enter your name');
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) bad('Please enter a valid email');
  if (password.length < 8) bad('Password must be at least 8 characters');
  if (q.get('SELECT 1 AS x FROM users WHERE email = ?', email)) bad('An account with that email already exists');
  const userId = id();
  let cookie;
  q.tx(() => {
    q.run('INSERT INTO users (id, email, name, password_hash, color, is_admin, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      userId, email, name, hashPassword(password), COLORS[1 + crypto.randomInt(COLORS.length - 1)], first ? 1 : 0, now());
    const wsId = createWorkspace(userId, `${name.split(' ')[0]}'s channel`, { personal: true });
    const blocks = welcomeContent(); const d = derive(blocks);
    q.run(`INSERT INTO notes (id, workspace_id, title, icon, content, plain_text, word_count, todo_done, todo_total, cover, priority, pinned, created_by, updated_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`, id(), wsId, 'Start here', '👋', JSON.stringify(blocks), d.plain, d.words, d.done, d.total, d.cover, 2, userId, userId, now(), now());
    if (inviteWs) q.run('INSERT OR IGNORE INTO members (workspace_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)', inviteWs.id, userId, 'editor', now());
    cookie = createSession(req, userId);
  });
  return { status: 200, data: { user: publicUser(q.get('SELECT * FROM users WHERE id = ?', userId)), joined: inviteWs?.id || null }, headers: { 'set-cookie': cookie } };
}, { auth: false });

route('POST', '/api/auth/login', ({ req, body }) => {
  rateLimit('login:' + clientIp(req));
  const u = q.get('SELECT * FROM users WHERE email = ?', str(body.email, 200).trim().toLowerCase());
  if (!u || !verifyPassword(String(body.password || ''), u.password_hash)) throw new HttpError(401, 'Email or password is incorrect');
  return { data: { user: publicUser(u) }, headers: { 'set-cookie': createSession(req, u.id) } };
}, { auth: false });

route('POST', '/api/auth/logout', ({ req }) => {
  const token = parseCookies(req.headers.cookie).sn_session;
  if (token) q.run('DELETE FROM sessions WHERE token = ?', token);
  return { data: { ok: true }, headers: { 'set-cookie': sessionCookie(req, '', 0) } };
}, { auth: false });

route('PATCH', '/api/auth/me', ({ user, body }) => {
  if (body.name != null) { const n = str(body.name, 80).trim(); if (!n) bad('Name cannot be empty'); q.run('UPDATE users SET name = ? WHERE id = ?', n, user.id); }
  if (body.color != null) q.run('UPDATE users SET color = ? WHERE id = ?', color(body.color, 'blue'), user.id);
  if (body.icon != null) q.run('UPDATE users SET icon = ? WHERE id = ?', iconValue(body.icon), user.id);
  if (body.newPassword != null) {
    const u = q.get('SELECT password_hash FROM users WHERE id = ?', user.id);
    if (!verifyPassword(String(body.currentPassword || ''), u.password_hash)) bad('Current password is incorrect');
    if (String(body.newPassword).length < 8) bad('New password must be at least 8 characters');
    q.run('UPDATE users SET password_hash = ? WHERE id = ?', hashPassword(String(body.newPassword)), user.id);
  }
  for (const m of q.all('SELECT workspace_id FROM members WHERE user_id = ?', user.id)) broadcast(m.workspace_id, { type: 'meta' });
  return { user: publicUser(q.get('SELECT * FROM users WHERE id = ?', user.id)) };
});

// --- admin ---
const requireAdmin = (user) => { if (!user.is_admin) forbidden('Admins only'); };
route('GET', '/api/admin/users', ({ user }) => {
  requireAdmin(user);
  return q.all('SELECT id, email, name, color, icon, is_admin, created_at, (SELECT COUNT(*) FROM notes WHERE created_by = users.id) AS notes FROM users ORDER BY created_at').map((u) => ({ ...publicUser(u), createdAt: u.created_at, notes: u.notes }));
});
route('POST', '/api/admin/users/:uid/password', ({ user, params, body }) => {
  requireAdmin(user);
  if (String(body.password || '').length < 8) bad('Password must be at least 8 characters');
  q.run('UPDATE users SET password_hash = ? WHERE id = ?', hashPassword(String(body.password)), params.uid);
  q.run('DELETE FROM sessions WHERE user_id = ?', params.uid);
  q.run('DELETE FROM oauth_tokens WHERE user_id = ?', params.uid);
  return { ok: true };
});
route('PATCH', '/api/admin/users/:uid', ({ user, params, body }) => {
  requireAdmin(user);
  if (params.uid === user.id) bad('You cannot change your own admin status');
  q.run('UPDATE users SET is_admin = ? WHERE id = ?', body.isAdmin ? 1 : 0, params.uid);
  return { ok: true };
});
route('DELETE', '/api/admin/users/:uid', ({ user, params }) => {
  requireAdmin(user);
  if (params.uid === user.id) bad('You cannot delete yourself');
  q.tx(() => {
    // Hand over shared workspaces to another owner/member, delete purely personal ones.
    for (const ws of q.all('SELECT id, personal FROM workspaces WHERE owner_id = ?', params.uid)) {
      const heir = q.get("SELECT user_id FROM members WHERE workspace_id = ? AND user_id != ? ORDER BY role = 'owner' DESC, joined_at LIMIT 1", ws.id, params.uid);
      if (ws.personal || !heir) q.run('DELETE FROM workspaces WHERE id = ?', ws.id);
      else { q.run('UPDATE workspaces SET owner_id = ? WHERE id = ?', heir.user_id, ws.id); q.run("UPDATE members SET role = 'owner' WHERE workspace_id = ? AND user_id = ?", ws.id, heir.user_id); }
    }
    q.run('DELETE FROM users WHERE id = ?', params.uid);
  });
  return { ok: true };
});

route('GET', '/api/admin/backups', ({ user }) => { requireAdmin(user); return backups.status(); });
route('POST', '/api/admin/backups', ({ user }) => {
  requireAdmin(user);
  try { backups.run('manual'); } catch (e) { throw new HttpError(507, `The backup failed: ${e.message}`); }
  return backups.status();
});
// --- export and import: move everything to another server ---
const transfer = require('./transfer').createTransfer({ database, dataDir: DATA_DIR, snapshot, backupDir, HttpError });
const hasUsers = () => !!q.get('SELECT 1 AS x FROM users LIMIT 1');
route('GET', '/api/admin/export', async ({ res, user }) => {
  requireAdmin(user);
  const d = new Date(); const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  try { await transfer.exportTo(res, { ...SECURITY_HEADERS, 'content-type': 'application/gzip', 'cache-control': 'no-store', 'content-disposition': `attachment; filename="studio-notes-export-${day}.tar.gz"` }); } catch (e) {
    if (!res.headersSent) throw new HttpError(507, `The export failed: ${e.message}`);
    console.error('Export stopped:', e.message); res.destroy(); // the browser then shows a failed download instead of a broken file
  }
  return { stream: true };
});
// Open to anyone only while the server is brand new (the same moment anyone could create the first account).
route('POST', '/api/import', async ({ req, user }) => {
  const allowed = () => !hasUsers() || !!user?.is_admin;
  if (!allowed()) forbidden('Only a server admin can import');
  const done = await transfer.importFrom(req, allowed);
  for (const set of streams.values()) for (const c of set) c.res.end(); // everyone signs in again
  streams.clear();
  return done;
}, { auth: false, rawBody: true });
route('GET', '/api/admin/backups/:file', ({ req, res, user, params }) => {
  requireAdmin(user);
  const file = backups.fileFor(params.file) || notFound('That backup no longer exists');
  serveFile(req, res, file, { 'content-type': 'application/vnd.sqlite3', 'cache-control': 'no-store', 'content-disposition': `attachment; filename="${params.file}"` });
  return { stream: true };
});

// --- workspaces ---
function listWorkspaces(userId) {
  return q.all(`SELECT w.id, w.name, w.icon, w.color, w.personal, m.role,
      (SELECT COUNT(*) FROM members WHERE workspace_id = w.id) AS member_count
    FROM workspaces w JOIN members m ON m.workspace_id = w.id AND m.user_id = ? ORDER BY w.personal DESC, w.created_at`, userId);
}
route('GET', '/api/auth/me', ({ user }) => ({ user: publicUser(user), workspaces: listWorkspaces(user.id) }));
route('GET', '/api/workspaces', ({ user }) => listWorkspaces(user.id));
route('POST', '/api/workspaces', ({ user, body }) => {
  const name = str(body.name, 80).trim() || bad('Give the workspace a name');
  const wsId = q.tx(() => createWorkspace(user.id, name, { icon: iconValue(body.icon) || '👥', col: color(body.color, 'indigo') }));
  return listWorkspaces(user.id).find((w) => w.id === wsId);
});
route('PATCH', '/api/workspaces/:ws', ({ user, params, body }) => {
  requireRole(params.ws, user, 'owner');
  if (body.name != null) q.run('UPDATE workspaces SET name = ? WHERE id = ?', str(body.name, 80).trim() || 'Workspace', params.ws);
  if (body.icon != null) q.run('UPDATE workspaces SET icon = ? WHERE id = ?', iconValue(body.icon) || '🎬', params.ws);
  if (body.color != null) q.run('UPDATE workspaces SET color = ? WHERE id = ?', color(body.color), params.ws);
  broadcast(params.ws, { type: 'meta' });
  return { ok: true };
});
route('DELETE', '/api/workspaces/:ws', ({ user, params }) => {
  requireRole(params.ws, user, 'owner');
  const ws = q.get('SELECT personal FROM workspaces WHERE id = ?', params.ws);
  if (ws.personal) bad('Your personal workspace cannot be deleted');
  broadcast(params.ws, { type: 'workspace-deleted' });
  q.run('DELETE FROM workspaces WHERE id = ?', params.ws);
  return { ok: true };
});
route('GET', '/api/workspaces/:ws/invite', ({ user, params }) => {
  requireRole(params.ws, user, 'owner');
  return { code: q.get('SELECT invite_code FROM workspaces WHERE id = ?', params.ws).invite_code };
});
route('POST', '/api/workspaces/:ws/invite/reset', ({ user, params }) => {
  requireRole(params.ws, user, 'owner');
  const code = id(8);
  q.run('UPDATE workspaces SET invite_code = ? WHERE id = ?', code, params.ws);
  return { code };
});
route('GET', '/api/invite/:code', ({ params }) => {
  const ws = q.get('SELECT w.name, w.icon, w.color, u.name AS owner FROM workspaces w JOIN users u ON u.id = w.owner_id WHERE invite_code = ?', params.code);
  if (!ws) notFound('This invite link is no longer valid');
  return ws;
}, { auth: false });
route('POST', '/api/invite/:code/join', ({ user, params }) => {
  const ws = q.get('SELECT id FROM workspaces WHERE invite_code = ?', params.code);
  if (!ws) notFound('This invite link is no longer valid');
  q.run('INSERT OR IGNORE INTO members (workspace_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)', ws.id, user.id, 'editor', now());
  broadcast(ws.id, { type: 'meta' });
  return { workspaceId: ws.id };
});
route('PATCH', '/api/workspaces/:ws/members/:uid', ({ user, params, body }) => {
  requireRole(params.ws, user, 'owner');
  if (!ROLES.includes(body.role)) bad('Unknown role');
  if (params.uid === user.id && body.role !== 'owner' && q.get("SELECT COUNT(*) AS c FROM members WHERE workspace_id = ? AND role = 'owner'", params.ws).c < 2) bad('A workspace needs at least one owner');
  q.run('UPDATE members SET role = ? WHERE workspace_id = ? AND user_id = ?', body.role, params.ws, params.uid);
  broadcast(params.ws, { type: 'meta' });
  return { ok: true };
});
route('DELETE', '/api/workspaces/:ws/members/:uid', ({ user, params }) => {
  const self = params.uid === user.id;
  requireRole(params.ws, user, self ? 'viewer' : 'owner');
  const ws = q.get('SELECT personal FROM workspaces WHERE id = ?', params.ws);
  if (ws.personal) bad('You cannot leave your personal workspace');
  const target = roleIn(params.ws, params.uid);
  if (target === 'owner' && q.get("SELECT COUNT(*) AS c FROM members WHERE workspace_id = ? AND role = 'owner'", params.ws).c < 2) bad('Make someone else an owner first');
  q.run('DELETE FROM members WHERE workspace_id = ? AND user_id = ?', params.ws, params.uid);
  q.run('UPDATE notes SET assignee_id = NULL WHERE workspace_id = ? AND assignee_id = ?', params.ws, params.uid);
  broadcast(params.ws, { type: 'meta' });
  return { ok: true };
});

route('GET', '/api/workspaces/:ws/data', ({ user, params }) => {
  const role = requireRole(params.ws, user);
  const ws = q.get('SELECT id, name, icon, color, personal, owner_id FROM workspaces WHERE id = ?', params.ws);
  return {
    workspace: { ...ws, role },
    members: q.all('SELECT u.id, u.name, u.email, u.color, u.icon, m.role FROM members m JOIN users u ON u.id = m.user_id WHERE m.workspace_id = ? ORDER BY m.joined_at', params.ws),
    folders: q.all('SELECT id, parent_id, name, color, icon, position FROM folders WHERE workspace_id = ? ORDER BY position, created_at', params.ws),
    categories: q.all('SELECT id, name, color, icon, position FROM categories WHERE workspace_id = ? ORDER BY position', params.ws),
    tags: q.all('SELECT id, name, color FROM tags WHERE workspace_id = ? ORDER BY name COLLATE NOCASE', params.ws),
    notes: attachTags(q.all(`SELECT ${NOTE_COLS} FROM notes n WHERE n.workspace_id = ? ORDER BY n.updated_at DESC`, params.ws)),
  };
});

// --- folders / categories / tags (same shape) ---
function crudFor(table, kind, fields) {
  route('POST', `/api/workspaces/:ws/${table}`, ({ user, params, body }) => {
    requireRole(params.ws, user, 'editor');
    const row = { id: id(), workspace_id: params.ws };
    for (const [f, clean] of Object.entries(fields)) row[f] = clean(body[f], params.ws);
    if (!row.name) bad(`Give the ${kind} a name`);
    if ('position' in fields && body.position == null) row.position = (q.get(`SELECT MAX(position) AS m FROM ${table} WHERE workspace_id = ?`, params.ws).m ?? -1) + 1;
    if (table === 'folders') row.created_at = now();
    const cols = Object.keys(row);
    q.run(`INSERT INTO ${table} (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`, ...cols.map((c) => row[c]));
    broadcast(params.ws, { type: 'meta' });
    const { workspace_id, ...out } = row; return out;
  });
  route('PATCH', `/api/${table}/:rid`, ({ user, params, body }) => {
    const row = q.get(`SELECT workspace_id FROM ${table} WHERE id = ?`, params.rid) || notFound();
    requireRole(row.workspace_id, user, 'editor');
    for (const [f, clean] of Object.entries(fields)) {
      if (body[f] === undefined) continue;
      const v = clean(body[f], row.workspace_id);
      if (f === 'name' && !v) bad('Name cannot be empty');
      if (f === 'parent_id' && v) {
        // Prevent moving a folder inside itself.
        let p = v; while (p) { if (p === params.rid) bad('A folder cannot be moved inside itself'); p = q.get('SELECT parent_id FROM folders WHERE id = ?', p)?.parent_id; }
      }
      q.run(`UPDATE ${table} SET ${f} = ? WHERE id = ?`, v, params.rid);
    }
    broadcast(row.workspace_id, { type: 'meta' });
    return { ok: true };
  });
  route('DELETE', `/api/${table}/:rid`, ({ user, params }) => {
    const row = q.get(`SELECT workspace_id FROM ${table} WHERE id = ?`, params.rid) || notFound();
    requireRole(row.workspace_id, user, 'editor');
    q.run(`DELETE FROM ${table} WHERE id = ?`, params.rid);
    broadcast(row.workspace_id, { type: 'meta', notes: true });
    return { ok: true };
  });
}
const name = (v) => str(v, 60).trim();
crudFor('folders', 'folder', { name, color: (v) => color(v), icon: (v) => str(v, 16) || '📁', position: (v) => Number(v) || 0, parent_id: (v, ws) => belongs('folders', v, ws) });
crudFor('categories', 'category', { name, color: (v) => color(v, 'blue'), icon: (v) => str(v, 16), position: (v) => Number(v) || 0 });
crudFor('tags', 'tag', { name: (v) => name(v).replace(/^#/, ''), color: (v) => color(v) });

// --- notes ---
route('POST', '/api/workspaces/:ws/notes', ({ user, params, body }) => {
  requireRole(params.ws, user, 'editor');
  const noteId = clientId(body.id) || id();
  const existing = q.get('SELECT workspace_id, created_by FROM notes WHERE id = ?', noteId);
  if (existing) {
    if (existing.workspace_id === params.ws && existing.created_by === user.id) return { ...noteSummary(noteId), alreadyExisted: true }; // already received
    throw new HttpError(409, 'A note with that id already exists');
  }
  const blocks = Array.isArray(body.content) ? body.content : [];
  const d = derive(blocks);
  const assignee = body.assignee_id && roleIn(params.ws, body.assignee_id) ? body.assignee_id : null;
  const task = tasks.plan(null, body, user, assignee);
  q.tx(() => {
    q.run(`INSERT INTO notes (id, workspace_id, folder_id, category_id, title, icon, color, content, plain_text, word_count, todo_done, todo_total, cover,
      priority, status, video_type, publish_date, due_date, assignee_id, created_by, updated_by, created_at, updated_at, content_at, content_by, pinned, archived)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    noteId, params.ws, belongs('folders', body.folder_id, params.ws), belongs('categories', body.category_id, params.ws),
    str(body.title, 300), str(body.icon, 16), body.color ? color(body.color) : '', JSON.stringify(blocks), d.plain, d.words, d.done, d.total, d.cover,
    Math.max(0, Math.min(4, Number(body.priority) || 0)), STATUSES.includes(body.status) ? body.status : null,
    VIDEO_TYPES.includes(body.video_type) ? body.video_type : null, dateStr(body.publish_date), dateStr(body.due_date),
    assignee, user.id, user.id, now(), now(), now(), user.id, body.pinned ? 1 : 0, body.archived ? 1 : 0);
    for (const t of Array.isArray(body.tags) ? body.tags : []) { belongs('tags', t, params.ws); q.run('INSERT OR IGNORE INTO note_tags (note_id, tag_id) VALUES (?, ?)', noteId, t); }
    saveTask(noteId, task);
  });
  const s = noteSummary(noteId);
  broadcast(params.ws, { type: 'note', note: s, by: user.id });
  tasks.after(noteId, user, task);
  return s;
});

route('GET', '/api/notes/:id', ({ user, params }) => {
  loadNote(params.id, user);
  const n = q.get('SELECT content FROM notes WHERE id = ?', params.id);
  const s = noteSummary(params.id);
  s.content = JSON.parse(n.content);
  return s;
});

route('PATCH', '/api/notes/:id', async ({ user, params, body }) => {
  const cur = q.get('SELECT version, content, content_by, updated_by, assignee_id, task_at, task_by, task_done_at FROM notes WHERE id = ?', params.id);
  // Someone who can only view may still tick a task that was given to them.
  const tickOwn = !!cur?.task_at && cur.assignee_id === user.id && Object.keys(body).every((k) => k === 'task_done');
  const { wsId } = loadNote(params.id, user, tickOwn ? 'viewer' : 'editor');
  const sets = []; const vals = [];
  const set = (col, v) => { sets.push(`${col} = ?`); vals.push(v); };
  let targetWs = wsId;
  if (body.workspace_id && body.workspace_id !== wsId) {
    requireRole(body.workspace_id, user, 'editor');
    targetWs = body.workspace_id;
    set('workspace_id', targetWs); set('folder_id', null); set('category_id', null); set('assignee_id', null);
  }
  if (body.title !== undefined) set('title', str(body.title, 300));
  if (body.icon !== undefined) set('icon', str(body.icon, 16));
  if (body.color !== undefined) set('color', body.color ? color(body.color) : '');
  if (targetWs === wsId) {
    if (body.folder_id !== undefined) set('folder_id', belongs('folders', body.folder_id, wsId));
    if (body.category_id !== undefined) set('category_id', belongs('categories', body.category_id, wsId));
    if (body.assignee_id !== undefined) set('assignee_id', body.assignee_id ? (roleIn(wsId, body.assignee_id) ? body.assignee_id : bad('That person is not in this workspace')) : null);
  }
  if (body.priority !== undefined) set('priority', Math.max(0, Math.min(4, Number(body.priority) || 0)));
  if (body.status !== undefined) set('status', STATUSES.includes(body.status) ? body.status : null);
  if (body.video_type !== undefined) set('video_type', VIDEO_TYPES.includes(body.video_type) ? body.video_type : null);
  if (body.publish_date !== undefined) set('publish_date', dateStr(body.publish_date));
  if (body.due_date !== undefined) set('due_date', dateStr(body.due_date));
  if (body.pinned !== undefined) set('pinned', body.pinned ? 1 : 0);
  if (body.archived !== undefined) set('archived', body.archived ? 1 : 0);
  const assignee = targetWs !== wsId ? null : body.assignee_id !== undefined ? body.assignee_id || null : cur.assignee_id;
  const task = tasks.plan(cur, body, user, assignee);
  for (const [k, v] of Object.entries(task.set)) set(k, v);
  let next = null; let conflictCopy = null;
  if (body.content !== undefined) {
    if (!Array.isArray(body.content)) bad('Content must be a list of blocks');
    const text = JSON.stringify(body.content);
    // Same text as we already have (for example a save that is sent again after a lost connection): nothing to do.
    if (text !== cur.content) {
      if (body.baseVersion != null && Number(body.baseVersion) !== cur.version && !body.force) {
        const by = q.get('SELECT name FROM users WHERE id = ?', cur.content_by || cur.updated_by);
        if (body.onConflict !== 'copy') throw Object.assign(new HttpError(409, `${by?.name || 'Someone'} changed this note while you were editing`), { extra: { version: cur.version } });
        conflictCopy = { id: clientId(body.copyId) || id(), blocks: body.content, by: by?.name || 'someone' };
      } else next = { ...derive(body.content), text };
    }
  }
  if (next) {
    set('content', next.text); set('plain_text', next.plain); set('word_count', next.words);
    set('todo_done', next.done); set('todo_total', next.total); set('cover', next.cover); set('version', cur.version + 1);
    set('content_at', now()); set('content_by', user.id);
  }
  q.tx(() => {
    if (next) keepVersionIfDue(params.id, user.id, next, !!(body.force || body.keepVersion));
    if (sets.length) {
      set('updated_at', now()); set('updated_by', user.id);
      q.run(`UPDATE notes SET ${sets.join(', ')} WHERE id = ?`, ...vals, params.id);
    }
    if (targetWs !== wsId) { q.run('DELETE FROM note_tags WHERE note_id = ?', params.id); shareUploads(next?.text ?? cur.content, targetWs, user); }
    else if (Array.isArray(body.tags)) {
      q.run('DELETE FROM note_tags WHERE note_id = ?', params.id);
      for (const t of body.tags) { belongs('tags', t, wsId); q.run('INSERT OR IGNORE INTO note_tags (note_id, tag_id) VALUES (?, ?)', params.id, t); }
      q.run('UPDATE notes SET updated_at = ?, updated_by = ? WHERE id = ?', now(), user.id, params.id);
    }
  });
  const s = noteSummary(params.id);
  if (targetWs !== wsId) broadcast(wsId, { type: 'note-removed', id: params.id, by: user.id });
  broadcast(targetWs, { type: 'note', note: s, by: user.id, contentChanged: !!next });
  tasks.after(params.id, user, task);
  if (conflictCopy) {
    // Both people changed the text. Theirs stays in the note, yours becomes a note next to it.
    const copy = await callRoute('POST', `/api/workspaces/${targetWs}/notes`, user, {
      id: conflictCopy.id, title: `${s.title || 'Untitled'} (${user.name.split(' ')[0]}'s version)`.slice(0, 300), icon: s.icon, content: conflictCopy.blocks,
      folder_id: s.folder_id, category_id: s.category_id, tags: s.tags,
    });
    return { ...s, conflictCopy: copy, conflictWith: conflictCopy.by };
  }
  return s;
});

route('POST', '/api/notes/:id/duplicate', ({ user, params }) => {
  const { wsId } = loadNote(params.id, user, 'editor');
  const src = q.get('SELECT * FROM notes WHERE id = ?', params.id);
  const newId = id();
  q.tx(() => {
    q.run(`INSERT INTO notes (id, workspace_id, folder_id, category_id, title, icon, color, content, plain_text, word_count, todo_done, todo_total, cover,
      priority, status, video_type, publish_date, due_date, assignee_id, created_by, updated_by, created_at, updated_at, content_at, content_by)
      SELECT ?, workspace_id, folder_id, category_id, title || ' (copy)', icon, color, content, plain_text, word_count, todo_done, todo_total, cover,
      priority, status, video_type, publish_date, due_date, assignee_id, ?, ?, ?, ?, ?, ? FROM notes WHERE id = ?`, newId, user.id, user.id, now(), now(), now(), user.id, src.id);
    q.run('INSERT INTO note_tags (note_id, tag_id) SELECT ?, tag_id FROM note_tags WHERE note_id = ?', newId, src.id);
  });
  const s = noteSummary(newId);
  broadcast(wsId, { type: 'note', note: s, by: user.id });
  return s;
});

route('DELETE', '/api/notes/:id', ({ user, params, url }) => {
  const { wsId } = loadNote(params.id, user, 'editor');
  if (url.searchParams.get('permanent') === '1') {
    q.run('DELETE FROM notes WHERE id = ?', params.id);
    broadcast(wsId, { type: 'note-removed', id: params.id, by: user.id });
    return { ok: true };
  }
  q.run('UPDATE notes SET trashed_at = ?, pinned = 0, updated_at = ?, updated_by = ? WHERE id = ?', now(), now(), user.id, params.id);
  const s = noteSummary(params.id);
  broadcast(wsId, { type: 'note', note: s, by: user.id });
  return s;
});
route('POST', '/api/notes/:id/restore', ({ user, params }) => {
  const { wsId } = loadNote(params.id, user, 'editor');
  q.run('UPDATE notes SET trashed_at = NULL, updated_at = ? WHERE id = ?', now(), params.id);
  const s = noteSummary(params.id);
  broadcast(wsId, { type: 'note', note: s, by: user.id });
  return s;
});
route('DELETE', '/api/workspaces/:ws/trash', ({ user, params }) => {
  requireRole(params.ws, user, 'editor');
  q.run('DELETE FROM notes WHERE workspace_id = ? AND trashed_at IS NOT NULL', params.ws);
  broadcast(params.ws, { type: 'meta', notes: true });
  return { ok: true };
});

route('GET', '/api/workspaces/:ws/search', ({ user, params, url }) => {
  requireRole(params.ws, user);
  const term = str(url.searchParams.get('q'), 100).trim();
  if (!term) return [];
  const like = '%' + term.replace(/[\\%_]/g, (c) => '\\' + c) + '%';
  const rows = q.all(`SELECT n.id, n.plain_text FROM notes n WHERE n.workspace_id = ? AND n.trashed_at IS NULL
    AND (n.title LIKE ? ESCAPE '\\' OR n.plain_text LIKE ? ESCAPE '\\') ORDER BY n.updated_at DESC LIMIT 50`, params.ws, like, like);
  return rows.map((r) => {
    const i = r.plain_text.toLowerCase().indexOf(term.toLowerCase());
    const snippet = i < 0 ? r.plain_text.slice(0, 140) : (i > 50 ? '…' : '') + r.plain_text.slice(Math.max(0, i - 50), i + term.length + 90);
    return { id: r.id, snippet: snippet.replace(/\s+/g, ' ') };
  });
});

// --- version history ---
// Versions stay with the workspace they were written in, so moving a note into a team doesn't reveal older private drafts.
route('GET', '/api/notes/:id/history', ({ user, params }) => {
  const { wsId } = loadNote(params.id, user, 'editor');
  return q.all(`SELECT v.id, v.title, v.word_count, v.reason, v.written_at, u.name, u.color, u.icon FROM note_versions v LEFT JOIN users u ON u.id = v.user_id
    WHERE v.note_id = ? AND v.workspace_id = ? ORDER BY v.saved_at DESC, v.rowid DESC`, params.id, wsId);
});
const loadVersion = (params, wsId) => q.get('SELECT * FROM note_versions WHERE id = ? AND note_id = ? AND workspace_id = ?', params.vid, params.id, wsId) || notFound('That version no longer exists');
route('GET', '/api/notes/:id/history/:vid', ({ user, params }) => {
  const v = loadVersion(params, loadNote(params.id, user, 'editor').wsId);
  return { id: v.id, title: v.title, word_count: v.word_count, written_at: v.written_at, content: JSON.parse(v.content) };
});
// Puts text into the history without touching the note (used when you choose the other person's version).
route('POST', '/api/notes/:id/history', ({ user, params, body }) => {
  loadNote(params.id, user, 'editor');
  if (!Array.isArray(body.content)) bad('Content must be a list of blocks');
  return { id: keepVersion(params.id, { reason: 'set-aside', user: user.id, title: str(body.title, 300), content: JSON.stringify(body.content), words: derive(body.content).words }) };
});
route('POST', '/api/notes/:id/history/:vid/restore', ({ user, params }) => {
  const { wsId } = loadNote(params.id, user, 'editor');
  const v = loadVersion(params, wsId);
  const blocks = JSON.parse(v.content); const d = derive(blocks);
  q.tx(() => {
    keepVersion(params.id);
    q.run(`UPDATE notes SET title = ?, content = ?, plain_text = ?, word_count = ?, todo_done = ?, todo_total = ?, cover = ?, version = version + 1,
      content_at = ?, content_by = ?, updated_at = ?, updated_by = ? WHERE id = ?`, v.title, v.content, d.plain, d.words, d.done, d.total, d.cover, now(), user.id, now(), user.id, params.id);
  });
  const s = noteSummary(params.id);
  broadcast(wsId, { type: 'note', note: s, by: user.id, contentChanged: true });
  return { ...s, content: blocks };
});

// The text of several notes at once, so the app can keep them on the device for offline use.
route('POST', '/api/workspaces/:ws/contents', ({ user, params, body }) => {
  requireRole(params.ws, user);
  const ids = (Array.isArray(body.ids) ? body.ids : []).slice(0, 100).map(String);
  if (!ids.length) return [];
  return q.all(`SELECT id, version, content FROM notes WHERE workspace_id = ? AND id IN (${ids.map(() => '?').join(',')})`, params.ws, ...ids)
    .map((n) => ({ id: n.id, version: n.version, content: JSON.parse(n.content) }));
});

// --- notifications ---
route('GET', '/api/notifications', ({ user }) => tasks.list(user.id));
route('POST', '/api/notifications/read', ({ user, body }) => tasks.markRead(user.id, { noteId: body.noteId }));
route('GET', '/api/push', ({ user }) => ({ key: push.publicKey(), devices: push.devices(user.id).map((d) => ({ device: d.device, created_at: d.created_at })) }));
route('POST', '/api/push/subscribe', ({ user, body }) => { if (!push.subscribe(user.id, body)) bad('This browser uses a notification service that is not supported'); return { ok: true }; });
route('POST', '/api/push/unsubscribe', ({ user, body }) => { push.unsubscribe(user.id, body.endpoint); return { ok: true }; });
route('POST', '/api/push/test', async ({ user, body }) => {
  rateLimit(`push:${user.id}`, 10, 60000);
  const out = await push.send(user.id, { title: '🔔 Notifications are on', body: 'You will be told here when someone gives you a task.', url: '/tasks', tag: 'test', test: true }, String(body.endpoint || '') || undefined);
  if (!out.length) bad('Notifications are not switched on for this device');
  if (out.every(Boolean)) throw new HttpError(502, `The notification could not be sent: ${out[0]}`);
  return { ok: true };
});

// --- comments ---
route('GET', '/api/notes/:id/comments', ({ user, params }) => {
  loadNote(params.id, user);
  return q.all('SELECT c.id, c.body, c.created_at, c.user_id, u.name, u.color, u.icon FROM comments c LEFT JOIN users u ON u.id = c.user_id WHERE c.note_id = ? ORDER BY c.created_at', params.id);
});
route('POST', '/api/notes/:id/comments', ({ user, params, body }) => {
  const { wsId } = loadNote(params.id, user, 'viewer');
  const text = str(body.body, 5000).trim() || bad('Write something first');
  const cid = clientId(body.id) || id();
  const seen = q.get('SELECT id, body, created_at, user_id, note_id FROM comments WHERE id = ?', cid);
  if (seen) { if (seen.note_id !== params.id || seen.user_id !== user.id) bad('Bad id'); return { ...seen, name: user.name, color: user.color, icon: user.icon }; }
  q.run('INSERT INTO comments (id, note_id, user_id, body, created_at) VALUES (?, ?, ?, ?, ?)', cid, params.id, user.id, text, now());
  broadcast(wsId, { type: 'comment', noteId: params.id, by: user.id });
  return { id: cid, body: text, created_at: now(), user_id: user.id, name: user.name, color: user.color, icon: user.icon };
});
route('DELETE', '/api/comments/:cid', ({ user, params }) => {
  const c = q.get('SELECT c.user_id, c.note_id, n.workspace_id FROM comments c JOIN notes n ON n.id = c.note_id WHERE c.id = ?', params.cid) || notFound();
  const role = requireRole(c.workspace_id, user);
  if (c.user_id !== user.id && role !== 'owner') forbidden('You can only delete your own comments');
  q.run('DELETE FROM comments WHERE id = ?', params.cid);
  broadcast(c.workspace_id, { type: 'comment', noteId: c.note_id, by: user.id });
  return { ok: true };
});

// --- link previews ---
route('GET', '/api/preview', async ({ url }) => getPreview(url.searchParams.get('url') || '', { refresh: url.searchParams.get('refresh') === '1' }));

// --- uploads ---
const UPLOAD_TYPES = {
  'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp', 'image/avif': '.avif',
  'application/pdf': '.pdf', 'video/mp4': '.mp4', 'audio/mpeg': '.mp3', 'text/plain': '.txt',
};
route('POST', '/api/workspaces/:ws/uploads', async ({ req, user, params, url }) => {
  requireRole(params.ws, user, 'editor');
  const mime = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (!UPLOAD_TYPES[mime]) bad('That file type is not supported (images, PDF, MP4, MP3 and text files are)');
  const buf = await readBody(req, UPLOAD_LIMIT);
  if (!buf.length) bad('The file is empty');
  const fid = id(12) + UPLOAD_TYPES[mime];
  fs.writeFileSync(path.join(UPLOAD_DIR, fid), buf);
  q.run('INSERT INTO uploads (id, workspace_id, user_id, filename, mime, size, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    fid, params.ws, user.id, str(url.searchParams.get('name'), 200) || fid, mime, buf.length, now());
  return { url: `/uploads/${fid}`, name: str(url.searchParams.get('name'), 200), size: buf.length, mime };
});

route('GET', '/api/events', ({ req, res, user, url }) => {
  const wsId = url.searchParams.get('ws');
  requireRole(wsId, user);
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no' });
  res.write('retry: 4000\n\n');
  const entry = { res, userId: user.id };
  if (!streams.has(wsId)) streams.set(wsId, new Set());
  streams.get(wsId).add(entry);
  req.on('close', () => { streams.get(wsId)?.delete(entry); });
  return { stream: true };
});

// --- connected apps (Claude and other MCP clients) ---
route('GET', '/api/connections', ({ user }) => q.all(
  'SELECT id, client_name, created_at, last_used_at FROM oauth_tokens WHERE user_id = ? ORDER BY created_at DESC', user.id));
route('DELETE', '/api/connections/:cid', ({ user, params }) => {
  q.run('DELETE FROM oauth_tokens WHERE id = ? AND user_id = ?', params.cid, user.id);
  return { ok: true };
});

// Runs an API route in-process for a signed-in user (used by the MCP connector), so it
// gets exactly the same checks, permissions and live updates as the app itself.
async function callRoute(method, pathWithQuery, user, body = {}) {
  const url = new URL(pathWithQuery, 'http://local');
  const r = routes.find((x) => x.method === method && x.re.test(url.pathname));
  if (!r) notFound('Unknown endpoint');
  const m = url.pathname.match(r.re);
  const params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
  const out = await r.handler({ req: { headers: {}, socket: {} }, res: null, user, params, body, url });
  return out && out.data !== undefined && (out.headers || out.status) ? out.data : out;
}

const oauth = require('./oauth')({ q, verifyPassword, currentUser, rateLimit, clientIp, HttpError, APP_NAME, parseCookies });
const mcp = require('./mcp')({ callRoute, listWorkspaces, oauth, APP_NAME, VERSION });

// ---------- static files ----------
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8',
};
const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'x-frame-options': 'SAMEORIGIN',
  'content-security-policy': "default-src 'self'; img-src 'self' data: blob: https: http:; media-src 'self' blob:; frame-src https://www.youtube-nocookie.com https://www.youtube.com https://player.vimeo.com; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'self'",
};

// The app's code is served from an address that changes whenever the code does (/v/<build>/js/app.js), so neither a
// browser nor a proxy such as Cloudflare can keep showing an old version, whatever its cache settings are.
const CODE = ['css', 'js'].flatMap((dir) => fs.readdirSync(path.join(PUBLIC_DIR, dir)).sort().map((f) => `/${dir}/${f}`));
const BUILD = `${VERSION}-${CODE.reduce((h, f) => h.update(f).update(fs.readFileSync(path.join(PUBLIC_DIR, f))), crypto.createHash('sha256')).digest('hex').slice(0, 8)}`;
const INDEX = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8').replace(/"\/(js|css)\//g, `"/v/${BUILD}/$1/`);
const WORKER = fs.readFileSync(path.join(PUBLIC_DIR, 'sw.js'), 'utf8').replace("'__BUILD__'", JSON.stringify(BUILD)).replace("'__CODE__'", JSON.stringify(CODE.filter((f) => /\.(js|css)$/.test(f))));
function serveText(req, res, type, body, extraHeaders = {}) {
  res.writeHead(200, { ...SECURITY_HEADERS, 'content-type': type, 'cache-control': 'no-store', 'content-length': Buffer.byteLength(body), ...extraHeaders });
  res.end(req.method === 'HEAD' ? undefined : body);
}

function serveFile(req, res, file, extraHeaders = {}) {
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404); res.end('Not found'); return; }
    const etag = `"${st.size.toString(16)}-${st.mtimeMs.toString(16)}"`;
    const headers = { ...SECURITY_HEADERS, etag, 'cache-control': 'no-cache', 'content-type': MIME[path.extname(file)] || 'application/octet-stream', ...extraHeaders };
    if (req.headers['if-none-match'] === etag) { res.writeHead(304, headers); res.end(); return; }
    headers['content-length'] = st.size;
    res.writeHead(200, headers);
    if (req.method === 'HEAD') res.end(); else fs.createReadStream(file).pipe(res);
  });
}

function serveUpload(req, res, user, fid) {
  const up = q.get('SELECT workspace_id, mime, filename FROM uploads WHERE id = ?', fid);
  if (!up || !user || !canSeeUpload(fid, up.workspace_id, user.id)) { res.writeHead(404); res.end('Not found'); return; }
  const inline = /^(image|video|audio)\//.test(up.mime) || up.mime === 'application/pdf';
  serveFile(req, res, path.join(UPLOAD_DIR, path.basename(fid)), {
    'content-type': up.mime, 'cache-control': 'private, max-age=31536000, immutable',
    'content-disposition': `${inline ? 'inline' : 'attachment'}; filename="${up.filename.replace(/[^\w.\- ]/g, '_')}"`,
    'content-security-policy': "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; sandbox",
  });
}

// ---------- server ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://local');
  const p = decodeURIComponent(url.pathname);
  try {
    if (p === '/mcp' || p === '/mcp/') return await mcp.handle(req, res);
    if ((p.startsWith('/oauth/') || p.startsWith('/.well-known/')) && await oauth.handle(req, res, url)) return;
    if (p.startsWith('/api/')) {
      const user = currentUser(req);
      const r = routes.find((x) => x.method === req.method && x.re.test(p));
      if (!r) notFound('Unknown endpoint');
      if (r.auth && !user) throw new HttpError(401, 'Please sign in');
      if (req.method !== 'GET' && req.headers['x-requested-with'] !== 'studio-notes') forbidden('Missing request header');
      const m = p.match(r.re);
      const params = Object.fromEntries(r.keys.map((k, i) => [k, m[i + 1]]));
      const isUpload = r.rawBody || r.re.source.includes('uploads');
      const body = ['POST', 'PATCH', 'PUT', 'DELETE'].includes(req.method) && !isUpload ? await readJson(req) : {};
      const out = await r.handler({ req, res, user, params, body, url });
      if (out && out.stream) return;
      if (out && out.data !== undefined && (out.headers || out.status)) send(res, out.status || 200, out.data, out.headers);
      else send(res, 200, out ?? { ok: true });
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); res.end(); return; }
    if (p.startsWith('/uploads/')) return serveUpload(req, res, currentUser(req), p.slice(9));
    if (p === '/healthz') { res.writeHead(200); res.end('ok'); return; }
    if (p === '/sw.js') return serveText(req, res, MIME['.js'], WORKER, { 'service-worker-allowed': '/' });
    const code = p.match(/^\/v\/([\w.-]+)(\/(?:js|css)\/[\w.-]+)$/);
    if (code) return serveFile(req, res, path.join(PUBLIC_DIR, code[2]), { 'cache-control': code[1] === BUILD ? 'public, max-age=31536000, immutable' : 'no-store' });
    const file = path.normalize(path.join(PUBLIC_DIR, p));
    if (!file.startsWith(PUBLIC_DIR)) { res.writeHead(400); res.end(); return; }
    if (p !== '/' && p !== '/index.html' && fs.existsSync(file) && fs.statSync(file).isFile()) {
      return serveFile(req, res, file);
    }
    // Single-page app: every other path renders the app shell.
    return serveText(req, res, MIME['.html'], INDEX);
  } catch (e) {
    const status = e.status || 500;
    if (status === 500) console.error(e);
    if (!res.headersSent) send(res, status, { error: status === 500 ? 'Something went wrong on the server' : e.message, ...(e.extra || {}) });
    else res.end();
  }
});

// Housekeeping: expired sessions and trash older than 30 days.
function cleanup() {
  q.run('DELETE FROM sessions WHERE expires_at < ?', now());
  q.run('DELETE FROM oauth_tokens WHERE refresh_expires < ?', now());
  q.run('DELETE FROM notes WHERE trashed_at IS NOT NULL AND trashed_at < ?', now() - 30 * 864e5);
  q.run('DELETE FROM notifications WHERE created_at < ?', now() - 60 * 864e5);
  q.run('DELETE FROM link_previews WHERE fetched_at < ?', now() - 30 * 864e5);
}
cleanup();
setInterval(cleanup, 6 * 3600 * 1000).unref();
backups.start();
tasks.start();

server.requestTimeout = 2 * 3600 * 1000; // large imports on slow connections
server.listen(PORT, () => console.log(`${APP_NAME} running on http://0.0.0.0:${PORT} (data in ${DATA_DIR})`));
process.on('SIGTERM', () => server.close(() => process.exit(0)));
process.on('SIGINT', () => process.exit(0));
