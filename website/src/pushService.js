const webPush = require('web-push');
const {
  loadSubscriptionsSync,
  saveSubscriptions,
  loadVapidSync,
  saveVapidSync,
} = require('./stateStore');
const { resolveNotificationUrl } = require('./config');

let initialized = false;
let cachedPublicKey = '';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function initPushService() {
  if (initialized && cachedPublicKey) return cachedPublicKey;

  let publicKey = process.env.VAPID_PUBLIC_KEY || '';
  let privateKey = process.env.VAPID_PRIVATE_KEY || '';

  if (!publicKey || !privateKey) {
    const stored = loadVapidSync();
    if (stored) {
      publicKey = stored.publicKey;
      privateKey = stored.privateKey;
    } else {
      const generated = webPush.generateVAPIDKeys();
      publicKey = generated.publicKey;
      privateKey = generated.privateKey;
      saveVapidSync({ publicKey, privateKey });
    }
  }

  const subject = process.env.VAPID_SUBJECT || 'mailto:alerts@karurcinemas-tracker.local';
  webPush.setVapidDetails(subject, publicKey, privateKey);
  cachedPublicKey = publicKey;
  initialized = true;
  return publicKey;
}

function getPublicKey() {
  return initPushService();
}

async function addSubscription(subscription) {
  if (!subscription || !subscription.endpoint || !subscription.keys) {
    throw new Error('Invalid push subscription payload');
  }
  const current = loadSubscriptionsSync();
  const filtered = current.filter((item) => item.endpoint !== subscription.endpoint);
  filtered.push(subscription);
  await saveSubscriptions(filtered);
  return filtered.length;
}

async function removeSubscription(endpoint) {
  if (!endpoint) return loadSubscriptionsSync().length;
  const current = loadSubscriptionsSync();
  const filtered = current.filter((item) => item.endpoint !== endpoint);
  await saveSubscriptions(filtered);
  return filtered.length;
}

async function sendNotificationToAll(payload, options = {}) {
  initPushService();
  const sender = options.sendNotification || webPush.sendNotification.bind(webPush);
  const subscriptions = options.subscriptions || loadSubscriptionsSync();
  if (subscriptions.length === 0) {
    return { sent: 0, failed: 0, total: 0 };
  }

  const bodyString = JSON.stringify(payload);
  const expiredEndpoints = new Set();
  let sent = 0;
  let failed = 0;

  await Promise.all(
    subscriptions.map(async (sub) => {
      try {
        await sender(sub, bodyString);
        sent += 1;
      } catch (err) {
        failed += 1;
        if (err && (err.statusCode === 404 || err.statusCode === 410)) {
          expiredEndpoints.add(sub.endpoint);
        }
      }
    })
  );

  if (expiredEndpoints.size > 0 && !options.subscriptions) {
    const remaining = subscriptions.filter((sub) => !expiredEndpoints.has(sub.endpoint));
    await saveSubscriptions(remaining);
  }

  return { sent, failed, total: subscriptions.length };
}

