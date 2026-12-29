// Service worker: caches the app shell so the installed app opens instantly and offline.
// API calls always go to the network. The app itself keeps a copy of your notes for offline use (js/offline.js).
// The server fills in the build and the list of code files when it sends this file.
const BUILD = '__BUILD__';
const CODE = '__CODE__';
const VERSION = `studio-notes-${BUILD}`;
const MEDIA = 'sn-media'; // pictures in notes, removed when you sign out
const SHELL = ['/', ...CODE.map((f) => `/v/${BUILD}${f}`), '/manifest.webmanifest', '/icons/icon.svg', '/icons/icon-192.png', '/icons/icon-512.png'];

self.addEventListener('install', (e) => {
  // "reload" skips the browser's own cache, so old files can't end up in the new version.
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL.map((u) => new Request(u, { cache: 'reload' })))).then(() => self.skipWaiting()));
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
      const saved = await (await caches.open(VERSION)).match('/');
      if (!saved) return fetch(e.request);
      const slow = new Promise((resolve) => { setTimeout(() => resolve(saved), 4000); });
      const net = fetch(e.request).then((res) => (res.status >= 500 ? saved : res), () => saved);
      return Promise.race([net, slow]);
    })());
    return;
  }
  // Code: its address changes with every build, so a saved copy is always the right one.
  if (url.pathname.startsWith('/v/')) {
    e.respondWith(caches.open(VERSION).then(async (c) => (await c.match(url.pathname)) || fetch(e.request)));
    return;
  }
  // Icons and the like: show the saved one, and check for a newer one in the background.
  e.respondWith(caches.open(VERSION).then(async (cache) => {
    const cached = await cache.match(e.request);
    const fresh = fetch(e.request, { cache: 'no-cache' }).then((res) => { if (res.ok) cache.put(e.request, res.clone()); return res; }).catch(() => cached);
    return cached || fresh;
  }));
});

// ---------- notifications ----------
self.addEventListener('push', (e) => {
  let m = {}; try { m = e.data.json(); } catch { /* shown without details */ }
  e.waitUntil((async () => {
    await self.registration.showNotification(m.title || 'Studio Notes', { body: m.body || 'You have a new notification', icon: '/icons/icon-192.png', badge: '/icons/badge.png', tag: m.tag || 'studio-notes', renotify: true, data: { url: m.url || '/tasks' } });
    if (m.unread) await self.navigator.setAppBadge?.(m.unread).catch(() => {});
  })());
});
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = new URL(e.notification.data?.url || '/', location.origin).href;
  e.waitUntil((async () => {
    const open = (await self.clients.matchAll({ type: 'window', includeUncontrolled: true })).find((c) => new URL(c.url).origin === location.origin);
    if (!open) return self.clients.openWindow(url);
    open.postMessage({ type: 'open', url });
    return open.focus().catch(() => self.clients.openWindow(url));
  })());
});
