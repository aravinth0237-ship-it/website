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
  let sseHeartbeatTimer = null;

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

  const scanIntervalMs = Number(options.scanIntervalMs || process.env.SCAN_INTERVAL_MS || 120000);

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
    if (sseHeartbeatTimer || sseClients.size === 0) return;
    sseHeartbeatTimer = setInterval(() => {
      if (sseClients.size === 0) {
        stopSseHeartbeatIfIdle();
        return;
      }
      for (const clientRes of Array.from(sseClients)) {
        try {
          if (clientRes.writableEnded || clientRes.destroyed) {
            sseClients.delete(clientRes);
            continue;
          }
          clientRes.write(': ping\n\n');
        } catch {
          sseClients.delete(clientRes);
        }
      }
      stopSseHeartbeatIfIdle();
    }, 25000);
    if (typeof sseHeartbeatTimer.unref === 'function') {
      sseHeartbeatTimer.unref();
    }
  }

  function broadcastSse(eventName, data) {
    if (sseClients.size === 0) return;
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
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

  async function performScan(trigger = 'background') {
    if (activeScanPromise) {
      console.log('[SCAN]', new Date().toISOString(), 'Scan already in progress, reusing active run', { trigger });
      return activeScanPromise;
    }

    activeScanPromise = (async () => {
      console.log('[SCAN]', new Date().toISOString(), 'Checking Karur Cinemas website...', { trigger });
      const scanResult = await runWebsiteScan(options.scannerOptions);
      if (!scanResult?.ok) {
        console.warn('[SCAN WARN]', new Date().toISOString(), scanResult?.error || 'Website scan returned non-ok status');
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
          for (const entry of settled) {
            if (entry.status !== 'fulfilled' || !entry.value) continue;
            const results = Array.isArray(entry.value.results) ? entry.value.results : [];
            for (const r of results) {
              totalSent += Number(r?.sent || 0);
            }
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
    getState: () => state,
    clearTimers,
    awaitPush: () => activePushPromise,
  };
}

if (require.main === module) {
  const PORT = Number(process.env.PORT) || 3000;
  const SCAN_INTERVAL_MS = Number(process.env.SCAN_INTERVAL_MS) || 120000;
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
