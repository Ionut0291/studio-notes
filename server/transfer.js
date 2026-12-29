'use strict';
// Export everything (database + pictures) as one .tar.gz file, and import such a file on any Studio Notes server.
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { pipeline } = require('node:stream/promises');
const { Readable } = require('node:stream');
const { DatabaseSync } = require('node:sqlite');

const DB_NAME = 'studio-notes.db';
const UPLOAD_RE = /^uploads\/([\w-]+\.[a-z0-9]{2,5})$/;
const BLOCK = 512;

// ---------- a very small tar writer and reader (regular files only) ----------
function tarHeader(name, size, mtime) {
  const b = Buffer.alloc(BLOCK);
  b.write(name, 0, 100); b.write('0000644\0', 100); b.write('0000000\0', 108); b.write('0000000\0', 116);
  b.write(size.toString(8).padStart(11, '0') + '\0', 124); b.write(Math.floor(mtime / 1000).toString(8).padStart(11, '0') + '\0', 136);
  b.write('        ', 148); b.write('0', 156); b.write('ustar\0' + '00', 257);
  let sum = 0; for (const x of b) sum += x;
  b.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
  return b;
}
async function* tar(files) {
  for (const { name, file } of files) {
    const st = fs.statSync(file); let sent = 0;
    yield tarHeader(name, st.size, st.mtimeMs);
    for await (const chunk of fs.createReadStream(file)) { sent += chunk.length; yield chunk; }
    if (sent !== st.size) throw new Error(`${name} changed while it was being exported`);
    if (st.size % BLOCK) yield Buffer.alloc(BLOCK - (st.size % BLOCK));
  }
  yield Buffer.alloc(BLOCK * 2);
}
// Calls accept(name) for each file; it returns where to write it, or null to skip it.
async function untar(source, accept) {
  let buf = Buffer.alloc(0); let fd = null; let left = 0; let pad = 0; let done = false;
  try {
    for await (const chunk of source) {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      while (buf.length && !done) {
        if (left > 0) {
          const part = buf.subarray(0, left); if (fd !== null) fs.writeSync(fd, part);
          left -= part.length; buf = buf.subarray(part.length);
          if (!left && fd !== null) { fs.closeSync(fd); fd = null; }
        } else if (pad > 0) { const n = Math.min(pad, buf.length); pad -= n; buf = buf.subarray(n); } else {
          if (buf.length < BLOCK) break;
          const h = buf.subarray(0, BLOCK); buf = buf.subarray(BLOCK);
          if (h.every((x) => x === 0)) { done = true; break; }
          let sum = 0; for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 32 : h[i];
          const text = (a, b) => h.toString('utf8', a, b).split('\0')[0].trim();
          if (parseInt(text(148, 156), 8) !== sum) throw new Error('damaged');
          const size = parseInt(text(124, 136), 8) || 0; const type = String.fromCharCode(h[156] || 48);
          left = size; pad = (BLOCK - (size % BLOCK)) % BLOCK;
          const to = type === '0' ? accept(text(0, 100)) : null;
          if (to) { fd = fs.openSync(to, 'w'); if (!size) { fs.closeSync(fd); fd = null; } }
        }
      }
    }
    if (left > 0 || !done) throw new Error('incomplete');
  } finally { if (fd !== null) fs.closeSync(fd); }
}

// Nobody stays signed in through an export, so the file holds no usable sign-in keys.
function removeSessions(file) {
  const d = new DatabaseSync(file);
  try {
    d.exec('PRAGMA journal_mode = DELETE; PRAGMA secure_delete = ON;');
    const has = (t) => d.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?").get(t);
    for (const t of ['sessions', 'oauth_tokens', 'push_devices']) if (has(t)) d.exec(`DELETE FROM ${t}`);
    d.exec('VACUUM');
  } finally { d.close(); }
}

