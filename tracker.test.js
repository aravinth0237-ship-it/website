const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const vm = require('node:vm');

const {
  WEBSITE_URL,
  THEATERS,
  NORMAL_NEW_DURATION_MS,
  DOOMSDAY_NEW_DURATION_MS,
  extractTheaterNames,
  isAvengersDoomsday,
} = require('../src/config');
const { loadStateSync } = require('../src/stateStore');
const { parseOuterMoviesHtml, mergeMovieEntries, scanWebsite } = require('../src/scanner');
const { readPosterWithAI, posterCache } = require('../src/posterOcr');
const { applyScanResults } = require('../src/tracker');
const { notifyNewOpening } = require('../src/pushService');
const { createApp } = require('../server');

const SAMPLE_KARUR_HTML = `
<!doctype html>
<html>
<body>
  <section class="container">
    <div class="movie-container">
      <div class="film-img"><div class="img-container">
        <img src="https://www.elloracinema.com/uploads/movie/1.jpg" alt="Delivery Boy" />
      </div></div>
      <div class="film-details"><div class="film-info">
        <h3>Delivery Boy</h3>
        <h5>[Screen : Ellora 4K Dolby Atmos]</h5>
        <a href="https://www.karurcinemas.com/movies/abc">Book a ticket</a>
      </div></div>
    </div>
    <div class="movie-container">
      <div class="film-img"><div class="img-container">
        <img src="https://www.amuthatheatres.com/uploads/movie/2.jpg" alt="Niram" />
      </div></div>
      <div class="film-details"><div class="film-info">
        <h3>Niram</h3>
        <h5>[Screen : PonAmutha Dolby Atmos]</h5>
      </div></div>
    </div>
    <div class="movie-container">
      <div class="film-img"><div class="img-container">
        <img src="https://www.ajanthacinema.com/uploads/movie/3.jpg" alt="O.M" />
      </div></div>
      <div class="film-details"><div class="film-info">
        <h3>O.M</h3>
        <h5>[Screen : Ajantha 4K Dolby Atmos]</h5>
      </div></div>
    </div>
    <div class="movie-container">
      <div class="film-img"><div class="img-container">
        <img src="https://www.thinnappatheatre.com/uploads/movie/4.jpg" alt="O.M" />
      </div></div>
      <div class="film-details"><div class="film-info">
        <h3>O.M</h3>
        <h5>[Screen : Thinnappa Screen-1 4K Dolby Atmos]</h5>
      </div></div>
    </div>
    <div class="movie-container">
      <div class="film-img"><div class="img-container">
        <img src="https://s2.thinnappatheatre.com/uploads/movie/5.jpg" alt="Ramayana" />
      </div></div>
      <div class="film-details"><div class="film-info">
        <h3>Ramayana</h3>
        <h5>[Screen : Amutha 4K Dolby Atmos, Thinnappa Screen-2 RGB Laser Atmos]</h5>
      </div></div>
    </div>
  </section>
</body>
</html>`;

test('Theater extraction distinguishes PonAmutha from Amutha and detects all 7 theaters', () => {
  assert.deepEqual(extractTheaterNames('[Screen : PonAmutha Dolby Atmos]'), ['PonAmutha']);
  assert.deepEqual(extractTheaterNames('[Screen : Amutha 4K Dolby Atmos, Thinnappa Screen-2]'), [
    'Thinnappa',
    'Amutha',
  ]);
  assert.deepEqual(
    extractTheaterNames('Ajantha, Ellora, Thinnappa, Amutha, PonAmutha, Kalaiarangam, Kavithalaya'),
    ['PonAmutha', 'Ajantha', 'Ellora', 'Thinnappa', 'Amutha', 'Kalaiarangam', 'Kavithalaya']
  );
  assert.equal(THEATERS.length, 7);
});

test('Outer scanner fetches ONLY WEBSITE_URL with browser User-Agent and merges duplicate movie cards', async () => {
  const requestedUrls = [];
  let seenUserAgent = '';

  const mockFetch = async (url, init) => {
    requestedUrls.push(url);
    seenUserAgent = init?.headers?.['User-Agent'] || '';
    return {
      ok: true,
      status: 200,
      text: async () => SAMPLE_KARUR_HTML,
    };
  };

  const result = await scanWebsite({ fetchImpl: mockFetch });
  assert.equal(result.ok, true);
  assert.deepEqual(requestedUrls, [WEBSITE_URL]); // Never crawls inner booking pages!
  assert.match(seenUserAgent, /Mozilla\/5\.0/);

  assert.equal(result.movies.length, 4);
  const deliveryBoy = result.movies.find((m) => m.title === 'Delivery Boy');
  assert.deepEqual(deliveryBoy.screens, ['Ellora 4K Dolby Atmos']);
  const om = result.movies.find((m) => m.title === 'O.M');
  assert.deepEqual(om.theaters, ['Ajantha', 'Thinnappa']);
  const niram = result.movies.find((m) => m.title === 'Niram');
  assert.deepEqual(niram.theaters, ['PonAmutha']);
  assert.equal(niram.link, WEBSITE_URL);
});

test('Parallel 3-engine AI/OCR (Promise.any) calls Gemini, Groq Vision, and OCR.space concurrently', async () => {
  posterCache.clear();
  const calledEndpoints = [];

  const mockFetch = async (url) => {
    calledEndpoints.push(url);
    if (url.includes('generativelanguage.googleapis.com')) {
      return { ok: false, status: 500 }; // Simulate Gemini transient failure
    }
    if (url.includes('api.groq.com')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{ message: { content: '{"title":"Avengers: Doomsday","theaters":["Ajantha","Ellora"]}' } }],
        }),
      };
    }
    if (url.includes('api.ocr.space')) {
      return { ok: false, status: 429 }; // Simulate OCR.space rate limit
    }
    // Poster image download
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'image/jpeg' },
      arrayBuffer: async () => Buffer.from('fake-jpeg-bytes'),
    };
  };

  const extracted = await readPosterWithAI('https://karurcinemas.com/uploads/poster.jpg', {
    fetchImpl: mockFetch,
    geminiApiKey: 'test-gem',
    groqApiKey: 'test-groq',
    ocrSpaceApiKey: 'test-ocr',
    bypassCache: true,
  });

  assert.ok(extracted);
  assert.equal(extracted.engine, 'groq');
  assert.equal(extracted.title, 'Avengers: Doomsday');
  assert.deepEqual(extracted.theaters, ['Ajantha', 'Ellora']);
  assert.ok(calledEndpoints.some((u) => u.includes('generativelanguage.googleapis.com')));
  assert.ok(calledEndpoints.some((u) => u.includes('api.groq.com')));
  assert.ok(calledEndpoints.some((u) => u.includes('api.ocr.space')));
});

