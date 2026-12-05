// Offline cache for the app shell. Gemini requests always go to the network.
const CACHE = 'dietsport-v17';
const SHELL = ['./', 'index.html', 'manifest.webmanifest', 'icon.svg', 'icon-192.png', 'icon-512.png', 'icon-maskable-192.png', 'icon-maskable-512.png', 'route.js', 'privacy.html'];
self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE && k !== 'dietsport-push').map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || /generativelanguage|overpass|open-meteo|tile\.openstreetmap/.test(u.hostname)) return;
  // Network first for the page, so updates arrive; cache as fallback offline.
  e.respondWith(
    fetch(e.request).then(r => {
      if (r.ok && !u.search && (u.origin === location.origin || u.hostname.endsWith('gstatic.com') || u.hostname.endsWith('googleapis.com'))) {
        const copy = r.clone(); caches.open(CACHE).then(c => c.put(e.request, copy));
      }
      return r;
    }).catch(() => caches.match(e.request).then(m => m || caches.match('index.html')))
  );
});

// A push from the server carries no data: it only says "a reminder is due now".
// The text is in the schedule the app saved on the phone; show every reminder due in the last few minutes, once.
self.addEventListener('push', e => {
  e.waitUntil((async () => {
    const c = await caches.open('dietsport-push');
    const r = await c.match('/push-schedule'), s = await c.match('/push-shown');
    const list = r ? await r.json() : [], shown = s ? await s.json() : [];
    const now = Date.now();
    const due = list.filter(x => x.at <= now + 60000 && x.at > now - 15 * 60000 && !shown.includes(x.tag));
    for (const x of due) await self.registration.showNotification(x.title, { body: x.body, tag: x.tag, icon: 'icon-192.png', badge: 'icon-192.png', lang: 'he', dir: 'rtl' });
    if (due.length) await c.put('/push-shown', new Response(JSON.stringify([...shown, ...due.map(x => x.tag)].slice(-200))));
  })());
});

// Tapping a reminder opens (or focuses) the app.
self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(cs => {
    for (const c of cs) if ('focus' in c) return c.focus();
    return self.clients.openWindow('./');
  }));
});
