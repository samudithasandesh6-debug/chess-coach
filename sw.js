// Service worker: makes the app work offline.
const V = 'cc-v1';
const SHELL = ['./', 'index.html', 'app.js', 'core.js', 'lessons.js', 'manifest.json', 'vendor/chess.js', 'engine/manifest.json', 'icon-192.png', 'icon-512.png'];
self.addEventListener('install', e => { e.waitUntil(caches.open(V).then(c => Promise.all(SHELL.map(u => c.add(u).catch(() => {})))).then(() => self.skipWaiting())); });
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== V).map(k => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', e => {
  const req = e.request; const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin) return;
  const heavy = /\/engine\/.+\.(js|wasm)$/.test(url.pathname); // big hashed files: cache-first, never re-download
  e.respondWith(caches.match(req, { ignoreSearch: true }).then(hit => {
    if (hit && heavy) return hit;
    const net = fetch(req).then(res => { if (res.ok) { const cp = res.clone(); caches.open(V).then(c => c.put(req, cp)); } return res; }).catch(() => hit);
    return hit || net;
  }));
});
