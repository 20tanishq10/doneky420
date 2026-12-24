// Keeps the app opening when venue signal drops. Always tries the network first.
const CACHE = 'iicm-2';
const SHELL = ['/', '/app.js', '/logic.js', '/style.css', '/anek.woff2', '/icon.svg'];
// The schedule needs a signed-in person, so it is kept only after it has loaded once.
const FILES = [...SHELL, '/api/schedule'];
self.addEventListener('install', (e) => { e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL))); self.skipWaiting(); });
self.addEventListener('activate', (e) => e.waitUntil(caches.keys().then((k) => Promise.all(k.filter((n) => n !== CACHE).map((n) => caches.delete(n)))).then(() => self.clients.claim())));
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  const path = url.pathname;
  if (e.request.method !== 'GET' || url.origin !== location.origin || !FILES.includes(path)) return;
  e.respondWith(fetch(e.request).then((r) => {
    if (r.ok) { const copy = r.clone(); caches.open(CACHE).then((c) => c.put(path, copy)); }
    return r;
  }).catch(() => caches.match(path)));
});

// Notifications sent by the server, shown even when the app is closed.
self.addEventListener('push', (e) => {
  let n = {}; try { n = e.data.json(); } catch { /* show the plain fallback */ }
  e.waitUntil(self.registration.showNotification(n.title ?? 'IICM schedule', { body: n.body ?? 'Open the app for the latest times.', tag: n.tag, renotify: !!n.tag, icon: '/icon-512.png', data: { open: n.open } }));
});
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const { open } = e.notification.data ?? {};
  e.waitUntil(self.clients.matchAll({ type: 'window' }).then(async ([page]) => {
    if (!page) return self.clients.openWindow(open ? `/?open=${encodeURIComponent(open)}` : '/');
    if (open) page.postMessage({ open });
    return page.focus();
  }));
});
