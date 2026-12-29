'use strict';
// End-to-end checks of the server API on a throw-away data folder. Run with: npm test
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'sn-test-'));
const PORT = 30000 + Math.floor(Math.random() * 20000);
const BASE = `http://127.0.0.1:${PORT}`;
let proc;
async function boot() {
  proc = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(__dirname, '..', 'server', 'index.js')], { env: { ...process.env, DATA_DIR: DATA, PORT }, stdio: ['ignore', 'ignore', 'inherit'] });
  for (let i = 0; i < 100; i++) { try { if ((await fetch(BASE + '/healthz')).ok) return; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 50)); }
  throw new Error('The server did not start');
}
const stop = () => new Promise((r) => { proc.on('exit', r); proc.kill('SIGINT'); });
function person() {
  let cookie = '';
  return async (method, p, body, { status = 200, raw, type } = {}) => {
    const res = await fetch(BASE + p, { method, headers: { 'x-requested-with': 'studio-notes', cookie, ...(raw ? { 'content-type': type } : body ? { 'content-type': 'application/json' } : {}) }, body: raw || (body ? JSON.stringify(body) : undefined) });
    if (res.headers.get('set-cookie')) cookie = res.headers.get('set-cookie').split(';')[0];
    assert.equal(res.status, status, `${method} ${p}: ${res.status}`);
    return /json/.test(res.headers.get('content-type') || '') ? res.json() : res;
  };
}
const p = (text) => [{ id: 'b1', type: 'p', text }];
const words = (n, w = 'word') => p(Array(n).fill(w).join(' '));
const ana = person(); const ben = person(); const eve = person();
let personal; let team; let anaId;

before(async () => {
  await boot();
  anaId = (await ana('POST', '/api/auth/register', { name: 'Ana Owner', email: 'ana@example.com', password: 'password1' })).user.id;
  personal = (await ana('GET', '/api/workspaces'))[0].id;
  team = (await ana('POST', '/api/workspaces', { name: 'Team' })).id;
  const { code } = await ana('GET', `/api/workspaces/${team}/invite`);
  await ben('POST', '/api/auth/register', { name: 'Ben Editor', email: 'ben@example.com', password: 'password1', invite: code });
  await eve('POST', '/api/auth/register', { name: 'Eve Other', email: 'eve@example.com', password: 'password1' });
});
after(async () => { await stop(); fs.rmSync(DATA, { recursive: true, force: true }); });

test('a note sent twice with the same id is one note', async () => {
  const body = { id: 'AAAAbbbb1234', title: 'Offline idea', content: p('hello') };
  await ana('POST', `/api/workspaces/${team}/notes`, body);
  assert.equal((await ana('POST', `/api/workspaces/${team}/notes`, body)).alreadyExisted, true);
  assert.equal((await ana('GET', `/api/workspaces/${team}/data`)).notes.filter((n) => n.title === 'Offline idea').length, 1);
  await ben('POST', `/api/workspaces/${team}/notes`, body, { status: 409 });
  await ana('POST', `/api/workspaces/${team}/notes`, { id: '../../etc' }, { status: 400 });
});

test('sending the same text again is not a clash', async () => {
  const n = await ana('POST', `/api/workspaces/${team}/notes`, { title: 'Repeat', content: p('one') });
  const a = await ana('PATCH', `/api/notes/${n.id}`, { content: p('two'), baseVersion: n.version });
  const b = await ana('PATCH', `/api/notes/${n.id}`, { content: p('two'), baseVersion: n.version, onConflict: 'copy', copyId: 'ZZZZbbbb1234' });
  assert.equal(b.version, a.version); assert.equal(b.conflictCopy, undefined);
});

test('a real clash keeps both, once', async () => {
  const n = await ana('POST', `/api/workspaces/${team}/notes`, { title: 'Script', content: p('start') });
  await ben('PATCH', `/api/notes/${n.id}`, { content: p('from ben'), baseVersion: 1 });
  await ana('PATCH', `/api/notes/${n.id}`, { content: p('from ana'), baseVersion: 1 }, { status: 409 });
  const send = () => ana('PATCH', `/api/notes/${n.id}`, { content: p('from ana'), baseVersion: 1, onConflict: 'copy', copyId: 'COPYbbbb1234' });
  const r = await send(); await send();
  assert.equal(r.conflictWith, 'Ben Editor'); assert.equal(r.conflictCopy.title, "Script (Ana's version)");
  assert.equal((await ana('GET', `/api/notes/${n.id}`)).content[0].text, 'from ben');
  assert.equal((await ana('GET', '/api/notes/COPYbbbb1234')).content[0].text, 'from ana');
  assert.equal((await ana('GET', `/api/workspaces/${team}/data`)).notes.filter((x) => x.title.startsWith('Script (')).length, 1);
});

