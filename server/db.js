'use strict';
// SQLite storage using Node's built-in driver (no native modules to compile).
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { snapshot, backupDir } = require('./backup');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(path.join(DATA_DIR, 'uploads'), { recursive: true });

// If the server stopped in the middle of an import, the old database is still here.
const DB_FILE = path.join(DATA_DIR, 'studio-notes.db');
if (!fs.existsSync(DB_FILE) && fs.existsSync(`${DB_FILE}.old`)) fs.renameSync(`${DB_FILE}.old`, DB_FILE);
let db;

const MIGRATIONS = [
  `
  CREATE TABLE users (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE COLLATE NOCASE,
    name TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    color TEXT NOT NULL DEFAULT 'blue',
    is_admin INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE sessions (
    token TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );
  CREATE TABLE workspaces (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    icon TEXT NOT NULL DEFAULT '🎬',
    color TEXT NOT NULL DEFAULT 'red',
    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    invite_code TEXT NOT NULL UNIQUE,
    personal INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE members (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role TEXT NOT NULL DEFAULT 'editor',
    joined_at INTEGER NOT NULL,
    PRIMARY KEY (workspace_id, user_id)
  );
  CREATE TABLE folders (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    parent_id TEXT REFERENCES folders(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    color TEXT NOT NULL DEFAULT 'gray',
    icon TEXT NOT NULL DEFAULT '📁',
    position REAL NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE categories (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    color TEXT NOT NULL DEFAULT 'blue',
    icon TEXT NOT NULL DEFAULT '',
    position REAL NOT NULL DEFAULT 0
  );
  CREATE TABLE tags (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    color TEXT NOT NULL DEFAULT 'gray'
  );
  CREATE TABLE notes (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    folder_id TEXT REFERENCES folders(id) ON DELETE SET NULL,
    category_id TEXT REFERENCES categories(id) ON DELETE SET NULL,
    title TEXT NOT NULL DEFAULT '',
    icon TEXT NOT NULL DEFAULT '',
    color TEXT NOT NULL DEFAULT '',
    content TEXT NOT NULL DEFAULT '[]',
    plain_text TEXT NOT NULL DEFAULT '',
    word_count INTEGER NOT NULL DEFAULT 0,
    todo_done INTEGER NOT NULL DEFAULT 0,
    todo_total INTEGER NOT NULL DEFAULT 0,
    cover TEXT NOT NULL DEFAULT '',
    priority INTEGER NOT NULL DEFAULT 0,
    status TEXT,
    video_type TEXT,
    publish_date TEXT,
    due_date TEXT,
    assignee_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    pinned INTEGER NOT NULL DEFAULT 0,
    archived INTEGER NOT NULL DEFAULT 0,
    trashed_at INTEGER,
    created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    updated_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    version INTEGER NOT NULL DEFAULT 1
  );
  CREATE INDEX notes_ws ON notes(workspace_id, updated_at);
  CREATE TABLE note_tags (
    note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
    tag_id TEXT NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
    PRIMARY KEY (note_id, tag_id)
  );
  CREATE TABLE comments (
    id TEXT PRIMARY KEY,
    note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
    user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    body TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE link_previews (
    url TEXT PRIMARY KEY,
    data TEXT NOT NULL,
    fetched_at INTEGER NOT NULL
  );
  CREATE TABLE uploads (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    filename TEXT NOT NULL,
    mime TEXT NOT NULL,
    size INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
  `,
  // 2: Claude / MCP connector sign-in (OAuth). Only adds tables; existing data is untouched.
  `
  CREATE TABLE oauth_clients (
    client_id TEXT PRIMARY KEY,
    name TEXT NOT NULL DEFAULT '',
    redirect_uris TEXT NOT NULL,
    secret_hash TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE oauth_tokens (
    id TEXT PRIMARY KEY,
    client_id TEXT NOT NULL,
    client_name TEXT NOT NULL DEFAULT '',
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    access_hash TEXT NOT NULL UNIQUE,
    access_expires INTEGER NOT NULL,
    refresh_hash TEXT NOT NULL UNIQUE,
    refresh_expires INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER
  );
  CREATE INDEX oauth_tokens_user ON oauth_tokens(user_id);
  `,
  // 3: version history, and pictures that follow a note to another workspace. Only adds things.
  `
  ALTER TABLE notes ADD COLUMN content_at INTEGER;
  ALTER TABLE notes ADD COLUMN content_by TEXT;
  UPDATE notes SET content_at = updated_at, content_by = updated_by;
  CREATE TABLE note_versions (
    id TEXT PRIMARY KEY,
    note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
    workspace_id TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    content TEXT NOT NULL,
    word_count INTEGER NOT NULL DEFAULT 0,
    reason TEXT NOT NULL DEFAULT '',
    user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    written_at INTEGER NOT NULL,
    saved_at INTEGER NOT NULL
  );
  CREATE INDEX note_versions_note ON note_versions(note_id, saved_at);
  CREATE TABLE upload_shares (
    upload_id TEXT NOT NULL REFERENCES uploads(id) ON DELETE CASCADE,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    PRIMARY KEY (upload_id, workspace_id)
  );
  `,
  // 4: an emoji or small picture for each person.
  `ALTER TABLE users ADD COLUMN icon TEXT NOT NULL DEFAULT '';`,
  // 5: tasks, notifications and the devices that receive them.
  `
  ALTER TABLE notes ADD COLUMN task_at INTEGER;
  ALTER TABLE notes ADD COLUMN task_by TEXT;
  ALTER TABLE notes ADD COLUMN task_done_at INTEGER;
  ALTER TABLE notes ADD COLUMN task_done_by TEXT;
  ALTER TABLE notes ADD COLUMN task_remind_at INTEGER;
  CREATE INDEX notes_remind ON notes(task_remind_at) WHERE task_remind_at IS NOT NULL;
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE notifications (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
    type TEXT NOT NULL,
    actor_id TEXT,
    created_at INTEGER NOT NULL,
    read_at INTEGER
  );
  CREATE INDEX notifications_user ON notifications(user_id, created_at);
  CREATE INDEX notifications_note ON notifications(note_id);
  CREATE TABLE push_devices (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    endpoint TEXT NOT NULL UNIQUE,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    device TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    last_ok INTEGER
  );
  CREATE INDEX push_devices_user ON push_devices(user_id);
  `,
];

