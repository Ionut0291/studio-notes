'use strict';
// Link previews: fetches a page server-side and extracts Open Graph / Twitter / HTML metadata.
const dns = require('node:dns').promises;
const net = require('node:net');
const { q } = require('./db');

const ALLOW_PRIVATE = /^(1|true|yes)$/i.test(process.env.ALLOW_PRIVATE_PREVIEWS || '');
const CACHE_MS = 1000 * 60 * 60 * 24 * 3; // 3 days
const MAX_BYTES = 1024 * 1024;
const UA = 'Mozilla/5.0 (compatible; StudioNotesBot/1.0; link preview; +https://github.com/)';

function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const v = ip.toLowerCase();
  if (v.startsWith('::ffff:')) return isPrivateIp(v.slice(7));
  return v === '::1' || v === '::' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe80');
}

async function assertPublic(url) {
  const u = new URL(url);
  if (!['http:', 'https:'].includes(u.protocol)) throw new Error('Only http(s) links can be previewed');
  if (ALLOW_PRIVATE) return;
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const addrs = net.isIP(host) ? [{ address: host }] : await dns.lookup(host, { all: true });
  if (!addrs.length || addrs.some(a => isPrivateIp(a.address))) throw new Error('Private network addresses are not previewed');
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };
function decode(s) {
  return String(s || '')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => safeCp(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => safeCp(parseInt(d, 10)))
    .replace(/&([a-z0-9#]+);/gi, (m, n) => ENTITIES[n.toLowerCase()] ?? m)
    .replace(/\s+/g, ' ').trim();
}
function safeCp(n) { try { return String.fromCodePoint(n); } catch { return ''; } }

function parseAttrs(tag) {
  const attrs = {};
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/g;
  let m;
  while ((m = re.exec(tag))) attrs[m[1].toLowerCase()] = m[3] ?? m[4] ?? m[5] ?? '';
  return attrs;
}

function extract(html, baseUrl) {
  const head = html.slice(0, 400000);
  const meta = {};
  for (const m of head.matchAll(/<meta\b[^>]*>/gi)) {
    const a = parseAttrs(m[0]);
    const key = (a.property || a.name || a.itemprop || '').toLowerCase();
    if (key && a.content != null && !(key in meta)) meta[key] = decode(a.content);
  }
  let icon = '';
  for (const m of head.matchAll(/<link\b[^>]*>/gi)) {
    const a = parseAttrs(m[0]);
    const rel = (a.rel || '').toLowerCase();
    if (a.href && /(^|\s)(icon|shortcut icon|apple-touch-icon)(\s|$)/.test(rel)) {
      if (!icon || rel.includes('apple-touch-icon')) icon = a.href;
    }
  }
  const titleTag = (head.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1];
  const abs = (u) => { try { return u ? new URL(decode(u), baseUrl).href : ''; } catch { return ''; } };
  const u = new URL(baseUrl);
  return {
    url: baseUrl,
    title: meta['og:title'] || meta['twitter:title'] || decode(titleTag) || u.hostname,
    description: (meta['og:description'] || meta['twitter:description'] || meta['description'] || '').slice(0, 400),
    image: abs(meta['og:image'] || meta['og:image:url'] || meta['twitter:image'] || meta['twitter:image:src']),
    siteName: meta['og:site_name'] || u.hostname.replace(/^www\./, ''),
    favicon: abs(icon) || `${u.origin}/favicon.ico`,
    type: meta['og:type'] || '',
  };
}

function youtubeId(url) {
  try {
    const u = new URL(url);
    const h = u.hostname.replace(/^(www\.|m\.|music\.)/, '');
    if (h === 'youtu.be') return u.pathname.slice(1).split('/')[0] || null;
    if (h === 'youtube.com' || h === 'youtube-nocookie.com') {
      if (u.searchParams.get('v')) return u.searchParams.get('v');
      const m = u.pathname.match(/^\/(shorts|embed|live|v)\/([\w-]{6,})/);
      if (m) return m[2];
    }
  } catch { /* not a url */ }
  return null;
}

async function fetchLimited(url, opts = {}) {
  let current = url;
  for (let hop = 0; hop < 5; hop++) {
    await assertPublic(current);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    let res;
    try {
      res = await fetch(current, {
        redirect: 'manual', signal: ctrl.signal,
        headers: { 'user-agent': UA, accept: opts.accept || 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5', 'accept-language': 'en' },
      });
    } finally { clearTimeout(timer); }
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      current = new URL(res.headers.get('location'), current).href;
      continue;
    }
    const reader = res.body?.getReader();
    const chunks = []; let total = 0;
    if (reader) {
      while (total < MAX_BYTES) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value); total += value.length;
      }
      reader.cancel().catch(() => {});
    }
    return { res, url: current, body: Buffer.concat(chunks).toString('utf8') };
  }
  throw new Error('Too many redirects');
}

async function buildPreview(url) {
  const yt = youtubeId(url);
  if (yt) {
    const base = { url, provider: 'youtube', videoId: yt, siteName: 'YouTube', favicon: 'https://www.youtube.com/favicon.ico', image: `https://i.ytimg.com/vi/${yt}/hqdefault.jpg`, title: 'YouTube video', description: '' };
    try {
      const { res, body } = await fetchLimited(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(`https://www.youtube.com/watch?v=${yt}`)}`, { accept: 'application/json' });
      if (res.ok) {
        const j = JSON.parse(body);
        base.title = j.title || base.title;
        base.description = j.author_name ? `by ${j.author_name}` : '';
        base.author = j.author_name || '';
      }
    } catch { /* keep the basic card */ }
    return base;
  }
  const { res, url: finalUrl, body } = await fetchLimited(url);
  const ct = res.headers.get('content-type') || '';
  if (ct.startsWith('image/')) {
    const u = new URL(finalUrl);
    return { url, title: decodeURIComponent(u.pathname.split('/').pop() || u.hostname), description: '', image: finalUrl, siteName: u.hostname, favicon: `${u.origin}/favicon.ico` };
  }
  if (!res.ok && !body) throw new Error(`Site responded ${res.status}`);
  const p = extract(body, finalUrl);
  p.url = url;
  return p;
}

async function getPreview(rawUrl, { refresh = false } = {}) {
  let url;
  try { url = new URL(rawUrl).href; } catch { throw new Error('That does not look like a link'); }
  if (!refresh) {
    const row = q.get('SELECT data, fetched_at FROM link_previews WHERE url = ?', url);
    if (row && Date.now() - row.fetched_at < CACHE_MS) return JSON.parse(row.data);
  }
  let data;
  try {
    data = await buildPreview(url);
  } catch (e) {
    const u = new URL(url);
    data = { url, title: u.hostname.replace(/^www\./, '') + u.pathname.replace(/\/$/, ''), description: '', image: '', siteName: u.hostname.replace(/^www\./, ''), favicon: `${u.origin}/favicon.ico`, error: e.message };
  }
  q.run('INSERT INTO link_previews (url, data, fetched_at) VALUES (?, ?, ?) ON CONFLICT(url) DO UPDATE SET data = excluded.data, fetched_at = excluded.fetched_at',
    url, JSON.stringify(data), data.error ? Date.now() - CACHE_MS + 1000 * 60 * 10 : Date.now());
  return data;
}

module.exports = { getPreview, youtubeId };
