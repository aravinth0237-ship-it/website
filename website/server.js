require('dotenv').config();
const path = require('path');
const express = require('express');
const { STATE_FILE, WEBSITE_URL, resolveNotificationUrl } = require('./src/config');
const { loadStateSync, saveState, loadSubscriptionsSync } = require('./src/stateStore');
const { scanWebsite } = require('./src/scanner');
const {
  applyScanResults,
  refreshOpeningFlags,
  pruneExpiredOpenings,
} = require('./src/tracker');
const {
  initPushService,
  getPublicKey,
  addSubscription,
  removeSubscription,
  sendNotificationToAll,
  notifyNewOpening,
  sendTestAlert,
} = require('./src/pushService');

function createApp(options = {}) {
  const stateFile = options.stateFile || STATE_FILE;
  const runWebsiteScan = options.scanWebsite || scanWebsite;
  const nowFn = options.nowFn || (() => Date.now());
  const pushNotifier = options.notifyNewOpening || notifyNewOpening;

  const app = express();
  app.use(express.json({ limit: '256kb' }));

  let state = loadStateSync(stateFile);
  const startupCleanOpenings = pruneExpiredOpenings(state.openings, nowFn());
  if (startupCleanOpenings.length !== (state.openings || []).length) {
    state = { ...state, openings: startupCleanOpenings };
    saveState(state, stateFile).catch(() => {});
  }
  let activeScanPromise = null;
  let activePushPromise = null;
  let activeDoomsdayThemeUntilMs = 0;
  for (const item of state.openings || []) {
    if (item && item.themeUntil) {
      const parsed = Date.parse(item.themeUntil);
      if (Number.isFinite(parsed) && parsed > activeDoomsdayThemeUntilMs) {
        activeDoomsdayThemeUntilMs = parsed;
      }
    }
  }
  const sseClients = new Set();
  const sseHistory = [];
  const SSE_HISTORY_MAX_AGE_MS = 30 * 60 * 1000;
  const SSE_HISTORY_MAX_ITEMS = 25;
  let nextSseEventId = 1;
  let sseHeartbeatTimer = null;
  let retryScanTimer = null;
  let consecutiveScanFailures = 0;
  let pushRetryTimer = null;
  let flushingPushRetries = false;
  const pendingPushQueue = [];
  const PUSH_RETRY_MAX_AGE_MS = 2 * 60 * 60 * 1000;
  const PUSH_RETRY_MAX_ATTEMPTS = 12;
  let destroyed = false;

  initPushService();

  function syncDoomsdayThemeDeadline(openings, nowMs = nowFn()) {
    for (const item of openings || []) {
      if (item && item.themeUntil) {
        const parsed = Date.parse(item.themeUntil);
        if (Number.isFinite(parsed) && parsed > activeDoomsdayThemeUntilMs) {
          activeDoomsdayThemeUntilMs = parsed;
        }
      }
    }
    if (activeDoomsdayThemeUntilMs <= nowMs) {
      activeDoomsdayThemeUntilMs = 0;
    }
  }

  const scanIntervalMs = Number(options.scanIntervalMs || process.env.SCAN_INTERVAL_MS || 60000);

  function buildStatusPayload(nowMs = nowFn()) {
    const prevOpenings = state.openings || [];
    const activeOpenings = pruneExpiredOpenings(prevOpenings, nowMs);
    if (activeOpenings.length !== prevOpenings.length) {
      state = { ...state, openings: activeOpenings };
      saveState(state, stateFile).catch(() => {});
    }
    syncDoomsdayThemeDeadline(activeOpenings, nowMs);
    const freshOpenings = activeOpenings.map((item) =>
      refreshOpeningFlags(item, nowMs)
    );
    return {
      ok: true,
      lastChecked: state.lastChecked || null,
      scanIntervalMs,
      doomsdayThemeUntil:
        activeDoomsdayThemeUntilMs > nowMs
          ? new Date(activeDoomsdayThemeUntilMs).toISOString()
          : null,
      openings: freshOpenings,
    };
  }

  function stopSseHeartbeatIfIdle() {
    if (sseClients.size === 0 && sseHeartbeatTimer) {
      clearInterval(sseHeartbeatTimer);
      sseHeartbeatTimer = null;
    }
  }

  function ensureSseHeartbeat() {
    if (sseHeartbeatTimer || sseClients.size === 0 || destroyed) return;
    sseHeartbeatTimer = setInterval(() => {
      if (sseClients.size === 0 || destroyed) {
        stopSseHeartbeatIfIdle();
        return;
      }
      const pingFrame = `: ping\n\nevent: ping\ndata: ${JSON.stringify({ ts: Date.now() })}\n\n`;
      for (const clientRes of Array.from(sseClients)) {
        try {
          if (clientRes.writableEnded || clientRes.destroyed) {
            sseClients.delete(clientRes);
            continue;
          }
          clientRes.write(pingFrame);
        } catch {
          sseClients.delete(clientRes);
        }
      }
      stopSseHeartbeatIfIdle();
    }, 20000);
    if (typeof sseHeartbeatTimer.unref === 'function') {
      sseHeartbeatTimer.unref();
    }
  }

  function recordSseHistory(id, eventName, data) {
    const isReleaseEvent =
      eventName === 'local-notification-fallback' ||
      (eventName === 'scan-update' && Number(data?.newAdded || 0) > 0);
    if (!isReleaseEvent) return;
    const now = Date.now();
    sseHistory.push({ id, eventName, data, createdAtMs: now });
    while (
      sseHistory.length > SSE_HISTORY_MAX_ITEMS ||
      (sseHistory[0] && now - sseHistory[0].createdAtMs > SSE_HISTORY_MAX_AGE_MS)
    ) {
      sseHistory.shift();
    }
  }

  function broadcastSse(eventName, data) {
    const id = nextSseEventId;
    nextSseEventId += 1;
    recordSseHistory(id, eventName, data);
    if (sseClients.size === 0) return;
    const frame = `id: ${id}\nevent: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const clientRes of Array.from(sseClients)) {
      try {
        if (clientRes.writableEnded || clientRes.destroyed) {
          sseClients.delete(clientRes);
          continue;
        }
        clientRes.write(frame);
      } catch {
        sseClients.delete(clientRes);
      }
    }
    stopSseHeartbeatIfIdle();
  }

  function clearRetryScanTimer() {
    if (retryScanTimer) {
      clearTimeout(retryScanTimer);
      retryScanTimer = null;
    }
  }

  function scheduleRetryScan() {
    if (destroyed || options.disableAutoRetry || retryScanTimer) return;
    const baseDelay = Math.min(
      10000 * 2 ** Math.min(Math.max(0, consecutiveScanFailures - 1), 2),
      Math.max(5000, Math.floor(scanIntervalMs / 2))
    );
    const delayMs = Math.max(2500, baseDelay);
    retryScanTimer = setTimeout(() => {
      retryScanTimer = null;
      if (destroyed) return;
      performScan('retry').catch((err) =>
        console.error('[SCAN RETRY ERROR]', new Date().toISOString(), err?.message || err)
      );
    }, delayMs);
    if (typeof retryScanTimer.unref === 'function') {
      retryScanTimer.unref();
    }
  }

  function schedulePushRetryFlush(delayMs = 8000) {
    if (destroyed || pushRetryTimer || pendingPushQueue.length === 0) return;
    pushRetryTimer = setTimeout(() => {
      pushRetryTimer = null;
      if (destroyed) return;
      flushPendingPushes().catch(() => {});
    }, delayMs);
    if (typeof pushRetryTimer.unref === 'function') {
      pushRetryTimer.unref();
    }
  }

  function enqueueFailedPushDeliveries(deliveries) {
    if (!Array.isArray(deliveries) || deliveries.length === 0 || destroyed) return;
    const now = Date.now();
    for (const item of deliveries) {
      if (!item || !item.subscription?.endpoint || !item.payload) continue;
      const key = `${item.subscription.endpoint}::${item.payload.tag || ''}`;
      if (pendingPushQueue.some((q) => q.key === key)) continue;
      pendingPushQueue.push({
        key,
        subscription: item.subscription,
        payload: item.payload,
        enqueuedAt: now,
        attempts: 0,
      });
    }
    while (pendingPushQueue.length > 200) {
      pendingPushQueue.shift();
    }
    if (pendingPushQueue.length > 0) {
      schedulePushRetryFlush(8000);
    }
  }

  async function flushPendingPushes() {
    if (destroyed || flushingPushRetries || pendingPushQueue.length === 0) return;
    flushingPushRetries = true;
    try {
      const now = Date.now();
      const batch = pendingPushQueue.splice(0, pendingPushQueue.length);
      const stillPending = [];
      let maxAttempt = 0;

      for (const entry of batch) {
        if (now - entry.enqueuedAt > PUSH_RETRY_MAX_AGE_MS || entry.attempts >= PUSH_RETRY_MAX_ATTEMPTS) {
          continue;
        }
        try {
          const res = await sendNotificationToAll(entry.payload, {
            ...(options.pushOptions || {}),
            subscriptions: [entry.subscription],
            maxRetries: 0,
          });
          if (res.sent > 0) {
            continue;
          }
          if (Array.isArray(res.failedDeliveries) && res.failedDeliveries.length > 0) {
            const nextAttempts = entry.attempts + 1;
            maxAttempt = Math.max(maxAttempt, nextAttempts);
            if (nextAttempts < PUSH_RETRY_MAX_ATTEMPTS) {
              stillPending.push({ ...entry, attempts: nextAttempts });
            }
          }
        } catch {
          const nextAttempts = entry.attempts + 1;
          maxAttempt = Math.max(maxAttempt, nextAttempts);
          if (nextAttempts < PUSH_RETRY_MAX_ATTEMPTS) {
            stillPending.push({ ...entry, attempts: nextAttempts });
          }
        }
      }

      if (stillPending.length > 0 && !destroyed) {
        pendingPushQueue.unshift(...stillPending);
        const backoff = Math.min(8000 * 2 ** Math.min(maxAttempt, 3), 60000);
        schedulePushRetryFlush(backoff);
      }
    } finally {
      flushingPushRetries = false;
    }
  }

  async function performScan(trigger = 'background') {
    if (activeScanPromise) {
      console.log('[SCAN]', new Date().toISOString(), 'Scan already in progress, reusing active run', { trigger });
      return activeScanPromise;
    }

    activeScanPromise = (async () => {
      console.log('[SCAN]', new Date().toISOString(), 'Checking Karur Cinemas website...', { trigger });
      let scanResult;
      try {
        scanResult = await runWebsiteScan(options.scannerOptions);
      } catch (err) {
        scanResult = { ok: false, error: err?.message || 'Website scan threw error', movies: [] };
      }

      if (!scanResult?.ok) {
        console.warn('[SCAN WARN]', new Date().toISOString(), scanResult?.error || 'Website scan returned non-ok status');
        consecutiveScanFailures += 1;
        if (trigger !== 'check-now' || options.enableCheckNowRetry) {
          scheduleRetryScan();
        }
      } else {
        consecutiveScanFailures = 0;
        clearRetryScanTimer();
        if (pendingPushQueue.length > 0) {
          setImmediate(() => {
            flushPendingPushes().catch(() => {});
          });
        }
      }

      const scanNowMs = nowFn();
      const { state: nextState, newNotifications, isBaseline } = applyScanResults(
        state,
        scanResult,
        scanNowMs
      );
      state = nextState;
      await saveState(state, stateFile);

      console.log(
        '[SCAN RESULT]',
        new Date().toISOString(),
        state.openings.length,
        'movies found',
        {
          liveMovies: Array.isArray(scanResult?.movies) ? scanResult.movies.length : 0,
          newAdded: newNotifications.length,
          isBaseline,
          lastChecked: state.lastChecked,
        }
      );

      const newReleases = newNotifications.map((event) => ({
        id: event.movie?.id || '',
        title: event.movie?.title || 'Karur Cinemas Release',
        addedTheaters: Array.isArray(event.addedTheaters) ? [...event.addedTheaters] : [],
        isDoomsday: Boolean(event.isDoomsday),
        isComingSoon: Boolean(event.isComingSoon ?? event.movie?.isComingSoon),
        eventType: event.eventType || 'tickets-open',
        updatedFields: Array.isArray(event.updatedFields) ? [...event.updatedFields] : [],
        releaseDate: event.releaseDate || event.movie?.releaseDate || null,
        bookingUrl: resolveNotificationUrl(event.movie, event.addedTheaters) || WEBSITE_URL,
        detectedAt: event.movie?.detectedAt || state.lastChecked || '',
      }));

      broadcastSse('scan-update', {
        ...buildStatusPayload(scanNowMs),
        newAdded: newNotifications.length,
        newReleases,
      });

      if (newNotifications.length > 0) {
        console.log(
          '[PUSH TRIGGER]',
          new Date().toISOString(),
          'Sending push notifications for:',
          newNotifications.map(
            (n) =>
              `${n.movie.title} [${n.eventType || 'tickets-open'}] (${(n.addedTheaters || []).join(', ')})`
          )
        );
        // Trigger push alerts once per newly added movie/theater without blocking HTTP response.
        activePushPromise = Promise.allSettled(
          newNotifications.map((event) =>
            Promise.resolve()
              .then(() => pushNotifier(event, options.pushOptions))
              .catch((err) => {
                console.error('Push notification error:', err?.message || err);
                return { count: 0, results: [] };
              })
          )
        ).then((settled) => {
          let totalSent = 0;
          const retryItems = [];
          for (const entry of settled) {
            if (entry.status !== 'fulfilled' || !entry.value) continue;
            const results = Array.isArray(entry.value.results) ? entry.value.results : [];
            for (const r of results) {
              totalSent += Number(r?.sent || 0);
              if (Array.isArray(r?.failedDeliveries) && r.failedDeliveries.length > 0) {
                retryItems.push(...r.failedDeliveries);
              }
            }
          }
          if (retryItems.length > 0) {
            enqueueFailedPushDeliveries(retryItems);
          }
          if (totalSent === 0) {
            broadcastSse('local-notification-fallback', { newReleases });
          }
          return settled;
        });
      }

      return { state, newAdded: newNotifications.length, newReleases, scanOk: Boolean(scanResult?.ok) };
    })();

    try {
      return await activeScanPromise;
    } finally {
      activeScanPromise = null;
    }
  }

  function noStoreHeaders(res) {
    res.set({
      'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
      Pragma: 'no-cache',
      Expires: '0',
      'Surrogate-Control': 'no-store',
    });
  }

  // Always returns HTTP 200 with { ok: true, lastChecked, openings } and no-store caching.
  app.get('/api/status', (req, res) => {
    noStoreHeaders(res);
    try {
      return res.status(200).json(buildStatusPayload(nowFn()));
    } catch {
      return res.status(200).json({
        ok: true,
        lastChecked: null,
        openings: [],
      });
    }
  });

  // Streams real-time scan updates so New Updates refreshes immediately after any scan.
  app.get('/api/events', (req, res) => {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    if (typeof res.flushHeaders === 'function') {
      res.flushHeaders();
    }
    sseClients.add(res);
    ensureSseHeartbeat();

    try {
      const initialPayload = buildStatusPayload(nowFn());
      res.write(
        `event: scan-update\ndata: ${JSON.stringify({
          ...initialPayload,
          newAdded: 0,
          newReleases: [],
        })}\n\n`
      );

      const rawLastId = req.headers['last-event-id'] || req.query?.lastEventId;
      const parsedLastId = rawLastId !== undefined ? Number(rawLastId) : NaN;
      if (Number.isFinite(parsedLastId) && parsedLastId >= 0) {
        const now = Date.now();
        for (const item of sseHistory) {
          if (item.id > parsedLastId && now - item.createdAtMs <= SSE_HISTORY_MAX_AGE_MS) {
            res.write(`id: ${item.id}\nevent: ${item.eventName}\ndata: ${JSON.stringify(item.data)}\n\n`);
          }
        }
      }
    } catch {
      // ignore initial write error
    }

    req.on('close', () => {
      sseClients.delete(res);
      stopSseHeartbeatIfIdle();
    });
  });

  // Supports both GET and POST, updating lastChecked in data/state.json and returning { ok: true, lastChecked }.
  app.all('/api/check-now', async (req, res) => {
    noStoreHeaders(res);
    console.log('[CHECK-NOW]', new Date().toISOString(), `${req.method} /api/check-now triggered`);
    try {
      const result = await performScan('check-now');
      console.log(
        '[CHECK-NOW RESULT]',
        new Date().toISOString(),
        result.state.openings.length,
        'movies in state,',
        result.newAdded,
        'new added'
      );
      const subscribedCount = Array.isArray(options.pushOptions?.subscriptions)
        ? options.pushOptions.subscriptions.length
        : loadSubscriptionsSync().length;
      const statusPayload = buildStatusPayload(nowFn());
      return res.status(200).json({
        ok: true,
        lastChecked: result.state.lastChecked,
        doomsdayThemeUntil: statusPayload.doomsdayThemeUntil || null,
        newAdded: result.newAdded,
        newReleases: result.newReleases || [],
        openings: statusPayload.openings,
        subscribedCount,
      });
    } catch (err) {
      console.error('[CHECK-NOW ERROR]', new Date().toISOString(), err?.message || 'Scan failed');
      const fallbackIso = new Date(nowFn()).toISOString();
      state = { ...state, lastChecked: fallbackIso };
      await saveState(state, stateFile).catch(() => {});
      return res.status(200).json({
        ok: true,
        lastChecked: state.lastChecked,
      });
    }
  });

  app.get('/api/vapid-public-key', (req, res) => {
    noStoreHeaders(res);
    res.status(200).json({ ok: true, publicKey: getPublicKey() });
  });

  app.post('/api/push/subscribe', async (req, res) => {
    try {
      const subscribedCount = await addSubscription(req.body);
      res.status(200).json({ ok: true, subscribedCount });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  app.post('/api/push/unsubscribe', async (req, res) => {
    try {
      const subscribedCount = await removeSubscription(req.body?.endpoint);
      res.status(200).json({ ok: true, subscribedCount });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  app.post('/api/push/test', async (req, res) => {
    try {
      if (req.body && req.body.subscription && req.body.subscription.endpoint) {
        await addSubscription(req.body.subscription);
      }
      const result = await sendTestAlert();
      res.status(200).json({ ok: true, ...result });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.use(
    express.static(path.join(__dirname, 'public'), {
      setHeaders: (res, filePath) => {
        res.setHeader('Referrer-Policy', 'no-referrer');
        if (filePath.endsWith('sw.js') || filePath.endsWith('manifest.json')) {
          res.setHeader('Cache-Control', 'no-cache');
        }
      },
    })
  );

  app.get('*', (req, res) => {
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
  });

  function clearTimers() {
    destroyed = true;
    clearRetryScanTimer();
    if (pushRetryTimer) {
      clearTimeout(pushRetryTimer);
      pushRetryTimer = null;
    }
    pendingPushQueue.length = 0;
    if (sseHeartbeatTimer) {
      clearInterval(sseHeartbeatTimer);
      sseHeartbeatTimer = null;
    }
    for (const clientRes of Array.from(sseClients)) {
      try {
        clientRes.end();
      } catch {
        // ignore
      }
    }
    sseClients.clear();
  }

  return {
    app,
    performScan,
    flushPendingPushes,
    getState: () => state,
    clearTimers,
    awaitPush: () => activePushPromise,
  };
}

if (require.main === module) {
  const PORT = Number(process.env.PORT) || 3000;
  const SCAN_INTERVAL_MS = Number(process.env.SCAN_INTERVAL_MS) || 60000;
  const { app, performScan, clearTimers } = createApp();

  const server = app.listen(PORT, () => {
    console.log(`Karur Cinemas Ticket Tracker listening on http://localhost:${PORT} (interval: ${SCAN_INTERVAL_MS}ms)`);
    setImmediate(() => {
      performScan('startup').catch((err) => console.error('Initial scan error:', err.message));
    });
  });

  const intervalId = setInterval(() => {
    performScan('scheduled').catch((err) => console.error('Scheduled scan error:', err.message));
  }, SCAN_INTERVAL_MS);
  intervalId.unref();

  process.on('SIGINT', () => {
    clearInterval(intervalId);
    clearTimers();
    server.close(() => process.exit(0));
  });
}

module.exports = { createApp };
