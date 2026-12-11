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
  DOOMSDAY_THEME_DURATION_MS,
  extractTheaterNames,
  isAvengersDoomsday,
} = require('../src/config');
const { loadStateSync } = require('../src/stateStore');
const {
  parseOuterMoviesHtml,
  mergeMovieEntries,
  scanWebsite,
  decodeNuxtData,
  parseNuxtRuntimeConfig,
} = require('../src/scanner');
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

test('Theater extraction distinguishes PonAmutha from Amutha, splits Thinnappa into 1 & 2, and detects all 8 theaters', () => {
  assert.deepEqual(extractTheaterNames('[Screen : PonAmutha Dolby Atmos]'), ['PonAmutha']);
  assert.deepEqual(extractTheaterNames('[Screen : Amutha 4K Dolby Atmos, Thinnappa Screen-2]'), [
    'Thinnappa 2',
    'Amutha',
  ]);
  assert.deepEqual(
    extractTheaterNames('[Screen : Thinnappa Screen-1 4K Dolby Atmos, Thinnappa Screen-2 RGB Laser Atmos]'),
    ['Thinnappa 1', 'Thinnappa 2']
  );
  assert.deepEqual(
    extractTheaterNames('Ajantha, Ellora, Thinnappa 1, Thinnappa 2, Amutha, PonAmutha, Kalaiarangam, Kavithalaya'),
    ['PonAmutha', 'Ajantha', 'Ellora', 'Thinnappa 1', 'Thinnappa 2', 'Amutha', 'Kalaiarangam', 'Kavithalaya']
  );
  assert.equal(THEATERS.length, 8);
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
  assert.deepEqual(om.theaters, ['Ajantha', 'Thinnappa 1']);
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

test('24-hour normal & 48-hour Doomsday New Updates rule with 150-hour Doom theme and zero-spam baseline', () => {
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

  // 3. Add a normal new movie AND a brand-new theater for Delivery Boy -> 24h in New Updates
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
  assert.equal(NORMAL_NEW_DURATION_MS, 24 * 60 * 60 * 1000);
  assert.equal(Date.parse(coolie.newUntil) - t2, NORMAL_NEW_DURATION_MS);
  assert.equal(coolie.themeUntil, null);

  // 4. Add Avengers: Doomsday at Thinnappa -> 48h in New Updates & 150h Doctor Doom theme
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
  assert.equal(DOOMSDAY_NEW_DURATION_MS, 48 * 60 * 60 * 1000);
  assert.equal(DOOMSDAY_THEME_DURATION_MS, 150 * 60 * 60 * 1000);
  assert.equal(Date.parse(doomsday.newUntil) - t3, DOOMSDAY_NEW_DURATION_MS);
  assert.equal(Date.parse(doomsday.themeUntil) - t3, DOOMSDAY_THEME_DURATION_MS);

  // 5. After 25 hours: Coolie leaves New Updates (still in All Updates!), Avengers: Doomsday stays in New Updates
  const t25h = t3 + 25 * 60 * 60 * 1000;
  const at25h = applyScanResults(afterDoomsday.state, { ok: true, movies: withDoomsday }, t25h);
  const coolieAt25h = at25h.state.openings.find((o) => o.title === 'Coolie');
  const doomAt25h = at25h.state.openings.find((o) => o.title === 'Avengers: Doomsday');
  assert.equal(coolieAt25h.isNew, false);
  assert.equal(coolieAt25h.isLive, true); // Remains in All Updates until closed
  assert.equal(doomAt25h.isNew, true);
  assert.equal(doomAt25h.isDoomsdayThemeActive, true);
  assert.equal(at25h.newNotifications.length, 0);

  // 6. After 49 hours: Avengers: Doomsday leaves New Updates, BUT 150h Doom theme stays active
  const t49h = t3 + 49 * 60 * 60 * 1000;
  const at49h = applyScanResults(at25h.state, { ok: true, movies: withDoomsday }, t49h);
  const doomAt49h = at49h.state.openings.find((o) => o.title === 'Avengers: Doomsday');
  assert.equal(doomAt49h.isNew, false);
  assert.equal(doomAt49h.isDoomsdayThemeActive, true);

  // 7. After 149 hours: Doom theme STILL active; after 151 hours: Doom theme expires back to normal
  const t149h = t3 + 149 * 60 * 60 * 1000;
  const at149h = applyScanResults(at49h.state, { ok: true, movies: withDoomsday }, t149h);
  assert.equal(
    at149h.state.openings.find((o) => o.title === 'Avengers: Doomsday').isDoomsdayThemeActive,
    true
  );

  const t151h = t3 + 151 * 60 * 60 * 1000;
  const at151h = applyScanResults(at149h.state, { ok: true, movies: withDoomsday }, t151h);
  assert.equal(
    at151h.state.openings.find((o) => o.title === 'Avengers: Doomsday').isDoomsdayThemeActive,
    false
  );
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
  assert.match(html, /Movies/);
  assert.match(html, /New Updates/);
  assert.match(html, /Coming Soon/);
  assert.doesNotMatch(html, /Website Live/);

  // Required push buttons & banner (clutter buttons like Test Alert, Sound, Search, Sort, Next scan, Live Radar Feed removed)
  const serverCode = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.match(html, /Enable Notifications/);
  assert.doesNotMatch(
    html,
    /Test Alert|test-alert-btn|sound-toggle-btn|movie-search-input|sort-select|next-scan-text|Live Radar Feed|activity-panel|radar-strip|stat-movies|Movies Running|Active Screens|Scheduled Shows/
  );
  assert.doesNotMatch(html, /Test Doomsday|test-doomsday-btn/);
  assert.doesNotMatch(
    js,
    /\/api\/test-doomsday|test-doomsday-btn|badge-live|badge-new|next-show-line|showtime-chip|test-alert-btn|sound-toggle-btn|renderRadarStats|statMovies/
  );
  assert.doesNotMatch(serverCode, /\/api\/test-doomsday/);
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

    // Push notification opens our own website's New Updates tab (never karurcinemas.com directly)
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
    assert.equal(sent[0].url, '/?tab=new');
    assert.equal(sent[0].tab, 'new');
    assert.equal(sent[0].bookingUrl, 'https://karurcinemas.com/book/signal');
  } finally {
    appBundle.clearTimers();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Frontend public/app.js only navigates via theater boxes (not poster/card clicks) and disables archived links', async () => {
  const publicDir = path.join(__dirname, '..', 'public');
  const appCode = fs.readFileSync(path.join(publicDir, 'app.js'), 'utf8');
  const cssCode = fs.readFileSync(path.join(publicDir, 'styles.css'), 'utf8');

  assert.doesNotMatch(cssCode, /\.movie-card\s*\{[^}]*cursor:\s*pointer;/);
  assert.doesNotMatch(cssCode, /\.book-link::after\s*\{[\s\S]*position:\s*absolute;/);
  assert.match(cssCode, /\.screen-actions\s*\{/);
  assert.match(cssCode, /\.screen-btn\s*\{[^}]*cursor:\s*pointer;/);
  assert.match(cssCode, /\.screen-btn\.screen-btn-closed\s*\{/);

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
    'count-soon',
    'check-now-btn',
    'enable-notifications-btn',
    'test-alert-btn',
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
          {
            id: 'signal-archived',
            title: 'Signal',
            theaters: ['Kavithalaya'],
            screens: ['Kavithalaya'],
            screenLinks: [
              {
                theater: 'Kavithalaya',
                screen: 'Kavithalaya',
                bookingUrl: 'https://www.karurcinemas.com/movies/czo0OiJTR05MIjs%3D',
              },
            ],
            poster: '',
            bookingUrl: 'https://www.karurcinemas.com/movies/czo0OiJTR05MIjs%3D',
            detectedAt: '2026-11-27T06:00:00.000Z',
            isLive: false,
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
  // Closed (isLive: false) movie must be excluded from website cards & counts
  assert.equal(cards.length, 3);
  assert.equal(ids.get('count-all').textContent, '3');
  assert.equal(ids.get('count-soon').textContent, '0');

  // Card 1: Single screen shows 1 screen-btn <a> box with theater name & exact bookingUrl
  const card1 = cards[0];
  assert.equal(card1.querySelectorAllByClass('book-link').length, 0);
  const posterWrap1 = card1.querySelectorAllByClass('poster-wrap')[0];
  assert.equal(posterWrap1.children.length, 1);
  assert.equal(posterWrap1.querySelectorAllByClass('card-badges').length, 0);
  assert.equal(card1.querySelectorAllByClass('card-body')[0].querySelectorAllByClass('card-badges').length, 1);
  const btns1 = card1.querySelectorAllByClass('screen-btn');
  assert.equal(btns1.length, 1);
  assert.equal(btns1[0].tagName, 'A');
  assert.equal(btns1[0].href, 'https://www.karurcinemas.com/movies/czo0OiJEVkJZIjs%3D');
  assert.equal(btns1[0].target, '_blank');
  assert.equal(btns1[0].rel, 'noopener noreferrer');
  assert.equal(btns1[0].querySelectorAllByClass('screen-btn-name')[0].textContent, 'Ellora');
  assert.equal(btns1[0].querySelectorAllByClass('screen-btn-meta')[0].textContent, '4K Dolby Atmos');

  // Clicking poster, title, or card background MUST NOT open the website; duplicate theater-pill row is removed
  assert.equal(card1.querySelectorAllByClass('theaters-row').length, 0);
  assert.equal(card1.querySelectorAllByClass('theater-pill').length, 0);
  card1.querySelectorAllByClass('poster-img')[0].click();
  card1.querySelectorAllByClass('poster-wrap')[0].click();
  card1.querySelectorAllByClass('movie-title')[0].click();
  card1.click();
  btns1[0].click();
  assert.equal(openedUrls.length, 0);

  // Card 2: Two screens show 2 separate screen-btn <a> boxes, each with its OWN direct URL
  const card2 = cards[1];
  const btns2 = card2.querySelectorAllByClass('screen-btn');
  assert.equal(btns2.length, 2);
  assert.equal(btns2[0].tagName, 'A');
  assert.equal(btns2[0].querySelectorAllByClass('screen-btn-name')[0].textContent, 'Amutha');
  assert.equal(btns2[0].href, 'https://www.karurcinemas.com/movies/czo0OiJIS0FMIjs%3D');
  assert.equal(btns2[1].tagName, 'A');
  assert.equal(btns2[1].querySelectorAllByClass('screen-btn-name')[0].textContent, 'Ajantha');
  assert.equal(btns2[1].href, 'https://www.karurcinemas.com/movies/czo0OiJIS0FKIjs%3D');
  card2.querySelectorAllByClass('poster-img')[0].click();
  card2.click();
  assert.equal(openedUrls.length, 0);

  // Card 3: missing bookingUrl falls back to WEBSITE_URL with clear fallback label
  const card3 = cards[2];
  const btns3 = card3.querySelectorAllByClass('screen-btn');
  assert.equal(btns3.length, 1);
  assert.equal(btns3[0].tagName, 'A');
  assert.equal(btns3[0].querySelectorAllByClass('screen-btn-name')[0].textContent, 'Ajantha');
  assert.equal(btns3[0].href, WEBSITE_URL);
  assert.equal(btns3[0].querySelectorAllByClass('screen-btn-meta')[0].textContent, 'Open karurcinemas.com');
  card3.querySelectorAllByClass('poster-img')[0].click();
  card3.click();
  assert.equal(openedUrls.length, 0);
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
  assert.equal(train.screenLinks[1].theater, 'Thinnappa 2');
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
    'count-soon',
    'check-now-btn',
    'enable-notifications-btn',
    'test-alert-btn',
    'toast-bar',
  ]) {
    ids.set(id, createElement('div'));
  }

  const tabButtons = ['all', 'new', 'soon'].map((tab) => {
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

  // Now simulate a newly arrived movie -> displays inside New Updates with Detected time & highlighted theater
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
  assert.equal(newCards[0].querySelectorAllByClass('badge-new').length, 0);
  assert.equal(newCards[0].querySelectorAllByClass('badge-live').length, 0);
  assert.match(newCards[0].querySelectorAllByClass('detected-time')[0].textContent, /^Detected:/);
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

test('Scanner enriches screenLinks when theater is inferred after HTML parse and preserves distinct screen URLs', async () => {
  const html = `
  <!doctype html>
  <html>
  <body>
    <section class="container">
      <div class="movie-container">
        <div class="film-img"><img src="https://www.thinnappatheatre.com/uploads/movie/1.jpg" alt="Dual Run" /></div>
        <div class="film-info">
          <h3>Dual Run</h3>
          <h5>[Screen : Screen-1 4K Dolby Atmos]</h5>
          <a href="https://www.karurcinemas.com/movies/dual-s1">Book a ticket</a>
        </div>
      </div>
      <div class="movie-container">
        <div class="film-img"><img src="https://www.thinnappatheatre.com/uploads/movie/2.jpg" alt="Dual Run" /></div>
        <div class="film-info">
          <h3>Dual Run</h3>
          <h5>[Screen : RGB Laser Atmos]</h5>
          <a href="https://www.karurcinemas.com/movies/dual-s2">Book a ticket</a>
        </div>
      </div>
    </section>
  </body>
  </html>`;

  const res = await scanWebsite({
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => html }),
  });

  assert.equal(res.ok, true);
  assert.equal(res.movies.length, 1);
  assert.deepEqual(res.movies[0].theaters, ['Thinnappa 1', 'Thinnappa 2']);
  assert.deepEqual(res.movies[0].screenLinks, [
    {
      theater: 'Thinnappa 1',
      screen: 'Screen-1 4K Dolby Atmos',
      bookingUrl: 'https://www.karurcinemas.com/movies/dual-s1',
    },
    {
      theater: 'Thinnappa 2',
      screen: 'RGB Laser Atmos',
      bookingUrl: 'https://www.karurcinemas.com/movies/dual-s2',
    },
  ]);
});

test('Closed movies are removed from state.openings on scan and pruned on /api/status (while scan errors preserve live movies)', async () => {
  const t0 = Date.parse('2026-12-06T03:00:00.000Z');
  const parsed = mergeMovieEntries(parseOuterMoviesHtml(SAMPLE_KARUR_HTML));
  const baseline = applyScanResults({ lastChecked: null, openings: [], lastWebsiteMovies: [] }, { ok: true, movies: parsed }, t0);
  assert.equal(baseline.state.openings.length, 4);

  // Failed scan must NOT wipe live movies
  const failedScan = applyScanResults(baseline.state, { ok: false, error: 'timeout', movies: [] }, t0 + 60000);
  assert.equal(failedScan.state.openings.length, 4);

  // Successful scan where "Delivery Boy" and "Niram" closed -> immediately removed from openings
  const remaining = parsed.filter((m) => m.title !== 'Delivery Boy' && m.title !== 'Niram');
  const afterClose = applyScanResults(failedScan.state, { ok: true, movies: remaining }, t0 + 120000);
  assert.equal(afterClose.state.openings.length, 2);
  assert.deepEqual(
    afterClose.state.openings.map((o) => o.title).sort(),
    ['O.M', 'Ramayana']
  );

  // Express startup & /api/status also prune legacy isLive: false entries from disk state
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-closed-prune-'));
  const stateFile = path.join(tmpDir, 'state.json');
  fs.writeFileSync(
    stateFile,
    JSON.stringify({
      lastChecked: '2026-12-06T03:00:00.000Z',
      openings: [
        {
          id: 'live-movie',
          title: 'Train',
          theaters: ['Thinnappa'],
          screens: ['Thinnappa Screen-2'],
          bookingUrl: 'https://www.karurcinemas.com/movies/czozOiJUUk4iOw%3D%3D',
          isLive: true,
          isNew: false,
        },
        {
          id: 'closed-movie',
          title: 'Delivery Boy',
          theaters: ['Ellora'],
          screens: ['Ellora 4K Dolby Atmos'],
          bookingUrl: 'https://www.karurcinemas.com/movies/czo0OiJEVkJZIjs%3D',
          isLive: false,
          isNew: false,
        },
      ],
      lastWebsiteMovies: [],
    })
  );

  const appBundle = createApp({
    stateFile,
    scanWebsite: async () => ({ ok: true, movies: [] }),
    notifyNewOpening: async () => ({ count: 0 }),
  });
  const server = http.createServer(appBundle.app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const statusJson = await (await fetch(`http://127.0.0.1:${port}/api/status`)).json();
    assert.equal(statusJson.openings.length, 1);
    assert.equal(statusJson.openings[0].title, 'Train');
  } finally {
    appBundle.clearTimers();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Notification opens our website New Updates tab while preserving theater bookingUrl metadata, and Frontend enforces 150h Doomsday theme & 5x local alerts', async () => {
  const sentPayloads = [];
  await notifyNewOpening(
    {
      movie: {
        id: 'hello-kadhal',
        title: 'Hello Kadhal',
        bookingUrl: 'https://www.karurcinemas.com/movies/czo0OiJIS0FMIjs%3D',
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
      },
      addedTheaters: ['Ajantha'],
      isDoomsday: false,
    },
    {
      subscriptions: [{ endpoint: 'https://push.example/sub1', keys: { p256dh: 'a', auth: 'b' } }],
      sendNotification: async (_, bodyStr) => sentPayloads.push(JSON.parse(bodyStr)),
    }
  );
  assert.equal(sentPayloads.length, 1);
  assert.equal(sentPayloads[0].url, '/?tab=new');
  assert.equal(sentPayloads[0].tab, 'new');
  assert.equal(sentPayloads[0].bookingUrl, 'https://www.karurcinemas.com/movies/czo0OiJIS0FKIjs%3D');

  const publicDir = path.join(__dirname, '..', 'public');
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
    'count-soon',
    'check-now-btn',
    'enable-notifications-btn',
    'test-alert-btn',
    'toast-bar',
  ]) {
    ids.set(id, createElement('div'));
  }

  const storage = new Map();
  const shownNotifications = [];
  let apiMode = 'doom-active';
  const doomFutureMs = Date.now() + 100 * 60 * 60 * 1000;

  function FakeNotification(title, options) {
    shownNotifications.push({ title, options });
  }
  FakeNotification.permission = 'granted';

  const docEl = createElement('html');
  const sandbox = {
    window: {
      location: { search: '', origin: 'http://localhost:3000' },
      open: () => {},
      atob: () => '',
      Notification: FakeNotification,
    },
    Notification: FakeNotification,
    document: {
      documentElement: docEl,
      getElementById: (id) => ids.get(id) || null,
      querySelectorAll: () => [],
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
    fetch: async (url) => {
      if (String(url).includes('/api/check-now')) {
        return {
          ok: true,
          json: async () => ({
            ok: true,
            lastChecked: new Date().toISOString(),
            doomsdayThemeUntil: new Date(doomFutureMs).toISOString(),
            newAdded: 1,
            subscribedCount: 0,
            newReleases: [
              {
                id: 'avengers-doomsday',
                title: 'Avengers: Doomsday',
                addedTheaters: ['Thinnappa'],
                isDoomsday: true,
                bookingUrl: 'https://www.karurcinemas.com/movies/doomsday',
                detectedAt: new Date().toISOString(),
              },
            ],
            openings: [
              {
                id: 'avengers-doomsday',
                title: 'Avengers: Doomsday',
                theaters: ['Thinnappa'],
                screens: ['Thinnappa Screen-1'],
                bookingUrl: 'https://www.karurcinemas.com/movies/doomsday',
                isLive: true,
                isNew: false, // Even after 48h New Updates expires, 150h theme stays active
                themeUntil: new Date(doomFutureMs).toISOString(),
                isDoomsday: true,
              },
            ],
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          ok: true,
          lastChecked: new Date().toISOString(),
          doomsdayThemeUntil:
            apiMode === 'doom-active' ? new Date(doomFutureMs).toISOString() : null,
          openings:
            apiMode === 'doom-active'
              ? [
                  {
                    id: 'avengers-doomsday',
                    title: 'Avengers: Doomsday',
                    theaters: ['Thinnappa'],
                    screens: ['Thinnappa Screen-1'],
                    bookingUrl: 'https://www.karurcinemas.com/movies/doomsday',
                    isLive: true,
                    isNew: false,
                    themeUntil: new Date(doomFutureMs).toISOString(),
                    isDoomsday: true,
                  },
                ]
              : [
                  {
                    id: 'avengers-doomsday',
                    title: 'Avengers: Doomsday',
                    theaters: ['Thinnappa'],
                    screens: ['Thinnappa Screen-1'],
                    bookingUrl: 'https://www.karurcinemas.com/movies/doomsday',
                    isLive: true,
                    isNew: false,
                    themeUntil: new Date(Date.now() - 1000).toISOString(),
                    isDoomsday: true,
                  },
                ],
        }),
      };
    },
    setTimeout: (fn, delay) => {
      if (delay >= 0 && delay <= 10000) {
        return setTimeout(fn, 2);
      }
      return 0;
    },
    clearTimeout,
    setInterval: () => 0,
    clearInterval: () => {},
  };

  vm.runInNewContext(appCode, sandbox);
  await new Promise((resolve) => setTimeout(resolve, 30));

  // Theme stays active during 150h window even when isNew is false
  assert.equal(docEl.classList.contains('theme-doomsday'), true);
  assert.equal(ids.get('doomsday-banner').classList.contains('hidden'), false);
  assert.equal(ids.get('meta-theme-color').attributes.content, '#1d761c');

  // Check Now detecting Avengers: Doomsday fires 5 continuous local notifications when unsubscribed
  ids.get('check-now-btn').click();
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(shownNotifications.length, 5);
  assert.match(shownNotifications[0].title, /URGENT \(1\/5\): Avengers: Doomsday/);
  assert.match(shownNotifications[4].title, /URGENT \(5\/5\): Avengers: Doomsday/);

  // Simulate after 150h expiry: clear cached theme deadline and re-render expired theme -> normal theme returns
  apiMode = 'doom-expired';
  storage.clear();
  // Re-run with expired status in fresh context to simulate 150h elapsed reload
  const docEl2 = createElement('html');
  const sandbox2 = {
    ...sandbox,
    document: { ...sandbox.document, documentElement: docEl2 },
  };
  vm.runInNewContext(appCode, sandbox2);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(docEl2.classList.contains('theme-doomsday'), false);
  assert.equal(ids.get('doomsday-banner').classList.contains('hidden'), true);
  assert.equal(ids.get('meta-theme-color').attributes.content, '#e50914');
});

test('Scanner supports updated Karur Cinemas Nuxt + Roftr API layout and extracts per-screen theaters accurately', async () => {
  const NUXT_HTML = `<!DOCTYPE html>
<html data-theme="velvet" lang="en">
<head>
  <title>Karur Cinemas — Book Tickets</title>
  <script>window.__NUXT__={};window.__NUXT__.config={public:{apiBase:"https://api.karur.test/api/v1",imageBase:"https://img.karur.test",theme:"velvet"}}</script>
</head>
<body>
  <div id="__nuxt">
    <section class="booking" id="movies">
      <div class="grid">
        <article class="movie">
          <a href="/movies/makkal-kavalan" class="poster">
            <img src="https://img.karur.test/storage/posters/mkl.webp" alt="Makkal Kavalan">
          </a>
          <div class="info">
            <h3>Makkal Kavalan</h3>
            <a href="/movies/makkal-kavalan" class="book-btn">Book tickets →</a>
          </div>
        </article>
        <article class="movie">
          <a href="/movies/unscheduled-teaser" class="poster">
            <img src="https://img.karur.test/storage/posters/soon.webp" alt="Unscheduled Teaser">
            <span class="soon-badge">Coming soon</span>
          </a>
          <div class="info">
            <h3>Unscheduled Teaser</h3>
            <div class="soon-tag">In cinemas 25 Dec</div>
          </div>
        </article>
      </div>
    </section>
  </div>
  <script type="application/json" id="__NUXT_DATA__">[["ShallowReactive",1],{"data":2,"state":5},{"hero-movies":3},{"now_showing":4,"upcoming":4},[],["Reactive",6],{"$smaintenanceMode":7},false]</script>
</body>
</html>`;

  const parsedOuter = parseOuterMoviesHtml(NUXT_HTML);
  assert.equal(parsedOuter.length, 2);
  assert.equal(parsedOuter[0].title, 'Makkal Kavalan');
  assert.equal(parsedOuter[0].isComingSoon, false);
  assert.equal(parsedOuter[0].bookingUrl, 'https://karurcinemas.com/movies/makkal-kavalan');
  assert.equal(parsedOuter[1].title, 'Unscheduled Teaser');
  assert.equal(parsedOuter[1].isComingSoon, true);
  assert.equal(parsedOuter[1].hasOpenTickets, false);

  const cfg = parseNuxtRuntimeConfig(NUXT_HTML);
  assert.equal(cfg.apiBase, 'https://api.karur.test/api/v1');
  assert.equal(cfg.imageBase, 'https://img.karur.test');

  const decoded = decodeNuxtData(
    '[["ShallowReactive",1],{"data":2,"state":5},{"hero-movies":3},{"now_showing":4,"upcoming":-1},[],["Reactive",6],{"$smaintenanceMode":7},false]'
  );
  assert.equal(decoded.state.$smaintenanceMode, false);
  assert.deepEqual(decoded.data['hero-movies'].now_showing, []);
  assert.equal(decoded.data['hero-movies'].upcoming, undefined);

  const requestedUrls = [];
  const mockFetch = async (url) => {
    requestedUrls.push(url);
    if (url === WEBSITE_URL) {
      return { ok: true, status: 200, text: async () => NUXT_HTML };
    }
    if (url === 'https://api.karur.test/api/v1/movies') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          now_showing: [
            {
              id: 101,
              title: 'Appa Kutty',
              slug: 'appa-kutty',
              poster_url: '/storage/posters/akt.webp',
              status: 'now_showing',
              is_active: true,
              online_enabled: true,
              show_on_website: true,
            },
            {
              id: 102,
              title: 'Train',
              slug: 'train',
              poster_url: '/storage/posters/trn.webp',
              status: 'now_showing',
              is_active: true,
              online_enabled: true,
              show_on_website: true,
            },
            {
              id: 103,
              title: 'Offline Only Movie',
              slug: 'offline-only',
              poster_url: '/storage/posters/off.webp',
              status: 'now_showing',
              is_active: true,
              online_enabled: false,
              show_on_website: true,
            },
          ],
          upcoming: [
            {
              id: 104,
              title: 'Unscheduled Teaser',
              slug: 'unscheduled-teaser',
              poster_url: '/storage/posters/soon.webp',
              status: 'upcoming',
              is_active: true,
              online_enabled: true,
              show_on_website: true,
              next_show_at: null,
            },
            {
              id: 105,
              title: 'Avengers: Doomsday',
              slug: 'avengers-doomsday',
              poster_url: '/storage/posters/doom.webp',
              status: 'upcoming',
              is_active: true,
              online_enabled: true,
              show_on_website: true,
              next_show_at: '2026-12-18T10:00:00+05:30',
            },
          ],
        }),
      };
    }
    if (url === 'https://api.karur.test/api/v1/movies/appa-kutty/showtimes') {
      return {
        ok: true,
        status: 200,
        json: async () => [
          {
            id: 1,
            start_time: '2026-12-07T14:30:00+05:30',
            screen_name: 'Ponamutha Dolby Atmos',
            cinema: { id: 3, name: 'Amutha Ponamutha', city: 'Karur' },
            pricing: { Box: 190 },
            online_status: 'open',
            is_active: true,
            is_past: false,
            online_closed: false,
          },
          {
            id: 2,
            start_time: '2026-12-07T11:00:00+05:30',
            screen_name: 'Ajantha 4K Dolby Atmos',
            cinema: { id: 1, name: 'Ajantha Ellora', city: 'Karur' },
            pricing: { Box: 190 },
            online_status: 'open',
            is_active: true,
            is_past: true,
            online_closed: true,
          },
        ],
      };
    }
    if (url === 'https://api.karur.test/api/v1/movies/train/showtimes') {
      return {
        ok: true,
        status: 200,
        json: async () => [
          {
            id: 3,
            start_time: '2026-12-07T14:30:00+05:30',
            screen_name: 'Kalaiarangam 4K',
            cinema: { id: 4, name: 'Kalaiarangam Kavithalaya', city: 'Karur' },
            pricing: { Box: 180 },
            online_status: 'open',
            is_active: true,
            is_past: false,
            online_closed: false,
          },
          {
            id: 4,
            start_time: '2026-12-07T14:30:00+05:30',
            screen_name: 'Thinnappa Screen-2 RGB Laser Atmos',
            cinema: { id: 2, name: 'Thinnappa', city: 'Karur' },
            pricing: { 'First Class': 180 },
            online_status: 'open',
            is_active: true,
            is_past: false,
            online_closed: false,
          },
        ],
      };
    }
    if (url === 'https://api.karur.test/api/v1/movies/avengers-doomsday/showtimes') {
      return {
        ok: true,
        status: 200,
        json: async () => [
          {
            id: 5,
            start_time: '2026-12-18T10:00:00+05:30',
            screen_name: 'Thinnappa Screen-1 4K Dolby Atmos',
            cinema: { id: 2, name: 'Thinnappa', city: 'Karur' },
            pricing: { 'First Class': 220 },
            online_status: 'open',
            is_active: true,
            is_past: false,
            online_closed: false,
          },
        ],
      };
    }
    return { ok: false, status: 404 };
  };

  const result = await scanWebsite({ fetchImpl: mockFetch });
  assert.equal(result.ok, true);
  assert.equal(result.movies.length, 4);
  assert.ok(!requestedUrls.includes('https://api.karur.test/api/v1/movies/unscheduled-teaser/showtimes'));
  assert.ok(!requestedUrls.includes('https://api.karur.test/api/v1/movies/offline-only/showtimes'));

  const appa = result.movies.find((m) => m.title === 'Appa Kutty');
  assert.equal(appa.isComingSoon, false);
  assert.equal(appa.hasOpenTickets, true);
  assert.deepEqual(appa.theaters, ['PonAmutha']); // Never falsely adds Amutha from cinema.name or past Ajantha show
  assert.deepEqual(appa.screens, ['Ponamutha Dolby Atmos']);
  assert.equal(appa.poster, 'https://img.karur.test/storage/posters/akt.webp');
  assert.equal(appa.bookingUrl, 'https://karurcinemas.com/movies/appa-kutty');

  const soonTeaser = result.movies.find((m) => m.title === 'Unscheduled Teaser');
  assert.ok(soonTeaser);
  assert.equal(soonTeaser.isComingSoon, true);
  assert.equal(soonTeaser.hasOpenTickets, false);
  assert.deepEqual(soonTeaser.theaters, []);
  assert.equal(soonTeaser.bookingUrl, 'https://karurcinemas.com/movies/unscheduled-teaser');

  const train = result.movies.find((m) => m.title === 'Train');
  assert.equal(train.isComingSoon, false);
  assert.deepEqual(train.theaters, ['Kalaiarangam', 'Thinnappa 2']);
  assert.deepEqual(train.screens, ['Kalaiarangam 4K', 'Thinnappa Screen-2 RGB Laser Atmos']);
  assert.equal(train.screenLinks.length, 2);
  assert.equal(train.screenLinks[0].theater, 'Kalaiarangam');
  assert.equal(train.screenLinks[1].theater, 'Thinnappa 2');

  const doom = result.movies.find((m) => m.title === 'Avengers: Doomsday');
  assert.ok(doom);
  assert.equal(doom.isComingSoon, true);
  assert.equal(doom.hasOpenTickets, true);
  assert.deepEqual(doom.theaters, ['Thinnappa 1']);
  assert.equal(doom.bookingUrl, 'https://karurcinemas.com/movies/avengers-doomsday');
});

test('Scanner protects live state during Nuxt maintenance mode and transient showtime API errors, and server sets Referrer-Policy: no-referrer', async () => {
  const MAINT_HTML = `<!DOCTYPE html><html data-theme="velvet" lang="en"><head><title>Karur Cinemas</title></head><body><div id="__nuxt"><div class="maintenance-page"><div class="maintenance-card"><h1>Under Maintenance</h1><p>We will be back shortly. Please check again later.</p></div></div></div></body></html>`;
  const maintRes = await scanWebsite({
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => MAINT_HTML }),
  });
  assert.equal(maintRes.ok, false);
  assert.match(maintRes.error, /maintenance/i);

  const NUXT_HTML = `<!DOCTYPE html><html><head><script>window.__NUXT__={config:{public:{apiBase:"https://api.karur.test/api/v1",imageBase:"https://img.karur.test"}}}</script></head><body><div id="__nuxt"></div></body></html>`;
  const transientRes = await scanWebsite({
    fetchImpl: async (url) => {
      if (url === WEBSITE_URL) return { ok: true, status: 200, text: async () => NUXT_HTML };
      if (url === 'https://api.karur.test/api/v1/movies') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            now_showing: [{ id: 1, title: 'Train', slug: 'train', is_active: true, online_enabled: true }],
            upcoming: [],
          }),
        };
      }
      return { ok: false, status: 503 };
    },
  });
  assert.equal(transientRes.ok, false);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-ref-policy-'));
  const stateFile = path.join(tmpDir, 'state.json');
  const appBundle = createApp({
    stateFile,
    scanWebsite: async () => ({ ok: true, movies: [] }),
    notifyNewOpening: async () => ({ count: 0 }),
  });
  const server = http.createServer(appBundle.app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const homeRes = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(homeRes.status, 200);
    assert.equal(homeRes.headers.get('referrer-policy'), 'no-referrer');
  } finally {
    appBundle.clearTimers();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Coming Soon movies stay in Coming Soon until running in theatre, then enter New Updates for 1 day and stay in Movies', async () => {
  const t0 = Date.parse('2026-12-07T08:00:00.000Z');
  const initialMovie = {
    id: 'makkal-kavalan',
    title: 'Makkal Kavalan',
    theaters: ['Thinnappa'],
    screens: ['Thinnappa Screen-1 4K Dolby Atmos'],
    poster: 'https://img.karur.test/mkl.webp',
    bookingUrl: 'https://karurcinemas.com/movies/makkal-kavalan',
    isComingSoon: false,
    hasOpenTickets: true,
    releaseDate: '2026-12-04',
  };

  // 1. Baseline scan
  const baseline = applyScanResults(
    { lastChecked: null, openings: [], lastWebsiteMovies: [] },
    { ok: true, movies: [initialMovie] },
    t0
  );
  assert.equal(baseline.isBaseline, true);
  assert.equal(baseline.newNotifications.length, 0);

  // 2. Coming Soon movie added -> stays ONLY in Coming Soon (not New Updates, no notification)
  const soonMovieV1 = {
    id: 'jana-nayagan',
    title: 'Jana Nayagan',
    theaters: [],
    screens: [],
    poster: 'https://img.karur.test/jn-1.webp',
    bookingUrl: 'https://karurcinemas.com/movies/jana-nayagan',
    isComingSoon: true,
    hasOpenTickets: false,
    releaseDate: '2026-12-20',
    language: 'Tamil',
  };
  const stepAdded = applyScanResults(
    baseline.state,
    { ok: true, movies: [initialMovie, soonMovieV1] },
    t0 + 60000
  );
  assert.equal(stepAdded.newNotifications.length, 0);
  const jnAdded = stepAdded.state.openings.find((o) => o.id === 'jana-nayagan');
  assert.equal(jnAdded.isComingSoon, true);
  assert.equal(jnAdded.isNew, false);
  assert.equal(jnAdded.newUntil, null);
  assert.deepEqual(jnAdded.notifiedTheaters, []);

  // 3. Coming Soon movie opens advance bookings for Dec 25 while today is Dec 7 -> STILL stays in Coming Soon only
  const soonBookable = {
    ...soonMovieV1,
    releaseDate: '2026-12-25',
    nextShowAt: '2026-12-25T11:00:00+05:30',
    upcomingShowtimes: [
      {
        id: 101,
        theater: 'Thinnappa',
        screen: 'Thinnappa Screen-1 4K Dolby Atmos',
        startTime: '2026-12-25T11:00:00+05:30',
        isPast: false,
        onlineClosed: false,
      },
    ],
    theaters: ['Thinnappa'],
    screens: ['Thinnappa Screen-1 4K Dolby Atmos'],
    isComingSoon: true,
    hasOpenTickets: true,
  };
  const stepAdvanceOpen = applyScanResults(
    stepAdded.state,
    { ok: true, movies: [initialMovie, soonBookable] },
    t0 + 180000
  );
  assert.equal(stepAdvanceOpen.newNotifications.length, 0);
  const jnAdvance = stepAdvanceOpen.state.openings.find((o) => o.id === 'jana-nayagan');
  assert.equal(jnAdvance.isComingSoon, true);
  assert.equal(jnAdvance.isNew, false);
  assert.deepEqual(jnAdvance.newTheaters, []);
  assert.deepEqual(jnAdvance.notifiedTheaters, []);

  // 4. On Dec 25 (release/first-show day in IST), movie starts running -> moves out of Coming Soon into New Updates (24h) + Movies and notifies once
  const tReleaseDay = Date.parse('2026-12-25T05:00:00+05:30');
  const stepRunningDay = applyScanResults(
    stepAdvanceOpen.state,
    { ok: true, movies: [initialMovie, soonBookable] },
    tReleaseDay
  );
  assert.equal(stepRunningDay.newNotifications.length, 1);
  assert.equal(stepRunningDay.newNotifications[0].eventType, 'tickets-open');
  assert.equal(stepRunningDay.newNotifications[0].isComingSoon, false);
  assert.deepEqual(stepRunningDay.newNotifications[0].addedTheaters, ['Thinnappa 1']);

  const jnRunning = stepRunningDay.state.openings.find((o) => o.id === 'jana-nayagan');
  assert.equal(jnRunning.isComingSoon, false);
  assert.equal(jnRunning.isNew, true);
  assert.equal(Date.parse(jnRunning.newUntil) - tReleaseDay, NORMAL_NEW_DURATION_MS);
  assert.deepEqual(jnRunning.newTheaters, ['Thinnappa 1']);
  assert.deepEqual(jnRunning.notifiedTheaters, ['Thinnappa 1']);

  const sentPayloads = [];
  const fakeSender = async (_, bodyStr) => sentPayloads.push(JSON.parse(bodyStr));
  const subs = [{ endpoint: 'https://push.example/sub1', keys: { p256dh: 'a', auth: 'b' } }];
  await notifyNewOpening(stepRunningDay.newNotifications[0], {
    subscriptions: subs,
    sendNotification: fakeSender,
  });
  assert.equal(sentPayloads.length, 1);
  assert.match(sentPayloads[0].title, /New Tickets Open: Jana Nayagan/);
  assert.match(sentPayloads[0].body, /Thinnappa/);

  // 5. Same day when API flips status to now_showing -> zero duplicate spam
  const nowShowingSameTheater = {
    ...soonBookable,
    isComingSoon: false,
    hasOpenTickets: true,
  };
  const stepFlipped = applyScanResults(
    stepRunningDay.state,
    { ok: true, movies: [initialMovie, nowShowingSameTheater] },
    tReleaseDay + 3600000
  );
  assert.equal(stepFlipped.newNotifications.length, 0);
  const jnFlipped = stepFlipped.state.openings.find((o) => o.id === 'jana-nayagan');
  assert.equal(jnFlipped.isComingSoon, false);
  assert.equal(jnFlipped.isNew, true);

  // 6. After 25 hours (> 1 day): leaves New Updates, remains in Movies while running
  const tAfter1Day = tReleaseDay + 25 * 60 * 60 * 1000;
  const stepAfter1Day = applyScanResults(
    stepFlipped.state,
    { ok: true, movies: [initialMovie, nowShowingSameTheater] },
    tAfter1Day
  );
  assert.equal(stepAfter1Day.newNotifications.length, 0);
  const jnAfter1Day = stepAfter1Day.state.openings.find((o) => o.id === 'jana-nayagan');
  assert.equal(jnAfter1Day.isComingSoon, false);
  assert.equal(jnAfter1Day.isNew, false);
  assert.equal(jnAfter1Day.isLive, true);
  assert.deepEqual(jnAfter1Day.newTheaters, []);
});

