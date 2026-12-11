const cheerio = require('cheerio');
const {
  WEBSITE_URL,
  BROWSER_HEADERS,
  isAvengersDoomsday,
  extractTheaterNames,
  inferTheaterFromPosterUrl,
  normalizeMovieKey,
  normalizeBookingUrl,
  resolvePreferredBookingUrl,
  splitScreenSegments,
  normalizeScreenLinks,
} = require('./config');
const { readPosterWithAI } = require('./posterOcr');

const DEFAULT_NUXT_API_BASE = 'https://ap-jaqp.karurcinemas.com/api/v1';
const DEFAULT_NUXT_IMAGE_BASE = 'https://im-gc2h.karurcinemas.com';

const PLACEHOLDER_TITLES = new Set([
  'movie',
  'movies',
  'poster',
  'image',
  'untitled',
  'coming soon',
  'new release',
  'book a ticket',
  'now showing',
]);

function isPlaceholderTitle(title) {
  const clean = String(title || '').trim().toLowerCase();
  return !clean || PLACEHOLDER_TITLES.has(clean);
}

function resolveUrl(rawUrl, baseUrl = WEBSITE_URL) {
  if (!rawUrl) return '';
  try {
    return new URL(String(rawUrl).trim(), baseUrl).href;
  } catch {
    return String(rawUrl).trim();
  }
}

