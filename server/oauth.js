'use strict';
// OAuth 2.1 sign-in for MCP clients such as Claude's custom connectors.
//
// Flow: Claude finds this server through the discovery documents, registers itself
// (dynamic client registration), sends the person to /oauth/authorize where they sign
// in with their Studio Notes account and press Allow, then swaps the one-time code for
// an access token (PKCE, S256 only). Tokens are stored only as SHA-256 hashes and can be
// revoked from Settings → Connected apps.
const crypto = require('node:crypto');

const ACCESS_TTL = 60 * 60 * 1000;               // 1 hour
const REFRESH_TTL = 180 * 24 * 60 * 60 * 1000;    // 180 days
const CODE_TTL = 10 * 60 * 1000;
const PENDING_TTL = 15 * 60 * 1000;

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const rand = (n = 32) => crypto.randomBytes(n).toString('base64url');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

module.exports = function createOAuth({ q, verifyPassword, currentUser, rateLimit, clientIp, HttpError, APP_NAME, parseCookies }) {
  // Redirects are only allowed to these hosts, so a stranger cannot register a client that
  // sends your sign-in code to their own site. Add more with OAUTH_REDIRECT_HOSTS=host1,host2.
  const REDIRECT_HOSTS = (process.env.OAUTH_REDIRECT_HOSTS || 'claude.ai,claude.com')
    .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  const allowedRedirect = (uri) => {
    let u; try { u = new URL(uri); } catch { return false; }
    if (u.hash) return false;
    const host = u.hostname.toLowerCase();
    if (u.protocol === 'http:' && (host === 'localhost' || host === '127.0.0.1')) return process.env.OAUTH_ALLOW_LOCALHOST === 'true';
    return u.protocol === 'https:' && REDIRECT_HOSTS.some((h) => host === h || host.endsWith('.' + h));
  };

  const codes = new Map();    // sha(code) -> grant
  const pending = new Map();  // request id -> authorize request
  setInterval(() => {
    const t = Date.now();
    for (const [k, v] of codes) if (v.expires < t) codes.delete(k);
    for (const [k, v] of pending) if (v.expires < t) pending.delete(k);
    q.run('DELETE FROM oauth_tokens WHERE refresh_expires < ?', t);
  }, 10 * 60 * 1000).unref();

  function baseUrl(req) {
    if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL.replace(/\/+$/, '');
    const proto = String(req.headers['x-forwarded-proto'] || (req.socket.encrypted ? 'https' : 'http')).split(',')[0].trim();
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || 'localhost').split(',')[0].trim();
    return `${proto}://${host}`;
  }

  // ---------- response helpers ----------
  const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'authorization, content-type, mcp-protocol-version', 'access-control-allow-methods': 'GET, POST, OPTIONS' };
  function json(res, status, data, headers = {}) {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...CORS, ...headers });
    res.end(JSON.stringify(data));
  }
  const oauthError = (res, status, error, description) => json(res, status, { error, error_description: description });
  function html(res, status, body, headers = {}) {
    res.writeHead(status, {
      'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-frame-options': 'DENY',
      'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'",
      ...headers,
    });
    res.end(body);
  }

  async function readForm(req) {
    const chunks = []; let size = 0;
    for await (const c of req) { size += c.length; if (size > 64 * 1024) throw new HttpError(413, 'Too large'); chunks.push(c); }
    const raw = Buffer.concat(chunks).toString('utf8');
    const type = String(req.headers['content-type'] || '');
    if (type.includes('application/json')) { try { return JSON.parse(raw || '{}'); } catch { return {}; } }
    return Object.fromEntries(new URLSearchParams(raw));
  }

  // ---------- discovery ----------
  function authServerMetadata(req) {
    const base = baseUrl(req);
    return {
      issuer: base,
      authorization_endpoint: `${base}/oauth/authorize`,
      token_endpoint: `${base}/oauth/token`,
      registration_endpoint: `${base}/oauth/register`,
      revocation_endpoint: `${base}/oauth/revoke`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
      scopes_supported: ['notes'],
    };
  }
  function resourceMetadata(req) {
    const base = baseUrl(req);
    return { resource: `${base}/mcp`, authorization_servers: [base], bearer_methods_supported: ['header'], scopes_supported: ['notes'], resource_name: APP_NAME };
  }

  // ---------- clients ----------
  function getClient(clientId) {
    const c = q.get('SELECT * FROM oauth_clients WHERE client_id = ?', String(clientId || ''));
    if (!c) return null;
    return { ...c, redirect_uris: JSON.parse(c.redirect_uris) };
  }
  function authenticateClient(req, body) {
    let id = body.client_id; let secret = body.client_secret;
    const auth = String(req.headers.authorization || '');
    if (/^basic /i.test(auth)) {
      const [u, p] = Buffer.from(auth.slice(6), 'base64').toString('utf8').split(':');
      id = decodeURIComponent(u || ''); secret = decodeURIComponent(p || '');
    }
    const client = getClient(id);
    if (!client) return null;
    if (client.secret_hash && sha(secret || '') !== client.secret_hash) return null;
    return client;
  }

  async function register(req, res) {
    rateLimit('oauth-reg:' + clientIp(req), 30);
    const body = await readForm(req);
    const uris = Array.isArray(body.redirect_uris) ? body.redirect_uris.map(String) : [];
    if (!uris.length) return oauthError(res, 400, 'invalid_redirect_uri', 'redirect_uris is required');
    const badUri = uris.find((u) => !allowedRedirect(u));
    if (badUri) return oauthError(res, 400, 'invalid_redirect_uri', `This server only accepts sign-ins for Claude. Not allowed: ${badUri}`);
    const method = ['client_secret_post', 'client_secret_basic'].includes(body.token_endpoint_auth_method) ? body.token_endpoint_auth_method : 'none';
    const clientId = 'snc_' + rand(16);
    const secret = method === 'none' ? null : rand(32);
    const name = String(body.client_name || 'Claude').slice(0, 100);
    q.run('INSERT INTO oauth_clients (client_id, name, redirect_uris, secret_hash, created_at) VALUES (?, ?, ?, ?, ?)',
      clientId, name, JSON.stringify(uris), secret ? sha(secret) : null, Date.now());
    return json(res, 201, {
      client_id: clientId, ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}),
      client_id_issued_at: Math.floor(Date.now() / 1000), client_name: name, redirect_uris: uris,
      grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: method,
    });
  }

  // ---------- consent page ----------
  function page({ title, body }) {
    return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} · ${esc(APP_NAME)}</title><link rel="icon" href="/icons/favicon-32.png">
