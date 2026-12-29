'use strict';
// End-to-end checks of the server API on a throw-away data folder. Run with: npm test
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto'); const http = require('node:http');
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'sn-test-'));
const PORT = 30000 + Math.floor(Math.random() * 20000);
const BASE = `http://127.0.0.1:${PORT}`;
let proc;
// Stands in for Apple's and Google's push services, and for the phones that decrypt what arrives.
const phones = { host: '', got: [], byPath: {}, status: 201 };
const pushService = http.createServer((req, res) => {
  const parts = []; req.on('data', (c) => parts.push(c)); req.on('end', () => {
    const phone = phones.byPath[req.url]; const status = phone.gone ? 410 : phones.status;
    if (status === 201) phones.got.push({ to: phone.name, ...phone.open(Buffer.concat(parts)), headers: req.headers });
    res.writeHead(status).end();
  });
});
function newPhone(name) {
  const dh = crypto.createECDH('prime256v1'); dh.generateKeys(); const auth = crypto.randomBytes(16); const url = `/push/${name}-${crypto.randomBytes(4).toString('hex')}`;
  const hkdf = (k, s, i, n) => Buffer.from(crypto.hkdfSync('sha256', k, s, i, n));
  phones.byPath[url] = { name, open: (b) => {
    const salt = b.subarray(0, 16); const theirs = b.subarray(21, 21 + b[20]); const data = b.subarray(21 + b[20]);
    const ikm = hkdf(dh.computeSecret(theirs), auth, Buffer.concat([Buffer.from('WebPush: info\0'), dh.getPublicKey(), theirs]), 32);
    const d = crypto.createDecipheriv('aes-128-gcm', hkdf(ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16), hkdf(ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
    d.setAuthTag(data.subarray(-16)); const text = Buffer.concat([d.update(data.subarray(0, -16)), d.final()]);
    assert.equal(text.at(-1), 2); return JSON.parse(text.subarray(0, -1));
  } };
  return { url, sub: { endpoint: `http://${phones.host}${url}`, keys: { p256dh: dh.getPublicKey().toString('base64url'), auth: auth.toString('base64url') }, device: name } };
}
const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });
const arrived = async () => { await wait(350); return phones.got.splice(0).map((m) => `${m.to}: ${m.title} | ${m.body}`); };
const db = (sql, ...a) => { const d = new DatabaseSync(path.join(DATA, fs.readdirSync(DATA).find((f) => /\.db$/.test(f)))); try { d.exec('PRAGMA busy_timeout = 3000'); return /^select/i.test(sql) ? d.prepare(sql).get(...a) : d.prepare(sql).run(...a); } finally { d.close(); } };
async function boot() {
  proc = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(__dirname, '..', 'server', 'index.js')], { env: { ...process.env, DATA_DIR: DATA, PORT, PUSH_TEST_HOST: phones.host, REMINDER_CHECK_MS: 100 }, stdio: ['ignore', 'ignore', 'inherit'] });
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
let personal; let team; let anaId; let benId;

before(async () => {
  await new Promise((r) => { pushService.listen(0, '127.0.0.1', r); }); phones.host = `127.0.0.1:${pushService.address().port}`;
  await boot();
  anaId = (await ana('POST', '/api/auth/register', { name: 'Ana Owner', email: 'ana@example.com', password: 'password1' })).user.id;
  personal = (await ana('GET', '/api/workspaces'))[0].id;
  team = (await ana('POST', '/api/workspaces', { name: 'Team' })).id;
  const { code } = await ana('GET', `/api/workspaces/${team}/invite`);
  benId = (await ben('POST', '/api/auth/register', { name: 'Ben Editor', email: 'ben@example.com', password: 'password1', invite: code })).user.id;
  await eve('POST', '/api/auth/register', { name: 'Eve Other', email: 'eve@example.com', password: 'password1' });
});
after(async () => { await stop(); pushService.close(); fs.rmSync(DATA, { recursive: true, force: true }); });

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

