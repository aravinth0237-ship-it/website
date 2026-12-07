const {
  WEBSITE_URL,
  NORMAL_NEW_DURATION_MS,
  DOOMSDAY_NEW_DURATION_MS,
  DOOMSDAY_THEME_DURATION_MS,
  RECENT_FLICKER_GRACE_MS,
  isAvengersDoomsday,
  normalizeMovieKey,
  resolvePreferredBookingUrl,
  normalizeScreenLinks,
} = require('./config');

/**
 * Checks whether a temporary opening entry has passed its expiration timestamp.
 * @param {object} opening
 * @param {number} [nowMs]
 * @returns {boolean}
 */
function isOpeningExpired(opening, nowMs = Date.now()) {
  if (!opening || opening.expiresAt === undefined || opening.expiresAt === null) {
    return false;
  }
  const expiresAtMs = Number(opening.expiresAt);
  return Number.isFinite(expiresAtMs) && expiresAtMs <= nowMs;
}

/**
 * Checks whether a non-test opening has closed on the source website.
 * @param {object} opening
 * @returns {boolean}
 */
function isOpeningClosed(opening) {
  return Boolean(opening && !opening.isTest && opening.isLive === false);
}

/**
 * Filters out any openings whose `expiresAt` timestamp has elapsed or that have closed.
 * @param {Array} openings
 * @param {number} [nowMs]
 * @returns {Array}
 */
function pruneExpiredOpenings(openings, nowMs = Date.now()) {
  return (openings || []).filter(
    (item) => Boolean(item) && !isOpeningExpired(item, nowMs) && !isOpeningClosed(item)
  );
}

function buildComingSoonSignature(movie) {
  if (!movie) return '';
  return JSON.stringify({
    title: String(movie.title || '').trim(),
    releaseDate: movie.releaseDate || null,
    poster: String(movie.poster || '').trim(),
    language: String(movie.language || '').trim(),
    genre: String(movie.genre || '').trim(),
    certificate: String(movie.certificate || '').trim(),
  });
}

function diffComingSoonFields(prevItem, nextItem) {
  const changes = [];
  if ((prevItem?.releaseDate || null) !== (nextItem?.releaseDate || null)) {
    changes.push('release date');
  }
  if (String(prevItem?.poster || '').trim() !== String(nextItem?.poster || '').trim()) {
    changes.push('poster');
  }
  if (String(prevItem?.title || '').trim() !== String(nextItem?.title || '').trim()) {
    changes.push('title');
  }
  if (
    String(prevItem?.language || '').trim() !== String(nextItem?.language || '').trim() ||
    String(prevItem?.genre || '').trim() !== String(nextItem?.genre || '').trim() ||
    String(prevItem?.certificate || '').trim() !== String(nextItem?.certificate || '').trim()
  ) {
    changes.push('details');
  }
  return changes;
}

/**
 * Computes live dynamic New Updates status on an opening entry against `nowMs`.
 * @param {object} opening
 * @param {number} [nowMs]
 */
function refreshOpeningFlags(opening, nowMs = Date.now()) {
  const newUntilMs = opening.newUntil ? Date.parse(opening.newUntil) : NaN;
  const expiresAtMs =
    opening.expiresAt !== undefined && opening.expiresAt !== null ? Number(opening.expiresAt) : NaN;
  const activeNew =
    opening.newUntil && Number.isFinite(newUntilMs)
      ? newUntilMs > nowMs
      : Boolean(opening.isTest && opening.isNew && Number.isFinite(expiresAtMs) && expiresAtMs > nowMs);
  const bookingUrl = resolvePreferredBookingUrl(opening.bookingUrl, opening.link);
  const screenLinks = normalizeScreenLinks(
    opening.screenLinks,
    opening.theaters,
    opening.screens,
    bookingUrl
  );
  const isComingSoon = Boolean(opening.isComingSoon);
  const hasOpenTickets =
    opening.hasOpenTickets !== undefined
      ? Boolean(opening.hasOpenTickets)
      : !isComingSoon || (Array.isArray(opening.theaters) && opening.theaters.length > 0);
  const doomsday = isAvengersDoomsday(opening.title);
  const themeUntilMs = opening.themeUntil ? Date.parse(opening.themeUntil) : NaN;
  const themeActive =
    doomsday &&
    (Number.isFinite(themeUntilMs) ? themeUntilMs > nowMs : activeNew && hasOpenTickets);
  return {
    ...opening,
    bookingUrl,
    link: bookingUrl,
    screenLinks,
    isComingSoon,
    hasOpenTickets,
    releaseDate: opening.releaseDate || null,
    language: String(opening.language || '').trim(),
    genre: String(opening.genre || '').trim(),
    certificate: String(opening.certificate || '').trim(),
    nextShowAt: opening.nextShowAt || null,
    showCount: Number(opening.showCount || 0),
    priceRange: opening.priceRange || null,
    upcomingShowtimes: Array.isArray(opening.upcomingShowtimes) ? opening.upcomingShowtimes : [],
    isDoomsday: doomsday,
    isNew: activeNew,
    themeUntil: doomsday ? opening.themeUntil || null : null,
    isDoomsdayThemeActive: themeActive,
    newTheaters: activeNew && Array.isArray(opening.newTheaters) ? opening.newTheaters : [],
  };
}

