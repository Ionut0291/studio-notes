'use strict';
// Web Push without any outside service of our own: messages are encrypted for each device (RFC 8291) and handed to
// the push service of its browser (Apple, Google, Mozilla or Microsoft), which cannot read them.
const crypto = require('node:crypto');

const b64 = (b) => Buffer.from(b).toString('base64url');
const HOSTS = [/(^|\.)push\.apple\.com$/, /^fcm\.googleapis\.com$/, /^android\.googleapis\.com$/, /(^|\.)push\.services\.mozilla\.com$/, /(^|\.)notify\.windows\.com$/];
const TEST_HOST = process.env.PUSH_TEST_HOST || ''; // only for the automatic tests
const CONTACT = process.env.PUSH_CONTACT || 'https://github.com/Ionut0291/studio-notes';

// Devices tell us where to send. Only real push services are accepted, so nobody can make this server call other addresses.
function endpointAllowed(endpoint) {
  let u; try { u = new URL(endpoint); } catch { return false; }
  if (TEST_HOST && u.host === TEST_HOST) return true;
  return u.protocol === 'https:' && !u.port && !u.username && HOSTS.some((re) => re.test(u.hostname));
}

function encrypt(payload, p256dh, auth, fixed = {}) {
  const theirs = Buffer.from(p256dh, 'base64url'); const secret = Buffer.from(auth, 'base64url');
  const ecdh = crypto.createECDH('prime256v1');
  if (fixed.privateKey) ecdh.setPrivateKey(fixed.privateKey); else ecdh.generateKeys();
  const ours = ecdh.getPublicKey(); const salt = fixed.salt || crypto.randomBytes(16);
  const hkdf = (key, s, info, len) => Buffer.from(crypto.hkdfSync('sha256', key, s, info, len));
  const ikm = hkdf(ecdh.computeSecret(theirs), secret, Buffer.concat([Buffer.from('WebPush: info\0'), theirs, ours]), 32);
  const cipher = crypto.createCipheriv('aes-128-gcm', hkdf(ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16), hkdf(ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const head = Buffer.alloc(21); salt.copy(head); head.writeUInt32BE(4096, 16); head[20] = ours.length;
  return Buffer.concat([head, ours, cipher.update(Buffer.concat([Buffer.from(payload), Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
}

function createPush({ q, id, now }) {
  // This server's own signing key, made once and kept in the database so it survives backups and moving servers.
  function keys() {
    const row = q.get("SELECT value FROM settings WHERE key = 'vapid'"); if (row) return JSON.parse(row.value);
    const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const jwk = privateKey.export({ format: 'jwk' });
    const made = { jwk, publicKey: b64(Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')])) };
    q.run("INSERT INTO settings (key, value) VALUES ('vapid', ?)", JSON.stringify(made));
    return made;
  }
  function authorization(endpoint) {
    const k = keys();
    const body = `${b64('{"typ":"JWT","alg":"ES256"}')}.${b64(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(now() / 1000) + 12 * 3600, sub: CONTACT }))}`;
    const sig = crypto.sign('sha256', Buffer.from(body), { key: crypto.createPrivateKey({ key: k.jwk, format: 'jwk' }), dsaEncoding: 'ieee-p1363' });
    return `vapid t=${body}.${b64(sig)}, k=${k.publicKey}`;
  }

  // Returns '' when the push service accepted the message, otherwise what went wrong.
  async function sendTo(sub, message, attempt = 0) {
    let status = 0; let why = '';
    try {
      const res = await fetch(sub.endpoint, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000), body: encrypt(JSON.stringify(message), sub.p256dh, sub.auth),
        headers: { authorization: authorization(sub.endpoint), 'content-encoding': 'aes128gcm', 'content-type': 'application/octet-stream', ttl: '86400', urgency: 'high' } });
      status = res.status; if (!res.ok) why = `${status} ${(await res.text().catch(() => '')).slice(0, 200)}`.trim(); else await res.arrayBuffer().catch(() => {});
    } catch (e) { why = e.cause?.code || e.message; }
    if (!why) { q.run('UPDATE push_devices SET last_ok = ? WHERE id = ?', now(), sub.id); return ''; }
    if (status === 404 || status === 410) { q.run('DELETE FROM push_devices WHERE id = ?', sub.id); return 'This device no longer accepts notifications'; }
    // No connection or a busy push service: try again after 1, 5 and 30 minutes.
    if ((status === 0 || status === 429 || status >= 500) && attempt < 3 && !message.test) {
      setTimeout(() => { if (q.get('SELECT 1 AS x FROM push_devices WHERE id = ?', sub.id)) sendTo(sub, message, attempt + 1); }, [60e3, 300e3, 1800e3][attempt]).unref();
    } else console.error(`Notification not delivered (${new URL(sub.endpoint).host}): ${why}`);
    return why;
  }
  const devices = (userId) => q.all('SELECT * FROM push_devices WHERE user_id = ?', userId);
  function subscribe(userId, { endpoint, keys: k, device }) {
    if (!endpointAllowed(endpoint) || String(endpoint).length > 1000) return false;
    const pub = Buffer.from(String(k?.p256dh || ''), 'base64url'); const auth = Buffer.from(String(k?.auth || ''), 'base64url');
    if (pub.length !== 65 || pub[0] !== 4 || auth.length !== 16) return false;
    // One browser belongs to one person at a time.
    q.run('DELETE FROM push_devices WHERE endpoint = ?', endpoint);
    q.run('INSERT INTO push_devices (id, user_id, endpoint, p256dh, auth, device, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)', id(), userId, endpoint, b64(pub), b64(auth), String(device || '').slice(0, 60), now());
    q.run('DELETE FROM push_devices WHERE user_id = ? AND id NOT IN (SELECT id FROM push_devices WHERE user_id = ? ORDER BY created_at DESC LIMIT 20)', userId, userId);
    return true;
  }
  return {
    publicKey: () => keys().publicKey, subscribe, devices,
    unsubscribe: (userId, endpoint) => q.run('DELETE FROM push_devices WHERE user_id = ? AND endpoint = ?', userId, String(endpoint || '')),
    send: (userId, message, only) => Promise.all(devices(userId).filter((d) => !only || d.endpoint === only).map((d) => sendTo(d, message))),
  };
}
module.exports = { createPush, encrypt, endpointAllowed };