test('Frontend keeps Coming Soon separate from Movies & New Updates tabs and ignores stale isNew on Coming Soon', async () => {
  const publicDir = path.join(__dirname, '..', 'public');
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
    'count-soon',
    'check-now-btn',
    'enable-notifications-btn',
    'toast-bar',
  ]) {
    ids.set(id, createElement('div'));
  }

  const tabButtons = ['all', 'new', 'soon'].map((tab) => {
    const btn = createElement('button');
    btn.dataset.tab = tab;
    if (tab === 'all') btn.classList.add('active');
    return btn;
  });

  const shownNotifications = [];
  function FakeNotification(title, options) {
    shownNotifications.push({ title, options });
  }
  FakeNotification.permission = 'granted';

  const storage = new Map();
  const sandbox = {
    window: {
      location: { search: '', origin: 'http://localhost:3000' },
      open: () => {},
      atob: () => '',
      Notification: FakeNotification,
    },
    Notification: FakeNotification,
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
    fetch: async (url) => {
      if (String(url).includes('/api/check-now')) {
        return {
          ok: true,
          json: async () => ({
            ok: true,
            lastChecked: new Date().toISOString(),
            newAdded: 1,
            subscribedCount: 0,
            newReleases: [
              {
                id: 'jana-nayagan',
                title: 'Jana Nayagan',
                addedTheaters: ['Thinnappa'],
                isComingSoon: false,
                eventType: 'tickets-open',
                releaseDate: '2026-12-20',
                bookingUrl: 'https://karurcinemas.com/movies/jana-nayagan',
                detectedAt: new Date().toISOString(),
              },
            ],
            openings: [
              {
                id: 'makkal-kavalan',
                title: 'Makkal Kavalan',
                theaters: ['Thinnappa'],
                screens: ['Thinnappa Screen-1 4K Dolby Atmos'],
                bookingUrl: 'https://karurcinemas.com/movies/makkal-kavalan',
                isLive: true,
                isNew: false,
                isComingSoon: false,
              },
              {
                id: 'jana-nayagan',
                title: 'Jana Nayagan',
                theaters: ['Thinnappa'],
                screens: ['Thinnappa Screen-1 4K Dolby Atmos'],
                bookingUrl: 'https://karurcinemas.com/movies/jana-nayagan',
                isLive: true,
                isNew: true,
                isComingSoon: false,
                hasOpenTickets: true,
                releaseDate: '2026-12-20',
                language: 'Tamil',
                newUntil: new Date(Date.now() + 3600000).toISOString(),
              },
            ],
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          ok: true,
          lastChecked: new Date().toISOString(),
          openings: [
            {
              id: 'makkal-kavalan',
              title: 'Makkal Kavalan',
              theaters: ['Thinnappa'],
              screens: ['Thinnappa Screen-1 4K Dolby Atmos'],
              bookingUrl: 'https://karurcinemas.com/movies/makkal-kavalan',
              isLive: true,
              isNew: false,
              isComingSoon: false,
            },
            {
              id: 'jana-nayagan',
              title: 'Jana Nayagan',
              theaters: [],
              screens: [],
              bookingUrl: 'https://karurcinemas.com/movies/jana-nayagan',
              isLive: true,
              isNew: true,
              isComingSoon: true,
              hasOpenTickets: false,
              releaseDate: '2026-12-20',
              language: 'Tamil',
            },
          ],
        }),
      };
    },
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval: () => {},
  };

  vm.runInNewContext(appCode, sandbox);
  await new Promise((resolve) => setTimeout(resolve, 25));

  // Movies tab count excludes Coming Soon; New Updates count ignores Coming Soon even if isNew: true
  assert.equal(ids.get('count-all').textContent, '1');
  assert.equal(ids.get('count-new').textContent, '0');
  assert.equal(ids.get('count-soon').textContent, '1');

  const moviesCards = ids.get('cards-grid').querySelectorAllByClass('movie-card');
  assert.equal(moviesCards.length, 1);
  assert.equal(moviesCards[0].querySelectorAllByClass('movie-title')[0].textContent, 'Makkal Kavalan');

  // New Updates tab is empty while only Coming Soon is queued
  tabButtons[1].click();
  assert.equal(ids.get('cards-grid').querySelectorAllByClass('movie-card').length, 0);

  // Switch to Coming Soon tab -> shows only Coming Soon movie
  tabButtons[2].click();
  const soonCards = ids.get('cards-grid').querySelectorAllByClass('movie-card');
  assert.equal(soonCards.length, 1);
  assert.equal(soonCards[0].querySelectorAllByClass('movie-title')[0].textContent, 'Jana Nayagan');
  assert.equal(soonCards[0].querySelectorAllByClass('badge-soon')[0].textContent, 'Coming Soon');
  assert.equal(
    soonCards[0].querySelectorAllByClass('screen-btn-name')[0].textContent,
    'Release: Dec 20, 2026'
  );

  // Trigger Check Now when Jana Nayagan starts running -> moves out of Coming Soon into Movies & New Updates and fires tickets-open notification
  ids.get('check-now-btn').click();
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(ids.get('count-all').textContent, '2');
  assert.equal(ids.get('count-new').textContent, '1');
  assert.equal(ids.get('count-soon').textContent, '0');
  assert.equal(shownNotifications.length, 1);
  assert.match(shownNotifications[0].title, /New Tickets Open: Jana Nayagan/);
  assert.match(shownNotifications[0].options.body, /Thinnappa/);
});