test('48-hour & 4-day New Updates rule with zero-spam baseline and theater additions', () => {
  const t0 = Date.parse('2026-11-27T06:00:00.000Z');
  const parsed = mergeMovieEntries(parseOuterMoviesHtml(SAMPLE_KARUR_HTML));

  // 1. Initial baseline scan: ZERO New Updates, ZERO notifications
  const initial = { lastChecked: null, openings: [], lastWebsiteMovies: [] };
  const afterBaseline = applyScanResults(initial, { ok: true, movies: parsed }, t0);
  assert.equal(afterBaseline.isBaseline, true);
  assert.equal(afterBaseline.newNotifications.length, 0);
  assert.equal(afterBaseline.state.openings.filter((o) => o.isNew).length, 0);

  // 2. Repeat scan with identical movies: ZERO spam
  const t1 = t0 + 5 * 60 * 1000;
  const repeat = applyScanResults(afterBaseline.state, { ok: true, movies: parsed }, t1);
  assert.equal(repeat.newNotifications.length, 0);

  // 3. Add a normal new movie AND a brand-new theater for Delivery Boy
  const t2 = t0 + 10 * 60 * 1000;
  const updatedMovies = [
    ...parsed.map((m) =>
      m.title === 'Delivery Boy' ? { ...m, theaters: ['Ellora', 'Kavithalaya'] } : m
    ),
    {
      id: 'coolie',
      title: 'Coolie',
      theaters: ['Kalaiarangam'],
      screens: ['Kalaiarangam 4K Dolby Atmos'],
      poster: 'https://www.kcineplex.in/coolie.jpg',
      link: WEBSITE_URL,
    },
  ];
  const afterNormal = applyScanResults(repeat.state, { ok: true, movies: updatedMovies }, t2);
  assert.equal(afterNormal.newNotifications.length, 2);
  const coolie = afterNormal.state.openings.find((o) => o.title === 'Coolie');
  assert.equal(coolie.isNew, true);
  assert.equal(Date.parse(coolie.newUntil) - t2, NORMAL_NEW_DURATION_MS);

  // 4. Add Avengers: Doomsday at Thinnappa -> 96h (4 days)
  const t3 = t2 + 1000;
  const withDoomsday = [
    ...updatedMovies,
    {
      id: 'avengers-doomsday',
      title: 'Avengers: Doomsday',
      theaters: ['Thinnappa'],
      screens: ['Thinnappa Screen-1 4K Dolby Atmos'],
      poster: 'https://www.thinnappatheatre.com/doomsday.jpg',
      link: WEBSITE_URL,
    },
  ];
  const afterDoomsday = applyScanResults(afterNormal.state, { ok: true, movies: withDoomsday }, t3);
  const doomsday = afterDoomsday.state.openings.find((o) => isAvengersDoomsday(o.title));
  assert.equal(doomsday.isNew, true);
  assert.equal(doomsday.isDoomsday, true);
  assert.equal(Date.parse(doomsday.newUntil) - t3, DOOMSDAY_NEW_DURATION_MS);

  // 5. After 49 hours: Coolie expires from New Updates, Avengers: Doomsday remains active!
  const t49h = t3 + 49 * 60 * 60 * 1000;
  const at49h = applyScanResults(afterDoomsday.state, { ok: true, movies: withDoomsday }, t49h);
  assert.equal(at49h.state.openings.find((o) => o.title === 'Coolie').isNew, false);
  assert.equal(at49h.state.openings.find((o) => o.title === 'Avengers: Doomsday').isNew, true);
  assert.equal(at49h.newNotifications.length, 0);

  // 6. After 97 hours: Avengers: Doomsday expires from New Updates too
  const t97h = t3 + 97 * 60 * 60 * 1000;
  const at97h = applyScanResults(at49h.state, { ok: true, movies: withDoomsday }, t97h);
  assert.equal(at97h.state.openings.find((o) => o.title === 'Avengers: Doomsday').isNew, false);
});

test('Push notifications send 5x (2s interval option) for Avengers: Doomsday and 1x for normal movies', async () => {
  const sentPayloads = [];
  const fakeSender = async (sub, bodyStr) => {
    sentPayloads.push({ endpoint: sub.endpoint, payload: JSON.parse(bodyStr), at: Date.now() });
  };
  const subs = [{ endpoint: 'https://push.example/sub1', keys: { p256dh: 'a', auth: 'b' } }];

  const doomsdayRes = await notifyNewOpening(
    {
      movie: { id: 'avengers-doomsday', title: 'Avengers: Doomsday', theaters: ['Ajantha'] },
      addedTheaters: ['Ajantha'],
      isDoomsday: true,
    },
    { subscriptions: subs, sendNotification: fakeSender, doomsdayDelayMs: 10 }
  );
  assert.equal(doomsdayRes.count, 5);
  assert.equal(sentPayloads.length, 5);
  const uniqueTags = new Set(sentPayloads.map((s) => s.payload.tag));
  assert.equal(uniqueTags.size, 5);
  assert.match(sentPayloads[0].payload.body, /Ajantha/);
  assert.match(sentPayloads[0].payload.title, /Avengers: Doomsday/);

  sentPayloads.length = 0;
  const normalRes = await notifyNewOpening(
    {
      movie: { id: 'coolie', title: 'Coolie', theaters: ['Ellora'] },
      addedTheaters: ['Ellora'],
      isDoomsday: false,
    },
    { subscriptions: subs, sendNotification: fakeSender }
  );
  assert.equal(normalRes.count, 1);
  assert.equal(sentPayloads.length, 1);
  assert.match(sentPayloads[0].payload.body, /Ellora/);
});

