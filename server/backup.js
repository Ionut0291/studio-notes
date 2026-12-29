'use strict';
// Daily backups: a consistent copy of the database (SQLite "VACUUM INTO", safe while the app is
// running) plus a mirror of the uploads folder. Everything goes to /data/backups unless BACKUP_DIR is set.
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const DAY = 864e5;
const FILE_RE = /^(studio-notes|before-upgrade|before-import|manual)-[\w.-]+\.db$/;

function backupDir(dataDir) { return process.env.BACKUP_DIR || path.join(dataDir, 'backups'); }

// Local time, so file names match the clock on the wall (set TZ in the container).
function stamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

// Writes a checked copy of the open database and returns its file name.
function snapshot(db, dir, prefix) {
  fs.mkdirSync(dir, { recursive: true });
  let file = `${prefix}-${stamp()}.db`;
  for (let i = 2; fs.existsSync(path.join(dir, file)); i++) file = `${prefix}-${stamp()}-${i}.db`;
  const tmp = path.join(dir, `.${file}.tmp`);
  fs.rmSync(tmp, { force: true });
  try {
    db.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
    const copy = new DatabaseSync(tmp, { readOnly: true });
    let ok; try { ok = Object.values(copy.prepare('PRAGMA quick_check').get())[0]; } finally { copy.close(); }
    if (ok !== 'ok') throw new Error(`The backup did not pass its check: ${ok}`);
    fs.renameSync(tmp, path.join(dir, file));
  } catch (e) { fs.rmSync(tmp, { force: true }); throw e; }
  return file;
}

function createBackups({ database, dataDir }) {
  const dir = backupDir(dataDir);
  const enabled = !/^(0|false|no|off)$/i.test(process.env.BACKUPS || 'true');
  const keep = Math.max(1, Number(process.env.BACKUP_KEEP) || 14);
  let lastError = null;

  function list() {
    let names = []; try { names = fs.readdirSync(dir); } catch { /* no backups yet */ }
    return names.filter((n) => FILE_RE.test(n)).map((name) => {
      const st = fs.statSync(path.join(dir, name));
      return { name, size: st.size, created_at: Math.round(st.mtimeMs), kind: name.startsWith('studio-notes') ? 'daily' : name.startsWith('manual') ? 'manual' : name.startsWith('before-import') ? 'import' : 'upgrade' };
    }).sort((a, b) => b.created_at - a.created_at);
  }

  // Uploads never change once written, so only new files are copied.
  function mirrorUploads() {
    const from = path.join(dataDir, 'uploads'); const to = path.join(dir, 'uploads');
    fs.mkdirSync(to, { recursive: true });
    const have = new Set(fs.readdirSync(to));
    for (const f of fs.readdirSync(from)) {
      if (have.has(f) || !fs.statSync(path.join(from, f)).isFile()) continue;
      const tmp = path.join(to, `.${f}.tmp`);
      fs.copyFileSync(path.join(from, f), tmp);
      fs.renameSync(tmp, path.join(to, f));
    }
  }

  function run(prefix = 'studio-notes') {
    try {
      const file = snapshot(database.db, dir, prefix);
      mirrorUploads();
      for (const kind of ['daily', 'manual', 'upgrade', 'import']) {
        for (const old of list().filter((b) => b.kind === kind).slice(kind === 'daily' || kind === 'manual' ? keep : 5)) fs.rmSync(path.join(dir, old.name), { force: true });
      }
      lastError = null;
      return list().find((b) => b.name === file);
    } catch (e) {
      lastError = { message: e.message, at: Date.now() };
      console.error('Backup failed:', e.message);
      throw e;
    }
  }

  function runIfDue() {
    if (!enabled) return;
    const last = list().find((b) => b.kind === 'daily');
    if (last && Date.now() - last.created_at < DAY - 36e5) return;
    try { run(); console.log('Daily backup saved in', dir); } catch { /* already logged, shown in Settings */ }
  }

  function start() {
    if (!enabled) return;
    setTimeout(runIfDue, 20000).unref();
    setInterval(runIfDue, 36e5).unref();
  }

  const fileFor = (name) => (FILE_RE.test(name) && fs.existsSync(path.join(dir, name)) ? path.join(dir, name) : null);
  return { start, run, list, fileFor, status: () => ({ enabled, keep, dir, lastError, backups: list() }) };
}

module.exports = { createBackups, snapshot, backupDir };
