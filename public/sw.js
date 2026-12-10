const CACHE_NAME = 'campusfinds-v1';

self.addEventListener('install', event => {
  self.skipWaiting();
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const cacheNames = await caches.keys();
    await Promise.all(
      cacheNames
        .filter(name => name.startsWith('campusfinds-') && name !== CACHE_NAME)
        .map(name => caches.delete(name))
    );
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', event => {
  if (event.request.method !== 'GET') return;

  event.respondWith((async () => {
    try {
      const networkResponse = await fetch(event.request);
      if (networkResponse && networkResponse.status === 200) {
        const url = new URL(event.request.url);
        if (url.origin === self.location.origin && event.request.mode === 'navigate') {
          const cache = await caches.open(CACHE_NAME);
          await cache.put('/index.html', networkResponse.clone());
        }
      }
      return networkResponse;
    } catch (error) {
      if (event.request.mode === 'navigate') {
        const cachedPage = await caches.match('/index.html');
        if (cachedPage) return cachedPage;
      }
      return caches.match(event.request);
    }
  })());
});