test('Express API persists exact state.json shape, /api/status returns 200 no-store, and /api/check-now supports GET & POST', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-tracker-'));
  const stateFile = path.join(tmpDir, 'state.json');

  const { app } = createApp({
    stateFile,
    scanWebsite: async () => ({
      ok: true,
      movies: mergeMovieEntries(parseOuterMoviesHtml(SAMPLE_KARUR_HTML)),
    }),
    notifyNewOpening: async () => ({ count: 0 }),
  });

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. GET /api/status always returns 200 with { ok: true, lastChecked, openings } and no-store
    const statusRes1 = await fetch(`${baseUrl}/api/status`);
    assert.equal(statusRes1.status, 200);
    assert.match(statusRes1.headers.get('cache-control') || '', /no-store/i);
    const statusJson1 = await statusRes1.json();
    assert.equal(statusJson1.ok, true);
    assert.ok(Array.isArray(statusJson1.openings));

    // 2. GET /api/check-now
    const checkGetRes = await fetch(`${baseUrl}/api/check-now`, { method: 'GET' });
    assert.equal(checkGetRes.status, 200);
    const checkGetJson = await checkGetRes.json();
    assert.equal(checkGetJson.ok, true);
    assert.ok(checkGetJson.lastChecked);

    // 3. POST /api/check-now
    const checkPostRes = await fetch(`${baseUrl}/api/check-now`, { method: 'POST' });
    assert.equal(checkPostRes.status, 200);
    const checkPostJson = await checkPostRes.json();
    assert.equal(checkPostJson.ok, true);
    assert.ok(checkPostJson.lastChecked);

    // 4. Verify state.json on disk contains ONLY { lastChecked, openings, lastWebsiteMovies }
    const diskState = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.deepEqual(Object.keys(diskState).sort(), [
      'lastChecked',
      'lastWebsiteMovies',
      'openings',
    ]);
    assert.equal(diskState.openings.length, 4);

    // 5. GET /api/status reflects updated openings
    const statusRes2 = await fetch(`${baseUrl}/api/status`);
    const statusJson2 = await statusRes2.json();
    assert.equal(statusJson2.ok, true);
    assert.equal(statusJson2.openings.length, 4);
    assert.ok(loadStateSync(stateFile).lastChecked);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Frontend UI & PWA files enforce 3-tab UI, zero Instagram/RSS, no Loading.../Connection error, and Doomsday theme', () => {
  const publicDir = path.join(__dirname, '..', 'public');
  const html = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8');
  const js = fs.readFileSync(path.join(publicDir, 'app.js'), 'utf8');
  const css = fs.readFileSync(path.join(publicDir, 'styles.css'), 'utf8');
  const manifest = JSON.parse(fs.readFileSync(path.join(publicDir, 'manifest.json'), 'utf8'));

  // Exactly 3 tabs
  const tabMatches = html.match(/role="tab"/g) || [];
  assert.equal(tabMatches.length, 3);
  assert.match(html, /All Updates/);
  assert.match(html, /New Updates/);
  assert.match(html, /Website Live/);

  // Required push buttons & banner
  assert.match(html, /Enable Notifications/);
  assert.match(html, /Test Alert/);
  assert.match(html, /Test Doomsday \(1m\)/);
  assert.match(html, /id="test-alert-btn"[\s\S]*id="test-doomsday-btn"/);
  assert.match(js, /\/api\/test-doomsday/);
  assert.match(js, /get\('debug'\) === '1'/);
  assert.match(html, /🚨 AVENGERS: DOOMSDAY BOOKINGS LIVE IN KARUR! 🚨/);
  assert.match(css, /\.theme-doomsday/);

  // Never stuck on Loading... or Connection error
  assert.doesNotMatch(html + js, /Loading\.\.\./);
  assert.doesNotMatch(html + js, /Connection error/);

  // Zero Instagram or RSS references across all source & public files
  const filesToCheck = [
    path.join(__dirname, '..', 'server.js'),
    path.join(__dirname, '..', 'src', 'config.js'),
    path.join(__dirname, '..', 'src', 'scanner.js'),
    path.join(__dirname, '..', 'src', 'tracker.js'),
    path.join(__dirname, '..', 'src', 'posterOcr.js'),
    path.join(__dirname, '..', 'src', 'pushService.js'),
    path.join(__dirname, '..', 'src', 'stateStore.js'),
    path.join(publicDir, 'index.html'),
    path.join(publicDir, 'app.js'),
    path.join(publicDir, 'sw.js'),
    path.join(publicDir, 'styles.css'),
  ];
  for (const file of filesToCheck) {
    const content = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(content, /instagram|\brss\b/i, `Forbidden reference found in ${file}`);
  }

  assert.equal(manifest.name, 'Karur Cinemas Ticket Tracker');
  assert.ok(fs.existsSync(path.join(publicDir, 'sw.js')));
});