const cache = new Map(); // prepared statements
function open() {
  cache.clear();
  db = new DatabaseSync(DB_FILE);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  db.exec('CREATE TABLE IF NOT EXISTS schema_version (v INTEGER NOT NULL)');
  let current = db.prepare('SELECT v FROM schema_version').get();
  if (!current) { db.prepare('INSERT INTO schema_version (v) VALUES (0)').run(); current = { v: 0 }; }
  // Before upgrading an existing database, keep a copy of it exactly as it was.
  if (current.v > 0 && current.v < MIGRATIONS.length) {
    try { console.log('Upgrading the database. Copy of the old one:', snapshot(db, backupDir(DATA_DIR), `before-upgrade-v${current.v}`)); }
    catch (e) { console.error('Could not save a copy before upgrading:', e.message); }
  }
  for (let i = current.v; i < MIGRATIONS.length; i++) {
    db.exec('BEGIN');
    try {
      db.exec(MIGRATIONS[i]);
      db.prepare('UPDATE schema_version SET v = ?').run(i + 1);
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  }
}
open();

// Swaps in another (already checked) database file while the app keeps running. Puts the old one back if it won't open.
function replaceWith(file) {
  const old = `${DB_FILE}.old`; const clear = () => { for (const x of ['-wal', '-shm']) fs.rmSync(DB_FILE + x, { force: true }); };
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); db.close(); clear();
  fs.renameSync(DB_FILE, old);
  try { fs.renameSync(file, DB_FILE); open(); } catch (e) {
    try { db.close(); } catch { /* not open */ }
    clear(); fs.renameSync(old, DB_FILE); open(); throw e;
  }
  fs.rmSync(old, { force: true });
}

// Small helpers so route code stays readable.
function stmt(sql) {
  let s = cache.get(sql);
  if (!s) { s = db.prepare(sql); cache.set(sql, s); }
  return s;
}
const q = {
  get: (sql, ...p) => stmt(sql).get(...p),
  all: (sql, ...p) => stmt(sql).all(...p),
  run: (sql, ...p) => stmt(sql).run(...p),
  tx(fn) {
    db.exec('BEGIN');
    try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; }
  },
};

module.exports = { get db() { return db; }, q, DATA_DIR, replaceWith, newest: MIGRATIONS.length };