test('version history: saved when it matters, restorable, private', async () => {
  const n = await ana('POST', `/api/workspaces/${team}/notes`, { title: 'Hist', content: words(40) });
  let v = n.version;
  v = (await ana('PATCH', `/api/notes/${n.id}`, { content: words(41), baseVersion: v })).version;
  v = (await ana('PATCH', `/api/notes/${n.id}`, { content: words(42), baseVersion: v })).version;
  assert.equal((await ana('GET', `/api/notes/${n.id}/history`)).length, 1, 'typing does not fill the history');
  v = (await ana('PATCH', `/api/notes/${n.id}`, { content: p('oops'), baseVersion: v })).version;
  let h = await ana('GET', `/api/notes/${n.id}/history`);
  assert.equal(h.length, 2, 'deleting most of the text keeps the old text'); assert.equal(h[0].word_count, 42);
  await ben('PATCH', `/api/notes/${n.id}`, { content: p('ben here'), baseVersion: v });
  h = await ana('GET', `/api/notes/${n.id}/history`); assert.equal(h.length, 3, 'another person writing keeps the old text');
  const r = await ana('POST', `/api/notes/${n.id}/history/${h.find((x) => x.word_count === 42).id}/restore`);
  assert.equal(r.word_count, 42); assert.equal(r.content[0].text.split(' ').length, 42);
  h = await ana('GET', `/api/notes/${n.id}/history`); assert.equal(h[0].name, 'Ben Editor', 'the text before restoring is kept with its author');
  await eve('GET', `/api/notes/${n.id}/history`, null, { status: 404 });
  await eve('GET', `/api/notes/${n.id}/history/${h[0].id}`, null, { status: 404 });
});

test('"use mine" and "use theirs" both leave the other text in the history', async () => {
  const n = await ana('POST', `/api/workspaces/${team}/notes`, { title: 'Pick', content: p('start') });
  await ben('PATCH', `/api/notes/${n.id}`, { content: p('ben text'), baseVersion: 1 });
  await ana('POST', `/api/notes/${n.id}/history`, { title: 'Pick', content: p('ana set aside') });
  await ana('PATCH', `/api/notes/${n.id}`, { content: p('ana wins'), baseVersion: 1, force: true });
  const h = await ana('GET', `/api/notes/${n.id}/history`);
  const texts = await Promise.all(h.map(async (x) => (await ana('GET', `/api/notes/${n.id}/history/${x.id}`)).content[0].text));
  assert.ok(texts.includes('ben text')); assert.ok(texts.includes('ana set aside'));
});

test('moving a note: pictures open for the team, older private drafts do not', async () => {
  const pic = await ana('POST', `/api/workspaces/${personal}/uploads?name=a.png`, null, { raw: Buffer.from('fake png'), type: 'image/png' });
  const other = await ana('POST', `/api/workspaces/${personal}/uploads?name=b.png`, null, { raw: Buffer.from('private'), type: 'image/png' });
  const n = await ana('POST', `/api/workspaces/${personal}/notes`, { title: 'Move', content: words(30, 'secret') });
  await ana('PATCH', `/api/notes/${n.id}`, { content: [{ id: 'i', type: 'image', src: pic.url }, ...p('clean')], baseVersion: 1 });
  assert.equal((await ana('GET', `/api/notes/${n.id}/history`)).length, 1);
  await ben('GET', pic.url, null, { status: 404 });
  await ana('PATCH', `/api/notes/${n.id}`, { workspace_id: team });
  await ben('GET', pic.url); await ben('GET', other.url, null, { status: 404 }); await eve('GET', pic.url, null, { status: 404 });
  assert.equal((await ben('GET', `/api/notes/${n.id}/history`)).length, 0);
});

