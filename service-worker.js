// Кэшируется только оболочка приложения. API, тексты, аудио и видео всегда идут в сеть.
const CACHE = 'morrisound-v1';
const SHELL = ['./', './index.html', './manifest.json', './logo.png'];
const STATIC_HOSTS = ['fonts.googleapis.com', 'fonts.gstatic.com', 'cdn.jsdelivr.net'];

self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE)
    .then(cache => Promise.all(SHELL.map(url => cache.add(url).catch(() => {}))))
    .then(() => self.skipWaiting()));
});

self.addEventListener('activate', event => {
  event.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', event => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== 'GET' || request.headers.has('range')) return;
  const put = response => {
    if (response.ok || response.type === 'opaque') {
      const copy = response.clone();
      event.waitUntil(caches.open(CACHE).then(cache => cache.put(request, copy)));
    }
    return response;
  };
  if (STATIC_HOSTS.includes(url.hostname)) {
    event.respondWith(caches.match(request).then(hit => hit || fetch(request).then(put)));
    return;
  }
  if (url.origin !== location.origin || url.pathname.includes('/api/') || url.pathname.includes('/backgrounds/')) return;
  // Сначала сеть (обновления приходят сразу), без сети — из кэша
  event.respondWith(fetch(request).then(put).catch(() => caches.match(request)
    .then(hit => hit || (request.mode === 'navigate' ? caches.match('./index.html') : Response.error()))));
});