function parseNuxtRuntimeConfig(html) {
  const source = String(html || '');
  const apiMatch = source.match(/apiBase["']?\s*:\s*["']([^"']+)["']/);
  const imgMatch = source.match(/imageBase["']?\s*:\s*["']([^"']+)["']/);
  const rawApiBase = apiMatch ? apiMatch[1].trim() : '';
  const rawImageBase = imgMatch ? imgMatch[1].trim() : '';

  const apiBase = rawApiBase
    ? resolveUrl(rawApiBase, WEBSITE_URL).replace(/\/+$/, '')
    : '';
  const imageBase = rawImageBase
    ? resolveUrl(rawImageBase, WEBSITE_URL).replace(/\/+$/, '')
    : apiBase
      ? apiBase.replace(/\/api\/v1\/?$/i, '').replace(/\/+$/, '')
      : '';

  return { apiBase, imageBase };
}

function decodeNuxtData(rawJson) {
  if (!rawJson) return null;
  let arr;
  try {
    arr = typeof rawJson === 'string' ? JSON.parse(rawJson) : rawJson;
  } catch {
    return null;
  }
  if (!Array.isArray(arr) || arr.length === 0) return null;

  function resolveValue(val, seen = new Set()) {
    if (Array.isArray(val)) {
      if (typeof val[0] === 'string') {
        const tag = val[0];
        if (tag === 'EmptyRef') return null;
        if (tag === 'ShallowReactive' || tag === 'Reactive' || tag === 'Ref') {
          return resolveIndex(val[1], seen);
        }
        if (tag === 'Set') {
          return val.slice(1).map((idx) => (typeof idx === 'number' ? resolveIndex(idx, seen) : idx));
        }
        if (tag === 'Date') {
          return val[1] ?? null;
        }
      }
      return val.map((item) => (typeof item === 'number' ? resolveIndex(item, seen) : item));
    }

    if (val && typeof val === 'object') {
      const out = {};
      for (const [k, v] of Object.entries(val)) {
        out[k] = typeof v === 'number' ? resolveIndex(v, seen) : v;
      }
      return out;
    }

    return val;
  }

  function resolveIndex(idx, seen = new Set()) {
    if (!Number.isInteger(idx) || idx < 0 || idx >= arr.length) return undefined;
    if (seen.has(idx)) return undefined;
    const raw = arr[idx];
    if (raw === null || typeof raw !== 'object') return raw;
    const nextSeen = new Set(seen);
    nextSeen.add(idx);
    return resolveValue(raw, nextSeen);
  }

  return resolveIndex(0);
}

function isNewNuxtSiteHtml(html, $) {
  const hasLegacy = $('.movie-container, .movie-preview, .film-card').length > 0;
  if (hasLegacy) return false;
  return (
    $('#__NUXT_DATA__').length > 0 ||
    $('#__nuxt').length > 0 ||
    /window\.__NUXT__/i.test(String(html || '')) ||
    $('section.booking article.movie, .grid article.movie').length > 0
  );
}

function isMaintenanceMode($, nuxtPayload) {
  if (nuxtPayload?.state?.['$smaintenanceMode'] === true) return true;
  if ($('.maintenance-page').length > 0) return true;
  return false;
}

function resolvePosterUrl(rawPoster, imageBase = DEFAULT_NUXT_IMAGE_BASE) {
  const trimmed = String(rawPoster || '').trim();
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  const base = (imageBase || DEFAULT_NUXT_IMAGE_BASE).replace(/\/+$/, '') + '/';
  return resolveUrl(trimmed, base);
}

function hasAvailableTicketClass(showtime) {
  const pricing = showtime?.pricing;
  if (!pricing || typeof pricing !== 'object') return true;
  const keys = Object.keys(pricing);
  if (keys.length === 0) return true;
  const classStatus = showtime?.class_online_status || {};
  return keys.some((cls) => classStatus[cls] !== false);
}

function roundPriceValue(raw) {
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return null;
  return Math.round(num * 100) / 100;
}

function mergePriceRange(current, minVal, maxVal) {
  const low = roundPriceValue(minVal);
  const high = roundPriceValue(maxVal ?? minVal);
  if (low === null) return current || null;
  const effectiveHigh = high === null ? low : Math.max(low, high);
  const effectiveLow = high === null ? low : Math.min(low, high);
  if (!current) return { min: effectiveLow, max: effectiveHigh };
  return {
    min: Math.min(current.min, effectiveLow),
    max: Math.max(current.max, effectiveHigh),
  };
}

function buildShowPricingSignature(show) {
  const entries = Object.entries(show?.pricing || {}).sort(([a], [b]) => a.localeCompare(b));
  const statusEntries = Object.entries(show?.class_online_status || {}).sort(([a], [b]) =>
    a.localeCompare(b)
  );
  return JSON.stringify([entries, statusEntries]);
}

async function fetchShowtimeSeatPricing(show, effectiveApiBase, fetchImpl, signal, seatTimeoutMs = 5000) {
  if (!show || !show.id || show.is_active === false) return null;
  const seatsUrl = `${effectiveApiBase}/showtimes/${encodeURIComponent(show.id)}/seats`;
  const res = await fetchJsonWithRetry(seatsUrl, fetchImpl, signal, 0, seatTimeoutMs, 150);
  if (!res.ok || !res.data || typeof res.data !== 'object') return null;

  const data = res.data;
  const layoutClasses = new Set();
  for (const cls of data.seat_layout?.classes || []) {
    const name = String(cls?.name || '').trim();
    if (name) layoutClasses.add(name);
  }

  const availableByClass = new Map();
  const allByClass = new Map();
  for (const seat of data.seats || []) {
    if (!seat) continue;
    const cat = String(seat.category || '').trim();
    if (!cat) continue;
    layoutClasses.add(cat);
    const price = roundPriceValue(seat.price);
    if (price === null) continue;
    allByClass.set(cat, mergePriceRange(allByClass.get(cat), price, price));
    if (String(seat.status || '').toLowerCase() === 'available') {
      availableByClass.set(cat, mergePriceRange(availableByClass.get(cat), price, price));
    }
  }

  if (layoutClasses.size === 0 && allByClass.size === 0) return null;
  return {
    showId: show.id,
    layoutClasses,
    availableByClass,
    allByClass,
    seatClassStatus: data.class_online_status || {},
  };
}

function computeShowPriceRange(show, seatInfo) {
  if (!show) return null;
  const classStatus = {
    ...(show.class_online_status || {}),
    ...(seatInfo?.seatClassStatus || {}),
  };
  let range = null;

  if (seatInfo && seatInfo.layoutClasses && seatInfo.layoutClasses.size > 0) {
    for (const cls of seatInfo.layoutClasses) {
      if (classStatus[cls] === false) continue;
      const seatClassRange =
        seatInfo.availableByClass.get(cls) || seatInfo.allByClass.get(cls) || null;
      if (seatClassRange && seatInfo.showId === show.id) {
        range = mergePriceRange(range, seatClassRange.min, seatClassRange.max);
        continue;
      }
      const pricingMatch = roundPriceValue(show.pricing?.[cls]);
      if (pricingMatch !== null) {
        range = mergePriceRange(range, pricingMatch, pricingMatch);
      } else if (seatClassRange) {
        range = mergePriceRange(range, seatClassRange.min, seatClassRange.max);
      }
    }
    if (range) return range;
  }

  if (show.pricing && typeof show.pricing === 'object') {
    for (const [cls, rawPrice] of Object.entries(show.pricing)) {
      if (classStatus[cls] === false) continue;
      const price = roundPriceValue(rawPrice);
      if (price !== null) {
        range = mergePriceRange(range, price, price);
      }
    }
  }

  return range;
}

function selectActiveShowtimesForMovie(showtimes, allowPastFallback = false) {
  const list = Array.isArray(showtimes) ? showtimes : [];
  const valid = list.filter(
    (s) => s && s.is_active !== false && String(s.online_status || '').toLowerCase() !== 'closed'
  );
  if (valid.length === 0) return [];

  const bookable = valid.filter(
    (s) => !s.is_past && !s.online_closed && hasAvailableTicketClass(s)
  );
  const futureActive = valid.filter((s) => !s.is_past);

  if (!allowPastFallback) {
    // Upcoming movies only become live once at least one online-bookable showtime exists.
    return bookable.length > 0 ? futureActive : [];
  }

  if (futureActive.length > 0) return futureActive;

  // Late-night fallback: keep only the latest scheduled date so old screens never reappear.
  let latestDate = '';
  for (const s of valid) {
    const d = typeof s.start_time === 'string' ? s.start_time.slice(0, 10) : '';
    if (d && d > latestDate) latestDate = d;
  }
  return latestDate ? valid.filter((s) => String(s.start_time || '').startsWith(latestDate)) : valid;
}

function extractShowtimeScreenInfo(showtime) {
  const rawScreen = String(showtime?.screen_name || showtime?.screen?.name || '')
    .replace(/\s+/g, ' ')
    .trim();
  const cinemaName = String(showtime?.cinema?.name || showtime?.cinema_name || '')
    .replace(/\s+/g, ' ')
    .trim();

  const fromScreen = extractTheaterNames(rawScreen);
  let theaters = fromScreen;
  if (theaters.length === 0 && cinemaName) {
    const fromCinema = extractTheaterNames(cinemaName);
    if (fromCinema.length === 1) {
      const combined = extractTheaterNames(`${cinemaName} ${rawScreen}`);
      theaters = combined.length > 0 ? combined : fromCinema;
    }
  }

  const screen = rawScreen || cinemaName;
  const canonicalTheater = theaters[0] || '';
  return {
    screen,
    theaters: canonicalTheater ? [canonicalTheater] : screen ? [screen] : [],
    canonicalTheater: canonicalTheater || screen,
  };
}

function extractCardBookingUrl($, node) {
  const anchors = node.find('a[href]').toArray();
  const scored = [];

  for (const anchor of anchors) {
    const $a = $(anchor);
    const resolved = normalizeBookingUrl($a.attr('href'), WEBSITE_URL);
    if (!resolved) continue;

    const text = $a.text().replace(/\s+/g, ' ').trim();
    const isBookText = /\bbook(\s+a)?\s+ticket\b|\bbook\s+now\b|\bbook\b/i.test(text);
    const isBookClassOrWrap =
      $a.is('.common-button, .pk-common-button, .book-link, .book-btn') ||
      $a.closest('.movie-footer, .film-button').length > 0;
    const specificBoost = resolved === WEBSITE_URL ? 0 : 10;

    let priority = 1;
    if (isBookText) priority = 3;
    else if (isBookClassOrWrap) priority = 2;

    scored.push({ url: resolved, score: specificBoost + priority });
  }

  if (scored.length > 0) {
    scored.sort((a, b) => b.score - a.score);
    return scored[0].url;
  }

  const wrapperHref =
    (node.is('a[href]') && node.attr('href')) ||
    node.closest('a[href]').attr('href') ||
    node.attr('data-booking-url') ||
    node.attr('data-href') ||
    node.attr('data-url') ||
    node.find('[data-booking-url]').first().attr('data-booking-url') ||
    node.find('[data-href]').first().attr('data-href') ||
    node.find('[data-url]').first().attr('data-url');

  return normalizeBookingUrl(wrapperHref, WEBSITE_URL) || WEBSITE_URL;
}

function parseNewNuxtOuterHtml($, html) {
  const { imageBase } = parseNuxtRuntimeConfig(html);
  const effectiveImageBase = imageBase || DEFAULT_NUXT_IMAGE_BASE;
  const rawItems = [];

  const cards = $('section.booking article.movie, .grid article.movie, article.movie');
  cards.each((_, el) => {
    const node = $(el);
    const bookAnchor = node.find('a.book-btn[href]').first();
    const hasSoonMarker =
      node.find('.soon-tag, .soon-badge').length > 0 ||
      /\bcoming\s+soon\b|\bin\s+cinemas\b/i.test(node.text());
    const isSoonOnly = bookAnchor.length === 0 && hasSoonMarker;

    const img = node.find('.poster img, img').first();
    const rawPoster = img.attr('src') || img.attr('data-src') || '';
    const poster = resolvePosterUrl(rawPoster, effectiveImageBase);

    const h3Text = node.find('h3, h2').first().text().trim();
    const imgAlt = (img.attr('alt') || '').trim();
    const title = !isPlaceholderTitle(h3Text) ? h3Text : imgAlt;
    const bookingUrl = extractCardBookingUrl($, node);
    const slugMatch = bookingUrl.match(/\/movies\/([^/?#]+)/i);
    const slug = slugMatch ? decodeURIComponent(slugMatch[1]) : '';

    if (title || poster) {
      rawItems.push({
        title: title.trim(),
        slug,
        screenText: '',
        screens: [],
        theaters: [],
        poster,
        bookingUrl,
        screenLinks: [],
        isComingSoon: hasSoonMarker,
        hasOpenTickets: !isSoonOnly,
      });
    }
  });

  if (rawItems.length > 0) {
    return rawItems;
  }

  const nuxtRaw = $('#__NUXT_DATA__').html();
  const nuxtPayload = decodeNuxtData(nuxtRaw);
  const moviesBucket = nuxtPayload?.data?.['hero-movies'] || nuxtPayload?.data?.['home-movies'];
  if (!moviesBucket) return rawItems;

  const nowShowing = Array.isArray(moviesBucket.now_showing) ? moviesBucket.now_showing : [];
  const upcoming = Array.isArray(moviesBucket.upcoming) ? moviesBucket.upcoming : [];
  const seenSlugs = new Set();

  for (const [isSoon, list] of [
    [false, nowShowing],
    [true, upcoming],
  ]) {
    for (const movie of list) {
      if (!movie || movie.is_active === false || movie.show_on_website === false || movie.deleted_at) {
        continue;
      }
      if (!isSoon && movie.online_enabled === false) continue;
      const slug = String(movie.slug || '').trim();
      const title = String(movie.title || '').trim();
      const key = slug || normalizeMovieKey(title);
      if (!key || seenSlugs.has(key)) continue;
      seenSlugs.add(key);

      rawItems.push({
        title,
        slug,
        screenText: '',
        screens: [],
        theaters: [],
        poster: resolvePosterUrl(movie.poster_url || movie.poster, effectiveImageBase),
        bookingUrl: slug ? resolveUrl(`/movies/${encodeURIComponent(slug)}`, WEBSITE_URL) : WEBSITE_URL,
        screenLinks: [],
        isComingSoon: isSoon,
        hasOpenTickets: !isSoon || Boolean((movie.next_show_at || movie.on_date) && movie.online_enabled !== false),
        releaseDate: movie.release_date || null,
        language: movie.language || '',
        genre: movie.genre || '',
        certificate: movie.certificate || '',
      });
    }
  }

  return rawItems;
}

/**
 * Extracts raw movie card descriptors from outer Karur Cinemas landing page HTML.
 * Supports both legacy `.movie-container` markup and the new Nuxt landing page.
 * @param {string} html
 * @returns {Array<{ title: string, slug?: string, screenText: string, screens: string[], theaters: string[], poster: string, bookingUrl: string, screenLinks: Array<{ theater: string, screen: string, bookingUrl: string }> }>}
 */
function parseOuterMoviesHtml(html) {
  const $ = cheerio.load(html);
  const cards = $('.movie-container');
  const legacyElements = cards.length > 0 ? cards : $('.movie-preview, .film-card');

  if (legacyElements.length === 0 && isNewNuxtSiteHtml(html, $)) {
    return parseNewNuxtOuterHtml($, html);
  }

  const rawItems = [];
  legacyElements.each((_, el) => {
    const node = $(el);
    const img = node.find('.film-img img, img').first();
    const rawPoster = img.attr('src') || img.attr('data-src') || '';
    const poster = resolveUrl(rawPoster, WEBSITE_URL);

    const h3Text = node.find('.film-info h3, h3, h2').first().text().trim();
    const imgAlt = (img.attr('alt') || '').trim();
    const title = !isPlaceholderTitle(h3Text) ? h3Text : imgAlt;

    const rawScreenNode = node.find('.film-info h5').first();
    const fallbackScreenNode = rawScreenNode.length ? rawScreenNode : node.find('h5, h4').first();
    let screenSource = '';
    if (fallbackScreenNode.length) {
      screenSource = fallbackScreenNode.text();
    } else {
      const filmInfoClone = node.find('.film-info').clone();
      filmInfoClone.find('h3, h2, a').remove();
      screenSource = filmInfoClone.text();
    }

    const screenText = screenSource
      .replace(/\s+/g, ' ')
      .replace(/^\[?\s*Screen\s*:\s*/i, '')
      .replace(/\]\s*$/i, '')
      .trim();

    const screens = splitScreenSegments(screenText);
    let theaters = extractTheaterNames(screenText);
    if (theaters.length === 0 && !fallbackScreenNode.length) {
      theaters = extractTheaterNames(node.find('.film-info').text());
    }
    const bookingUrl = extractCardBookingUrl($, node);
    const screenLinks = normalizeScreenLinks([], theaters, screens, bookingUrl);

    if (title || poster) {
      rawItems.push({
        title: title.trim(),
        screenText,
        screens,
        theaters,
        poster,
        bookingUrl,
        screenLinks,
      });
    }
  });

  return rawItems;
}

function createAttemptSignal(outerSignal, timeoutMs) {
  if (!timeoutMs || timeoutMs <= 0) {
    return { signal: outerSignal, timedOut: () => false, cleanup: () => {} };
  }
  const controller = new AbortController();
  let didTimeout = false;
  const onOuterAbort = () => controller.abort();
  if (outerSignal) {
    if (outerSignal.aborted) {
      controller.abort();
    } else {
      outerSignal.addEventListener('abort', onOuterAbort, { once: true });
    }
  }
  const timer = setTimeout(() => {
    didTimeout = true;
    controller.abort();
  }, timeoutMs);
  if (typeof timer.unref === 'function') timer.unref();
  return {
    signal: controller.signal,
    timedOut: () => didTimeout,
    cleanup: () => {
      clearTimeout(timer);
      if (outerSignal) {
        outerSignal.removeEventListener('abort', onOuterAbort);
      }
    },
  };
}

function isRetryableStatus(status) {
  return status === 408 || status === 429 || status >= 500;
}

async function fetchTextWithRetry(
  url,
  fetchImpl,
  outerSignal,
  retries = 2,
  requestTimeoutMs = 10000,
  retryDelayMs = 250
) {
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const attemptControl = createAttemptSignal(outerSignal, requestTimeoutMs);
    try {
      const res = await fetchImpl(url, {
        method: 'GET',
        headers: BROWSER_HEADERS,
        redirect: 'follow',
        signal: attemptControl.signal,
      });

      if (!res.ok) {
        if (attempt < retries && isRetryableStatus(res.status) && !outerSignal?.aborted) {
          attemptControl.cleanup();
          await new Promise((r) => setTimeout(r, retryDelayMs * (attempt + 1)));
          continue;
        }
        return { ok: false, status: res.status, error: `HTTP ${res.status}` };
      }

      const html = await res.text();
      return { ok: true, status: res.status, html };
    } catch (err) {
      const msg = attemptControl.timedOut() ? 'Request timeout' : err?.message || 'Fetch failed';
      if (outerSignal?.aborted || attempt >= retries) {
        return { ok: false, status: 0, error: msg };
      }
      await new Promise((r) => setTimeout(r, retryDelayMs * (attempt + 1)));
    } finally {
      attemptControl.cleanup();
    }
  }
  return { ok: false, status: 0, error: 'Fetch failed' };
}

async function fetchJsonWithRetry(
  url,
  fetchImpl,
  outerSignal,
  retries = 2,
  requestTimeoutMs = 9000,
  retryDelayMs = 250
) {
  const apiHeaders = {
    ...BROWSER_HEADERS,
    Accept: 'application/json, text/plain, */*',
  };

  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const attemptControl = createAttemptSignal(outerSignal, requestTimeoutMs);
    try {
      const res = await fetchImpl(url, {
        method: 'GET',
        headers: apiHeaders,
        redirect: 'follow',
        signal: attemptControl.signal,
      });

      if (res.status === 404) {
        return { ok: false, status: 404, notFound: true, error: 'HTTP 404' };
      }

      if (!res.ok) {
        if (attempt < retries && isRetryableStatus(res.status) && !outerSignal?.aborted) {
          attemptControl.cleanup();
          await new Promise((r) => setTimeout(r, retryDelayMs * (attempt + 1)));
          continue;
        }
        return { ok: false, status: res.status, error: `HTTP ${res.status}` };
      }

      let data = null;
      if (typeof res.json === 'function') {
        data = await res.json();
      } else if (typeof res.text === 'function') {
        const rawText = await res.text();
        data = rawText ? JSON.parse(rawText) : null;
      }

      return { ok: true, status: res.status, data };
    } catch (err) {
      const msg = attemptControl.timedOut()
        ? 'API request timeout'
        : err?.message || 'API request failed';
      if (outerSignal?.aborted || attempt >= retries) {
        return { ok: false, status: 0, error: msg };
      }
      await new Promise((r) => setTimeout(r, retryDelayMs * (attempt + 1)));
    } finally {
      attemptControl.cleanup();
    }
  }
  return { ok: false, status: 0, error: 'API request failed' };
}

async function scanNewNuxtWebsite({ html, $, fetchImpl, ocrRunner, signal, fetchedAt, options }) {
  const { apiBase, imageBase } = parseNuxtRuntimeConfig(html);
  const nuxtPayload = decodeNuxtData($('#__NUXT_DATA__').html());

  if (isMaintenanceMode($, nuxtPayload)) {
    console.warn('[SCANNER ERROR]', new Date().toISOString(), 'Karur Cinemas website is in maintenance mode');
    return { ok: false, error: 'Website in maintenance mode', movies: [], fetchedAt };
  }

  const effectiveApiBase = apiBase || DEFAULT_NUXT_API_BASE;
  const effectiveImageBase = imageBase || DEFAULT_NUXT_IMAGE_BASE;

  const requestTimeoutMs = options.requestTimeoutMs || 9000;
  const retryDelayMs = options.retryDelayMs ?? 250;
  const apiRetries = options.apiRetries ?? 2;

  const moviesUrl = `${effectiveApiBase}/movies`;
  console.log('[SCANNER NUXT]', new Date().toISOString(), 'Fetching movies API:', moviesUrl);
  const moviesRes = await fetchJsonWithRetry(
    moviesUrl,
    fetchImpl,
    signal,
    apiRetries,
    requestTimeoutMs,
    retryDelayMs
  );

  if (!moviesRes.ok || !moviesRes.data || typeof moviesRes.data !== 'object') {
    console.warn('[SCANNER ERROR]', new Date().toISOString(), 'Failed to fetch Nuxt movies API:', moviesRes.error);
    return { ok: false, error: moviesRes.error || 'Failed to fetch movies API', movies: [], fetchedAt };
  }

  const payload = moviesRes.data;
  const nowShowingList = Array.isArray(payload.now_showing) ? payload.now_showing : [];
  const upcomingList = Array.isArray(payload.upcoming) ? payload.upcoming : [];

  const isBaseEligible = (m) =>
    Boolean(m) &&
    m.is_active !== false &&
    m.show_on_website !== false &&
    !m.deleted_at &&
    Boolean(m.slug || m.title);

  const candidateMap = new Map();
  for (const movie of nowShowingList) {
    if (!isBaseEligible(movie) || movie.online_enabled === false) continue;
    const slug = String(movie.slug || '').trim();
    const key = slug || normalizeMovieKey(movie.title);
    if (!key || candidateMap.has(key)) continue;
    candidateMap.set(key, { movie, inNowShowing: true, isComingSoon: false });
  }

  for (const movie of upcomingList) {
    if (!isBaseEligible(movie)) continue;
    const slug = String(movie.slug || '').trim();
    const key = slug || normalizeMovieKey(movie.title);
    if (!key || candidateMap.has(key)) continue;
    candidateMap.set(key, { movie, inNowShowing: false, isComingSoon: true });
  }

  const candidates = Array.from(candidateMap.values());
  if (candidates.length === 0) {
    console.log('[SCANNER RESULT]', new Date().toISOString(), '0 movies found on', WEBSITE_URL);
    return { ok: true, movies: [], fetchedAt };
  }

  let showtimesError = null;
  const enriched = await Promise.all(
    candidates.map(async ({ movie, inNowShowing, isComingSoon }) => {
      const slug = String(movie.slug || '').trim();
      let title = String(movie.title || '').trim();
      const poster = resolvePosterUrl(movie.poster_url || movie.poster || '', effectiveImageBase);
      const bookingUrl = slug
        ? resolveUrl(`/movies/${encodeURIComponent(slug)}`, WEBSITE_URL)
        : WEBSITE_URL;

      const shouldFetchShowtimes =
        Boolean(slug) &&
        (inNowShowing ||
          (movie.online_enabled !== false &&
            (Boolean(movie.next_show_at || movie.on_date) || isAvengersDoomsday(movie.title))));

      let rawShows = [];
      if (shouldFetchShowtimes) {
        const showtimesUrl = `${effectiveApiBase}/movies/${encodeURIComponent(slug)}/showtimes`;
        const stRes = await fetchJsonWithRetry(
          showtimesUrl,
          fetchImpl,
          signal,
          apiRetries,
          requestTimeoutMs,
          retryDelayMs
        );
        if (!stRes.ok && !stRes.notFound) {
          showtimesError = showtimesError || `Showtimes API error (${stRes.error}) for ${slug}`;
          return null;
        }
        if (stRes.ok) {
          rawShows = Array.isArray(stRes.data)
            ? stRes.data
            : Array.isArray(stRes.data?.showtimes)
              ? stRes.data.showtimes
              : Array.isArray(stRes.data?.data)
                ? stRes.data.data
                : [];
        }
      }

      const activeShows = shouldFetchShowtimes
        ? selectActiveShowtimesForMovie(rawShows, inNowShowing)
        : [];
      if (!isComingSoon && activeShows.length === 0) {
        return null;
      }

      const screens = [];
      const theaters = [];
      const rawScreenLinks = [];
      const screenShowMap = new Map();
      let nextShowAt = movie.next_show_at || null;
      let nextShowMs = nextShowAt ? Date.parse(nextShowAt) : Infinity;
      let upcomingCount = 0;

      const sortedShows = [...activeShows].sort((a, b) =>
        String(a.start_time || '').localeCompare(String(b.start_time || ''))
      );

      const openBookableShows = sortedShows.filter(
        (s) => !s.is_past && !s.online_closed && hasAvailableTicketClass(s)
      );
      const priceShows = openBookableShows.length > 0 ? openBookableShows : sortedShows;

      const seatProbeCandidates = new Map();
      for (const show of priceShows) {
        const info = extractShowtimeScreenInfo(show);
        const screenKey = info.screen || info.canonicalTheater || 'default';
        const sig = `${screenKey}::${buildShowPricingSignature(show)}`;
        if (!seatProbeCandidates.has(sig) && show.id) {
          seatProbeCandidates.set(sig, show);
        }
      }

      const seatPricingBySig = new Map();
      await Promise.all(
        Array.from(seatProbeCandidates.entries()).map(async ([sig, probeShow]) => {
          const seatInfo = await fetchShowtimeSeatPricing(
            probeShow,
            effectiveApiBase,
            fetchImpl,
            signal,
            options.seatTimeoutMs || 5000
          );
          if (seatInfo) {
            seatPricingBySig.set(sig, seatInfo);
          }
        })
      );

      let priceRange = null;
      const theaterPriceMap = new Map();
      for (const show of priceShows) {
        const info = extractShowtimeScreenInfo(show);
        const screenKey = info.screen || info.canonicalTheater || 'default';
        const sig = `${screenKey}::${buildShowPricingSignature(show)}`;
        const showRange = computeShowPriceRange(show, seatPricingBySig.get(sig) || null);
        if (!showRange) continue;
        priceRange = mergePriceRange(priceRange, showRange.min, showRange.max);
        for (const t of info.theaters) {
          theaterPriceMap.set(
            t,
            mergePriceRange(theaterPriceMap.get(t), showRange.min, showRange.max)
          );
        }
      }

      for (const show of sortedShows) {
        const info = extractShowtimeScreenInfo(show);
        for (const t of info.theaters) {
          if (!theaters.includes(t)) theaters.push(t);
        }
        if (info.screen && !screens.includes(info.screen)) {
          screens.push(info.screen);
        }
        if (info.canonicalTheater || info.screen) {
          rawScreenLinks.push({
            theater: info.canonicalTheater,
            screen: info.screen || info.canonicalTheater,
            bookingUrl,
          });
        }

        if (!show.is_past) {
          upcomingCount += 1;
          const stMs = show.start_time ? Date.parse(show.start_time) : NaN;
          if (Number.isFinite(stMs) && (!Number.isFinite(nextShowMs) || stMs < nextShowMs)) {
            nextShowMs = stMs;
            nextShowAt = show.start_time;
          }
        }

        const screenKey = info.screen || info.canonicalTheater;
        if (screenKey && show.start_time) {
          if (!screenShowMap.has(screenKey)) screenShowMap.set(screenKey, []);
          const bucket = screenShowMap.get(screenKey);
          const showDate = String(show.start_time).slice(0, 10);
          const firstDate = bucket[0] ? String(bucket[0].startTime).slice(0, 10) : showDate;
          if (bucket.length < 4 && (bucket.length === 0 || showDate === firstDate)) {
            bucket.push({
              id: show.id || null,
              theater: info.canonicalTheater,
              screen: screenKey,
              startTime: show.start_time,
              label: String(show.label || '').trim(),
              isPast: Boolean(show.is_past),
              onlineClosed: Boolean(show.online_closed),
              bookingUrl:
                show.id && !show.is_past && !show.online_closed
                  ? resolveUrl(`/showtimes/${encodeURIComponent(show.id)}/seats`, WEBSITE_URL)
                  : bookingUrl,
            });
          }
        }
      }

      const upcomingShowtimes = [];
      for (const bucket of screenShowMap.values()) {
        for (const item of bucket) {
          upcomingShowtimes.push(item);
        }
      }

      const theaterPrices =
        theaterPriceMap.size > 0 ? Object.fromEntries(theaterPriceMap.entries()) : null;

      if (isPlaceholderTitle(title) && poster) {
        console.log('[SCANNER OCR]', new Date().toISOString(), 'Running parallel Gemini/Groq/OCR.space on poster:', poster);
        const ocrResult = await ocrRunner(poster, options);
        if (ocrResult) {
          if (isPlaceholderTitle(title) && ocrResult.title) {
            title = ocrResult.title;
          }
          for (const t of ocrResult.theaters || []) {
            if (!theaters.includes(t)) theaters.push(t);
          }
        }
      }

      const screenLinks = normalizeScreenLinks(rawScreenLinks, theaters, screens, bookingUrl);

      return {
        title: title || 'Karur Cinemas Release',
        slug,
        screenText: screens.join(', '),
        screens,
        theaters,
        poster,
        bookingUrl,
        screenLinks,
        isComingSoon,
        hasOpenTickets: activeShows.length > 0,
        releaseDate: movie.release_date || null,
        language: movie.language || '',
        genre: movie.genre || '',
        certificate: movie.certificate || '',
        nextShowAt: nextShowAt || null,
        showCount: upcomingCount || activeShows.length,
        priceRange,
        theaterPrices,
        upcomingShowtimes,
      };
    })
  );

  if (showtimesError) {
    console.warn('[SCANNER ERROR]', new Date().toISOString(), showtimesError);
    return { ok: false, error: showtimesError, movies: [], fetchedAt };
  }

  const movies = mergeMovieEntries(enriched.filter(Boolean));
  console.log('[SCANNER RESULT]', new Date().toISOString(), movies.length, 'movies found on', WEBSITE_URL);
  return { ok: true, movies, fetchedAt };
}

/**
 * Groups duplicate outer cards for the same movie across multiple screens/theaters.
 * Preserves per-screen direct booking URLs when separate cards exist for different theaters.
 * @param {Array<{ title: string, screenText?: string, screens?: string[], theaters: string[], poster: string, bookingUrl?: string, link?: string, screenLinks?: Array }>} items
 */
function mergeMovieEntries(items) {
  const map = new Map();

  for (const item of items) {
    const cleanTitle = String(item.title || '').trim();
    if (!cleanTitle) continue;
    const key = normalizeMovieKey(cleanTitle);
    if (!key) continue;

    const itemBookingUrl = resolvePreferredBookingUrl(item.bookingUrl, item.link);
    const rawScreens =
      Array.isArray(item.screens) && item.screens.length > 0
        ? item.screens
        : item.screenText
          ? [item.screenText]
          : [];
    const itemScreens = [];
    for (const s of rawScreens) {
      for (const seg of splitScreenSegments(s)) {
        if (!itemScreens.includes(seg)) itemScreens.push(seg);
      }
    }
    const itemTheaters = Array.isArray(item.theaters) ? item.theaters : [];
    const itemScreenLinks = normalizeScreenLinks(
      item.screenLinks,
      itemTheaters,
      itemScreens,
      itemBookingUrl
    );

    const itemIsComingSoon = Boolean(item.isComingSoon);
    const itemHasOpenTickets =
      item.hasOpenTickets !== undefined
        ? Boolean(item.hasOpenTickets)
        : !itemIsComingSoon || itemTheaters.length > 0;

    if (!map.has(key)) {
      map.set(key, {
        id: key,
        title: cleanTitle,
        slug: item.slug || '',
        theaters: [...itemTheaters],
        screens: [...itemScreens],
        screenLinks: itemScreenLinks,
        poster: item.poster || '',
        bookingUrl: itemBookingUrl,
        link: itemBookingUrl,
        isComingSoon: itemIsComingSoon,
        hasOpenTickets: itemHasOpenTickets,
        releaseDate: item.releaseDate || null,
        language: String(item.language || '').trim(),
        genre: String(item.genre || '').trim(),
        certificate: String(item.certificate || '').trim(),
        nextShowAt: item.nextShowAt || null,
        showCount: Number(item.showCount || 0),
        priceRange: item.priceRange || null,
        theaterPrices: item.theaterPrices || null,
        upcomingShowtimes: Array.isArray(item.upcomingShowtimes) ? item.upcomingShowtimes : [],
      });
      continue;
    }

    const existing = map.get(key);
    existing.isComingSoon = Boolean(existing.isComingSoon && itemIsComingSoon);
    existing.hasOpenTickets = Boolean(existing.hasOpenTickets || itemHasOpenTickets);
    if (!existing.releaseDate && item.releaseDate) existing.releaseDate = item.releaseDate;
    if (!existing.language && item.language) existing.language = String(item.language).trim();
    if (!existing.genre && item.genre) existing.genre = String(item.genre).trim();
    if (!existing.certificate && item.certificate) existing.certificate = String(item.certificate).trim();
    if (!existing.slug && item.slug) existing.slug = item.slug;
    if (item.nextShowAt) {
      const prevMs = existing.nextShowAt ? Date.parse(existing.nextShowAt) : Infinity;
      const nextMs = Date.parse(item.nextShowAt);
      if (Number.isFinite(nextMs) && (!Number.isFinite(prevMs) || nextMs < prevMs)) {
        existing.nextShowAt = item.nextShowAt;
      }
    }
    if (Number(item.showCount || 0) > 0) {
      existing.showCount = Number(existing.showCount || 0) + Number(item.showCount || 0);
    }
    if (item.priceRange) {
      existing.priceRange = mergePriceRange(
        existing.priceRange,
        item.priceRange.min,
        item.priceRange.max
      );
    }
    if (item.theaterPrices && typeof item.theaterPrices === 'object') {
      const mergedTheaterPrices = { ...(existing.theaterPrices || {}) };
      for (const [theaterName, range] of Object.entries(item.theaterPrices)) {
        if (!range) continue;
        mergedTheaterPrices[theaterName] = mergePriceRange(
          mergedTheaterPrices[theaterName],
          range.min,
          range.max
        );
      }
      existing.theaterPrices =
        Object.keys(mergedTheaterPrices).length > 0 ? mergedTheaterPrices : null;
    }
    if (Array.isArray(item.upcomingShowtimes) && item.upcomingShowtimes.length > 0) {
      existing.upcomingShowtimes = [
        ...(existing.upcomingShowtimes || []),
        ...item.upcomingShowtimes,
      ];
    }
    for (const theater of itemTheaters) {
      if (!existing.theaters.includes(theater)) {
        existing.theaters.push(theater);
      }
    }
    for (const screen of itemScreens) {
      if (!existing.screens.includes(screen)) {
        existing.screens.push(screen);
      }
    }
    existing.screenLinks = normalizeScreenLinks(
      [...(existing.screenLinks || []), ...itemScreenLinks],
      existing.theaters,
      existing.screens,
      resolvePreferredBookingUrl(existing.bookingUrl, itemBookingUrl)
    );
    if (!existing.poster && item.poster) {
      existing.poster = item.poster;
    }
    if (
      (!existing.bookingUrl || existing.bookingUrl === WEBSITE_URL) &&
      itemBookingUrl !== WEBSITE_URL
    ) {
      existing.bookingUrl = itemBookingUrl;
      existing.link = itemBookingUrl;
    }
  }

  return Array.from(map.values());
}

/**
 * Fetches Karur Cinemas (https://karurcinemas.com) with browser User-Agent headers.
 * Automatically handles both the new Nuxt + Roftr API architecture and legacy outer movie cards,
 * running the 3 parallel AI/OCR engines via Promise.any whenever needed.
 * @param {object} [options]
 */
async function scanWebsite(options = {}) {
  const fetchImpl = options.fetchImpl || fetch;
  const ocrRunner = options.readPosterWithAI || readPosterWithAI;
  const fetchedAt = new Date().toISOString();

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs || 30000);
  if (typeof timeout.unref === 'function') timeout.unref();

  console.log('[SCANNER]', fetchedAt, 'Fetching outer page:', WEBSITE_URL);

  try {
    const outerRes = await fetchTextWithRetry(
      WEBSITE_URL,
      fetchImpl,
      controller.signal,
      options.outerRetries ?? 2,
      options.requestTimeoutMs || 10000,
      options.retryDelayMs ?? 250
    );

    if (!outerRes.ok) {
      console.warn('[SCANNER ERROR]', new Date().toISOString(), `${outerRes.error} from ${WEBSITE_URL}`);
      return { ok: false, error: outerRes.error || 'Outer fetch failed', movies: [], fetchedAt };
    }

    const html = outerRes.html;
    if (!html || html.length < 200) {
      console.warn('[SCANNER ERROR]', new Date().toISOString(), 'Empty outer HTML response');
      return { ok: false, error: 'Empty outer HTML response', movies: [], fetchedAt };
    }

    const $ = cheerio.load(html);
    if (isNewNuxtSiteHtml(html, $)) {
      return await scanNewNuxtWebsite({
        html,
        $,
        fetchImpl,
        ocrRunner,
        signal: controller.signal,
        fetchedAt,
        options,
      });
    }

    const parsed = parseOuterMoviesHtml(html);
    if (parsed.length === 0) {
      // Distinguish valid zero-movie layout vs broken shell HTML
      const looksLikeSite = /karur\s*cinemas/i.test(html);
      if (!looksLikeSite) {
        console.warn('[SCANNER ERROR]', new Date().toISOString(), 'Unexpected HTML shell from website');
        return { ok: false, error: 'Unexpected HTML shell from website', movies: [], fetchedAt };
      }
    }

    const enriched = await Promise.all(
      parsed.map(async (item) => {
        let title = item.title;
        let theaters = [...item.theaters];

        const needsPosterRead =
          Boolean(item.poster) && (isPlaceholderTitle(title) || theaters.length === 0);

        if (needsPosterRead) {
          console.log('[SCANNER OCR]', new Date().toISOString(), 'Running parallel Gemini/Groq/OCR.space on poster:', item.poster);
          const ocrResult = await ocrRunner(item.poster, options);
          if (ocrResult) {
            if (isPlaceholderTitle(title) && ocrResult.title) {
              title = ocrResult.title;
            }
            for (const theater of ocrResult.theaters || []) {
              if (!theaters.includes(theater)) {
                theaters.push(theater);
              }
            }
          }
        }

        if (theaters.length === 0 && item.poster) {
          theaters = inferTheaterFromPosterUrl(item.poster, item.screenText);
        }

        const bookingUrl = item.bookingUrl || WEBSITE_URL;
        const rawLinksForNorm =
          item.theaters.length === 0 && theaters.length > 0 ? [] : item.screenLinks;
        const screenLinks = normalizeScreenLinks(
          rawLinksForNorm,
          theaters,
          item.screens,
          bookingUrl
        );

        return {
          title: title || 'Karur Cinemas Release',
          screenText: item.screenText,
          screens: item.screens,
          theaters,
          poster: item.poster,
          bookingUrl,
          screenLinks,
        };
      })
    );

    const movies = mergeMovieEntries(enriched);
    console.log('[SCANNER RESULT]', new Date().toISOString(), movies.length, 'movies found on', WEBSITE_URL);
    return { ok: true, movies, fetchedAt };
  } catch (err) {
    console.warn('[SCANNER ERROR]', new Date().toISOString(), err?.message || 'Scan failed');
    return { ok: false, error: err?.message || 'Scan failed', movies: [], fetchedAt };
  } finally {
    clearTimeout(timeout);
  }
}

module.exports = {
  isPlaceholderTitle,
  resolveUrl,
  parseNuxtRuntimeConfig,
  decodeNuxtData,
  isNewNuxtSiteHtml,
  selectActiveShowtimesForMovie,
  extractShowtimeScreenInfo,
  extractCardBookingUrl,
  parseOuterMoviesHtml,
  mergeMovieEntries,
  scanWebsite,
};