test('POST /api/test-doomsday injects 60s simulated opening, sends 5x push notifications, and auto-cleans via /api/status expiry & server setTimeout', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-doomsday-test-'));
  const stateFile = path.join(tmpDir, 'state.json');
  const sentPayloads = [];
  let fakeNow = Date.parse('2026-11-27T08:00:00.000Z');

  const appBundle = createApp({
    stateFile,
    nowFn: () => fakeNow,
    scanWebsite: async () => ({
      ok: true,
      movies: mergeMovieEntries(parseOuterMoviesHtml(SAMPLE_KARUR_HTML)),
    }),
    pushOptions: {
      subscriptions: [{ endpoint: 'https://push.example/device-1', keys: { p256dh: 'k1', auth: 'a1' } }],
      sendNotification: async (sub, bodyStr) => {
        sentPayloads.push({ endpoint: sub.endpoint, payload: JSON.parse(bodyStr) });
      },
      doomsdayDelayMs: 5,
    },
  });

  const server = http.createServer(appBundle.app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // Establish baseline (New Updates = 0)
    await fetch(`${baseUrl}/api/check-now`, { method: 'POST' });
    const beforeRes = await fetch(`${baseUrl}/api/status`);
    const beforeJson = await beforeRes.json();
    assert.equal(beforeJson.openings.length, 4);
    assert.equal(beforeJson.openings.filter((o) => o.isNew).length, 0);

    // 1. Trigger POST /api/test-doomsday
    const triggerRes = await fetch(`${baseUrl}/api/test-doomsday`, { method: 'POST' });
    assert.equal(triggerRes.status, 200);
    const triggerJson = await triggerRes.json();
    assert.equal(triggerJson.ok, true);
    assert.equal(triggerJson.opening.title, 'Avengers: Doomsday');
    assert.equal(triggerJson.opening.isTest, true);
    assert.equal(triggerJson.opening.isNew, true);
    assert.equal(triggerJson.opening.isDoomsday, true);
    assert.deepEqual(triggerJson.opening.theaters, ['Ajantha 4K Dolby Atmos']);
    assert.equal(triggerJson.opening.expiresAt, fakeNow + 60000);
    assert.equal(triggerJson.subscribedCount, 1);

    // 2. Verify /api/status immediately shows 1 New Update (Avengers: Doomsday)
    const activeRes = await fetch(`${baseUrl}/api/status`);
    const activeJson = await activeRes.json();
    assert.equal(activeJson.openings.length, 5);
    assert.equal(activeJson.openings.filter((o) => o.isNew).length, 1);
    const activeDoomsday = activeJson.openings.find((o) => o.isTest);
    assert.ok(activeDoomsday);
    assert.equal(activeDoomsday.title, 'Avengers: Doomsday');

    // 3. Verify 5 continuous push notifications were sent
    await appBundle.awaitTestPush();
    assert.equal(sentPayloads.length, 5);
    assert.equal(new Set(sentPayloads.map((p) => p.payload.tag)).size, 5);
    assert.match(sentPayloads[0].payload.body, /Ajantha 4K Dolby Atmos/);

    // 4. Verify background scan before expiry preserves active test opening without polluting baseline
    fakeNow += 30000;
    await appBundle.performScan('scheduled');
    const midRes = await fetch(`${baseUrl}/api/status`);
    const midJson = await midRes.json();
    assert.equal(midJson.openings.length, 5);
    assert.equal(midJson.openings.filter((o) => o.isNew).length, 1);

    // 5. Advance past 60s and verify /api/status filters expired expiresAt <= Date.now()
    fakeNow += 30000;
    const expiredRes = await fetch(`${baseUrl}/api/status`);
    const expiredJson = await expiredRes.json();
    assert.equal(expiredJson.openings.length, 4);
    assert.equal(expiredJson.openings.filter((o) => o.isNew).length, 0);
    assert.equal(expiredJson.openings.some((o) => o.isTest), false);
  } finally {
    appBundle.clearTimers();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('POST /api/test-doomsday server setTimeout automatically deletes isTest item after duration', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-doomsday-timer-'));
  const stateFile = path.join(tmpDir, 'state.json');

  const appBundle = createApp({
    stateFile,
    testDoomsdayDurationMs: 60,
    scanWebsite: async () => ({
      ok: true,
      movies: mergeMovieEntries(parseOuterMoviesHtml(SAMPLE_KARUR_HTML)),
    }),
    notifyNewOpening: async () => ({ count: 5 }),
  });

  const server = http.createServer(appBundle.app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    await fetch(`${baseUrl}/api/check-now`, { method: 'POST' });
    await fetch(`${baseUrl}/api/test-doomsday`, { method: 'POST' });
    assert.equal(appBundle.getState().openings.some((o) => o.isTest), true);

    await new Promise((resolve) => setTimeout(resolve, 130));
    assert.equal(appBundle.getState().openings.some((o) => o.isTest), false);
    assert.equal(appBundle.getState().openings.length, 4);

    const diskState = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.equal(diskState.openings.some((o) => o.isTest), false);
    assert.equal(diskState.openings.length, 4);
  } finally {
    appBundle.clearTimers();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Scraper extracts exact direct bookingUrl (absolute, /book/..., ?movie=..., card wrapper) and falls back to WEBSITE_URL', async () => {
  const html = `
  <!doctype html>
  <html>
  <body>
    <section class="container">
      <div class="movie-container">
        <div class="film-img"><img src="https://www.elloracinema.com/uploads/movie/1.jpg" alt="Delivery Boy" /></div>
        <div class="film-info">
          <h3>Delivery Boy</h3>
          <h5>[Screen : Ellora 4K Dolby Atmos]</h5>
          <div class="movie-footer">
            <a href="https://www.karurcinemas.com/movies/czo0OiJEVkJZIjs%3D" class="common-button pk-common-button">Book a ticket</a>
          </div>
        </div>
      </div>
      <div class="movie-container">
        <div class="film-img"><img src="https://www.amuthatheatres.com/uploads/movie/2.jpg" alt="Niram" /></div>
        <div class="film-info">
          <h3>Niram</h3>
          <h5>[Screen : PonAmutha Dolby Atmos]</h5>
          <a href="/book/niram-ponamutha">Book a ticket</a>
        </div>
      </div>
      <div class="movie-container">
        <div class="film-img"><img src="https://www.kavithalaya.in/uploads/movie/3.jpg" alt="Signal" /></div>
        <div class="film-info">
          <h3>Signal</h3>
          <h5>[Screen : Kavithalaya]</h5>
          <a href="?movie=signal-2026">Book Ticket</a>
        </div>
      </div>
      <a class="movie-container" href="/movies/wrapped-card">
        <div class="film-img"><img src="https://www.kcineplex.in/uploads/movie/4.jpg" alt="Scene" /></div>
        <div class="film-info">
          <h3>Scene</h3>
          <h5>[Screen : Kalaiarangam 4K Dolby Atmos]</h5>
        </div>
      </a>
      <div class="movie-container">
        <div class="film-img"><img src="https://www.ajanthacinema.com/uploads/movie/5.jpg" alt="O.M" /></div>
        <div class="film-info">
          <h3>O.M</h3>
          <h5>[Screen : Ajantha 4K Dolby Atmos]</h5>
          <a href="#">Book a ticket</a>
        </div>
      </div>
      <div class="movie-container">
        <div class="film-img"><img src="https://www.thinnappatheatre.com/uploads/movie/6.jpg" alt="O.M" /></div>
        <div class="film-info">
          <h3>O.M</h3>
          <h5>[Screen : Thinnappa Screen-1 4K Dolby Atmos]</h5>
          <a href="/book/om-thinnappa">Book a ticket</a>
        </div>
      </div>
      <div class="movie-container">
        <div class="film-img"><img src="https://s2.thinnappatheatre.com/uploads/movie/7.jpg" alt="Appa Kutty" /></div>
        <div class="film-info">
          <h3>Appa Kutty</h3>
          <h5>[Screen : Thinnappa Screen-2]</h5>
          <a href="javascript:void(0)">Book a ticket</a>
        </div>
      </div>
    </section>
  </body>
  </html>`;

  const result = await scanWebsite({
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => html }),
  });

  assert.equal(result.ok, true);
  assert.equal(result.movies.length, 6);

  const byTitle = new Map(result.movies.map((m) => [m.title, m]));
  assert.equal(
    byTitle.get('Delivery Boy').bookingUrl,
    'https://www.karurcinemas.com/movies/czo0OiJEVkJZIjs%3D'
  );
  assert.equal(byTitle.get('Niram').bookingUrl, 'https://karurcinemas.com/book/niram-ponamutha');
  assert.equal(byTitle.get('Signal').bookingUrl, 'https://karurcinemas.com/?movie=signal-2026');
  assert.equal(byTitle.get('Scene').bookingUrl, 'https://karurcinemas.com/movies/wrapped-card');
  assert.equal(byTitle.get('O.M').bookingUrl, 'https://karurcinemas.com/book/om-thinnappa');
  assert.equal(byTitle.get('Appa Kutty').bookingUrl, WEBSITE_URL);
});