<style>
:root{color-scheme:light dark;--bg:#f7f7f5;--card:#fff;--text:#1f1f1e;--muted:#63625e;--border:#e3e3df;--accent:#e5484d}
@media (prefers-color-scheme:dark){:root{--bg:#191919;--card:#222;--text:#ebebea;--muted:#a5a4a0;--border:#333;--accent:#ec5d62}}
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--text);font:15px/1.5 Inter,ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;padding:20px}
.card{width:100%;max-width:400px;background:var(--card);border:1px solid var(--border);border-radius:14px;padding:28px;box-shadow:0 12px 40px -12px rgba(0,0,0,.25)}
.logo{display:block;width:52px;height:52px;margin:0 auto 14px;border-radius:12px}h1{font-size:20px;text-align:center;margin:0 0 6px}
p{color:var(--muted);margin:8px 0}ul{color:var(--muted);padding-left:20px;margin:10px 0 16px}label{display:block;font-size:13px;font-weight:600;margin:12px 0 4px}
input{width:100%;padding:10px 12px;border:1px solid var(--border);border-radius:8px;background:transparent;color:inherit;font:inherit}
.row{display:flex;gap:10px;margin-top:20px}button{flex:1;padding:11px;border-radius:8px;border:1px solid var(--border);background:transparent;color:inherit;font:inherit;font-weight:600;cursor:pointer}
button.primary{background:var(--accent);border-color:var(--accent);color:#fff}.err{background:rgba(229,72,77,.12);color:var(--accent);padding:10px 12px;border-radius:8px;margin:12px 0}
.who{text-align:center;margin:14px 0 4px}.small{font-size:12px;text-align:center}
</style></head><body><main class="card"><img class="logo" src="/icons/icon-192.png" alt="">${body}</main></body></html>`;
  }

  function consentPage(p, user, error) {
    const client = esc(p.clientName || 'Claude');
    return page({
      title: 'Connect ' + (p.clientName || 'Claude'),
      body: `<h1>Connect ${client}</h1>
<p>${client} is asking to use your ${esc(APP_NAME)} account. It will be able to:</p>
<ul><li>Read your notes, scripts, categories and tags</li><li>Create notes and edit existing ones</li><li>Add comments and move notes to the bin</li></ul>
<p>It cannot permanently delete anything. You can disconnect it at any time in Settings → Connected apps.</p>
${error ? `<div class="err">${esc(error)}</div>` : ''}
<form method="post" action="/oauth/authorize">
<input type="hidden" name="request" value="${esc(p.id)}"><input type="hidden" name="csrf" value="${esc(p.csrf)}">
${user
    ? `<div class="who">Signed in as <b>${esc(user.name)}</b> (${esc(user.email)})</div>`
    : `<label for="email">Email</label><input id="email" name="email" type="email" autocomplete="username" required autofocus>
<label for="password">Password</label><input id="password" name="password" type="password" autocomplete="current-password" required>`}
<div class="row"><button name="action" value="deny" formnovalidate>Cancel</button><button class="primary" name="action" value="allow">${user ? 'Allow' : 'Sign in and allow'}</button></div>
</form><p class="small">Only continue if you started connecting ${client} yourself.</p>`,
    });
  }
  const errorPage = (res, status, msg) => html(res, status, page({ title: 'Cannot connect', body: `<h1>Cannot connect</h1><p>${esc(msg)}</p>` }));

  function redirectWith(res, uri, params) {
    const u = new URL(uri);
    for (const [k, v] of Object.entries(params)) if (v != null && v !== '') u.searchParams.set(k, v);
    res.writeHead(302, { location: u.toString(), 'cache-control': 'no-store' });
    res.end();
  }

  function authorizeGet(req, res, url) {
    const sp = url.searchParams;
    const client = getClient(sp.get('client_id'));
    if (!client) return errorPage(res, 400, 'This connection request is not recognised. Start connecting again from Claude.');
    const redirectUri = sp.get('redirect_uri') || (client.redirect_uris.length === 1 ? client.redirect_uris[0] : '');
    if (!client.redirect_uris.includes(redirectUri)) return errorPage(res, 400, 'The return address does not match this connection. Start connecting again from Claude.');
    const state = sp.get('state') || '';
    if (sp.get('response_type') !== 'code') return redirectWith(res, redirectUri, { error: 'unsupported_response_type', state });
    const challenge = sp.get('code_challenge') || '';
    if (!challenge || (sp.get('code_challenge_method') || 'plain') !== 'S256') return redirectWith(res, redirectUri, { error: 'invalid_request', error_description: 'PKCE with S256 is required', state });
    const p = { id: rand(18), csrf: rand(18), clientId: client.client_id, clientName: client.name, redirectUri, state, challenge,
      scope: sp.get('scope') || 'notes', resource: sp.get('resource') || '', expires: Date.now() + PENDING_TTL };
    pending.set(p.id, p);
    const secure = String(req.headers['x-forwarded-proto'] || '').startsWith('https') || req.socket.encrypted;
    html(res, 200, consentPage(p, currentUser(req)), {
      'set-cookie': `sn_oauth=${p.csrf}; Path=/oauth; HttpOnly; SameSite=Lax; Max-Age=${PENDING_TTL / 1000}${secure ? '; Secure' : ''}`,
    });
  }

  async function authorizePost(req, res) {
    const body = await readForm(req);
    const p = pending.get(String(body.request || ''));
    const cookieCsrf = parseCookies(req.headers.cookie).sn_oauth;
    if (!p || p.expires < Date.now()) return errorPage(res, 400, 'This page has expired. Start connecting again from Claude.');
    if (!cookieCsrf || body.csrf !== p.csrf || cookieCsrf !== p.csrf) return errorPage(res, 400, 'This request could not be verified. Start connecting again from Claude.');
    if (body.action !== 'allow') {
      pending.delete(p.id);
      return redirectWith(res, p.redirectUri, { error: 'access_denied', state: p.state });
    }
    let user = currentUser(req);
    if (!user || body.email) {
      try { rateLimit('login:' + clientIp(req)); } catch (e) { return html(res, 429, consentPage(p, null, e.message)); }
      const u = q.get('SELECT * FROM users WHERE email = ?', String(body.email || '').trim().toLowerCase());
      if (!u || !verifyPassword(String(body.password || ''), u.password_hash)) return html(res, 401, consentPage(p, null, 'Email or password is incorrect'));
      user = u;
    }
    pending.delete(p.id);
    const code = rand(32);
    codes.set(sha(code), { clientId: p.clientId, clientName: p.clientName, redirectUri: p.redirectUri, challenge: p.challenge, userId: user.id, expires: Date.now() + CODE_TTL });
    redirectWith(res, p.redirectUri, { code, state: p.state });
  }

  // ---------- tokens ----------
  function issueTokens(row) {
    const access = 'sna_' + rand(32); const refresh = 'snr_' + rand(32); const t = Date.now();
    if (row.id) {
      q.run('UPDATE oauth_tokens SET access_hash = ?, access_expires = ?, refresh_hash = ?, refresh_expires = ?, last_used_at = ? WHERE id = ?',
        sha(access), t + ACCESS_TTL, sha(refresh), t + REFRESH_TTL, t, row.id);
    } else {
      q.run(`INSERT INTO oauth_tokens (id, client_id, client_name, user_id, access_hash, access_expires, refresh_hash, refresh_expires, created_at, last_used_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, rand(9), row.clientId, row.clientName || '', row.userId, sha(access), t + ACCESS_TTL, sha(refresh), t + REFRESH_TTL, t, t);
    }
    return { access_token: access, token_type: 'Bearer', expires_in: ACCESS_TTL / 1000, refresh_token: refresh, scope: 'notes' };
  }

  async function token(req, res) {
    try { rateLimit('oauth-token:' + clientIp(req), 120); } catch (e) { return oauthError(res, 429, 'slow_down', e.message); }
    const body = await readForm(req);
    const client = authenticateClient(req, body);
    if (!client) return oauthError(res, 401, 'invalid_client', 'Unknown client or wrong client secret');
    if (body.grant_type === 'authorization_code') {
      const key = sha(body.code || '');
      const g = codes.get(key);
      codes.delete(key); // one use only
      if (!g || g.expires < Date.now() || g.clientId !== client.client_id) return oauthError(res, 400, 'invalid_grant', 'The sign-in code is invalid or has expired');
      if (body.redirect_uri && body.redirect_uri !== g.redirectUri) return oauthError(res, 400, 'invalid_grant', 'redirect_uri does not match');
      const verifier = String(body.code_verifier || '');
      const expected = crypto.createHash('sha256').update(verifier).digest('base64url');
      if (!verifier || expected !== g.challenge) return oauthError(res, 400, 'invalid_grant', 'PKCE verification failed');
      if (!q.get('SELECT 1 AS x FROM users WHERE id = ?', g.userId)) return oauthError(res, 400, 'invalid_grant', 'That account no longer exists');
      return json(res, 200, issueTokens({ clientId: client.client_id, clientName: client.name, userId: g.userId }));
    }
    if (body.grant_type === 'refresh_token') {
      const row = q.get('SELECT * FROM oauth_tokens WHERE refresh_hash = ?', sha(body.refresh_token || ''));
      if (!row || row.refresh_expires < Date.now() || row.client_id !== client.client_id) return oauthError(res, 400, 'invalid_grant', 'The refresh token is invalid, expired or was revoked');
      return json(res, 200, issueTokens(row));
    }
    return oauthError(res, 400, 'unsupported_grant_type', 'Use authorization_code or refresh_token');
  }

  async function revoke(req, res) {
    const body = await readForm(req);
    const h = sha(body.token || '');
    q.run('DELETE FROM oauth_tokens WHERE access_hash = ? OR refresh_hash = ?', h, h);
    json(res, 200, {});
  }

  // The user behind a "Bearer" access token, or null.
  function bearerUser(req) {
    const m = String(req.headers.authorization || '').match(/^Bearer\s+(\S+)$/i);
    if (!m) return null;
    const row = q.get(`SELECT t.id AS token_id, t.last_used_at, u.id, u.email, u.name, u.color, u.is_admin
      FROM oauth_tokens t JOIN users u ON u.id = t.user_id WHERE t.access_hash = ? AND t.access_expires > ?`, sha(m[1]), Date.now());
    if (!row) return null;
    if (!row.last_used_at || Date.now() - row.last_used_at > 5 * 60 * 1000) q.run('UPDATE oauth_tokens SET last_used_at = ? WHERE id = ?', Date.now(), row.token_id);
    return row;
  }
  function challengeHeader(req) {
    return `Bearer resource_metadata="${baseUrl(req)}/.well-known/oauth-protected-resource", scope="notes"`;
  }

  // Returns true when the request was handled here.
  async function handle(req, res, url) {
    const p = url.pathname;
    if (req.method === 'OPTIONS' && (p.startsWith('/.well-known/oauth') || p.startsWith('/oauth/'))) { res.writeHead(204, CORS); res.end(); return true; }
    if (req.method === 'GET' && (p === '/.well-known/oauth-authorization-server' || p.startsWith('/.well-known/oauth-authorization-server/') || p === '/.well-known/openid-configuration')) { json(res, 200, authServerMetadata(req)); return true; }
    if (req.method === 'GET' && (p === '/.well-known/oauth-protected-resource' || p.startsWith('/.well-known/oauth-protected-resource/'))) { json(res, 200, resourceMetadata(req)); return true; }
    if (p === '/oauth/register' && req.method === 'POST') { await register(req, res); return true; }
    if (p === '/oauth/authorize' && req.method === 'GET') { authorizeGet(req, res, url); return true; }
    if (p === '/oauth/authorize' && req.method === 'POST') { await authorizePost(req, res); return true; }
    if (p === '/oauth/token' && req.method === 'POST') { await token(req, res); return true; }
    if (p === '/oauth/revoke' && req.method === 'POST') { await revoke(req, res); return true; }
    return false;
  }

  return { handle, bearerUser, challengeHeader, baseUrl, CORS };
};
