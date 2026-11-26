// Минимальный service worker: нужен для установки как приложения.
// Сеть всегда в приоритете, чтобы не показывать устаревший интерфейс.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') return;
  e.respondWith(fetch(e.request).catch(() => new Response('Нет подключения к интернету', { status: 503 })));
});