test('texts for offline use only come from your own workspaces', async () => {
  const notes = (await ana('GET', `/api/workspaces/${personal}/data`)).notes;
  assert.equal((await ana('POST', `/api/workspaces/${personal}/contents`, { ids: notes.map((n) => n.id) })).length, notes.length);
  await ben('POST', `/api/workspaces/${personal}/contents`, { ids: notes.map((n) => n.id) }, { status: 404 });
  assert.equal((await ben('POST', `/api/workspaces/${team}/contents`, { ids: notes.map((n) => n.id) })).length, 0);
});

test('a comment sent twice appears once', async () => {
  const n = await ana('POST', `/api/workspaces/${team}/notes`, { title: 'C', content: [] });
  for (let i = 0; i < 2; i++) await ben('POST', `/api/notes/${n.id}/comments`, { id: 'CCCCbbbb1234', body: 'nice' });
  assert.equal((await ana('GET', `/api/notes/${n.id}/comments`)).length, 1);
});

test('backups: admin only, complete and readable', async () => {
  await ben('GET', '/api/admin/backups', null, { status: 403 }); await ben('POST', '/api/admin/backups', {}, { status: 403 });
  const { backups } = await ana('POST', '/api/admin/backups', {});
  const res = await ana('GET', `/api/admin/backups/${backups[0].name}`);
  const file = path.join(DATA, 'copy.db'); fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
  const db = new DatabaseSync(file, { readOnly: true });
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM users').get().c, 3); assert.ok(db.prepare('SELECT COUNT(*) AS c FROM notes').get().c > 5); db.close();
  assert.equal(fs.readdirSync(path.join(DATA, 'backups', 'uploads')).length, 2);
  await ben('GET', `/api/admin/backups/${backups[0].name}`, null, { status: 403 });
  await ana('GET', '/api/admin/backups/..%2Fstudio-notes.db', null, { status: 404 });
});

test('icons: emoji or small picture for people and workspaces, nothing else', async () => {
  const pic = 'data:image/png;base64,' + Buffer.from('tiny').toString('base64');
  assert.equal((await ben('PATCH', '/api/auth/me', { icon: '🦊' })).user.icon, '🦊');
  assert.equal((await ana('PATCH', '/api/auth/me', { icon: pic })).user.icon, pic);
  await ana('PATCH', `/api/workspaces/${team}`, { icon: pic });
  const d = await ben('GET', `/api/workspaces/${team}/data`);
  assert.equal(d.workspace.icon, pic); assert.deepEqual(d.members.map((m) => m.icon), [pic, '🦊']);
  for (const icon of ['data:text/html;base64,AAAA', 'data:image/svg+xml;base64,AAAA', 'data:image/png;base64,AA"onerror=', 'data:image/png;base64,' + 'A'.repeat(70000)]) await ben('PATCH', '/api/auth/me', { icon }, { status: 400 });
  await ben('PATCH', `/api/workspaces/${team}`, { icon: '🎮' }, { status: 403 });
  assert.equal((await ben('PATCH', '/api/auth/me', { icon: '' })).user.icon, '');
});