test('state.openings and push payloads preserve exact bookingUrl across baseline, updates, and /api/status', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-booking-url-'));
  const stateFile = path.join(tmpDir, 'state.json');

  // Seed legacy state.json lacking bookingUrl to verify upgrade on scan and /api/status fallback
  fs.writeFileSync(
    stateFile,
    JSON.stringify({
      lastChecked: '2026-11-27T06:00:00.000Z',
      openings: [
        {
          id: 'delivery-boy',
          title: 'Delivery Boy',
          theaters: ['Ellora'],
          screens: ['Ellora 4K Dolby Atmos'],
          poster: 'https://www.elloracinema.com/uploads/movie/1.jpg',
          link: WEBSITE_URL,
          detectedAt: '2026-11-27T06:00:00.000Z',
          lastSeenAt: '2026-11-27T06:00:00.000Z',
          isLive: true,
          isNew: false,
          newUntil: null,
          newTheaters: [],
          isDoomsday: false,
          notifiedTheaters: ['Ellora'],
        },
      ],
      lastWebsiteMovies: [
        {
          id: 'delivery-boy',
          title: 'Delivery Boy',
          theaters: ['Ellora'],
          screens: ['Ellora 4K Dolby Atmos'],
          poster: 'https://www.elloracinema.com/uploads/movie/1.jpg',
          link: WEBSITE_URL,
        },
      ],
    })
  );

  let scanMode = 'initial';
  const appBundle = createApp({
    stateFile,
    scanWebsite: async () => {
      const movies = [
        {
          id: 'delivery-boy',
          title: 'Delivery Boy',
          theaters: ['Ellora'],
          screens: ['Ellora 4K Dolby Atmos'],
          poster: 'https://www.elloracinema.com/uploads/movie/1.jpg',
          bookingUrl: 'https://www.karurcinemas.com/movies/czo0OiJEVkJZIjs%3D',
          link: 'https://www.karurcinemas.com/movies/czo0OiJEVkJZIjs%3D',
        },
      ];
      if (scanMode === 'with-new') {
        movies.push({
          id: 'signal',
          title: 'Signal',
          theaters: ['Kavithalaya'],
          screens: ['Kavithalaya'],
          poster: 'https://www.kavithalaya.in/uploads/movie/3.jpg',
          bookingUrl: 'https://karurcinemas.com/book/signal',
          link: 'https://karurcinemas.com/book/signal',
        });
      }
      return { ok: true, movies };
    },
    notifyNewOpening: async () => ({ count: 0 }),
  });

  const server = http.createServer(appBundle.app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // Before scan: /api/status normalizes legacy item to include bookingUrl fallback
    const preStatus = await (await fetch(`${baseUrl}/api/status`)).json();
    assert.equal(preStatus.openings[0].bookingUrl, WEBSITE_URL);

    // After scan: legacy item upgrades to exact direct bookingUrl on disk and in /api/status
    await fetch(`${baseUrl}/api/check-now`, { method: 'POST' });
    scanMode = 'with-new';
    await fetch(`${baseUrl}/api/check-now`, { method: 'POST' });

    const postStatus = await (await fetch(`${baseUrl}/api/status`)).json();
    const delivery = postStatus.openings.find((o) => o.id === 'delivery-boy');
    const signal = postStatus.openings.find((o) => o.id === 'signal');
    assert.equal(delivery.bookingUrl, 'https://www.karurcinemas.com/movies/czo0OiJEVkJZIjs%3D');
    assert.equal(signal.bookingUrl, 'https://karurcinemas.com/book/signal');

    const diskState = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.equal(
      diskState.openings.find((o) => o.id === 'delivery-boy').bookingUrl,
      'https://www.karurcinemas.com/movies/czo0OiJEVkJZIjs%3D'
    );
    assert.equal(
      diskState.openings.find((o) => o.id === 'signal').bookingUrl,
      'https://karurcinemas.com/book/signal'
    );

    // Push notification URL also targets movie.bookingUrl
    const sent = [];
    await notifyNewOpening(
      {
        movie: signal,
        addedTheaters: ['Kavithalaya'],
        isDoomsday: false,
      },
      {
        subscriptions: [{ endpoint: 'https://push.example/s1', keys: { p256dh: 'p', auth: 'a' } }],
        sendNotification: async (_, body) => sent.push(JSON.parse(body)),
      }
    );
    assert.equal(sent[0].url, 'https://karurcinemas.com/book/signal');
  } finally {
    appBundle.clearTimers();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Frontend public/app.js renders per-screen booking boxes with exact theater names and direct URLs (no Direct Link / Book Ticket text)', async () => {
  const publicDir = path.join(__dirname, '..', 'public');
  const appCode = fs.readFileSync(path.join(publicDir, 'app.js'), 'utf8');
  const cssCode = fs.readFileSync(path.join(publicDir, 'styles.css'), 'utf8');

  assert.match(cssCode, /\.movie-card\s*\{[\s\S]*cursor:\s*pointer;/);
  assert.doesNotMatch(cssCode, /\.book-link::after\s*\{[\s\S]*position:\s*absolute;/);
  assert.match(cssCode, /\.screen-actions\s*\{/);
  assert.match(cssCode, /\.screen-btn\s*\{/);

  function createClassList() {
    const set = new Set();
    return {
      add: (...cls) => cls.forEach((c) => set.add(c)),
      remove: (...cls) => cls.forEach((c) => set.delete(c)),
      toggle: (c, force) => (force === undefined ? (set.has(c) ? set.delete(c) : set.add(c)) : force ? set.add(c) : set.delete(c)),
      contains: (c) => set.has(c),
    };
  }

  function createElement(tagName) {
    const el = {
      tagName: String(tagName || 'DIV').toUpperCase(),
      className: '',
      textContent: '',
      dataset: {},
      attributes: {},
      children: [],
      parentNode: null,
      listeners: {},
      classList: createClassList(),
      setAttribute(name, val) {
        this.attributes[name] = String(val);
        if (name === 'class') this.className = String(val);
      },
      getAttribute(name) {
        return this.attributes[name];
      },
      appendChild(child) {
        if (!child) return child;
        if (child.isFragment) {
          for (const item of child.children) {
            item.parentNode = this;
            this.children.push(item);
          }
          child.children = [];
          return child;
        }
        child.parentNode = this;
        this.children.push(child);
        return child;
      },
      addEventListener(type, fn) {
        if (!this.listeners[type]) this.listeners[type] = [];
        this.listeners[type].push(fn);
      },
      dispatchEvent(event) {
        let cur = this;
        event.target = event.target || this;
        while (cur) {
          const handlers = cur.listeners?.[event.type] || [];
          for (const fn of handlers) {
            fn(event);
          }
          cur = cur.parentNode;
        }
      },
      click() {
        this.dispatchEvent({
          type: 'click',
          target: this,
          preventDefault() {},
        });
      },
      closest(selector) {
        const parts = selector.split(',').map((s) => s.trim().toLowerCase());
        let cur = this;
        while (cur) {
          const tag = (cur.tagName || '').toLowerCase();
          if (parts.includes(tag)) return cur;
          cur = cur.parentNode;
        }
        return null;
      },
      querySelectorAllByClass(cls) {
        const matches = [];
        const walk = (node) => {
          for (const child of node.children || []) {
            if (String(child.className || '').split(/\s+/).includes(cls)) {
              matches.push(child);
            }
            walk(child);
          }
        };
        walk(this);
        return matches;
      },
    };
    return el;
  }

  const ids = new Map();
  for (const id of [
    'doomsday-banner',
    'meta-theme-color',
    'last-checked-text',
    'cards-grid',
    'empty-state',
    'count-all',
    'count-new',
    'count-live',
    'check-now-btn',
    'enable-notifications-btn',
    'test-alert-btn',
    'test-doomsday-btn',
    'toast-bar',
  ]) {
    ids.set(id, createElement('div'));
  }

  const openedUrls = [];
  const storage = new Map();

  const mockDocument = {
    documentElement: createElement('html'),
    getElementById: (id) => ids.get(id) || null,
    querySelectorAll: () => [],
    createElement,
    createDocumentFragment: () => ({ isFragment: true, children: [], appendChild(c) { this.children.push(c); return c; } }),
  };

  const mockWindow = {
    location: { search: '', origin: 'http://localhost:3000' },
    open: (url, target, rel) => openedUrls.push({ url, target, rel }),
    atob: (s) => Buffer.from(s, 'base64').toString('binary'),
  };

  const sandbox = {
    window: mockWindow,
    document: mockDocument,
    URL,
    URLSearchParams,
    AbortController,
    Date,
    Set,
    Map,
    Array,
    Number,
    String,
    Boolean,
    JSON,
    Math,
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k),
    },
    navigator: {},
    fetch: async () => ({
      ok: true,
      json: async () => ({
        ok: true,
        lastChecked: '2026-12-05T07:00:00.000Z',
        openings: [
          {
            id: 'delivery-boy',
            title: 'Delivery Boy',
            theaters: ['Ellora'],
            screens: ['Ellora 4K Dolby Atmos'],
            screenLinks: [
              {
                theater: 'Ellora',
                screen: 'Ellora 4K Dolby Atmos',
                bookingUrl: 'https://www.karurcinemas.com/movies/czo0OiJEVkJZIjs%3D',
              },
            ],
            poster: 'https://www.elloracinema.com/uploads/movie/1.jpg',
            bookingUrl: 'https://www.karurcinemas.com/movies/czo0OiJEVkJZIjs%3D',
            detectedAt: '2026-12-05T06:00:00.000Z',
            isLive: true,
            isNew: false,
          },
          {
            id: 'hello-kadhal',
            title: 'Hello Kadhal',
            theaters: ['Amutha', 'Ajantha'],
            screens: ['Amutha 4K Dolby Atmos', 'Ajantha 4K Dolby Atmos'],
            screenLinks: [
              {
                theater: 'Amutha',
                screen: 'Amutha 4K Dolby Atmos',
                bookingUrl: 'https://www.karurcinemas.com/movies/czo0OiJIS0FMIjs%3D',
              },
              {
                theater: 'Ajantha',
                screen: 'Ajantha 4K Dolby Atmos',
                bookingUrl: 'https://www.karurcinemas.com/movies/czo0OiJIS0FKIjs%3D',
              },
            ],
            poster: 'https://www.amuthatheatres.com/uploads/movie/2.jpg',
            bookingUrl: 'https://www.karurcinemas.com/movies/czo0OiJIS0FMIjs%3D',
            detectedAt: '2026-12-05T06:00:00.000Z',
            isLive: true,
            isNew: false,
          },
          {
            id: 'fallback-movie',
            title: 'Fallback Movie',
            theaters: ['Ajantha'],
            screens: ['Ajantha'],
            poster: '',
            detectedAt: '2026-12-05T06:00:00.000Z',
            isLive: true,
            isNew: false,
          },
        ],
      }),
    }),
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval: () => {},
  };

  vm.runInNewContext(appCode, sandbox);
  await new Promise((resolve) => setTimeout(resolve, 25));

  const grid = ids.get('cards-grid');
  const cards = grid.querySelectorAllByClass('movie-card');
  assert.equal(cards.length, 3);

  // Card 1: Single screen shows 1 screen-btn box with theater name & exact bookingUrl
  const card1 = cards[0];
  assert.equal(card1.querySelectorAllByClass('book-link').length, 0);
  const btns1 = card1.querySelectorAllByClass('screen-btn');
  assert.equal(btns1.length, 1);
  assert.equal(btns1[0].href, 'https://www.karurcinemas.com/movies/czo0OiJEVkJZIjs%3D');
  assert.equal(btns1[0].target, '_blank');
  assert.equal(btns1[0].querySelectorAllByClass('screen-btn-name')[0].textContent, 'Ellora');
  assert.equal(btns1[0].querySelectorAllByClass('screen-btn-meta')[0].textContent, '4K Dolby Atmos');

  // Clicking Card 1 background opens exact bookingUrl in _blank
  card1.click();
  assert.deepEqual(openedUrls, [
    {
      url: 'https://www.karurcinemas.com/movies/czo0OiJEVkJZIjs%3D',
      target: '_blank',
      rel: 'noopener,noreferrer',
    },
  ]);
  // Clicking the <a> screen button does not double-open via card click listener
  btns1[0].click();
  assert.equal(openedUrls.length, 1);

  // Card 2: Two screens show 2 separate screen-btn boxes, each with its OWN direct URL
  const card2 = cards[1];
  const btns2 = card2.querySelectorAllByClass('screen-btn');
  assert.equal(btns2.length, 2);
  assert.equal(btns2[0].querySelectorAllByClass('screen-btn-name')[0].textContent, 'Amutha');
  assert.equal(btns2[0].href, 'https://www.karurcinemas.com/movies/czo0OiJIS0FMIjs%3D');
  assert.equal(btns2[1].querySelectorAllByClass('screen-btn-name')[0].textContent, 'Ajantha');
  assert.equal(btns2[1].href, 'https://www.karurcinemas.com/movies/czo0OiJIS0FKIjs%3D');
  // Clicking Card 2 background when screens have distinct URLs prompts screen selection instead of opening wrong theater
  card2.click();
  assert.equal(openedUrls.length, 1);
  assert.equal(card2.querySelectorAllByClass('screen-actions')[0].classList.contains('screen-actions-prompt'), true);

  // Card 3: missing bookingUrl falls back to WEBSITE_URL
  const card3 = cards[2];
  const btns3 = card3.querySelectorAllByClass('screen-btn');
  assert.equal(btns3.length, 1);
  assert.equal(btns3[0].querySelectorAllByClass('screen-btn-name')[0].textContent, 'Ajantha');
  assert.equal(btns3[0].href, WEBSITE_URL);
  card3.click();
  assert.deepEqual(openedUrls[1], {
    url: WEBSITE_URL,
    target: '_blank',
    rel: 'noopener,noreferrer',
  });
});

test('Scanner preserves separate per-screen bookingUrls across duplicate movie cards and Tracker drops stale removed screens', async () => {
  const html = `
  <!doctype html>
  <html>
  <body>
    <section class="container">
      <div class="movie-container">
        <div class="film-img"><img src="https://s2.thinnappatheatre.com/uploads/movie/1.jpg" alt="Train" /></div>
        <div class="film-info">
          <h3>Train</h3>
          <h5>[Screen : Kalaiarangam 4K Dolby Atmos, Thinnappa Screen-2 RGB Laser Atmos]</h5>
          <a href="https://www.karurcinemas.com/movies/czozOiJUUk4iOw%3D%3D">Book a ticket</a>
        </div>
      </div>
      <div class="movie-container">
        <div class="film-img"><img src="https://www.amuthatheatres.com/uploads/movie/2.jpg" alt="Hello Kadhal" /></div>
        <div class="film-info">
          <h3>Hello Kadhal</h3>
          <h5>[Screen : Amutha 4K Dolby Atmos]</h5>
          <a href="https://www.karurcinemas.com/movies/czo0OiJIS0FMIjs%3D">Book a ticket</a>
        </div>
      </div>
      <div class="movie-container">
        <div class="film-img"><img src="https://www.ajanthacinema.com/uploads/movie/3.jpg" alt="Hello Kadhal" /></div>
        <div class="film-info">
          <h3>Hello Kadhal</h3>
          <h5>[Screen : Ajantha 4K Dolby Atmos]</h5>
          <a href="https://www.karurcinemas.com/movies/czo0OiJIS0FKIjs%3D">Book a ticket</a>
        </div>
      </div>
      <div class="movie-container">
        <div class="film-img"><img src="https://www.amuthatheatres.com/uploads/movie/4.jpg" alt="Ramayana" /></div>
        <div class="film-info">
          <h3>Ramayana</h3>
          <h5>[Screen : PonAmutha Dolby Atmos]</h5>
          <a href="https://www.karurcinemas.com/movies/czo1OiJSQVlBTSI7">Book a ticket</a>
        </div>
      </div>
    </section>
  </body>
  </html>`;

  const scanRes = await scanWebsite({
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => html }),
  });
  assert.equal(scanRes.ok, true);
  assert.equal(scanRes.movies.length, 3);

  const train = scanRes.movies.find((m) => m.title === 'Train');
  assert.deepEqual(train.screens, [
    'Kalaiarangam 4K Dolby Atmos',
    'Thinnappa Screen-2 RGB Laser Atmos',
  ]);
  assert.equal(train.screenLinks.length, 2);
  assert.equal(train.screenLinks[0].theater, 'Kalaiarangam');
  assert.equal(train.screenLinks[0].bookingUrl, 'https://www.karurcinemas.com/movies/czozOiJUUk4iOw%3D%3D');
  assert.equal(train.screenLinks[1].theater, 'Thinnappa');
  assert.equal(train.screenLinks[1].bookingUrl, 'https://www.karurcinemas.com/movies/czozOiJUUk4iOw%3D%3D');

  const hello = scanRes.movies.find((m) => m.title === 'Hello Kadhal');
  assert.deepEqual(hello.theaters, ['Amutha', 'Ajantha']);
  assert.deepEqual(hello.screenLinks, [
    {
      theater: 'Amutha',
      screen: 'Amutha 4K Dolby Atmos',
      bookingUrl: 'https://www.karurcinemas.com/movies/czo0OiJIS0FMIjs%3D',
    },
    {
      theater: 'Ajantha',
      screen: 'Ajantha 4K Dolby Atmos',
      bookingUrl: 'https://www.karurcinemas.com/movies/czo0OiJIS0FKIjs%3D',
    },
  ]);

  // Simulate state.json where Ramayana previously ran at Thinnappa & Amutha, then moved ONLY to PonAmutha
  const prevState = {
    lastChecked: '2026-11-27T08:03:38.298Z',
    openings: [
      {
        id: 'ramayana',
        title: 'Ramayana',
        theaters: ['Thinnappa', 'Amutha', 'Ellora'],
        screens: [
          'Amutha 4K Dolby Atmos, Thinnappa Screen-2 RGB Laser Atmos',
          'Ellora 4K Dolby Atmos',
        ],
        poster: '',
        bookingUrl: 'https://www.karurcinemas.com/movies/czo0OiJSWUFNIjs%3D',
        link: 'https://www.karurcinemas.com/movies/czo0OiJSWUFNIjs%3D',
        detectedAt: '2026-11-27T06:09:32.500Z',
        lastSeenAt: '2026-11-27T08:03:38.298Z',
        isLive: true,
        isNew: false,
        newUntil: null,
        newTheaters: [],
        isDoomsday: false,
        notifiedTheaters: ['Thinnappa', 'Amutha', 'Ellora'],
      },
    ],
    lastWebsiteMovies: [
      {
        id: 'ramayana',
        title: 'Ramayana',
        theaters: ['Thinnappa', 'Amutha', 'Ellora'],
      },
    ],
  };

  const tNow = Date.parse('2026-12-05T03:45:00.000Z');
  const next = applyScanResults(prevState, scanRes, tNow);
  const ramayana = next.state.openings.find((o) => o.id === 'ramayana');
  assert.deepEqual(ramayana.theaters, ['PonAmutha']);
  assert.deepEqual(ramayana.screens, ['PonAmutha Dolby Atmos']);
  assert.deepEqual(ramayana.screenLinks, [
    {
      theater: 'PonAmutha',
      screen: 'PonAmutha Dolby Atmos',
      bookingUrl: 'https://www.karurcinemas.com/movies/czo1OiJSQVlBTSI7',
    },
  ]);
  assert.equal(ramayana.bookingUrl, 'https://www.karurcinemas.com/movies/czo1OiJSQVlBTSI7');
});