test('Streamlined dashboard highlights rate and theater names, omits clutter controls, and shows detected time across all movie cards', async () => {
  const futureShow1 = new Date(Date.now() + 45 * 60 * 1000).toISOString();
  const futureShow2 = new Date(Date.now() + 4 * 60 * 60 * 1000).toISOString();

  const publicDir = path.join(__dirname, '..', 'public');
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
      value: '',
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
        if (name === 'class') this.className = String(val);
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
      dispatch(type, targetOverride) {
        for (const fn of this.listeners[type] || []) {
          fn({ type, target: targetOverride || this, preventDefault() {} });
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
    'live-stream-pill',
    'live-stream-label',
    'cards-grid',
    'empty-state',
    'count-all',
    'count-new',
    'count-soon',
    'theater-filter-bar',
    'check-now-btn',
    'enable-notifications-btn',
    'toast-bar',
  ]) {
    ids.set(id, createElement('div'));
  }

  const tabButtons = ['all', 'new', 'soon'].map((tab) => {
    const btn = createElement('button');
    btn.dataset.tab = tab;
    if (tab === 'all') btn.classList.add('active');
    return btn;
  });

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
        lastChecked: new Date().toISOString(),
        scanIntervalMs: 120000,
        openings: [
          {
            id: 'train',
            title: 'Train',
            theaters: ['Kalaiarangam', 'Thinnappa'],
            screens: ['Kalaiarangam 4K', 'Thinnappa Screen-2 RGB Laser Atmos'],
            screenLinks: [
              { theater: 'Kalaiarangam', screen: 'Kalaiarangam 4K', bookingUrl: 'https://karurcinemas.com/movies/train' },
              { theater: 'Thinnappa', screen: 'Thinnappa Screen-2 RGB Laser Atmos', bookingUrl: 'https://karurcinemas.com/movies/train' },
            ],
            bookingUrl: 'https://karurcinemas.com/movies/train',
            language: 'Tamil',
            priceRange: { min: 180, max: 180 },
            nextShowAt: futureShow1,
            showCount: 30,
            upcomingShowtimes: [
              {
                id: 901,
                theater: 'Kalaiarangam',
                screen: 'Kalaiarangam 4K',
                startTime: futureShow1,
                isPast: false,
                onlineClosed: false,
                bookingUrl: 'https://karurcinemas.com/showtimes/901/seats',
              },
            ],
            detectedAt: '2026-12-07T07:00:00.000Z',
            isLive: true,
            isNew: true,
            newUntil: new Date(Date.now() + 3600000).toISOString(),
            newTheaters: ['Kalaiarangam'],
          },
          {
            id: 'vrushakarma',
            title: 'Vrushakarma',
            theaters: ['Ellora'],
            screens: ['Ellora 4K Dolby Atmos'],
            bookingUrl: 'https://karurcinemas.com/movies/vrushakarma',
            language: 'Tamil',
            priceRange: { min: 160, max: 190 },
            nextShowAt: futureShow2,
            showCount: 15,
            detectedAt: '2026-12-07T06:00:00.000Z',
            isLive: true,
            isNew: false,
            newUntil: new Date(Date.now() - 60000).toISOString(),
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

  // Cards highlight Ticket Rate and Theater Name, remove Website Live / New / Next show / Showtime chips
  const cards = ids.get('cards-grid').querySelectorAllByClass('movie-card');
  assert.equal(cards.length, 2);
  const posterWrap = cards[0].querySelectorAllByClass('poster-wrap')[0];
  assert.equal(posterWrap.children.length, 1);
  assert.equal(cards[0].querySelectorAllByClass('badge-live').length, 0);
  assert.equal(cards[0].querySelectorAllByClass('badge-new').length, 0);
  assert.equal(cards[0].querySelectorAllByClass('badge-meta').length, 0);
  assert.equal(cards[0].querySelectorAllByClass('next-show-line').length, 0);
  assert.equal(cards[0].querySelectorAllByClass('showtimes-strip').length, 0);
  assert.equal(cards[0].querySelectorAllByClass('showtime-chip-open').length, 0);

  assert.equal(cards[0].querySelectorAllByClass('rate-highlight')[0].textContent, 'Rate: ₹180');
  assert.equal(cards[1].querySelectorAllByClass('rate-highlight')[0].textContent, 'Rate: ₹160–₹190');

  // Rate badge appears BELOW movie title, and duplicate theater-pill row below title is removed
  const card1Body = cards[0].querySelectorAllByClass('card-body')[0];
  const titleIdx = card1Body.children.findIndex((el) =>
    String(el.className || '').split(/\s+/).includes('movie-title')
  );
  const badgesIdx = card1Body.children.findIndex((el) =>
    String(el.className || '').split(/\s+/).includes('card-badges')
  );
  assert.ok(titleIdx >= 0 && badgesIdx > titleIdx);
  assert.equal(cards[0].querySelectorAllByClass('theaters-row').length, 0);
  assert.equal(cards[0].querySelectorAllByClass('theater-pill').length, 0);

  const card1FooterTheaters = cards[0]
    .querySelectorAllByClass('screen-btn-name')
    .map((el) => el.textContent);
  assert.deepEqual(card1FooterTheaters, ['Kalaiarangam', 'Thinnappa 2']);

  // Detected time shows on all movie cards with detectedAt, including after the 24h window expires
  assert.equal(cards[0].querySelectorAllByClass('detected-time').length, 1);
  assert.match(cards[0].querySelectorAllByClass('detected-time')[0].textContent, /^Detected:/);
  assert.equal(cards[1].querySelectorAllByClass('detected-time').length, 1);
  assert.match(cards[1].querySelectorAllByClass('detected-time')[0].textContent, /^Detected:/);

  // Interactive theater filter narrows cards to Ellora only
  const theaterBtns = ids.get('theater-filter-bar').querySelectorAllByClass('theater-filter-btn');
  const elloraBtn = theaterBtns.find((b) => b.dataset.theater === 'Ellora');
  assert.ok(elloraBtn);
  elloraBtn.click();
  assert.equal(ids.get('cards-grid').querySelectorAllByClass('movie-card').length, 1);
  assert.equal(
    ids.get('cards-grid').querySelectorAllByClass('movie-title')[0].textContent,
    'Vrushakarma'
  );

  // Clicking Ellora again clears theater filter back to All
  ids
    .get('theater-filter-bar')
    .querySelectorAllByClass('theater-filter-btn')
    .find((b) => b.dataset.theater === 'Ellora')
    .click();
  assert.equal(ids.get('cards-grid').querySelectorAllByClass('movie-card').length, 2);
});

test('Long pressing a theater chip pins/unpins it to the front, cancels on swipe, suppresses post-hold click, and persists across reloads', async () => {
  const publicDir = path.join(__dirname, '..', 'public');
  const appCode = fs.readFileSync(path.join(publicDir, 'app.js'), 'utf8');
  const cssCode = fs.readFileSync(path.join(publicDir, 'styles.css'), 'utf8');

  assert.match(cssCode, /\.theater-filter-bar\s*\{[^}]*scrollbar-width:\s*none;/);
  assert.match(cssCode, /\.theater-filter-bar::-webkit-scrollbar\s*\{[^}]*display:\s*none;/);
  assert.match(cssCode, /\.theater-filter-btn\.is-pinned\s*\{/);
  assert.match(cssCode, /\.theater-filter-btn\.is-pressing\s*\{/);
  assert.match(cssCode, /\.tf-pin-icon\s*\{/);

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
      title: '',
      scrollLeft: 0,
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
      captureListeners: {},
      classList: createClassList(),
      scrollToCalls: [],
      scrollTo(opts) {
        this.scrollToCalls.push(opts);
        if (opts && typeof opts.left === 'number') this.scrollLeft = opts.left;
      },
      setAttribute(name, val) {
        this.attributes[name] = String(val);
        if (name === 'class') this.className = String(val);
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
      addEventListener(type, fn, useCapture) {
        const targetMap = useCapture ? this.captureListeners : this.listeners;
        if (!targetMap[type]) targetMap[type] = [];
        targetMap[type].push(fn);
      },
      dispatch(type, eventObj = {}) {
        const event = {
          type,
          target: this,
          defaultPrevented: false,
          propagationStopped: false,
          preventDefault() {
            this.defaultPrevented = true;
          },
          stopPropagation() {
            this.propagationStopped = true;
          },
          ...eventObj,
        };
        const ancestors = [];
        let cur = this.parentNode;
        while (cur) {
          ancestors.unshift(cur);
          cur = cur.parentNode;
        }
        for (const anc of ancestors) {
          for (const fn of anc.captureListeners?.[type] || []) {
            fn(event);
          }
          if (event.propagationStopped) return event;
        }
        for (const fn of this.listeners?.[type] || []) {
          fn(event);
        }
        return event;
      },
      click() {
        return this.dispatch('click');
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

  const sharedStorage = new Map();
  const vibrated = [];

  function bootApp() {
    const ids = new Map();
    for (const id of [
      'doomsday-banner',
      'meta-theme-color',
      'last-checked-text',
      'live-stream-pill',
      'live-stream-label',
      'cards-grid',
      'empty-state',
      'count-all',
      'count-new',
      'count-soon',
      'theater-filter-bar',
      'check-now-btn',
      'enable-notifications-btn',
      'toast-bar',
    ]) {
      ids.set(id, createElement('div'));
    }

    const tabButtons = ['all', 'new', 'soon'].map((tab) => {
      const btn = createElement('button');
      btn.dataset.tab = tab;
      if (tab === 'all') btn.classList.add('active');
      return btn;
    });

    const docListeners = {};
    const doc = {
      documentElement: createElement('html'),
      getElementById: (id) => ids.get(id) || null,
      querySelectorAll: (sel) => (sel === '.tab-btn' ? tabButtons : []),
      addEventListener(type, fn) {
        if (!docListeners[type]) docListeners[type] = [];
        docListeners[type].push(fn);
      },
      dispatch(type) {
        for (const fn of docListeners[type] || []) {
          fn({ type, preventDefault() {} });
        }
      },
      createElement,
      createDocumentFragment: () => ({
        isFragment: true,
        children: [],
        appendChild(c) {
          this.children.push(c);
          return c;
        },
      }),
    };

    const sandbox = {
      window: { location: { search: '', origin: 'http://localhost:3000' }, open: () => {}, atob: () => '' },
      document: doc,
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
        getItem: (k) => (sharedStorage.has(k) ? sharedStorage.get(k) : null),
        setItem: (k, v) => sharedStorage.set(k, String(v)),
        removeItem: (k) => sharedStorage.delete(k),
      },
      navigator: {
        maxTouchPoints: 5,
        vibrate: (ms) => vibrated.push(ms),
      },
      fetch: async () => ({
        ok: true,
        json: async () => ({
          ok: true,
          lastChecked: new Date().toISOString(),
          scanIntervalMs: 120000,
          openings: [
            {
              id: 'm1',
              title: 'Coolie',
              theaters: ['Kavithalaya'],
              screens: ['Kavithalaya 4K'],
              bookingUrl: 'https://karurcinemas.com/movies/coolie',
              isLive: true,
            },
            {
              id: 'm2',
              title: 'Train',
              theaters: ['Ellora', 'Ajantha'],
              screens: ['Ellora 4K', 'Ajantha 4K'],
              bookingUrl: 'https://karurcinemas.com/movies/train',
              isLive: true,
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
    return { ids, doc };
  }

  const getTheaterOrder = (ids) =>
    ids
      .get('theater-filter-bar')
      .querySelectorAllByClass('theater-filter-btn')
      .map((b) => b.dataset.theater);

  const findChip = (ids, theater) =>
    ids
      .get('theater-filter-bar')
      .querySelectorAllByClass('theater-filter-btn')
      .find((b) => b.dataset.theater === theater);

  const session1 = bootApp();
  await new Promise((resolve) => setTimeout(resolve, 30));

  assert.deepEqual(getTheaterOrder(session1.ids), [
    'all',
    'Ajantha',
    'Amutha',
    'Ellora',
    'Kalaiarangam',
    'Kavithalaya',
    'PonAmutha',
    'Thinnappa 1',
    'Thinnappa 2',
  ]);

  // 1. Horizontal swipe movement (>8px) cancels long press so swiping never accidentally pins
  const bar1 = session1.ids.get('theater-filter-bar');
  bar1.scrollLeft = 180;
  const kavSwipeBtn = findChip(session1.ids, 'Kavithalaya');
  kavSwipeBtn.dispatch('pointerdown', { pointerType: 'touch', clientX: 200, clientY: 50 });
  kavSwipeBtn.dispatch('pointermove', { pointerType: 'touch', clientX: 180, clientY: 51 });
  await new Promise((resolve) => setTimeout(resolve, 480));
  assert.equal(findChip(session1.ids, 'Kavithalaya').dataset.pinned, 'false');
  assert.equal(getTheaterOrder(session1.ids)[5], 'Kavithalaya');

  // 2. Scroll event on bar also cancels active long press
  const elloraScrollBtn = findChip(session1.ids, 'Ellora');
  elloraScrollBtn.dispatch('pointerdown', { pointerType: 'touch', clientX: 100, clientY: 50 });
  bar1.dispatch('scroll');
  await new Promise((resolve) => setTimeout(resolve, 480));
  assert.equal(findChip(session1.ids, 'Ellora').dataset.pinned, 'false');

  // 3. Quick tap (<450ms) does not pin and still filters normally
  elloraScrollBtn.dispatch('pointerdown', { pointerType: 'touch', clientX: 100, clientY: 50 });
  await new Promise((resolve) => setTimeout(resolve, 50));
  elloraScrollBtn.dispatch('pointerup', { pointerType: 'touch', clientX: 100, clientY: 50 });
  elloraScrollBtn.click();
  assert.equal(findChip(session1.ids, 'Ellora').dataset.pinned, 'false');
  assert.equal(session1.ids.get('cards-grid').querySelectorAllByClass('movie-card').length, 1);
  // Clear filter back to All
  findChip(session1.ids, 'Ellora').click();
  assert.equal(session1.ids.get('cards-grid').querySelectorAllByClass('movie-card').length, 2);

  // 4. Long pressing 'All Theaters' does not pin it
  const allBtn = findChip(session1.ids, 'all');
  allBtn.dispatch('pointerdown', { pointerType: 'touch', clientX: 20, clientY: 50 });
  await new Promise((resolve) => setTimeout(resolve, 480));
  assert.equal(allBtn.dataset.pinned, undefined);

  // 5. Long pressing Kavithalaya (>=450ms) pins it to front, shows pin icon & toast, scrolls to start, and suppresses trailing click
  const kavBtn = findChip(session1.ids, 'Kavithalaya');
  kavBtn.dispatch('pointerdown', { pointerType: 'touch', clientX: 260, clientY: 50 });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(kavBtn.classList.contains('is-pressing'), true);
  await new Promise((resolve) => setTimeout(resolve, 380));

  assert.deepEqual(getTheaterOrder(session1.ids), [
    'all',
    'Kavithalaya',
    'Ajantha',
    'Amutha',
    'Ellora',
    'Kalaiarangam',
    'PonAmutha',
    'Thinnappa 1',
    'Thinnappa 2',
  ]);
  const pinnedKav = findChip(session1.ids, 'Kavithalaya');
  assert.equal(pinnedKav.dataset.pinned, 'true');
  assert.ok(String(pinnedKav.className).split(/\s+/).includes('is-pinned'));
  assert.equal(pinnedKav.querySelectorAllByClass('tf-pin-icon').length, 1);
  assert.match(session1.ids.get('toast-bar').textContent, /Pinned Kavithalaya/);
  assert.equal(bar1.scrollLeft, 0);
  assert.ok(vibrated.length >= 1);

  // Trailing finger release + synthetic click must NOT filter cards to Kavithalaya
  session1.doc.dispatch('pointerup');
  pinnedKav.click();
  assert.equal(session1.ids.get('cards-grid').querySelectorAllByClass('movie-card').length, 2);

  // 6. Pinning a second theater (Ellora) places it after Kavithalaya in pin order
  const elloraPinBtn = findChip(session1.ids, 'Ellora');
  elloraPinBtn.dispatch('pointerdown', { pointerType: 'touch', clientX: 150, clientY: 50 });
  await new Promise((resolve) => setTimeout(resolve, 480));
  session1.doc.dispatch('pointerup');
  assert.deepEqual(getTheaterOrder(session1.ids), [
    'all',
    'Kavithalaya',
    'Ellora',
    'Ajantha',
    'Amutha',
    'Kalaiarangam',
    'PonAmutha',
    'Thinnappa 1',
    'Thinnappa 2',
  ]);

  // 7. Subsequent normal tap after long-press finishes filters movies normally
  await new Promise((resolve) => setTimeout(resolve, 380));
  findChip(session1.ids, 'Kavithalaya').click();
  assert.equal(session1.ids.get('cards-grid').querySelectorAllByClass('movie-card').length, 1);
  assert.equal(
    session1.ids.get('cards-grid').querySelectorAllByClass('movie-title')[0].textContent,
    'Coolie'
  );

  // 8. Reloading app restores pinned theaters from localStorage in exact order
  const session2 = bootApp();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(getTheaterOrder(session2.ids), [
    'all',
    'Kavithalaya',
    'Ellora',
    'Ajantha',
    'Amutha',
    'Kalaiarangam',
    'PonAmutha',
    'Thinnappa 1',
    'Thinnappa 2',
  ]);
  assert.equal(findChip(session2.ids, 'Kavithalaya').dataset.pinned, 'true');
  assert.equal(findChip(session2.ids, 'Ellora').dataset.pinned, 'true');

  // 9. Long pressing pinned Kavithalaya unpins it and restores alphabetical default slot
  const pinnedKav2 = findChip(session2.ids, 'Kavithalaya');
  pinnedKav2.dispatch('pointerdown', { pointerType: 'touch', clientX: 90, clientY: 50 });
  await new Promise((resolve) => setTimeout(resolve, 480));
  session2.doc.dispatch('pointerup');
  assert.deepEqual(getTheaterOrder(session2.ids), [
    'all',
    'Ellora',
    'Ajantha',
    'Amutha',
    'Kalaiarangam',
    'Kavithalaya',
    'PonAmutha',
    'Thinnappa 1',
    'Thinnappa 2',
  ]);
  assert.equal(findChip(session2.ids, 'Kavithalaya').dataset.pinned, 'false');
  assert.match(session2.ids.get('toast-bar').textContent, /Unpinned Kavithalaya/);
  assert.deepEqual(JSON.parse(sharedStorage.get('kc_pinned_theaters_v1')), ['Ellora']);
});

test('Scanner verifies rates against seat_layout & open bookable shows and tracks accurate per-theater rates', async () => {
  const NUXT_HTML = `<!DOCTYPE html><html><head><script>window.__NUXT__={config:{public:{apiBase:"https://api.karur.test/api/v1",imageBase:"https://img.karur.test"}}}</script></head><body><div id="__nuxt"></div></body></html>`;

  const mockFetch = async (url) => {
    if (url === WEBSITE_URL) return { ok: true, status: 200, text: async () => NUXT_HTML };
    if (url === 'https://api.karur.test/api/v1/movies') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          now_showing: [
            {
              id: 1,
              title: 'Train',
              slug: 'train',
              poster_url: '/storage/posters/train.webp',
              status: 'now_showing',
              is_active: true,
              online_enabled: true,
              show_on_website: true,
            },
          ],
          upcoming: [],
        }),
      };
    }
    if (url === 'https://api.karur.test/api/v1/movies/train/showtimes') {
      return {
        ok: true,
        status: 200,
        json: async () => [
          {
            id: 10,
            start_time: '2026-12-09T11:00:00+05:30',
            screen_name: 'Ponamutha Dolby Atmos',
            pricing: { Box: 250, 'First Class': 140, 'Second Class': 90 },
            online_status: 'open',
            is_active: true,
            is_past: false,
            online_closed: true, // Closed evening/morning show price must NOT pollute open shows
          },
          {
            id: 11,
            start_time: '2026-12-09T22:00:00+05:30',
            screen_name: 'Ponamutha Dolby Atmos',
            pricing: { Box: 250, 'First Class': 160, 'Second Class': 90 },
            online_status: 'open',
            is_active: true,
            is_past: false,
            online_closed: false,
          },
          {
            id: 12,
            start_time: '2026-12-09T22:00:00+05:30',
            screen_name: 'Amutha 4K Dolby Atmos',
            pricing: { Box: 260, 'First Class': 190, 'Second Class': 100 },
            online_status: 'open',
            is_active: true,
            is_past: false,
            online_closed: false,
          },
        ],
      };
    }
    if (url === 'https://api.karur.test/api/v1/showtimes/11/seats') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          seat_layout: { classes: [{ name: 'First Class' }] },
          seats: [{ id: 1, category: 'First Class', price: 160, status: 'available' }],
          class_online_status: null,
        }),
      };
    }
    if (url === 'https://api.karur.test/api/v1/showtimes/12/seats') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          seat_layout: { classes: [{ name: 'First Class' }] },
          seats: [{ id: 2, category: 'First Class', price: 190, status: 'available' }],
          class_online_status: null,
        }),
      };
    }
    return { ok: false, status: 404 };
  };

  const result = await scanWebsite({ fetchImpl: mockFetch });
  assert.equal(result.ok, true);
  assert.equal(result.movies.length, 1);
  const train = result.movies[0];
  assert.deepEqual(train.priceRange, { min: 160, max: 190 });
  assert.deepEqual(train.theaterPrices, {
    PonAmutha: { min: 160, max: 160 },
    Amutha: { min: 190, max: 190 },
  });
});

test('Frontend shows per-theater rate on theater filter, per-screen rates on multi-price cards, and release date on advance-bookable Coming Soon cards', async () => {
  const publicDir = path.join(__dirname, '..', 'public');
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
        if (name === 'class') this.className = String(val);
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
    'live-stream-pill',
    'live-stream-label',
    'cards-grid',
    'empty-state',
    'count-all',
    'count-new',
    'count-soon',
    'theater-filter-bar',
    'check-now-btn',
    'enable-notifications-btn',
    'toast-bar',
  ]) {
    ids.set(id, createElement('div'));
  }

  const tabButtons = ['all', 'new', 'soon'].map((tab) => {
    const btn = createElement('button');
    btn.dataset.tab = tab;
    if (tab === 'all') btn.classList.add('active');
    return btn;
  });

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
        lastChecked: new Date().toISOString(),
        openings: [
          {
            id: 'train',
            title: 'Train',
            theaters: ['PonAmutha', 'Amutha'],
            screens: ['Ponamutha Dolby Atmos', 'Amutha 4K Dolby Atmos'],
            bookingUrl: 'https://karurcinemas.com/movies/train',
            priceRange: { min: 160, max: 190 },
            theaterPrices: {
              PonAmutha: { min: 160, max: 160 },
              Amutha: { min: 190, max: 190 },
            },
            isLive: true,
            isNew: false,
            isComingSoon: false,
          },
          {
            id: 'america-aavi',
            title: 'America Aavi',
            theaters: ['PonAmutha'],
            screens: ['Ponamutha Dolby Atmos'],
            bookingUrl: 'https://karurcinemas.com/movies/america-aavi',
            priceRange: { min: 160, max: 160 },
            theaterPrices: { PonAmutha: { min: 160, max: 160 } },
            releaseDate: '2026-12-11',
            genre: 'Horror, Comedy',
            certificate: 'UA',
            detectedAt: '2026-12-09T12:05:53.470Z',
            isLive: true,
            isNew: false,
            isComingSoon: true,
            hasOpenTickets: true,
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

  // Movies tab shows only Train (1 card), with range ₹160–₹190 and per-screen rates ₹160 / ₹190
  const cards = ids.get('cards-grid').querySelectorAllByClass('movie-card');
  assert.equal(cards.length, 1);
  assert.equal(cards[0].querySelectorAllByClass('rate-highlight')[0].textContent, 'Rate: ₹160–₹190');
  assert.deepEqual(
    cards[0].querySelectorAllByClass('screen-btn-rate').map((el) => el.textContent),
    ['₹160', '₹190']
  );

  // Theater chip count on Movies tab reflects only running movies (PonAmutha = 1, not 2!)
  const ponChip = ids
    .get('theater-filter-bar')
    .querySelectorAllByClass('theater-filter-btn')
    .find((b) => b.dataset.theater === 'PonAmutha');
  assert.equal(ponChip.querySelectorAllByClass('tf-count')[0].textContent, '1');

  // Clicking PonAmutha narrows card rate badge to PonAmutha's exact rate ₹160
  ponChip.click();
  assert.equal(
    ids.get('cards-grid').querySelectorAllByClass('rate-highlight')[0].textContent,
    'Rate: ₹160'
  );
  // Clear filter
  ids
    .get('theater-filter-bar')
    .querySelectorAllByClass('theater-filter-btn')
    .find((b) => b.dataset.theater === 'PonAmutha')
    .click();

  // Coming Soon tab shows America Aavi with Release: Dec 11, 2026 only (no genre/certificate) and shows Detected date
  tabButtons[2].click();
  const soonCards = ids.get('cards-grid').querySelectorAllByClass('movie-card');
  assert.equal(soonCards.length, 1);
  assert.equal(
    soonCards[0].querySelectorAllByClass('screen-detail')[0].textContent,
    'Release: Dec 11, 2026'
  );
  assert.doesNotMatch(soonCards[0].querySelectorAllByClass('screen-detail')[0].textContent, /Horror|Comedy|UA/);
  assert.equal(soonCards[0].querySelectorAllByClass('detected-time').length, 1);
  assert.match(soonCards[0].querySelectorAllByClass('detected-time')[0].textContent, /^Detected:/);
});

test('Notification clicks (Service Worker & local) open our website on the matching tab and never open karurcinemas.com directly', async () => {
  const publicDir = path.join(__dirname, '..', 'public');
  const swCode = fs.readFileSync(path.join(publicDir, 'sw.js'), 'utf8');
  const appCode = fs.readFileSync(path.join(publicDir, 'app.js'), 'utf8');

  // 1. Test Service Worker push + notificationclick behavior
  const swListeners = {};
  const shownSwNotifs = [];
  const openedSwUrls = [];
  let clientList = [];

  const swSandbox = {
    URL,
    Date,
    Promise,
    self: {
      location: { origin: 'http://localhost:3000' },
      addEventListener(type, fn) {
        swListeners[type] = fn;
      },
      skipWaiting() {},
      clients: {
        claim: async () => {},
        matchAll: async () => clientList,
        openWindow: async (url) => {
          openedSwUrls.push(url);
          return null;
        },
      },
      registration: {
        showNotification: async (title, opts) => {
          shownSwNotifs.push({ title, opts });
        },
      },
    },
    caches: { open: async () => ({ addAll: async () => {}, put: async () => {} }), keys: async () => [], delete: async () => {}, match: async () => null },
  };

  vm.runInNewContext(swCode, swSandbox);
  assert.equal(typeof swListeners.push, 'function');
  assert.equal(typeof swListeners.notificationclick, 'function');

  // Push payload pointing to /?tab=new stores safe origin URL & tab
  let pushWait = null;
  swListeners.push({
    data: {
      json: () => ({
        title: 'New Tickets Open: Arivu',
        body: 'Now booking at Ajantha',
        tab: 'new',
        url: '/?tab=new',
        movieId: 'arivu',
      }),
    },
    waitUntil(p) {
      pushWait = p;
    },
  });
  await pushWait;
  assert.equal(shownSwNotifs.length, 1);
  assert.equal(shownSwNotifs[0].opts.data.url, 'http://localhost:3000/?tab=new');
  assert.equal(shownSwNotifs[0].opts.data.tab, 'new');

  // Even if a notification carried an external karurcinemas.com URL, sw.js sanitizes it to our website origin
  let pushWaitLegacy = null;
  swListeners.push({
    data: {
      json: () => ({
        title: 'Legacy Alert',
        body: 'Test',
        url: 'https://karurcinemas.com/movies/arivu',
      }),
    },
    waitUntil(p) {
      pushWaitLegacy = p;
    },
  });
  await pushWaitLegacy;
  assert.equal(shownSwNotifs[1].opts.data.url, 'http://localhost:3000/?tab=new');

  // When NO website window is open, tapping notification calls openWindow on our website's /?tab=new
  clientList = [];
  let clickWait1 = null;
  let closedNotif1 = false;
  swListeners.notificationclick({
    notification: {
      data: shownSwNotifs[0].opts.data,
      close() {
        closedNotif1 = true;
      },
    },
    waitUntil(p) {
      clickWait1 = p;
    },
  });
  await clickWait1;
  assert.equal(closedNotif1, true);
  assert.deepEqual(openedSwUrls, ['http://localhost:3000/?tab=new']);

  // When our website IS open, tapping notification focuses it and posts OPEN_NOTIFICATION_TAB instead of opening external site
  const postedMsgs = [];
  let focused = false;
  clientList = [
    {
      url: 'http://localhost:3000/',
      focused: false,
      visibilityState: 'hidden',
      postMessage: (m) => postedMsgs.push(m),
      focus: async () => {
        focused = true;
      },
    },
  ];
  let clickWait2 = null;
  swListeners.notificationclick({
    notification: {
      data: { url: 'http://localhost:3000/?tab=soon', tab: 'soon', movieId: 'nova' },
      close() {},
    },
    waitUntil(p) {
      clickWait2 = p;
    },
  });
  await clickWait2;
  assert.equal(focused, true);
  assert.equal(openedSwUrls.length, 1); // Did NOT open a second window or external URL
  assert.deepEqual(JSON.parse(JSON.stringify(postedMsgs)), [
    { type: 'OPEN_NOTIFICATION_TAB', tab: 'soon', movieId: 'nova' },
  ]);

  // 2. Test Frontend ?tab=new startup routing, SW message switching, and local Notification.onclick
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
        if (name === 'class') this.className = String(val);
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
    'live-stream-pill',
    'live-stream-label',
    'cards-grid',
    'empty-state',
    'count-all',
    'count-new',
    'count-soon',
    'theater-filter-bar',
    'check-now-btn',
    'enable-notifications-btn',
    'toast-bar',
  ]) {
    ids.set(id, createElement('div'));
  }

  const tabButtons = ['all', 'new', 'soon'].map((tab) => {
    const btn = createElement('button');
    btn.dataset.tab = tab;
    if (tab === 'all') btn.classList.add('active');
    return btn;
  });

  const swMsgListeners = [];
  const shownLocalNotifs = [];
  const externalWindowsOpened = [];
  let appFocused = false;
  function FakeNotification(title, options) {
    const instance = { title, options, closed: false, close() { this.closed = true; }, onclick: null };
    shownLocalNotifs.push(instance);
    return instance;
  }
  FakeNotification.permission = 'granted';

  const storage = new Map();
  const sandbox = {
    window: {
      location: { search: '?tab=new', origin: 'http://localhost:3000' },
      open: (u) => externalWindowsOpened.push(u),
      focus: () => { appFocused = true; },
      atob: () => '',
      Notification: FakeNotification,
    },
    Notification: FakeNotification,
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
    navigator: {
      serviceWorker: {
        register: async () => ({}),
        addEventListener: (type, fn) => {
          if (type === 'message') swMsgListeners.push(fn);
        },
      },
    },
    fetch: async (url) => {
      if (String(url).includes('/api/check-now')) {
        return {
          ok: true,
          json: async () => ({
            ok: true,
            lastChecked: new Date().toISOString(),
            newAdded: 1,
            subscribedCount: 0,
            newReleases: [
              {
                id: 'arivu',
                title: 'Arivu',
                addedTheaters: ['Ajantha'],
                isComingSoon: false,
                eventType: 'tickets-open',
                bookingUrl: 'https://karurcinemas.com/movies/arivu',
                detectedAt: new Date().toISOString(),
              },
            ],
            openings: [
              {
                id: 'makkal-kavalan',
                title: 'Makkal Kavalan',
                theaters: ['Thinnappa'],
                screens: ['Thinnappa Screen-1'],
                bookingUrl: 'https://karurcinemas.com/movies/makkal-kavalan',
                isLive: true,
                isNew: false,
                isComingSoon: false,
              },
              {
                id: 'arivu',
                title: 'Arivu',
                theaters: ['Ajantha'],
                screens: ['Ajantha 4K'],
                bookingUrl: 'https://karurcinemas.com/movies/arivu',
                isLive: true,
                isNew: true,
                isComingSoon: false,
                newUntil: new Date(Date.now() + 3600000).toISOString(),
              },
              {
                id: 'nova',
                title: 'Nova',
                theaters: ['Amutha'],
                screens: ['Amutha 4K'],
                bookingUrl: 'https://karurcinemas.com/movies/nova',
                releaseDate: '2026-12-20',
                isLive: true,
                isNew: false,
                isComingSoon: true,
              },
            ],
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          ok: true,
          lastChecked: new Date().toISOString(),
          openings: [
            {
              id: 'makkal-kavalan',
              title: 'Makkal Kavalan',
              theaters: ['Thinnappa'],
              screens: ['Thinnappa Screen-1'],
              bookingUrl: 'https://karurcinemas.com/movies/makkal-kavalan',
              isLive: true,
              isNew: false,
              isComingSoon: false,
            },
            {
              id: 'arivu',
              title: 'Arivu',
              theaters: ['Ajantha'],
              screens: ['Ajantha 4K'],
              bookingUrl: 'https://karurcinemas.com/movies/arivu',
              isLive: true,
              isNew: true,
              isComingSoon: false,
              newUntil: new Date(Date.now() + 3600000).toISOString(),
            },
            {
              id: 'nova',
              title: 'Nova',
              theaters: ['Amutha'],
              screens: ['Amutha 4K'],
              bookingUrl: 'https://karurcinemas.com/movies/nova',
              releaseDate: '2026-12-20',
              isLive: true,
              isNew: false,
              isComingSoon: true,
            },
          ],
        }),
      };
    },
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval: () => {},
  };

  vm.runInNewContext(appCode, sandbox);
  await new Promise((resolve) => setTimeout(resolve, 25));

  // Opened with ?tab=new -> immediately selects New Updates tab and renders Arivu
  assert.equal(tabButtons[1].classList.contains('active'), true);
  assert.equal(ids.get('cards-grid').querySelectorAllByClass('movie-card').length, 1);
  assert.equal(ids.get('cards-grid').querySelectorAllByClass('movie-title')[0].textContent, 'Arivu');

  // Switch back to Movies tab, then simulate SW OPEN_NOTIFICATION_TAB message for 'soon' -> switches to Coming Soon tab
  tabButtons[0].click();
  assert.equal(tabButtons[0].classList.contains('active'), true);
  swMsgListeners[0]({ data: { type: 'OPEN_NOTIFICATION_TAB', tab: 'soon', movieId: 'nova' } });
  assert.equal(tabButtons[2].classList.contains('active'), true);
  assert.equal(ids.get('cards-grid').querySelectorAllByClass('movie-title')[0].textContent, 'Nova');

  // Trigger Check Now to fire local fallback notification -> clicking it switches to New Updates tab in-app & NEVER opens karurcinemas.com
  ids.get('check-now-btn').click();
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(shownLocalNotifs.length, 1);
  assert.equal(shownLocalNotifs[0].options.data.url, '/?tab=new');
  assert.equal(shownLocalNotifs[0].options.data.tab, 'new');

  tabButtons[0].click();
  shownLocalNotifs[0].onclick();
  assert.equal(appFocused, true);
  assert.equal(externalWindowsOpened.length, 0);
  assert.equal(tabButtons[1].classList.contains('active'), true);
  assert.equal(shownLocalNotifs[0].closed, true);
});