test('notifications are encrypted exactly as the standard describes', () => {
  // The worked example from RFC 8291, appendix A.
  const { encrypt, endpointAllowed } = require('../server/push');
  const out = encrypt('When I grow up, I want to be a watermelon', 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4', 'BTBZMqHH6r4Tts7J_aSIgg',
    { privateKey: Buffer.from('yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw', 'base64url'), salt: Buffer.from('DGv6ra1nlYgDCS1FRnbzlw', 'base64url') });
  assert.equal(out.toString('base64url'), 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN');
  for (const ok of ['https://web.push.apple.com/abc', 'https://fcm.googleapis.com/fcm/send/x', 'https://updates.push.services.mozilla.com/wpush/v2/x']) assert.ok(endpointAllowed(ok), ok);
  for (const no of ['http://web.push.apple.com/x', 'https://192.168.0.1/x', 'https://evilpush.apple.com.example.com/x', 'https://fcm.googleapis.com:8443/x', 'https://a@fcm.googleapis.com/x', 'nonsense']) assert.ok(!endpointAllowed(no), no);
});

test('tasks: told at once, reminded every 24 hours, and the giver is told when it is done', async () => {
  const anaPhone = newPhone('ana'); const benPhone = newPhone('ben'); const benMac = newPhone('ben-mac');
  await ana('POST', '/api/push/subscribe', anaPhone.sub); await ben('POST', '/api/push/subscribe', benPhone.sub); await ben('POST', '/api/push/subscribe', benMac.sub);
  await ben('POST', '/api/push/subscribe', { ...benPhone.sub, endpoint: 'https://example.com/x' }, { status: 400 });
  const body = { id: 'TASKbbbb1234', title: 'Find 5 computers', content: p('on eBay'), assignee_id: benId, task: true };
  const n = await ana('POST', `/api/workspaces/${team}/notes`, body);
  assert.equal(n.task_by, anaId); assert.ok(n.task_at); assert.equal(n.task_done_at, null);
  await ana('POST', `/api/workspaces/${team}/notes`, body); // sent again after a lost connection
  await ana('PATCH', `/api/notes/${n.id}`, { task: true, assignee_id: benId, title: body.title });
  assert.deepEqual((await arrived()).sort(), ['ben-mac: 📋 New task from Ana | Find 5 computers', 'ben: 📋 New task from Ana | Find 5 computers']);

  const due = () => db('SELECT task_remind_at AS t FROM notes WHERE id = ?', n.id).t; const DAY = 864e5;
  assert.ok(Math.abs(due() - Date.now() - DAY) < 10000, 'first reminder after 24 hours');
  assert.deepEqual(await arrived(), [], 'nothing before then');
  await ben('POST', '/api/push/unsubscribe', { endpoint: benMac.sub.endpoint });
  const later = () => db('UPDATE notes SET task_remind_at = ? WHERE id = ?', Date.now() - 1000, n.id);
  later(); assert.deepEqual(await arrived(), ['ben: ⏰ Reminder: task from Ana | Find 5 computers']);
  assert.ok(due() - Date.now() > DAY - 10000, 'and the next one a day later');
  assert.deepEqual(await arrived(), [], 'one reminder, not one every minute');
  db('UPDATE notes SET task_remind_at = ? WHERE id = ?', Date.now() - 5 * DAY - 1000, n.id); // the server was off for 5 days
  assert.equal((await arrived()).length, 1); assert.ok(due() > Date.now());
  let list = await ben('GET', '/api/notifications'); assert.equal(list.unread, 1, 'reminders replace each other'); assert.equal(list.items[0].note_id, n.id);

  // Ben adds his links and ticks it.
  const done = await ben('PATCH', `/api/notes/${n.id}`, { content: p('https://ebay.example/1'), baseVersion: n.version, task_done: true });
  assert.equal(done.task_done_by, benId);
  await ben('PATCH', `/api/notes/${n.id}`, { task_done: true });
  assert.deepEqual(await arrived(), ['ana: ✅ Ben finished a task | Find 5 computers']);
  assert.equal(due(), null); assert.equal((await ben('GET', '/api/notifications')).unread, 0);
  assert.equal((await ana('GET', '/api/notifications')).unread, 1);
  assert.equal((await ana('POST', '/api/notifications/read', { noteId: n.id })).unread, 0);

  await ana('PATCH', `/api/notes/${n.id}`, { task_done: false });
  assert.deepEqual(await arrived(), ['ben: 📋 Ana reopened a task | Find 5 computers']);
  assert.ok(due() > Date.now());
  // Bin, archive and "nobody" all stop the reminders.
  await ana('DELETE', `/api/notes/${n.id}`); later(); assert.deepEqual(await arrived(), []); assert.equal((await ben('GET', '/api/notifications')).unread, 0);
  await ana('POST', `/api/notes/${n.id}/restore`); assert.equal((await arrived()).length, 1, 'and they go on after restoring');
  await ana('PATCH', `/api/notes/${n.id}`, { archived: true }); later(); assert.deepEqual(await arrived(), []);
  await ana('PATCH', `/api/notes/${n.id}`, { archived: false, assignee_id: null }); assert.deepEqual(await arrived(), []); assert.equal(due(), null);
  await ana('PATCH', `/api/notes/${n.id}`, { task: false }); assert.equal((await ana('GET', `/api/notes/${n.id}`)).task_at, null);

  // Assigning a normal note stays quiet, and a task for yourself only reminds.
  const quiet = await ana('POST', `/api/workspaces/${team}/notes`, { title: 'Just assigned', content: p('x'), assignee_id: benId }); assert.equal(quiet.task_at, null);
  const own = await ana('POST', `/api/workspaces/${team}/notes`, { title: 'My own', content: p('x'), assignee_id: anaId, task: true }); assert.deepEqual(await arrived(), []);
  db('UPDATE notes SET task_remind_at = 1 WHERE id = ?', own.id); assert.deepEqual(await arrived(), ['ana: ⏰ Reminder: your task | My own']);
  await ana('PATCH', `/api/notes/${own.id}`, { task_done: true }); assert.deepEqual(await arrived(), []);

  // Phones that are gone are forgotten; the test button reports problems.
  await ben('POST', '/api/push/test', { endpoint: benPhone.sub.endpoint }); assert.equal((await arrived()).length, 1);
  phones.byPath[benPhone.url].gone = true; await ben('POST', '/api/push/test', { endpoint: benPhone.sub.endpoint }, { status: 502 });
  assert.equal((await ben('GET', '/api/push')).devices.length, 0);
});

test('tasks: people who can only view can tick their own, nobody else can', async () => {
  const mine = await ana('POST', `/api/workspaces/${team}/notes`, { title: 'For Ben', content: p('x'), assignee_id: benId, task: true });
  const other = await ana('POST', `/api/workspaces/${team}/notes`, { title: 'For Ana', content: p('x'), assignee_id: anaId, task: true });
  await ana('PATCH', `/api/workspaces/${team}/members/${benId}`, { role: 'viewer' });
  await ben('PATCH', `/api/notes/${mine.id}`, { task_done: true, title: 'changed' }, { status: 403 });
  assert.ok((await ben('PATCH', `/api/notes/${mine.id}`, { task_done: true })).task_done_at);
  await ben('PATCH', `/api/notes/${other.id}`, { task_done: true }, { status: 403 });
  await ana('PATCH', `/api/workspaces/${team}/members/${benId}`, { role: 'editor' });
  await eve('PATCH', `/api/notes/${mine.id}`, { task_done: false }, { status: 404 });
  await stop(); await boot(); assert.ok((await ana('GET', '/api/push')).key, 'the server keeps working after a restart');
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