function getNewDurationMs(title) {
  return isAvengersDoomsday(title) ? DOOMSDAY_NEW_DURATION_MS : NORMAL_NEW_DURATION_MS;
}

function sortOpenings(openings) {
  return [...openings].sort((a, b) => {
    const score = (item) => {
      if (item.isDoomsday && (item.isNew || item.isLive)) return 4;
      if (item.isNew) return 3;
      if (item.isLive) return 2;
      return 1;
    };
    const diff = score(b) - score(a);
    if (diff !== 0) return diff;
    return Date.parse(b.detectedAt || 0) - Date.parse(a.detectedAt || 0);
  });
}

/**
 * Applies a website scan result to persisted state while enforcing:
 * - Initial baseline never enters New Updates and never triggers push notifications.
 * - Normal new movies/theaters stay in New Updates for 24 hours.
 * - Avengers: Doomsday (any theater) stays in New Updates for 48 hours and keeps Doctor Doom theme active for 150 hours.
 * - Zero spam: only brand-new movies or newly added theaters trigger once.
 *
 * @param {{ lastChecked: string|null, openings: Array, lastWebsiteMovies: Array }} prevState
 * @param {{ ok: boolean, movies: Array }} scanResult
 * @param {number} [nowMs]
 */
function applyScanResults(prevState, scanResult, nowMs = Date.now()) {
  const nowIso = new Date(nowMs).toISOString();
  const prevOpenings = pruneExpiredOpenings(prevState.openings || [], nowMs);
  const activeTestOpenings = prevOpenings
    .filter((item) => Boolean(item.isTest))
    .map((item) => refreshOpeningFlags(item, nowMs));
  const nonTestOpenings = prevOpenings.filter((item) => !item.isTest);

  const isBaseline =
    prevState.lastChecked === null &&
    nonTestOpenings.length === 0 &&
    (!Array.isArray(prevState.lastWebsiteMovies) || prevState.lastWebsiteMovies.length === 0);

  const refreshedExisting = nonTestOpenings.map((item) =>
    refreshOpeningFlags(item, nowMs)
  );

  // If the outer fetch failed, update lastChecked without wiping lastWebsiteMovies or openings.
  if (!scanResult || !scanResult.ok) {
    return {
      state: {
        lastChecked: nowIso,
        openings: sortOpenings([...activeTestOpenings, ...refreshedExisting]),
        lastWebsiteMovies: prevState.lastWebsiteMovies || [],
      },
      newNotifications: [],
      isBaseline: false,
    };
  }

  const scannedMovies = scanResult.movies || [];

  // Initial baseline scan: record live movies without New Updates flags or notifications.
  if (isBaseline) {
    const baselineOpenings = scannedMovies.map((movie) => {
      const bookingUrl = resolvePreferredBookingUrl(movie.bookingUrl, movie.link);
      const screenLinks = normalizeScreenLinks(
        movie.screenLinks,
        movie.theaters,
        movie.screens,
        bookingUrl
      );
      const isComingSoon = Boolean(movie.isComingSoon);
      const hasOpenTickets =
        movie.hasOpenTickets !== undefined
          ? Boolean(movie.hasOpenTickets)
          : !isComingSoon || (Array.isArray(movie.theaters) && movie.theaters.length > 0);
      return {
        id: movie.id || normalizeMovieKey(movie.title),
        title: movie.title,
        theaters: [...(movie.theaters || [])],
        screens: [...(movie.screens || [])],
        screenLinks,
        poster: movie.poster || '',
        bookingUrl,
        link: bookingUrl,
        detectedAt: nowIso,
        lastSeenAt: nowIso,
        isLive: true,
        isNew: false,
        newUntil: null,
        themeUntil: null,
        newTheaters: [],
        isComingSoon,
        hasOpenTickets,
        releaseDate: movie.releaseDate || null,
        language: String(movie.language || '').trim(),
        genre: String(movie.genre || '').trim(),
        certificate: String(movie.certificate || '').trim(),
        nextShowAt: movie.nextShowAt || null,
        showCount: Number(movie.showCount || 0),
        priceRange: movie.priceRange || null,
        upcomingShowtimes: Array.isArray(movie.upcomingShowtimes) ? movie.upcomingShowtimes : [],
        comingSoonSignature: isComingSoon ? buildComingSoonSignature(movie) : '',
        isDoomsday: isAvengersDoomsday(movie.title),
        notifiedTheaters: [...(movie.theaters || [])],
      };
    });

    return {
      state: {
        lastChecked: nowIso,
        openings: sortOpenings([...activeTestOpenings, ...baselineOpenings]),
        lastWebsiteMovies: scannedMovies,
      },
      newNotifications: [],
      isBaseline: true,
    };
  }

  const openingMap = new Map();
  for (const item of refreshedExisting) {
    const key = item.id || normalizeMovieKey(item.title);
    openingMap.set(key, {
      ...item,
      id: key,
      isLive: false,
      theaters: Array.isArray(item.theaters) ? [...item.theaters] : [],
      screens: Array.isArray(item.screens) ? [...item.screens] : [],
      newTheaters: Array.isArray(item.newTheaters) ? [...item.newTheaters] : [],
      notifiedTheaters: Array.isArray(item.notifiedTheaters) ? [...item.notifiedTheaters] : [],
    });
  }

  const prevLiveMap = new Map();
  for (const prevMovie of prevState.lastWebsiteMovies || []) {
    const key = prevMovie.id || normalizeMovieKey(prevMovie.title);
    prevLiveMap.set(key, new Set(prevMovie.theaters || []));
  }

  const newNotifications = [];
  const nextLiveOpenings = new Map();

  for (const movie of scannedMovies) {
    const key = movie.id || normalizeMovieKey(movie.title);
    const doomsday = isAvengersDoomsday(movie.title);
    const durationMs = getNewDurationMs(movie.title);
    const currentTheaters = Array.isArray(movie.theaters) ? movie.theaters : [];
    const currentScreens = Array.isArray(movie.screens) ? movie.screens : [];
    const isComingSoon = Boolean(movie.isComingSoon);
    const hasOpenTickets =
      movie.hasOpenTickets !== undefined
        ? Boolean(movie.hasOpenTickets)
        : !isComingSoon || currentTheaters.length > 0;
    const nextSignature = isComingSoon ? buildComingSoonSignature(movie) : '';

    const existing = openingMap.get(key);

    if (!existing) {
      const bookingUrl = resolvePreferredBookingUrl(movie.bookingUrl, movie.link);
      const screenLinks = normalizeScreenLinks(
        movie.screenLinks,
        currentTheaters,
        currentScreens,
        bookingUrl
      );
      const ticketsLiveForDoomsday = doomsday && hasOpenTickets;
      const entry = {
        id: key,
        title: movie.title,
        theaters: [...currentTheaters],
        screens: [...currentScreens],
        screenLinks,
        poster: movie.poster || '',
        bookingUrl,
        link: bookingUrl,
        detectedAt: nowIso,
        lastSeenAt: nowIso,
        isLive: true,
        isNew: true,
        newUntil: new Date(nowMs + durationMs).toISOString(),
        themeUntil: ticketsLiveForDoomsday ? new Date(nowMs + DOOMSDAY_THEME_DURATION_MS).toISOString() : null,
        newTheaters: [...currentTheaters],
        isComingSoon,
        hasOpenTickets,
        releaseDate: movie.releaseDate || null,
        language: String(movie.language || '').trim(),
        genre: String(movie.genre || '').trim(),
        certificate: String(movie.certificate || '').trim(),
        nextShowAt: movie.nextShowAt || null,
        showCount: Number(movie.showCount || 0),
        priceRange: movie.priceRange || null,
        upcomingShowtimes: Array.isArray(movie.upcomingShowtimes) ? movie.upcomingShowtimes : [],
        comingSoonSignature: nextSignature,
        isDoomsday: doomsday,
        notifiedTheaters: [...currentTheaters],
      };
      openingMap.set(key, entry);
      nextLiveOpenings.set(key, entry);
      newNotifications.push({
        movie: entry,
        addedTheaters: [...currentTheaters],
        isDoomsday: ticketsLiveForDoomsday,
        isComingSoon,
        eventType: hasOpenTickets ? 'tickets-open' : 'coming-soon-added',
        releaseDate: entry.releaseDate,
      });
      continue;
    }

    const prevComingSoon = Boolean(existing.isComingSoon);
    const prevSignature =
      existing.comingSoonSignature || (prevComingSoon ? buildComingSoonSignature(existing) : '');
    const updatedFields =
      prevComingSoon && isComingSoon && prevSignature && nextSignature && prevSignature !== nextSignature
        ? diffComingSoonFields(existing, movie)
        : [];

    const prevLiveTheaters = prevLiveMap.get(key) || new Set();
    const lastSeenMs = existing.lastSeenAt ? Date.parse(existing.lastSeenAt) : 0;
    const returnedAfterLongAbsence =
      !prevLiveMap.has(key) && nowMs - lastSeenMs > RECENT_FLICKER_GRACE_MS;

    const knownTheaters = new Set([
      ...existing.theaters,
      ...existing.notifiedTheaters,
      ...prevLiveTheaters,
    ]);

    const addedTheaters = returnedAfterLongAbsence
      ? [...currentTheaters]
      : currentTheaters.filter((t) => !knownTheaters.has(t));

    // Replace theaters, screens, and screenLinks with the exact live website listings
    // so movies that move screens never accumulate stale historical theaters.
    const nextBookingUrl = resolvePreferredBookingUrl(
      movie.bookingUrl,
      movie.link,
      existing.bookingUrl,
      existing.link
    );
    const nextScreenLinks = normalizeScreenLinks(
      movie.screenLinks,
      currentTheaters,
      currentScreens,
      nextBookingUrl
    );

    if (movie.title) existing.title = movie.title;
    existing.theaters = [...currentTheaters];
    existing.screens = [...currentScreens];
    existing.screenLinks = nextScreenLinks;
    if (movie.poster) existing.poster = movie.poster;
    existing.bookingUrl = nextBookingUrl;
    existing.link = nextBookingUrl;
    existing.lastSeenAt = nowIso;
    existing.isLive = true;
    existing.isDoomsday = doomsday;
    existing.isComingSoon = isComingSoon;
    existing.hasOpenTickets = hasOpenTickets;
    existing.releaseDate = movie.releaseDate || null;
    existing.language = String(movie.language || '').trim();
    existing.genre = String(movie.genre || '').trim();
    existing.certificate = String(movie.certificate || '').trim();
    existing.nextShowAt = movie.nextShowAt || null;
    existing.showCount = Number(movie.showCount || 0);
    existing.priceRange = movie.priceRange || null;
    existing.upcomingShowtimes = Array.isArray(movie.upcomingShowtimes)
      ? movie.upcomingShowtimes
      : [];
    existing.comingSoonSignature = nextSignature;

    const currentTheaterSet = new Set(currentTheaters);
    existing.newTheaters = existing.newTheaters.filter((t) => currentTheaterSet.has(t));

    if (addedTheaters.length > 0) {
      const mergedNewTheaters = [...existing.newTheaters];
      for (const theater of addedTheaters) {
        if (!mergedNewTheaters.includes(theater)) {
          mergedNewTheaters.push(theater);
        }
        if (!existing.notifiedTheaters.includes(theater)) {
          existing.notifiedTheaters.push(theater);
        }
      }
      existing.detectedAt = nowIso;
      existing.isNew = true;
      existing.newUntil = new Date(nowMs + durationMs).toISOString();
      if (doomsday && hasOpenTickets) {
        existing.themeUntil = new Date(nowMs + DOOMSDAY_THEME_DURATION_MS).toISOString();
      }
      existing.newTheaters = mergedNewTheaters;

      newNotifications.push({
        movie: { ...existing },
        addedTheaters,
        isDoomsday: doomsday && hasOpenTickets,
        isComingSoon,
        eventType: 'tickets-open',
        releaseDate: existing.releaseDate,
      });
    } else if (updatedFields.length > 0) {
      existing.detectedAt = nowIso;
      existing.isNew = true;
      existing.newUntil = new Date(nowMs + durationMs).toISOString();

      newNotifications.push({
        movie: { ...existing },
        addedTheaters: [],
        isDoomsday: false,
        isComingSoon: true,
        eventType: 'coming-soon-updated',
        updatedFields,
        releaseDate: existing.releaseDate,
      });
    } else if (!prevComingSoon && isComingSoon) {
      existing.detectedAt = nowIso;
      existing.isNew = true;
      existing.newUntil = new Date(nowMs + durationMs).toISOString();

      newNotifications.push({
        movie: { ...existing },
        addedTheaters: [],
        isDoomsday: false,
        isComingSoon: true,
        eventType: 'coming-soon-updated',
        updatedFields: ['moved to coming soon'],
        releaseDate: existing.releaseDate,
      });
    }

    nextLiveOpenings.set(key, existing);
  }

  return {
    state: {
      lastChecked: nowIso,
      openings: sortOpenings([...activeTestOpenings, ...Array.from(nextLiveOpenings.values())]),
      lastWebsiteMovies: scannedMovies,
    },
    newNotifications,
    isBaseline: false,
  };
}

module.exports = {
  isOpeningExpired,
  isOpeningClosed,
  pruneExpiredOpenings,
  refreshOpeningFlags,
  getNewDurationMs,
  sortOpenings,
  applyScanResults,
};