test('UI removes all 48-hour / 4-day window texts and displays clean New Updates empty state', async () => {
  const publicDir = path.join(__dirname, '..', 'public');
  const uiFiles = [
    path.join(__dirname, '..', 'server.js'),
    path.join(publicDir, 'index.html'),
    path.join(publicDir, 'app.js'),
    path.join(publicDir, 'styles.css'),
    path.join(publicDir, 'sw.js'),
    path.join(publicDir, 'manifest.json'),
  ];

  for (const file of uiFiles) {
    const content = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(
      content,
      /48-hour|4-day|48h|4D\s*Alert/i,
      `Found forbidden 48-hour/4-day UI text in ${file}`
    );
  }

  const appCode = fs.readFileSync(path.join(publicDir, 'app.js'), 'utf8');

  function createClassList() {
    const set = new Set();
    return {
      add: (...cls) => cls.forEach((c) => set.add(c)),
      remove: (...cls) => cls.forEach((c) => set.delete(c)),
      toggle: (c, force) =>
        force === undefined ? (set.has(c) ? set.delete(c) : set.add(c)) : force ? set.add(c) : set.delete(c),
      contains: (c) => set.has(c),
    };
  }

  function createElement(tagName) {
    return {
      tagName: String(tagName || 'DIV').toUpperCase(),
      className: '',
      textContent: '',
      _innerHTML: '',
      get innerHTML() {
        return this._innerHTML;
      },
      set innerHTML(val) {
        this._innerHTML = String(val || '');
        if (!this._innerHTML) this.children = [];
      },
      dataset: {},
      attributes: {},
      children: [],
      parentNode: null,
      listeners: {},
      classList: createClassList(),
      setAttribute(name, val) {
        this.attributes[name] = String(val);
      },
      appendChild(child) {
        if (!child) return child;
        if (child.isFragment) {
          for (const item of child.children) {
            item.parentNode = this;
            this.children.push(item);
          }
          child.children = [];
          return child;
        }
        child.parentNode = this;
        this.children.push(child);
        return child;
      },
      addEventListener(type, fn) {
        if (!this.listeners[type]) this.listeners[type] = [];
        this.listeners[type].push(fn);
      },
      click() {
        for (const fn of this.listeners.click || []) {
          fn({ type: 'click', target: this, preventDefault() {} });
        }
      },
      closest() {
        return null;
      },
      querySelectorAllByClass(cls) {
        const matches = [];
        const walk = (node) => {
          for (const child of node.children || []) {
            if (String(child.className || '').split(/\s+/).includes(cls)) {
              matches.push(child);
            }
            walk(child);
          }
        };
        walk(this);
        return matches;
      },
    };
  }

  const ids = new Map();
  for (const id of [
    'doomsday-banner',
    'meta-theme-color',
    'last-checked-text',
    'cards-grid',
    'empty-state',
    'count-all',
    'count-new',
    'count-live',
    'check-now-btn',
    'enable-notifications-btn',
    'test-alert-btn',
    'test-doomsday-btn',
    'toast-bar',
  ]) {
    ids.set(id, createElement('div'));
  }

  const tabButtons = ['all', 'new', 'live'].map((tab) => {
    const btn = createElement('button');
    btn.dataset.tab = tab;
    if (tab === 'all') btn.classList.add('active');
    return btn;
  });

  let apiOpenings = [
    {
      id: 'delivery-boy',
      title: 'Delivery Boy',
      theaters: ['Ellora'],
      screens: ['Ellora 4K Dolby Atmos'],
      poster: '',
      bookingUrl: WEBSITE_URL,
      detectedAt: '2026-11-27T06:00:00.000Z',
      isLive: true,
      isNew: false,
    },
  ];

  const storage = new Map();
  const sandbox = {
    window: { location: { search: '', origin: 'http://localhost:3000' }, open: () => {}, atob: () => '' },
    document: {
      documentElement: createElement('html'),
      getElementById: (id) => ids.get(id) || null,
      querySelectorAll: (sel) => (sel === '.tab-btn' ? tabButtons : []),
      createElement,
      createDocumentFragment: () => ({
        isFragment: true,
        children: [],
        appendChild(c) {
          this.children.push(c);
          return c;
        },
      }),
    },
    URL,
    URLSearchParams,
    AbortController,
    Date,
    Set,
    Map,
    Array,
    Number,
    String,
    Boolean,
    JSON,
    Math,
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k),
    },
    navigator: {},
    fetch: async () => ({
      ok: true,
      json: async () => ({
        ok: true,
        lastChecked: '2026-11-27T07:00:00.000Z',
        openings: apiOpenings,
      }),
    }),
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval: () => {},
  };

  vm.runInNewContext(appCode, sandbox);
  await new Promise((resolve) => setTimeout(resolve, 25));

  // Switch to New Updates tab when no newly arrived movies exist
  tabButtons[1].click();
  assert.equal(ids.get('cards-grid').children.length, 0);
  assert.equal(ids.get('empty-state').classList.contains('hidden'), false);
  assert.equal(
    ids.get('empty-state').textContent,
    'No new movie releases detected yet. Monitoring live...'
  );

  // Now simulate a newly arrived movie -> immediately displays inside New Updates with clean New badge
  apiOpenings = [
    ...apiOpenings,
    {
      id: 'coolie',
      title: 'Coolie',
      theaters: ['Ajantha'],
      screens: ['Ajantha 4K Dolby Atmos'],
      poster: '',
      bookingUrl: 'https://karurcinemas.com/movies/coolie',
      detectedAt: '2026-11-27T08:00:00.000Z',
      isLive: true,
      isNew: true,
      newUntil: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      newTheaters: ['Ajantha'],
    },
  ];
  ids.get('check-now-btn').click();
  await new Promise((resolve) => setTimeout(resolve, 25));

  const newCards = ids.get('cards-grid').querySelectorAllByClass('movie-card');
  assert.equal(newCards.length, 1);
  assert.equal(ids.get('empty-state').classList.contains('hidden'), true);
  assert.equal(ids.get('count-new').textContent, '1');
  const badgeTexts = newCards[0].querySelectorAllByClass('badge-new').map((b) => b.textContent);
  assert.deepEqual(badgeTexts, ['New']);
});