function formatReleaseDateLabel(rawDate) {
  if (!rawDate) return '';
  const str = String(rawDate).trim();
  const match = str.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (match) {
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const idx = Number(match[2]) - 1;
    if (idx >= 0 && idx < 12) {
      return `${months[idx]} ${Number(match[3])}, ${match[1]}`;
    }
  }
  const parsed = new Date(str);
  return Number.isNaN(parsed.getTime())
    ? str
    : parsed.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

/**
 * Triggers Web Push notifications ONLY when a brand-new running opening enters New Updates:
 * - Avengers: Doomsday (tickets open) -> 5 separate urgent push notifications, 2 seconds apart.
 * - Coming Soon notifications (if triggered) -> 1 clean Coming Soon push notification opening ?tab=soon.
 * - Normal new openings -> 1 clean push notification opening ?tab=new inside the tracker website.
 */
async function notifyNewOpening(
  { movie, addedTheaters, isDoomsday, isComingSoon, eventType, updatedFields, releaseDate },
  options = {}
) {
  const theatersList =
    addedTheaters && addedTheaters.length > 0 ? addedTheaters : movie.theaters || [];
  const theaterText = theatersList.length > 0 ? theatersList.join(', ') : 'Karur Cinemas';
  const bookingUrl = resolveNotificationUrl(movie, addedTheaters);
  const batchId = Date.now();

  if (isDoomsday) {
    const delayMs = options.doomsdayDelayMs ?? 2000;
    const results = [];
    for (let i = 1; i <= 5; i += 1) {
      const payload = {
        title: `🚨 URGENT (${i}/5): ${movie.title} — Bookings LIVE!`,
        body: `${movie.title} open at ${theaterText} in Karur! Tap to view in New Updates.`,
        icon: '/icons/icon-192.png',
        badge: '/icons/icon-192.png',
        tag: `doomsday-${movie.id}-${batchId}-${i}`,
        renotify: true,
        requireInteraction: true,
        urgent: true,
        tab: 'new',
        movieId: movie?.id || '',
        bookingUrl,
        url: '/?tab=new',
      };
      results.push(await sendNotificationToAll(payload, options));
      if (i < 5 && delayMs > 0) {
        await sleep(delayMs);
      }
    }
    return { count: 5, results };
  }

  const releaseLabel = formatReleaseDateLabel(releaseDate || movie?.releaseDate);
  const soonMode =
    eventType === 'coming-soon-added' ||
    eventType === 'coming-soon-updated' ||
    (Boolean(isComingSoon ?? movie?.isComingSoon) && theatersList.length === 0);

  if (soonMode) {
    const isUpdate = eventType === 'coming-soon-updated';
    const fieldsList = Array.isArray(updatedFields) && updatedFields.length > 0 ? updatedFields.join(', ') : '';
    const title = isUpdate
      ? `🔔 Coming Soon Updated: ${movie.title}`
      : `🗓️ Coming Soon: ${movie.title}`;
    const parts = [];
    if (isUpdate) {
      parts.push(fieldsList ? `Updated ${fieldsList}` : 'Listing updated');
    } else {
      parts.push('Added to Coming Soon');
    }
    if (releaseLabel) {
      parts.push(`Release: ${releaseLabel}`);
    }
    parts.push('Karur Cinemas');

    const payload = {
      title,
      body: parts.join(' • '),
      icon: '/icons/icon-192.png',
      badge: '/icons/icon-192.png',
      tag: `${isUpdate ? 'coming-soon-update' : 'coming-soon'}-${movie.id}-${batchId}`,
      renotify: true,
      requireInteraction: false,
      urgent: false,
      tab: 'soon',
      movieId: movie?.id || '',
      bookingUrl,
      url: '/?tab=soon',
    };
    const result = await sendNotificationToAll(payload, options);
    return { count: 1, results: [result] };
  }

  const payload = {
    title: `🎬 New Tickets Open: ${movie.title}`,
    body: `Now booking at ${theaterText} • Karur Cinemas`,
    icon: '/icons/icon-192.png',
    badge: '/icons/icon-192.png',
    tag: `opening-${movie.id}-${batchId}`,
    renotify: true,
    requireInteraction: false,
    urgent: false,
    tab: 'new',
    movieId: movie?.id || '',
    bookingUrl,
    url: '/?tab=new',
  };
  const result = await sendNotificationToAll(payload, options);
  return { count: 1, results: [result] };
}

async function sendTestAlert(options = {}) {
  const payload = {
    title: '🎟️ Karur Cinemas Ticket Tracker — Test Alert',
    body: 'Push alerts are active! You will be notified immediately when new bookings open in Karur.',
    icon: '/icons/icon-192.png',
    badge: '/icons/icon-192.png',
    tag: `test-alert-${Date.now()}`,
    renotify: true,
    requireInteraction: false,
    urgent: false,
    tab: 'all',
    url: '/?tab=all',
  };
  const delivery = await sendNotificationToAll(payload, options);
  return { payload, ...delivery };
}

module.exports = {
  initPushService,
  getPublicKey,
  addSubscription,
  removeSubscription,
  sendNotificationToAll,
  notifyNewOpening,
  sendTestAlert,
};