test('Thinnappa 1 and Thinnappa 2 migrate legacy state without false notifications and split across all UI theater rows', async () => {
  // 1. Legacy state.json with "Thinnappa" upgrades cleanly to "Thinnappa 1" & "Thinnappa 2" on status & rescan
  const legacyState = {
    lastChecked: '2026-12-09T12:00:00.000Z',
    openings: [
      {
        id: 'makkal-kavalan',
        title: 'Makkal Kavalan',
        theaters: ['Thinnappa'],
        screens: ['Thinnappa Screen-1 4K Dolby Atmos'],
        screenLinks: [
          {
            theater: 'Thinnappa',
            screen: 'Thinnappa Screen-1 4K Dolby Atmos',
            bookingUrl: 'https://karurcinemas.com/movies/makkal-kavalan',
          },
        ],
        bookingUrl: 'https://karurcinemas.com/movies/makkal-kavalan',
        detectedAt: '2026-12-07T07:49:57.051Z',
        lastSeenAt: '2026-12-09T12:00:00.000Z',
        isLive: true,
        isNew: false,
        newUntil: null,
        newTheaters: [],
        notifiedTheaters: ['Thinnappa'],
        theaterPrices: { Thinnappa: { min: 180, max: 180 } },
        upcomingShowtimes: [
          {
            id: 3004815,
            theater: 'Thinnappa',
            screen: 'Thinnappa Screen-1 4K Dolby Atmos',
            startTime: '2026-12-10T11:00:00+05:30',
          },
        ],
      },
      {
        id: 'train',
        title: 'Train',
        theaters: ['Kalaiarangam', 'Thinnappa'],
        screens: ['Kalaiarangam 4K Dolby Atmos', 'Thinnappa Screen-2 RGB Laser Atmos'],
        screenLinks: [
          {
            theater: 'Kalaiarangam',
            screen: 'Kalaiarangam 4K Dolby Atmos',
            bookingUrl: 'https://karurcinemas.com/movies/train',
          },
          {
            theater: 'Thinnappa',
            screen: 'Thinnappa Screen-2 RGB Laser Atmos',
            bookingUrl: 'https://karurcinemas.com/movies/train',
          },
        ],
        bookingUrl: 'https://karurcinemas.com/movies/train',
        detectedAt: '2026-12-07T07:49:57.051Z',
        lastSeenAt: '2026-12-09T12:00:00.000Z',
        isLive: true,
        isNew: false,
        newUntil: null,
        newTheaters: [],
        notifiedTheaters: ['Kalaiarangam', 'Thinnappa'],
        theaterPrices: {
          Kalaiarangam: { min: 180, max: 180 },
          Thinnappa: { min: 180, max: 180 },
        },
        upcomingShowtimes: [
          {
            id: 4737673,
            theater: 'Thinnappa',
            screen: 'Thinnappa Screen-2 RGB Laser Atmos',
            startTime: '2026-12-10T11:00:00+05:30',
          },
        ],
      },
    ],
    lastWebsiteMovies: [
      {
        id: 'makkal-kavalan',
        title: 'Makkal Kavalan',
        theaters: ['Thinnappa'],
        screens: ['Thinnappa Screen-1 4K Dolby Atmos'],
      },
      {
        id: 'train',
        title: 'Train',
        theaters: ['Kalaiarangam', 'Thinnappa'],
        screens: ['Kalaiarangam 4K Dolby Atmos', 'Thinnappa Screen-2 RGB Laser Atmos'],
      },
    ],
  };

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-thinnappa-split-'));
  const stateFile = path.join(tmpDir, 'state.json');
  fs.writeFileSync(stateFile, JSON.stringify(legacyState));

  const pushed = [];
  const appBundle = createApp({
    stateFile,
    scanWebsite: async () => ({
      ok: true,
      movies: [
        {
          id: 'makkal-kavalan',
          title: 'Makkal Kavalan',
          theaters: ['Thinnappa 1'],
          screens: ['Thinnappa Screen-1 4K Dolby Atmos'],
          screenLinks: [
            {
              theater: 'Thinnappa 1',
              screen: 'Thinnappa Screen-1 4K Dolby Atmos',
              bookingUrl: 'https://karurcinemas.com/movies/makkal-kavalan',
            },
          ],
          bookingUrl: 'https://karurcinemas.com/movies/makkal-kavalan',
          priceRange: { min: 180, max: 180 },
          theaterPrices: { 'Thinnappa 1': { min: 180, max: 180 } },
        },
        {
          id: 'train',
          title: 'Train',
          theaters: ['Kalaiarangam', 'Thinnappa 2'],
          screens: ['Kalaiarangam 4K Dolby Atmos', 'Thinnappa Screen-2 RGB Laser Atmos'],
          screenLinks: [
            {
              theater: 'Kalaiarangam',
              screen: 'Kalaiarangam 4K Dolby Atmos',
              bookingUrl: 'https://karurcinemas.com/movies/train',
            },
            {
              theater: 'Thinnappa 2',
              screen: 'Thinnappa Screen-2 RGB Laser Atmos',
              bookingUrl: 'https://karurcinemas.com/movies/train',
            },
          ],
          bookingUrl: 'https://karurcinemas.com/movies/train',
          priceRange: { min: 180, max: 180 },
          theaterPrices: {
            Kalaiarangam: { min: 180, max: 180 },
            'Thinnappa 2': { min: 180, max: 180 },
          },
        },
      ],
    }),
    notifyNewOpening: async (ev) => {
      pushed.push(ev);
      return { count: 1, results: [{ sent: 1 }] };
    },
  });

  const server = http.createServer(appBundle.app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // Even before scan, /api/status migrates legacy Thinnappa entries to Thinnappa 1 & Thinnappa 2
    const preStatus = await (await fetch(`${baseUrl}/api/status`)).json();
    const preMakkal = preStatus.openings.find((o) => o.id === 'makkal-kavalan');
    const preTrain = preStatus.openings.find((o) => o.id === 'train');
    assert.deepEqual(preMakkal.theaters, ['Thinnappa 1']);
    assert.deepEqual(preMakkal.screenLinks[0].theater, 'Thinnappa 1');
    assert.deepEqual(preMakkal.theaterPrices, { 'Thinnappa 1': { min: 180, max: 180 } });
    assert.deepEqual(preTrain.theaters, ['Kalaiarangam', 'Thinnappa 2']);
    assert.deepEqual(preTrain.screenLinks[1].theater, 'Thinnappa 2');
    assert.deepEqual(preTrain.theaterPrices['Thinnappa 2'], { min: 180, max: 180 });

    // Rescan with Thinnappa 1 & Thinnappa 2 does NOT trigger duplicate New Updates or push notifications
    const checkJson = await (await fetch(`${baseUrl}/api/check-now`, { method: 'POST' })).json();
    assert.equal(checkJson.newAdded, 0);
    assert.equal(pushed.length, 0);
  } finally {
    appBundle.clearTimers();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 2. Frontend theater filter row, card footer rows, and legacy pinned "Thinnappa" migration
  const publicDir = path.join(__dirname, '..', 'public');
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
        if (name === 'class') this.className = String(val);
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
    'live-stream-pill',
    'live-stream-label',
    'cards-grid',
    'empty-state',
    'count-all',
    'count-new',
    'count-soon',
    'theater-filter-bar',
    'check-now-btn',
    'enable-notifications-btn',
    'toast-bar',
  ]) {
    ids.set(id, createElement('div'));
  }

  const tabButtons = ['all', 'new', 'soon'].map((tab) => {
    const btn = createElement('button');
    btn.dataset.tab = tab;
    if (tab === 'all') btn.classList.add('active');
    return btn;
  });

  const storage = new Map([['kc_pinned_theaters_v1', JSON.stringify(['Thinnappa'])]]);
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
        lastChecked: new Date().toISOString(),
        openings: [
          {
            id: 'makkal-kavalan',
            title: 'Makkal Kavalan',
            theaters: ['Thinnappa 1'],
            screens: ['Thinnappa Screen-1 4K Dolby Atmos'],
            screenLinks: [
              {
                theater: 'Thinnappa 1',
                screen: 'Thinnappa Screen-1 4K Dolby Atmos',
                bookingUrl: 'https://karurcinemas.com/movies/makkal-kavalan',
              },
            ],
            bookingUrl: 'https://karurcinemas.com/movies/makkal-kavalan',
            detectedAt: '2026-12-07T07:49:57.051Z',
            isLive: true,
          },
          {
            id: 'train',
            title: 'Train',
            theaters: ['Kalaiarangam', 'Thinnappa 2'],
            screens: ['Kalaiarangam 4K Dolby Atmos', 'Thinnappa Screen-2 RGB Laser Atmos'],
            screenLinks: [
              {
                theater: 'Kalaiarangam',
                screen: 'Kalaiarangam 4K Dolby Atmos',
                bookingUrl: 'https://karurcinemas.com/movies/train',
              },
              {
                theater: 'Thinnappa 2',
                screen: 'Thinnappa Screen-2 RGB Laser Atmos',
                bookingUrl: 'https://karurcinemas.com/movies/train',
              },
            ],
            bookingUrl: 'https://karurcinemas.com/movies/train',
            detectedAt: '2026-12-07T07:49:57.051Z',
            isLive: true,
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

  const chips = ids.get('theater-filter-bar').querySelectorAllByClass('theater-filter-btn');
  const chipTheaters = chips.map((b) => b.dataset.theater);
  assert.equal(chipTheaters.includes('Thinnappa'), false);
  assert.deepEqual(chipTheaters, [
    'all',
    'Thinnappa 1',
    'Thinnappa 2',
    'Ajantha',
    'Amutha',
    'Ellora',
    'Kalaiarangam',
    'Kavithalaya',
    'PonAmutha',
  ]);

  const t1Chip = chips.find((b) => b.dataset.theater === 'Thinnappa 1');
  const t2Chip = chips.find((b) => b.dataset.theater === 'Thinnappa 2');
  assert.equal(t1Chip.querySelectorAllByClass('tf-count')[0].textContent, '1');
  assert.equal(t2Chip.querySelectorAllByClass('tf-count')[0].textContent, '1');

  const cards = ids.get('cards-grid').querySelectorAllByClass('movie-card');
  assert.equal(cards[0].querySelectorAllByClass('screen-btn-name')[0].textContent, 'Thinnappa 1');
  assert.equal(cards[0].querySelectorAllByClass('screen-btn-meta')[0].textContent, '4K Dolby Atmos');
  assert.deepEqual(
    cards[1].querySelectorAllByClass('screen-btn-name').map((el) => el.textContent),
    ['Kalaiarangam', 'Thinnappa 2']
  );
  assert.equal(cards[1].querySelectorAllByClass('screen-btn-meta')[1].textContent, 'RGB Laser Atmos');

  // Filtering by Thinnappa 1 shows Makkal Kavalan only; Thinnappa 2 shows Train only
  t1Chip.click();
  assert.deepEqual(
    ids
      .get('cards-grid')
      .querySelectorAllByClass('movie-title')
      .map((el) => el.textContent),
    ['Makkal Kavalan']
  );

  ids
    .get('theater-filter-bar')
    .querySelectorAllByClass('theater-filter-btn')
    .find((b) => b.dataset.theater === 'Thinnappa 2')
    .click();
  assert.deepEqual(
    ids
      .get('cards-grid')
      .querySelectorAllByClass('movie-title')
      .map((el) => el.textContent),
    ['Train']
  );
});

test('Avengers: Doomsday activates immediately on advance theater booking, matches title variants, and probes showtimes even when next_show_at is null', async () => {
  assert.equal(isAvengersDoomsday('Avengers: Doomsday'), true);
  assert.equal(isAvengersDoomsday('AvengersDoomsday'), true);
  assert.equal(isAvengersDoomsday('Avengers: Dooms Day (Tamil)'), true);
  assert.equal(isAvengersDoomsday('Doomsday 3D'), true);
  assert.equal(isAvengersDoomsday('Coolie'), false);
  assert.equal(isAvengersDoomsday('Day of Reckoning'), false);

  const t0 = Date.parse('2026-12-11T08:00:00.000Z');
  const baseline = applyScanResults(
    { lastChecked: null, openings: [], lastWebsiteMovies: [] },
    {
      ok: true,
      movies: [
        {
          id: 'nova',
          title: 'Nova',
          theaters: ['Amutha'],
          screens: ['Amutha 4K'],
          bookingUrl: 'https://karurcinemas.com/movies/nova',
          isComingSoon: false,
          hasOpenTickets: true,
        },
      ],
    },
    t0
  );

  // 1. Doomsday listed in Coming Soon WITHOUT open tickets/theaters -> stays in Coming Soon, zero alerts, no Doom UI
  const doomTeaser = {
    id: 'avengers-doomsday',
    title: 'Avengers: Doomsday',
    theaters: [],
    screens: [],
    bookingUrl: 'https://karurcinemas.com/movies/avengers-doomsday',
    isComingSoon: true,
    hasOpenTickets: false,
    releaseDate: '2026-12-18',
  };
  const stepTeaser = applyScanResults(
    baseline.state,
    { ok: true, movies: [baseline.state.lastWebsiteMovies[0], doomTeaser] },
    t0 + 60000
  );
  assert.equal(stepTeaser.newNotifications.length, 0);
  const doomSoon = stepTeaser.state.openings.find((o) => o.id === 'avengers-doomsday');
  assert.equal(doomSoon.isComingSoon, true);
  assert.equal(doomSoon.isDoomsdayThemeActive, false);

  // 2. Doomsday opens advance tickets at Thinnappa 1 on Dec 11 for Dec 18 release -> immediately goes LIVE, 150h Doom theme, 5x trigger!
  const doomAdvanceOpen = {
    ...doomTeaser,
    theaters: ['Thinnappa 1'],
    screens: ['Thinnappa Screen-1 4K Dolby Atmos'],
    nextShowAt: '2026-12-18T10:00:00+05:30',
    upcomingShowtimes: [
      {
        id: 5001,
        theater: 'Thinnappa 1',
        screen: 'Thinnappa Screen-1 4K Dolby Atmos',
        startTime: '2026-12-18T10:00:00+05:30',
        isPast: false,
        onlineClosed: false,
      },
    ],
    isComingSoon: true,
    hasOpenTickets: true,
  };
  const tOpen = t0 + 120000;
  const stepAdvanceLive = applyScanResults(
    stepTeaser.state,
    { ok: true, movies: [baseline.state.lastWebsiteMovies[0], doomAdvanceOpen] },
    tOpen
  );
  assert.equal(stepAdvanceLive.newNotifications.length, 1);
  assert.equal(stepAdvanceLive.newNotifications[0].isDoomsday, true);
  assert.deepEqual(stepAdvanceLive.newNotifications[0].addedTheaters, ['Thinnappa 1']);
  const doomLive = stepAdvanceLive.state.openings.find((o) => o.id === 'avengers-doomsday');
  assert.equal(doomLive.isComingSoon, false);
  assert.equal(doomLive.isNew, true);
  assert.equal(doomLive.isDoomsdayThemeActive, true);
  assert.equal(Date.parse(doomLive.themeUntil) - tOpen, DOOMSDAY_THEME_DURATION_MS);

  // 3. Another Karur theater (Kalaiarangam) opens later -> fires another Doomsday notification batch for Kalaiarangam
  const doomSecondTheater = {
    ...doomAdvanceOpen,
    theaters: ['Thinnappa 1', 'Kalaiarangam'],
    screens: ['Thinnappa Screen-1 4K Dolby Atmos', 'Kalaiarangam 4K Dolby Atmos'],
  };
  const stepSecondTheater = applyScanResults(
    stepAdvanceLive.state,
    { ok: true, movies: [baseline.state.lastWebsiteMovies[0], doomSecondTheater] },
    tOpen + 300000
  );
  assert.equal(stepSecondTheater.newNotifications.length, 1);
  assert.equal(stepSecondTheater.newNotifications[0].isDoomsday, true);
  assert.deepEqual(stepSecondTheater.newNotifications[0].addedTheaters, ['Kalaiarangam']);

  // 4. Scanner checks /movies/avengers-doomsday/showtimes even if next_show_at is null in upcoming summary
  const NUXT_HTML = `<!DOCTYPE html><html><head><script>window.__NUXT__={config:{public:{apiBase:"https://api.karur.test/api/v1",imageBase:"https://img.karur.test"}}}</script></head><body><div id="__nuxt"></div></body></html>`;
  const requestedUrls = [];
  const scanRes = await scanWebsite({
    fetchImpl: async (url) => {
      requestedUrls.push(url);
      if (url === WEBSITE_URL) return { ok: true, status: 200, text: async () => NUXT_HTML };
      if (url === 'https://api.karur.test/api/v1/movies') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            now_showing: [],
            upcoming: [
              {
                id: 999,
                title: 'Avengers: Doomsday',
                slug: 'avengers-doomsday',
                is_active: true,
                online_enabled: true,
                show_on_website: true,
                next_show_at: null,
              },
            ],
          }),
        };
      }
      if (url === 'https://api.karur.test/api/v1/movies/avengers-doomsday/showtimes') {
        return {
          ok: true,
          status: 200,
          json: async () => [
            {
              id: 777,
              start_time: '2026-12-18T10:00:00+05:30',
              screen_name: 'Kalaiarangam 4K',
              cinema: { name: 'Kalaiarangam' },
              pricing: { Box: 250 },
              online_status: 'open',
              is_active: true,
              is_past: false,
              online_closed: false,
            },
          ],
        };
      }
      return { ok: false, status: 404 };
    },
  });
  assert.equal(scanRes.ok, true);
  assert.ok(requestedUrls.includes('https://api.karur.test/api/v1/movies/avengers-doomsday/showtimes'));
  assert.deepEqual(scanRes.movies[0].theaters, ['Kalaiarangam']);
  assert.equal(scanRes.movies[0].hasOpenTickets, true);
});