test('Brand-new movie or theater added during scan immediately broadcasts to SSE New Updates and triggers push notification', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-live-push-'));
  const stateFile = path.join(tmpDir, 'state.json');
  const pushedEvents = [];
  let scanMovies = mergeMovieEntries(parseOuterMoviesHtml(SAMPLE_KARUR_HTML));

  const appBundle = createApp({
    stateFile,
    scanWebsite: async () => ({
      ok: true,
      movies: scanMovies,
    }),
    notifyNewOpening: async (event) => {
      pushedEvents.push(event);
      return { count: 1, results: [{ sent: 1, failed: 0, total: 1 }] };
    },
  });

  const server = http.createServer(appBundle.app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Initial baseline scan: zero New Updates, zero push notifications
    await fetch(`${baseUrl}/api/check-now`, { method: 'POST' });
    assert.equal(pushedEvents.length, 0);

    // 2. Open SSE listener on /api/events
    const ssePayloads = [];
    const sseReady = new Promise((resolve, reject) => {
      const req = http.get(`${baseUrl}/api/events`, (res) => {
        res.setEncoding('utf8');
        let buffer = '';
        res.on('data', (chunk) => {
          buffer += chunk;
          const frames = buffer.split('\n\n');
          buffer = frames.pop() || '';
          for (const frame of frames) {
            const dataLine = frame.split('\n').find((l) => l.startsWith('data: '));
            if (dataLine) {
              ssePayloads.push(JSON.parse(dataLine.slice(6)));
              resolve();
            }
          }
        });
      });
      req.on('error', reject);
    });
    await sseReady;
    assert.equal(ssePayloads.length, 1);
    assert.equal(ssePayloads[0].openings.filter((o) => o.isNew).length, 0);

    // 3. Add a brand-new movie AND a new theater on an existing movie, then run scan
    scanMovies = [
      ...scanMovies.map((m) =>
        m.title === 'Delivery Boy' ? { ...m, theaters: ['Ellora', 'Kavithalaya'] } : m
      ),
      {
        id: 'signal-live',
        title: 'Signal Live',
        theaters: ['Kalaiarangam'],
        screens: ['Kalaiarangam 4K Dolby Atmos'],
        poster: 'https://www.kcineplex.in/signal.jpg',
        bookingUrl: 'https://karurcinemas.com/movies/signal-live',
        link: 'https://karurcinemas.com/movies/signal-live',
      },
    ];

    const checkRes = await fetch(`${baseUrl}/api/check-now`, { method: 'POST' });
    const checkJson = await checkRes.json();
    await appBundle.awaitPush();
    await new Promise((resolve) => setTimeout(resolve, 25));

    assert.equal(checkJson.ok, true);
    assert.equal(checkJson.newAdded, 2);
    assert.equal(checkJson.openings.filter((o) => o.isNew).length, 2);

    // SSE immediately received scan-update with both items in New Updates
    const latestSse = ssePayloads[ssePayloads.length - 1];
    assert.equal(latestSse.newAdded, 2);
    assert.equal(latestSse.openings.filter((o) => o.isNew).length, 2);
    assert.ok(latestSse.openings.find((o) => o.title === 'Signal Live' && o.isNew));
    assert.ok(
      latestSse.openings.find(
        (o) => o.title === 'Delivery Boy' && o.isNew && o.newTheaters.includes('Kavithalaya')
      )
    );

    // Push notification immediately fired for both the new movie and the newly added theater
    assert.equal(pushedEvents.length, 2);
    assert.ok(pushedEvents.some((e) => e.movie.title === 'Signal Live' && e.addedTheaters.includes('Kalaiarangam')));
    assert.ok(pushedEvents.some((e) => e.movie.title === 'Delivery Boy' && e.addedTheaters.includes('Kavithalaya')));
  } finally {
    appBundle.clearTimers();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