test('export and import move everything to a new server', async () => {
  await ben('GET', '/api/admin/export', null, { status: 403 }); await person()('GET', '/api/admin/export', null, { status: 401 });
  const file = Buffer.from(await (await ana('GET', '/api/admin/export')).arrayBuffer());
  const send = (who, raw, status = 200) => who('POST', '/api/import', null, { raw, type: 'application/octet-stream', status });
  await send(ben, file, 403); await send(person(), file, 403);
  // Bad files change nothing.
  const flipped = Buffer.from(file); flipped[Math.floor(file.length / 2)] ^= 0xff;
  for (const junk of [Buffer.from('hello'), file.subarray(0, file.length - 200), flipped, require('node:zlib').gzipSync('not a tar'), Buffer.concat([Buffer.from('SQLite format 3\0'), Buffer.alloc(5000)])]) await send(ana, junk, 400);
  const want = (await ana('GET', `/api/workspaces/${team}/data`)).notes.length;
  // A second, brand-new server.
  const first = { DATA, PORT, BASE, proc }; const D2 = fs.mkdtempSync(path.join(os.tmpdir(), 'sn-test2-')); const P2 = PORT + 1;
  const p2 = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(__dirname, '..', 'server', 'index.js')], { env: { ...process.env, DATA_DIR: D2, PORT: P2 }, stdio: ['ignore', 'ignore', 'inherit'] });
  try {
    const H = { 'x-requested-with': 'studio-notes' }; const url = `http://127.0.0.1:${P2}`;
    for (let i = 0; i < 100; i++) { try { if ((await fetch(url + '/healthz')).ok) break; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 50)); }
    const res = await fetch(url + '/api/import', { method: 'POST', headers: H, body: file }); assert.equal(res.status, 200);
    const r = await res.json(); assert.equal(r.users, 3); assert.equal(r.pictures, 2);
    assert.equal((await fetch(url + '/api/import', { method: 'POST', headers: H, body: file })).status, 403, 'closed again once it is set up');
    const db = new DatabaseSync(path.join(D2, 'studio-notes.db'), { readOnly: true }); assert.equal(db.prepare('SELECT COUNT(*) AS c FROM sessions').get().c, 0, 'no sign-ins travel along'); db.close();
    const login = await fetch(url + '/api/auth/login', { method: 'POST', headers: { ...H, 'content-type': 'application/json' }, body: JSON.stringify({ email: 'ana@example.com', password: 'password1' }) }); assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie').split(';')[0];
    assert.equal((await (await fetch(`${url}/api/workspaces/${team}/data`, { headers: { cookie } })).json()).notes.length, want);
    for (const f of fs.readdirSync(path.join(first.DATA, 'uploads'))) assert.deepEqual(fs.readFileSync(path.join(D2, 'uploads', f)), fs.readFileSync(path.join(first.DATA, 'uploads', f)));
    assert.deepEqual(fs.readdirSync(D2).filter((f) => f.startsWith('.transfer') || f.endsWith('.old')), []);
  } finally { p2.kill('SIGINT'); await new Promise((r) => p2.on('exit', r)); fs.rmSync(D2, { recursive: true, force: true }); }
  // Importing over existing notes keeps a copy, and signs everyone out.
  await ana('POST', `/api/workspaces/${team}/notes`, { title: 'Made after the export', content: [] });
  await send(ana, file); await ana('GET', '/api/workspaces', null, { status: 401 });
  await ana('POST', '/api/auth/login', { email: 'ana@example.com', password: 'password1' }); await ben('POST', '/api/auth/login', { email: 'ben@example.com', password: 'password1' });
  assert.equal((await ana('GET', `/api/workspaces/${team}/data`)).notes.length, want);
  const kept = (await ana('GET', '/api/admin/backups')).backups.find((b) => b.kind === 'import'); assert.ok(kept);
  // That copy (a plain .db file) can be imported too.
  await send(ana, Buffer.from(await (await ana('GET', `/api/admin/backups/${kept.name}`)).arrayBuffer()));
  await ana('POST', '/api/auth/login', { email: 'ana@example.com', password: 'password1' });
  assert.equal((await ana('GET', `/api/workspaces/${team}/data`)).notes.length, want + 1);
});

test('code files get a new address with every build', async () => {
  const page = await fetch(BASE + '/'); const html = await page.text(); assert.equal(page.headers.get('cache-control'), 'no-store');
  const [app] = html.match(/\/v\/[\w.-]+\/js\/app\.js/); assert.ok(!/"\/(js|css)\//.test(html));
  const js = await fetch(BASE + app); assert.match(js.headers.get('cache-control'), /immutable/); assert.match(js.headers.get('content-type'), /javascript/);
  const old = await fetch(BASE + '/v/1.0.0-old/js/app.js'); assert.equal(old.status, 200); assert.equal(old.headers.get('cache-control'), 'no-store');
  const sw = await (await fetch(BASE + '/sw.js')).text(); assert.ok(sw.includes(app.split('/')[2]) && sw.includes('/js/offline.js') && !sw.includes('__'));
  for (const bad of ['/v/x/js/..%2f..%2fserver%2findex.js', '/v/x/js/../../server/index.js']) assert.ok(!(await (await fetch(BASE + bad)).text()).includes('hashPassword'));
});

test('everything is still there after a restart', async () => {
  const before = (await ana('GET', `/api/workspaces/${team}/data`)).notes.length;
  await stop(); await boot();
  assert.equal((await ana('GET', `/api/workspaces/${team}/data`)).notes.length, before);
  assert.ok(anaId);
});
