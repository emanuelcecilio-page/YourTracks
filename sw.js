/* YourTracks Player · Service Worker
   Estratégia:
   - App shell (HTML/manifest/ícones): cache-first, atualiza em background
   - SoundTouchJS (CDN jsDelivr): cache-first (para funcionar offline em palco)
   - Áudio do utilizador vive no IndexedDB, não passa por aqui
*/
const CACHE = 'yourtracks-v1';
const SHELL = [
  './',
  './index.html',
  './manifest.json',
  './icon-192.png',
  './icon-512.png'
];
// O SoundTouch é carregado por import() dinâmico; cacheamos quando passar.
const ST_URL = 'https://cdn.jsdelivr.net/npm/soundtouchjs@0.1.30/dist/soundtouch.js';

self.addEventListener('install', e => {
  e.waitUntil(
    caches.open(CACHE).then(c => c.addAll(SHELL)).catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys().then(keys =>
      Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);

  // SoundTouch do CDN — cache-first (essencial para pitch/tempo offline)
  if (req.url === ST_URL || url.hostname === 'cdn.jsdelivr.net') {
    e.respondWith(
      caches.open(CACHE).then(async cache => {
        const hit = await cache.match(req);
        if (hit) return hit;
        try {
          const res = await fetch(req);
          if (res && res.ok) cache.put(req, res.clone());
          return res;
        } catch (err) {
          return hit || Response.error();
        }
      })
    );
    return;
  }

  // App shell (mesma origem) — cache-first com refresh em background
  if (url.origin === self.location.origin) {
    e.respondWith(
      caches.open(CACHE).then(async cache => {
        const hit = await cache.match(req);
        const network = fetch(req).then(res => {
          if (res && res.ok) cache.put(req, res.clone());
          return res;
        }).catch(() => hit);
        return hit || network;
      })
    );
  }
});
