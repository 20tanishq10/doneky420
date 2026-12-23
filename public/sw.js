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
