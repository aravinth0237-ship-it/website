const CACHE_NAME = 'karur-cinemas-tracker-v22';
const APP_SHELL = ['/', '/index.html', '/styles.css', '/app.js', '/manifest.json', '/icons/icon-192.png'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_SHELL)).catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);

  // Never cache API endpoints; always fetch fresh network responses.
  if (url.pathname.startsWith('/api/')) {
    return;
  }

  if (event.request.method !== 'GET' || url.origin !== self.location.origin) {
    return;
  }

  event.respondWith(
    fetch(event.request)
      .then((response) => {
        if (response && response.ok) {
          const copy = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy)).catch(() => {});
        }
        return response;
      })
      .catch(() => caches.match(event.request))
  );
});

function resolveSafeAppTarget(rawUrl, rawTab) {
  let tab = rawTab === 'new' || rawTab === 'soon' || rawTab === 'all' ? rawTab : '';
  if (rawUrl) {
    try {
      const parsed = new URL(rawUrl, self.location.origin);
      if (parsed.origin === self.location.origin) {
        const paramTab = parsed.searchParams.get('tab');
        if (!tab && (paramTab === 'new' || paramTab === 'soon' || paramTab === 'all')) {
          tab = paramTab;
        }
        return {
          tab: tab || 'new',
          url: parsed.href,
        };
      }
    } catch {
      // Fall through to safe local-origin tab URL.
    }
  }
  const safeTab = tab || 'new';
  return {
    tab: safeTab,
    url: new URL(`/?tab=${encodeURIComponent(safeTab)}`, self.location.origin).href,
  };
}

self.addEventListener('push', (event) => {
  let payload = {
    title: 'Karur Cinemas Ticket Tracker',
    body: 'New ticket opening detected on karurcinemas.com',
    icon: '/icons/icon-192.png',
    badge: '/icons/icon-192.png',
    tab: 'new',
    url: '/?tab=new',
  };

  if (event.data) {
    try {
      payload = { ...payload, ...event.data.json() };
    } catch {
      payload.body = event.data.text() || payload.body;
    }
  }

  const target = resolveSafeAppTarget(payload.url, payload.tab);

  event.waitUntil(
    Promise.all([
      self.registration.showNotification(payload.title, {
        body: payload.body,
        icon: payload.icon || '/icons/icon-192.png',
        badge: payload.badge || '/icons/icon-192.png',
        tag: payload.tag || `kc-${Date.now()}`,
        renotify: Boolean(payload.renotify),
        requireInteraction: Boolean(payload.requireInteraction),
        vibrate: payload.urgent ? [250, 100, 250, 100, 350] : [150, 80, 150],
        data: {
          url: target.url,
          tab: target.tab,
          movieId: payload.movieId || '',
        },
      }),
      self.clients && typeof self.clients.matchAll === 'function'
        ? self.clients
            .matchAll({ type: 'window', includeUncontrolled: true })
            .then((clients) => {
              for (const client of clients) {
                try {
                  if (
                    new URL(client.url).origin === self.location.origin &&
                    typeof client.postMessage === 'function'
                  ) {
                    client.postMessage({
                      type: 'PUSH_RECEIVED',
                      tab: target.tab,
                      movieId: payload.movieId || '',
                      urgent: Boolean(payload.urgent),
                    });
                  }
                } catch {
                  // ignore malformed client URL
                }
              }
            })
            .catch(() => {})
        : Promise.resolve(),
    ])
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const data = event.notification?.data || {};
  const target = resolveSafeAppTarget(data.url, data.tab);

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      let matchingClient = null;
      for (const client of clients) {
        try {
          if (new URL(client.url).origin === self.location.origin) {
            matchingClient = client;
            if (client.focused || client.visibilityState === 'visible') {
              break;
            }
          }
        } catch {
          // ignore malformed client URL
        }
      }

      if (matchingClient) {
        if (typeof matchingClient.postMessage === 'function') {
          matchingClient.postMessage({
            type: 'OPEN_NOTIFICATION_TAB',
            tab: target.tab,
            movieId: data.movieId || '',
          });
        }
        if ('focus' in matchingClient) {
          return matchingClient.focus();
        }
        return undefined;
      }

      if (self.clients.openWindow) {
        return self.clients.openWindow(target.url);
      }
      return undefined;
    })
  );
});
