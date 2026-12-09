// Kvitlech service worker: keeps a copy of the game page on the device so the
// app opens instantly, even while the free server is still waking up.
const CACHE = 'kvitlech-v1';
const SHELL = ['/', '/manifest.webmanifest', '/icon-192.png', '/icon-512.png', '/apple-touch-icon.png', '/favicon-32.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).catch(() => {}).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

// Only keep a page that really is the game (not a hosting "waking up" page).
async function freshShell() {
  const res = await fetch('/', { cache: 'no-store' });
  const text = await res.clone().text();
  if (!res.ok || !text.includes('<div id="app">')) throw new Error('not the game page');
  const cache = await caches.open(CACHE);
  const old = await cache.match('/');
  const changed = old ? (await old.text()) !== text : false;
  await cache.put('/', res);
  return { text, changed };
}

self.addEventListener('fetch', e => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname === '/events' || url.pathname === '/ping') return;

  if (req.mode === 'navigate') {
    e.respondWith((async () => {
      const cache = await caches.open(CACHE);
      const cached = await cache.match('/');
      const update = freshShell();
      if (cached) {
        // Open the saved copy right away; fetch the newest version in the background.
        e.waitUntil(update.then(async r => {
          if (!r.changed) return;
          for (const c of await self.clients.matchAll({ type: 'window' })) c.postMessage('kv-updated');
        }).catch(() => {}));
        return cached;
      }
      try { await update; return (await cache.match('/')) || fetch(req); }
      catch { return fetch(req); }
    })());
    return;
  }

  if (SHELL.includes(url.pathname)) {
    e.respondWith(caches.match(req).then(hit => hit || fetch(req)));
  }
});
