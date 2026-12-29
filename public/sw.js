// Service worker: caches the app shell so the installed app opens instantly and offline.
// API calls always go to the network. The app itself keeps a copy of your notes for offline use (js/offline.js).
const VERSION = 'studio-notes-v4';
const MEDIA = 'sn-media'; // pictures in notes, removed when you sign out
const SHELL = ['/', '/css/app.css', '/js/app.js', '/js/ui.js', '/js/api.js', '/js/editor.js', '/js/templates.js', '/js/offline.js',
  '/manifest.webmanifest', '/icons/icon.svg', '/icons/icon-192.png', '/icons/icon-512.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== VERSION && k !== MEDIA).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  // Pictures never change once uploaded, so the saved copy is always right.
  if (url.pathname.startsWith('/uploads/') && e.request.destination === 'image') {
    e.respondWith(caches.open(MEDIA).then(async (c) => {
      const hit = await c.match(url.pathname); if (hit) return hit;
      const res = await fetch(e.request); if (res.status === 200) c.put(url.pathname, res.clone()).catch(() => {}); return res;
    }));
    return;
  }
  if (/^\/(api|uploads|oauth|mcp|\.well-known)(\/|$)/.test(url.pathname)) return;
  // Opening the app: network first. Use the saved copy when there is no answer, or none within 4 seconds (weak signal).
  if (e.request.mode === 'navigate') {
    e.respondWith((async () => {
      const saved = await caches.match('/');
      if (!saved) return fetch(e.request);
      const slow = new Promise((resolve) => { setTimeout(() => resolve(saved), 4000); });
      const net = fetch(e.request).then((res) => (res.status >= 500 ? saved : res), () => saved);
      return Promise.race([net, slow]);
    })());
    return;
  }
  // Static assets: stale-while-revalidate.
  e.respondWith(caches.open(VERSION).then(async (cache) => {
    const cached = await cache.match(e.request);
    const fresh = fetch(e.request).then((res) => { if (res.ok) cache.put(e.request, res.clone()); return res; }).catch(() => cached);
    return cached || fresh;
  }));
});