test('Push notifications use high urgency, retry transient network failures, send 5 Doomsday alerts at once, and scanner/server recover from transient errors', async () => {
  // 1. Default Doomsday push sends all 5 concurrently (at once) with urgency: 'high' and retries transient ECONNRESET
  const calls = [];
  const flakedOnceForTag = new Set();
  const mockSender = async (sub, bodyStr, pushOpts) => {
    const payload = JSON.parse(bodyStr);
    if (!flakedOnceForTag.has(payload.tag)) {
      flakedOnceForTag.add(payload.tag);
      const err = new Error('ECONNRESET');
      err.code = 'ECONNRESET';
      throw err;
    }
    calls.push({ sub: sub.endpoint, payload, pushOpts });
  };

  const tStart = Date.now();
  const doomPush = await notifyNewOpening(
    {
      movie: { id: 'avengers-doomsday', title: 'Avengers: Doomsday', theaters: ['Thinnappa 1'] },
      addedTheaters: ['Thinnappa 1'],
      isDoomsday: true,
    },
    {
      subscriptions: [{ endpoint: 'https://push.example/u1', keys: { p256dh: 'a', auth: 'b' } }],
      sendNotification: mockSender,
      retryDelayMs: 5,
    }
  );
  const elapsedMs = Date.now() - tStart;
  assert.equal(doomPush.count, 5);
  assert.equal(calls.length, 5);
  assert.ok(elapsedMs < 1000, `Expected concurrent 5x burst, took ${elapsedMs}ms`);
  for (const c of calls) {
    assert.equal(c.pushOpts.urgency, 'high');
    assert.equal(c.pushOpts.TTL, 86400);
    assert.equal(c.pushOpts.timeout, 10000);
  }

  // 2. Scanner retries outer page ECONNRESET / 503 and recovers immediately
  let outerAttempts = 0;
  const recoveredScan = await scanWebsite({
    retryDelayMs: 5,
    fetchImpl: async () => {
      outerAttempts += 1;
      if (outerAttempts === 1) {
        throw new Error('socket hang up');
      }
      if (outerAttempts === 2) {
        return { ok: false, status: 503 };
      }
      return { ok: true, status: 200, text: async () => SAMPLE_KARUR_HTML };
    },
  });
  assert.equal(outerAttempts, 3);
  assert.equal(recoveredScan.ok, true);
  assert.equal(recoveredScan.movies.length, 4);

  // 3. Server failed-push retry queue & SSE Last-Event-ID replay
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-retry-queue-'));
  const stateFile = path.join(tmpDir, 'state.json');
  const subsFile = path.join(tmpDir, 'subs.json');
  const { sendNotificationToAll } = require('../src/pushService');
  const { saveSubscriptions } = require('../src/stateStore');
  await saveSubscriptions(
    [{ endpoint: 'https://push.example/retry-sub', keys: { p256dh: 'a', auth: 'b' } }],
    subsFile
  );

  let scanMovies = mergeMovieEntries(parseOuterMoviesHtml(SAMPLE_KARUR_HTML));
  let pushShouldFail = true;
  const deliveredPayloads = [];
  const retryPushOpts = {
    subscriptions: [{ endpoint: 'https://push.example/retry-sub', keys: { p256dh: 'a', auth: 'b' } }],
    maxRetries: 0,
    sendNotification: async (_, bodyStr) => {
      if (pushShouldFail) {
        const err = new Error('network down');
        err.code = 'ETIMEDOUT';
        throw err;
      }
      deliveredPayloads.push(JSON.parse(bodyStr));
    },
  };

  const appBundle = createApp({
    stateFile,
    scanWebsite: async () => ({ ok: true, movies: scanMovies }),
    pushOptions: retryPushOpts,
    notifyNewOpening: (ev, opts) => notifyNewOpening(ev, { ...retryPushOpts, ...(opts || {}) }),
  });

  const server = http.createServer(appBundle.app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // Baseline
    await fetch(`${baseUrl}/api/check-now`, { method: 'POST' });

    // Connect SSE initially and capture first frame
    let firstEventId = null;
    await new Promise((resolve, reject) => {
      const req = http.get(`${baseUrl}/api/events`, (res) => {
        res.setEncoding('utf8');
        res.once('data', () => {
          firstEventId = '0';
          req.destroy();
          resolve();
        });
      });
      req.on('error', reject);
    });
    assert.equal(firstEventId, '0');

    // Add new movie while push network is failing -> enqueues failed delivery
    scanMovies = [
      ...scanMovies,
      {
        id: 'retry-movie',
        title: 'Retry Movie',
        theaters: ['Ajantha'],
        screens: ['Ajantha 4K'],
        bookingUrl: 'https://karurcinemas.com/movies/retry-movie',
      },
    ];
    await fetch(`${baseUrl}/api/check-now`, { method: 'POST' });
    await appBundle.awaitPush();
    assert.equal(deliveredPayloads.length, 0);

    // Network recovers -> flushPendingPushes delivers the missed push!
    pushShouldFail = false;
    await appBundle.flushPendingPushes();
    assert.equal(deliveredPayloads.length, 1);
    assert.match(deliveredPayloads[0].title, /Retry Movie/);

    // Reconnect SSE with Last-Event-ID: 0 -> replays missed scan-update with Retry Movie
    const replayed = await new Promise((resolve, reject) => {
      const chunks = [];
      const req = http.get(
        `${baseUrl}/api/events`,
        { headers: { 'Last-Event-ID': '0' } },
        (res) => {
          res.setEncoding('utf8');
          res.on('data', (chunk) => {
            chunks.push(chunk);
            const joined = chunks.join('');
            if (joined.includes('Retry Movie')) {
              req.destroy();
              resolve(joined);
            }
          });
        }
      );
      req.on('error', reject);
    });
    assert.match(replayed, /Retry Movie/);
    assert.ok(typeof sendNotificationToAll === 'function');
  } finally {
    appBundle.clearTimers();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Frontend turns entire UI to Doctor Doom (including body & title), fires 5 Doomsday alerts at once, and catches up on online recovery', async () => {
  const publicDir = path.join(__dirname, '..', 'public');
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
      closest() {
        return null;
      },
    };
  }

  const ids = new Map();
  for (const id of [
    'doomsday-banner',
    'meta-theme-color',
    'last-checked-text',
    'live-stream-pill',
    'live-stream-label',
    'cards-grid',
    'empty-state',
    'count-all',
    'count-new',
    'count-soon',
    'theater-filter-bar',
    'check-now-btn',
    'enable-notifications-btn',
    'toast-bar',
  ]) {
    ids.set(id, createElement('div'));
  }

  const windowListeners = {};
  const shownNotifications = [];
  function FakeNotification(title, options) {
    shownNotifications.push({ title, options });
  }
  FakeNotification.permission = 'granted';

  let currentOpenings = [
    {
      id: 'nova',
      title: 'Nova',
      theaters: ['Amutha'],
      screens: ['Amutha 4K'],
      bookingUrl: 'https://karurcinemas.com/movies/nova',
      isLive: true,
      isNew: false,
      isComingSoon: false,
    },
  ];

  const docEl = createElement('html');
  const bodyEl = createElement('body');
  const storage = new Map();
  const docObj = {
    title: 'Karur Cinemas Ticket Tracker',
    documentElement: docEl,
    body: bodyEl,
    getElementById: (id) => ids.get(id) || null,
    querySelectorAll: () => [],
    createElement,
    createDocumentFragment: () => ({
      isFragment: true,
      children: [],
      appendChild(c) {
        this.children.push(c);
        return c;
      },
    }),
  };

  const sandbox = {
    window: {
      location: { search: '', origin: 'http://localhost:3000' },
      open: () => {},
      atob: () => '',
      Notification: FakeNotification,
      addEventListener: (type, fn) => {
        if (!windowListeners[type]) windowListeners[type] = [];
        windowListeners[type].push(fn);
      },
    },
    Notification: FakeNotification,
    document: docObj,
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
        lastChecked: new Date().toISOString(),
        doomsdayThemeUntil:
          currentOpenings.some((o) => o.isDoomsday)
            ? new Date(Date.now() + 100 * 60 * 60 * 1000).toISOString()
            : null,
        openings: currentOpenings,
      }),
    }),
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval: () => {},
  };

  vm.runInNewContext(appCode, sandbox);
  await new Promise((resolve) => setTimeout(resolve, 25));

  assert.equal(shownNotifications.length, 0);
  assert.equal(docEl.classList.contains('theme-doomsday'), false);
  assert.equal(docObj.title, 'Karur Cinemas Ticket Tracker');

  // Simulate Doomsday opening while user was temporarily offline -> online recovery fires 5 alerts AT ONCE and switches entire UI to Doom!
  currentOpenings = [
    ...currentOpenings,
    {
      id: 'avengers-doomsday',
      title: 'Avengers: Doomsday',
      theaters: ['Thinnappa 1'],
      screens: ['Thinnappa Screen-1 4K'],
      bookingUrl: 'https://karurcinemas.com/movies/avengers-doomsday',
      detectedAt: new Date().toISOString(),
      isLive: true,
      isNew: true,
      isDoomsday: true,
      newUntil: new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString(),
      themeUntil: new Date(Date.now() + 150 * 60 * 60 * 1000).toISOString(),
      newTheaters: ['Thinnappa 1'],
    },
  ];

  for (const fn of windowListeners.online || []) fn();
  await new Promise((resolve) => setTimeout(resolve, 25));

  assert.equal(docEl.classList.contains('theme-doomsday'), true);
  assert.equal(bodyEl.classList.contains('theme-doomsday'), true);
  assert.equal(docObj.title, '🚨 DOOMSDAY LIVE — Karur Cinemas Ticket Tracker');
  assert.equal(ids.get('doomsday-banner').classList.contains('hidden'), false);
  assert.equal(shownNotifications.length, 5);
  assert.match(shownNotifications[0].title, /URGENT \(1\/5\): Avengers: Doomsday/);
  assert.match(shownNotifications[4].title, /URGENT \(5\/5\): Avengers: Doomsday/);
});