function createTransfer({ database, dataDir, snapshot, backupDir, HttpError }) {
  const bad = (msg) => { throw new HttpError(400, msg); };
  const uploads = path.join(dataDir, 'uploads');
  const tmpDir = () => fs.mkdtempSync(path.join(dataDir, '.transfer-'));
  // Left behind if the server stopped halfway through.
  for (const f of fs.readdirSync(dataDir)) if (f.startsWith('.transfer-')) fs.rmSync(path.join(dataDir, f), { recursive: true, force: true });

  async function exportTo(res, headers) {
    const dir = tmpDir();
    try {
      const file = path.join(dir, DB_NAME);
      database.db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
      removeSessions(file);
      const pictures = fs.readdirSync(uploads).map((f) => ({ name: `uploads/${f}`, file: path.join(uploads, f) })).filter((f) => UPLOAD_RE.test(f.name));
      res.writeHead(200, headers);
      await pipeline(Readable.from(tar([{ name: DB_NAME, file }, ...pictures])), zlib.createGzip({ level: 4 }), res);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }

  let busy = false;
  async function importFrom(req, stillAllowed) {
    if (busy) throw new HttpError(409, 'Another import is already running');
    busy = true; const dir = tmpDir();
    try {
      const raw = path.join(dir, 'upload'); const file = path.join(dir, DB_NAME); const pics = path.join(dir, 'uploads'); fs.mkdirSync(pics);
      try { await pipeline(req, fs.createWriteStream(raw)); } catch (e) { if (e.code === 'ENOSPC') throw new HttpError(507, 'There is not enough free space on the server'); bad('The upload was interrupted. Nothing was changed.'); }
      const head = Buffer.alloc(16); const fd = fs.openSync(raw, 'r'); fs.readSync(fd, head, 0, 16, 0); fs.closeSync(fd);
      let count = 0;
      if (head.toString('latin1') === 'SQLite format 3\0') fs.renameSync(raw, file); // a daily backup: notes without pictures
      else if (head[0] === 0x1f && head[1] === 0x8b) {
        try {
          await pipeline(fs.createReadStream(raw), zlib.createGunzip(), (source) => untar(source, (name) => {
            if (name === DB_NAME) return file;
            const m = name.match(UPLOAD_RE); if (!m) return null;
            count++; return path.join(pics, m[1]);
          }));
        } catch (e) { if (e.code === 'ENOSPC') throw new HttpError(507, 'There is not enough free space on the server'); bad('That file is damaged or incomplete. Nothing was changed.'); }
        fs.rmSync(raw, { force: true });
      }
      if (!fs.existsSync(file)) bad('That is not a Studio Notes export or backup. Nothing was changed.');
      const summary = inspect(file);
      removeSessions(file);
      if (!stillAllowed()) throw new HttpError(403, 'This server is already set up');
      // From here on nothing waits, so no request can get in between.
      if (database.db.prepare('SELECT 1 AS x FROM users LIMIT 1').get()) snapshot(database.db, backupDir(dataDir), 'before-import');
      for (const f of fs.readdirSync(pics)) if (!fs.existsSync(path.join(uploads, f))) fs.renameSync(path.join(pics, f), path.join(uploads, f));
      database.replaceWith(file);
      return { ...summary, pictures: count };
    } finally { busy = false; fs.rmSync(dir, { recursive: true, force: true }); }
  }

  function inspect(file) {
    let d;
    try {
      d = new DatabaseSync(file);
      if (Object.values(d.prepare('PRAGMA quick_check').get())[0] !== 'ok') throw new Error('check');
      const v = d.prepare('SELECT v FROM schema_version').get().v;
      if (v > database.newest) throw new HttpError(400, 'That file comes from a newer version of Studio Notes. Update this server first, then import it.');
      const n = (t) => d.prepare(`SELECT COUNT(*) AS c FROM ${t}`).get().c;
      if (!d.prepare('SELECT 1 AS x FROM users WHERE is_admin = 1').get()) throw new Error('no admin');
      return { users: n('users'), workspaces: n('workspaces'), notes: n('notes') };
    } catch (e) { if (e instanceof HttpError) throw e; return bad('That is not a Studio Notes export or backup, or it is damaged. Nothing was changed.'); } finally { d?.close(); }
  }
  return { exportTo, importFrom };
}
module.exports = { createTransfer };
