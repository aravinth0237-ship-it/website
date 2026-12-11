(() => {
  const WEBSITE_URL = 'https://karurcinemas.com';
  const CACHE_KEY = 'kc_tracker_state_v5';
  const DOOMSDAY_THEME_KEY = 'kc_doomsday_theme_until_v1';
  const PINNED_THEATERS_KEY = 'kc_pinned_theaters_v1';
  const LONG_PRESS_MS = 450;
  const LONG_PRESS_FEEDBACK_MS = 70;
  const LONG_PRESS_MOVE_THRESHOLD_PX = 8;
  const KARUR_THEATERS = [
    'Ajantha',
    'Amutha',
    'Ellora',
    'Kalaiarangam',
    'Kavithalaya',
    'PonAmutha',
    'Thinnappa 1',
    'Thinnappa 2',
  ];
  const THINNAPPA_1_REGEX = /\bthinnappa(?:[\s_-]*(?:screen|audi|scr))?[\s_-]*(?:s)?1\b/i;
  const THINNAPPA_2_REGEX =
    /\bthinnappa(?:[\s_-]*(?:screen|audi|scr))?[\s_-]*(?:s)?2\b|\bthinnappa\b(?![^,;|\n]*\b(?:screen|audi|scr)?[\s_-]*1\b)[^,;|\n]*\brgb\s*laser\b/i;
  const BARE_THINNAPPA_SCREEN_2_HINT = /\b(?:screen|audi|scr)[\s_-]*2\b|\bs2\b|\brgb\s*laser\b/i;
  const BARE_THINNAPPA_SCREEN_1_HINT = /\b(?:screen|audi|scr)[\s_-]*1\b|\bs1\b/i;
  const FALLBACK_POSTER =
    'data:image/svg+xml;utf8,' +
    encodeURIComponent(
      `<svg xmlns="http://www.w3.org/2000/svg" width="300" height="400" viewBox="0 0 300 400">
        <rect width="300" height="400" fill="#0f172a"/>
        <rect x="20" y="20" width="260" height="360" rx="14" fill="#1e293b" stroke="#475569"/>
        <text x="150" y="195" text-anchor="middle" fill="#e2e8f0" font-family="sans-serif" font-size="20" font-weight="bold">KARUR CINEMAS</text>
        <text x="150" y="225" text-anchor="middle" fill="#94a3b8" font-family="sans-serif" font-size="13">Poster Preview</text>
      </svg>`
    );

  let activeTab = 'all';
  let selectedTheater = 'all';
  let pinnedTheaters = loadPinnedTheaters();
  let cancelActiveLongPress = null;
  let suppressNextBarClick = false;
  let suppressResetTimer = null;
  let sseConnected = false;
  let currentData = { lastChecked: null, doomsdayThemeUntil: null, openings: [] };
  let toastTimer = null;
  let localReleasePushTimers = [];
  let eventsSource = null;
  let sseReconnectTimer = null;
  let lastSseActivityAt = 0;
  let lastNetworkRecoveryAt = 0;
  let hasLocalPushSubscription = false;
  let hasBaselineSynced = false;
  let localBatchSeq = 0;
  const knownNewTheatersByMovie = new Map();
  const notifiedReleaseKeys = new Set();

  const dom = {
    doomsdayBanner: document.getElementById('doomsday-banner'),
    metaThemeColor: document.getElementById('meta-theme-color'),
    lastCheckedText: document.getElementById('last-checked-text'),
    liveStreamPill: document.getElementById('live-stream-pill'),
    liveStreamLabel: document.getElementById('live-stream-label'),
    cardsGrid: document.getElementById('cards-grid'),
    emptyState: document.getElementById('empty-state'),
    countAll: document.getElementById('count-all'),
    countNew: document.getElementById('count-new'),
    countSoon: document.getElementById('count-soon'),
    tabButtons: Array.from(document.querySelectorAll('.tab-btn')),
    theaterFilterBar: document.getElementById('theater-filter-bar'),
    checkNowBtn: document.getElementById('check-now-btn'),
    enableNotificationsBtn: document.getElementById('enable-notifications-btn'),
    toastBar: document.getElementById('toast-bar'),
  };

  function isDoomsdayTitle(title) {
    const val = String(title || '');
    return (
      (/\bavengers\b/i.test(val) && /\bdooms\s*day\b/i.test(val)) ||
      /avengers[\s:_-]*dooms[\s_-]*day/i.test(val) ||
      /\bdoomsday\b/i.test(val)
    );
  }

  function isItemActive(item) {
    if (!item) return false;
    if (!item.isLive && !item.isTest) return false;
    if (item.expiresAt !== undefined && item.expiresAt !== null) {
      const expMs = Number(item.expiresAt);
      if (Number.isFinite(expMs) && expMs <= Date.now()) return false;
    }
    return true;
  }

  function isItemNewActive(item) {
    if (!isItemActive(item)) return false;
    if (item.isComingSoon) return false;
    if (item.newUntil) {
      const untilMs = Date.parse(item.newUntil);
      if (Number.isFinite(untilMs)) return untilMs > Date.now();
    }
    return Boolean(item.isNew);
  }

  function isDetectedTimeActive(item) {
    if (!item || !item.detectedAt) return false;
    const detectedMs = Date.parse(item.detectedAt);
    return Number.isFinite(detectedMs);
  }

  function formatTimestamp(iso) {
    if (!iso) return 'Just initialized';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return 'Recently';
    return d.toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      second: '2-digit',
    });
  }

  function formatReleaseDate(rawDate) {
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

  function formatRelativeTime(iso) {
    if (!iso) return '';
    const diffMs = Date.now() - Date.parse(iso);
    if (!Number.isFinite(diffMs) || diffMs < 0) return 'just now';
    const mins = Math.floor(diffMs / 60000);
    if (mins < 1) return 'just now';
    if (mins < 60) return `${mins}m ago`;
    const hours = Math.floor(mins / 60);
    if (hours < 24) return `${hours}h ago`;
    const days = Math.floor(hours / 24);
    return `${days}d ago`;
  }

  function showToast(message) {
    if (!dom.toastBar) return;
    dom.toastBar.textContent = message;
    dom.toastBar.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      dom.toastBar.classList.add('hidden');
    }, 5000);
  }

  function getDoomsdayThemeUntilMs(openings, serverThemeUntil) {
    const now = Date.now();
    let maxMs = 0;

    if (serverThemeUntil) {
      const parsedServer = Date.parse(serverThemeUntil);
      if (Number.isFinite(parsedServer) && parsedServer > maxMs) {
        maxMs = parsedServer;
      }
    }

    for (const item of openings || []) {
      if (!item || !(item.isDoomsday || isDoomsdayTitle(item.title))) continue;
      if (item.themeUntil) {
        const parsedItem = Date.parse(item.themeUntil);
        if (Number.isFinite(parsedItem) && parsedItem > maxMs) {
          maxMs = parsedItem;
        }
      } else if (item.isDoomsdayThemeActive !== undefined) {
        if (item.isDoomsdayThemeActive && maxMs === 0) {
          maxMs = now + 1;
        }
      } else if (isItemNewActive(item)) {
        const parsedNew = item.newUntil ? Date.parse(item.newUntil) : now + 1;
        if (Number.isFinite(parsedNew) && parsedNew > maxMs) {
          maxMs = parsedNew;
        }
      }
    }

    try {
      if (maxMs > now) {
        localStorage.setItem(DOOMSDAY_THEME_KEY, new Date(maxMs).toISOString());
      } else {
        const stored = localStorage.getItem(DOOMSDAY_THEME_KEY);
        if (stored) {
          const parsedStored = Date.parse(stored);
          if (Number.isFinite(parsedStored) && parsedStored > now) {
            maxMs = parsedStored;
          } else {
            localStorage.removeItem(DOOMSDAY_THEME_KEY);
          }
        }
      }
    } catch {
      // ignore storage quota errors
    }

    return maxMs > now ? maxMs : 0;
  }

  function updateDoomsdayTheme(openings, serverThemeUntil) {
    const themeUntilMs = getDoomsdayThemeUntilMs(openings, serverThemeUntil);
    const activeDoomsday = themeUntilMs > Date.now();

    if (activeDoomsday) {
      document.documentElement.classList.add('theme-doomsday');
      document.body?.classList?.add('theme-doomsday');
      dom.doomsdayBanner?.classList.remove('hidden');
      if (dom.metaThemeColor) dom.metaThemeColor.setAttribute('content', '#1d761c');
      try {
        document.title = '🚨 DOOMSDAY LIVE — Karur Cinemas Ticket Tracker';
      } catch {
        // ignore read-only document stubs
      }
    } else {
      document.documentElement.classList.remove('theme-doomsday');
      document.body?.classList?.remove('theme-doomsday');
      dom.doomsdayBanner?.classList.add('hidden');
      if (dom.metaThemeColor) dom.metaThemeColor.setAttribute('content', '#e50914');
      try {
        document.title = 'Karur Cinemas Ticket Tracker';
      } catch {
        // ignore read-only document stubs
      }
    }
  }

  function formatPriceValue(val) {
    const num = Number(val);
    if (!Number.isFinite(num) || num <= 0) return null;
    return Math.round(num * 100) / 100;
  }

  function formatPriceRange(priceRange) {
    if (!priceRange || typeof priceRange !== 'object') return '';
    const min = formatPriceValue(priceRange.min);
    const maxRaw = formatPriceValue(priceRange.max);
    if (min === null) return '';
    if (maxRaw === null || maxRaw === min) return `₹${min}`;
    const low = Math.min(min, maxRaw);
    const high = Math.max(min, maxRaw);
    return low === high ? `₹${low}` : `₹${low}–₹${high}`;
  }

  function getTheaterPriceRange(item, theater) {
    if (!item || !theater || !item.theaterPrices || typeof item.theaterPrices !== 'object') {
      return null;
    }
    const target = String(theater).trim().toLowerCase();
    for (const [key, range] of Object.entries(item.theaterPrices)) {
      if (String(key).trim().toLowerCase() === target && range) {
        return range;
      }
    }
    if (target === 'thinnappa 1' || target === 'thinnappa 2') {
      for (const [key, range] of Object.entries(item.theaterPrices)) {
        if (String(key).trim().toLowerCase() === 'thinnappa' && range) {
          return range;
        }
      }
    }
    return null;
  }

  function getCardPriceRange(item) {
    if (selectedTheater && selectedTheater !== 'all') {
      const theaterRange = getTheaterPriceRange(item, selectedTheater);
      if (theaterRange) return theaterRange;
    }
    return item?.priceRange || null;
  }

  function updateSseStatus(connected) {
    sseConnected = Boolean(connected);
    if (dom.liveStreamPill) {
      dom.liveStreamPill.classList.toggle('is-connected', sseConnected);
    }
    if (dom.liveStreamLabel) {
      dom.liveStreamLabel.textContent = sseConnected ? 'Live Stream' : 'Live Radar';
    }
  }

  function getTabOpenings(openings, tab) {
    if (tab === 'new') return openings.filter((item) => isItemNewActive(item));
    if (tab === 'soon') return openings.filter((item) => Boolean(item.isComingSoon));
    return openings.filter((item) => !item.isComingSoon);
  }

  function filterOpenings(openings, tab) {
    let list = getTabOpenings(openings, tab);

    if (selectedTheater && selectedTheater !== 'all') {
      const target = selectedTheater.toLowerCase();
      list = list.filter((item) =>
        getItemCanonicalTheaters(item, 'theaters').some((t) => t.toLowerCase() === target)
      );
    }

    return list;
  }

  function normalizeUrlValue(raw, fallbackUrl = WEBSITE_URL) {
    const candidate = raw ? String(raw).trim() : '';
    if (!candidate) return fallbackUrl;
    try {
      const parsed = new URL(candidate, WEBSITE_URL);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
        if (host === 'karurcinemas.com' && parsed.pathname === '/' && !parsed.search && !parsed.hash) {
          return WEBSITE_URL;
        }
        return parsed.href;
      }
    } catch {
      // Fall back if a stored URL is malformed.
    }
    return fallbackUrl;
  }

  function getBookingUrl(item) {
    const raw = (item && (item.bookingUrl || item.link)) || WEBSITE_URL;
    return normalizeUrlValue(raw, WEBSITE_URL);
  }

  function isBareThinnappaText(text) {
    const source = String(text || '');
    return /\bthinnappa\b/i.test(source) && !THINNAPPA_1_REGEX.test(source) && !THINNAPPA_2_REGEX.test(source);
  }

  function matchCanonicalTheater(text, fallbackScreen = '') {
    const source = String(text || '');
    if (!source) return '';
    if (/\bpon[\s_-]*amutha\b/i.test(source)) return 'PonAmutha';
    const withoutPon = source.replace(/\bpon[\s_-]*amutha\b/gi, ' ');
    if (THINNAPPA_1_REGEX.test(withoutPon)) return 'Thinnappa 1';
    if (THINNAPPA_2_REGEX.test(withoutPon)) return 'Thinnappa 2';
    if (/\bthinnappa\b/i.test(withoutPon)) {
      const hint = String(fallbackScreen || '');
      if (THINNAPPA_2_REGEX.test(hint) || BARE_THINNAPPA_SCREEN_2_HINT.test(hint)) {
        return 'Thinnappa 2';
      }
      if (THINNAPPA_1_REGEX.test(hint) || BARE_THINNAPPA_SCREEN_1_HINT.test(hint)) {
        return 'Thinnappa 1';
      }
      return 'Thinnappa 1';
    }
    const list = [
      { name: 'Ajantha', regex: /\bajantha\b/i },
      { name: 'Ellora', regex: /\bellora\b/i },
      { name: 'Amutha', regex: /\bamutha\b/i },
      { name: 'Kalaiarangam', regex: /\bkalaiarangam\b/i },
      { name: 'Kavithalaya', regex: /\bkavithalaya\b/i },
    ];
    for (const entry of list) {
      if (entry.regex.test(withoutPon)) return entry.name;
    }
    return '';
  }

  function formatScreenButtonLabels(rawTheater, rawScreen) {
    const rawTheaterStr = String(rawTheater || '').trim();
    const screenStr = String(rawScreen || '').trim();
    const theater = isBareThinnappaText(rawTheaterStr)
      ? matchCanonicalTheater(screenStr) || matchCanonicalTheater(rawTheaterStr, screenStr)
      : matchCanonicalTheater(rawTheaterStr, screenStr) ||
        matchCanonicalTheater(screenStr) ||
        rawTheaterStr ||
        screenStr ||
        'Karur Cinemas';
    if (!screenStr) {
      return { theater, meta: '' };
    }
    const escapedTheater = theater.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    let meta = screenStr.replace(/\bpon[\s_-]*amutha\b/gi, '');
    if (theater === 'Thinnappa 1' || theater === 'Thinnappa 2') {
      meta = meta
        .replace(/\bthinnappa(?:[\s_-]*(?:screen|audi|scr))?[\s_-]*(?:s)?[12]?\b/gi, '')
        .replace(/^(?:screen|audi|scr)[\s_-]*[12]\b/i, '');
    } else {
      meta = meta.replace(new RegExp(`\\b${escapedTheater}\\b`, 'i'), '');
    }
    meta = meta
      .replace(/^[\s\-:•,|]+|[\s\-:•,|]+$/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (/^screen$/i.test(meta)) meta = '';
    return { theater, meta };
  }

  function getItemCanonicalTheaters(item, field = 'theaters') {
    const rawList = Array.isArray(item?.[field]) ? item[field] : [];
    const out = [];
    let resolvedLegacyThinnappa = null;
    const getLegacyThinnappaScreens = () => {
      if (resolvedLegacyThinnappa) return resolvedLegacyThinnappa;
      const found = [];
      for (const entry of getScreenEntries(item)) {
        if (
          (entry.theater === 'Thinnappa 1' || entry.theater === 'Thinnappa 2') &&
          !found.includes(entry.theater)
        ) {
          found.push(entry.theater);
        }
      }
      resolvedLegacyThinnappa = found.length > 0 ? found : ['Thinnappa 1'];
      return resolvedLegacyThinnappa;
    };

    for (const raw of rawList) {
      const str = String(raw || '').trim();
      if (!str) continue;
      if (isBareThinnappaText(str)) {
        for (const t of getLegacyThinnappaScreens()) {
          if (!out.includes(t)) out.push(t);
        }
        continue;
      }
      const canonical = matchCanonicalTheater(str) || str;
      if (!out.includes(canonical)) out.push(canonical);
    }
    return out;
  }

  function getScreenEntries(item) {
    const defaultUrl = getBookingUrl(item);
    const entries = [];
    const seenKeys = new Set();

    const addEntry = (rawTheater, rawScreen, rawUrl) => {
      const { theater, meta } = formatScreenButtonLabels(rawTheater, rawScreen);
      const bookingUrl = normalizeUrlValue(rawUrl, defaultUrl);
      const numMatch = `${rawScreen || ''} ${meta}`.match(
        /\b(?:screen|audi)[\s_-]*(\d+)\b|\bs(\d+)\b/i
      );
      const screenNum = numMatch ? numMatch[1] || numMatch[2] : '';
      const baseKey =
        theater === 'Thinnappa 1' || theater === 'Thinnappa 2'
          ? theater.toLowerCase()
          : `${theater.toLowerCase()}${screenNum ? `::screen-${screenNum}` : ''}`;
      if (!baseKey) return;
      const existing = entries.find((e) => e._key === baseKey);
      if (existing) {
        if (existing.bookingUrl === bookingUrl) return;
        const urlKey = `${baseKey}::${bookingUrl}`;
        if (seenKeys.has(urlKey)) return;
        seenKeys.add(urlKey);
        entries.push({ theater, meta, bookingUrl, _key: urlKey });
        return;
      }
      seenKeys.add(baseKey);
      entries.push({ theater, meta, bookingUrl, _key: baseKey });
    };

    if (Array.isArray(item?.screenLinks) && item.screenLinks.length > 0) {
      for (const linkEntry of item.screenLinks) {
        if (!linkEntry) continue;
        addEntry(linkEntry.theater, linkEntry.screen, linkEntry.bookingUrl || linkEntry.link);
      }
    }

    if (entries.length === 0 && Array.isArray(item?.screens) && item.screens.length > 0) {
      for (const rawScreen of item.screens) {
        for (const seg of String(rawScreen || '').split(/\s*[,;|&]+\s*|\s+\/\s+/)) {
          const cleanSeg = seg.trim();
          if (!cleanSeg) continue;
          const inferredTheater = matchCanonicalTheater(cleanSeg);
          addEntry(
            inferredTheater || (Array.isArray(item?.theaters) && item.theaters.length === 1 ? item.theaters[0] : ''),
            cleanSeg,
            defaultUrl
          );
        }
      }
    }

    if (entries.length === 0 && Array.isArray(item?.theaters) && item.theaters.length > 0) {
      for (const t of item.theaters) {
        addEntry(t, t, defaultUrl);
      }
    }

    if (entries.length === 0) {
      entries.push({ theater: 'Karur Cinemas', meta: '', bookingUrl: defaultUrl });
    }

    return entries.map(({ _key, ...rest }) => rest);
  }

  function createMovieCard(item) {
    const isLive = Boolean(item.isLive);
    const isComingSoon = Boolean(item.isComingSoon);
    const newActive = isItemNewActive(item);
    const doomsday = Boolean(item.isDoomsday || isDoomsdayTitle(item.title));
    const releaseLabel = formatReleaseDate(item.releaseDate);
    const isUnscheduledSoon =
      isComingSoon &&
      (!Array.isArray(item.theaters) || item.theaters.length === 0) &&
      (!Array.isArray(item.screenLinks) || item.screenLinks.length === 0);
    const screenEntries = isUnscheduledSoon
      ? [
          {
            theater: releaseLabel ? `Release: ${releaseLabel}` : 'Coming Soon',
            meta: 'View on karurcinemas.com',
            bookingUrl: getBookingUrl(item),
          },
        ]
      : getScreenEntries(item);

    const card = document.createElement('article');
    card.className = `movie-card${doomsday ? ' card-doomsday' : ''}${
      !isLive ? ' card-archived' : ''
    }`;

    const posterWrap = document.createElement('div');
    posterWrap.className = 'poster-wrap';

    const img = document.createElement('img');
    img.className = 'poster-img';
    img.alt = `${item.title || 'Movie'} poster`;
    img.loading = 'lazy';
    img.src = item.poster || FALLBACK_POSTER;
    img.addEventListener('error', () => {
      if (img.src !== FALLBACK_POSTER) img.src = FALLBACK_POSTER;
    });
    posterWrap.appendChild(img);
    card.appendChild(posterWrap);

    const body = document.createElement('div');
    body.className = 'card-body';

    const titleEl = document.createElement('h2');
    titleEl.className = 'movie-title';
    titleEl.textContent = item.title || 'Karur Cinemas Release';
    body.appendChild(titleEl);

    const badges = document.createElement('div');
    badges.className = 'card-badges';

    if (!item.isLive) {
      const archiveBadge = document.createElement('span');
      archiveBadge.className = 'badge badge-archive';
      archiveBadge.textContent = 'Archived';
      badges.appendChild(archiveBadge);
    } else if (isComingSoon) {
      const soonBadge = document.createElement('span');
      soonBadge.className = 'badge badge-soon';
      soonBadge.textContent = 'Coming Soon';
      badges.appendChild(soonBadge);
    }

    const cardPriceRange = getCardPriceRange(item);
    const priceText = formatPriceRange(cardPriceRange);
    if (priceText) {
      const rateBadge = document.createElement('span');
      rateBadge.className = 'badge rate-highlight';
      rateBadge.textContent = `Rate: ${priceText}`;
      badges.appendChild(rateBadge);
    }

    body.appendChild(badges);

    if (isComingSoon && releaseLabel) {
      const soonDetailEl = document.createElement('p');
      soonDetailEl.className = 'screen-detail';
      soonDetailEl.textContent = `Release: ${releaseLabel}`;
      body.appendChild(soonDetailEl);
    }

    if (isDetectedTimeActive(item)) {
      const detectedEl = document.createElement('p');
      detectedEl.className = 'detected-time';
      const relative = formatRelativeTime(item.detectedAt);
      detectedEl.textContent = `Detected: ${formatTimestamp(item.detectedAt)}${relative ? ` (${relative})` : ''}`;
      body.appendChild(detectedEl);
    }

    const footer = document.createElement('div');
    footer.className = 'card-footer';

    const screenActions = document.createElement('div');
    screenActions.className = `screen-actions ${
      screenEntries.length > 1 ? 'screen-actions-multi' : 'screen-actions-single'
    }`;
    const newTheaterSet = new Set(getItemCanonicalTheaters(item, 'newTheaters'));

    for (const entry of screenEntries) {
      const isNewScreen = isLive && newActive && newTheaterSet.has(entry.theater);
      const screenBtn = document.createElement(isLive ? 'a' : 'div');
      screenBtn.className = `screen-btn${
        screenEntries.length === 1 ? ' screen-btn-single' : ' screen-btn-multi'
      }${isNewScreen ? ' screen-btn-new' : ''}${!isLive ? ' screen-btn-closed' : ''}`;
      screenBtn.dataset.theater = entry.theater;

      if (isLive) {
        screenBtn.href = entry.bookingUrl;
        screenBtn.target = '_blank';
        screenBtn.rel = 'noopener noreferrer';
        screenBtn.setAttribute(
          'aria-label',
          `${entry.theater}${entry.meta ? ` (${entry.meta})` : ''} — ${item.title || 'Movie'}`
        );
      } else {
        screenBtn.setAttribute('aria-disabled', 'true');
        screenBtn.setAttribute(
          'aria-label',
          `${entry.theater}${entry.meta ? ` (${entry.meta})` : ''} — Bookings Closed`
        );
      }

      const infoWrap = document.createElement('span');
      infoWrap.className = 'screen-btn-info';

      const dot = document.createElement('span');
      dot.className = 'screen-btn-dot';
      dot.setAttribute('aria-hidden', 'true');
      infoWrap.appendChild(dot);

      const labels = document.createElement('span');
      labels.className = 'screen-btn-labels';

      const nameSpan = document.createElement('span');
      nameSpan.className = 'screen-btn-name';
      nameSpan.textContent = entry.theater;
      labels.appendChild(nameSpan);

      const metaText = isLive
        ? entry.meta || (entry.bookingUrl === WEBSITE_URL ? 'Open karurcinemas.com' : '')
        : 'Bookings Closed';
      if (metaText) {
        const metaSpan = document.createElement('span');
        metaSpan.className = 'screen-btn-meta';
        metaSpan.textContent = metaText;
        labels.appendChild(metaSpan);
      }

      infoWrap.appendChild(labels);
      screenBtn.appendChild(infoWrap);

      if (isLive) {
        if (!isUnscheduledSoon && screenEntries.length > 1) {
          const baseMin = formatPriceValue(item.priceRange?.min);
          const baseMax = formatPriceValue(item.priceRange?.max);
          if (baseMin !== null && baseMax !== null && baseMin !== baseMax) {
            const entryPriceText = formatPriceRange(getTheaterPriceRange(item, entry.theater));
            if (entryPriceText) {
              const rateSpan = document.createElement('span');
              rateSpan.className = 'screen-btn-rate';
              rateSpan.textContent = entryPriceText;
              screenBtn.appendChild(rateSpan);
            }
          }
        }
        const arrow = document.createElement('span');
        arrow.className = 'screen-btn-arrow';
        arrow.setAttribute('aria-hidden', 'true');
        arrow.textContent = '↗';
        screenBtn.appendChild(arrow);
      } else {
        const closedTag = document.createElement('span');
        closedTag.className = 'screen-btn-status';
        closedTag.textContent = 'Closed';
        screenBtn.appendChild(closedTag);
      }

      screenActions.appendChild(screenBtn);
    }

    footer.appendChild(screenActions);
    body.appendChild(footer);
    card.appendChild(body);

    return card;
  }

  function loadPinnedTheaters() {
    try {
      const raw = localStorage.getItem(PINNED_THEATERS_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      const valid = [];
      const seen = new Set();
      for (const entry of parsed) {
        const rawEntry = String(entry || '').trim();
        if (!rawEntry) continue;
        if (isBareThinnappaText(rawEntry)) {
          for (const splitName of ['Thinnappa 1', 'Thinnappa 2']) {
            if (!seen.has(splitName)) {
              seen.add(splitName);
              valid.push(splitName);
            }
          }
          continue;
        }
        const canonical = matchCanonicalTheater(rawEntry) || rawEntry;
        if (canonical && KARUR_THEATERS.includes(canonical) && !seen.has(canonical)) {
          seen.add(canonical);
          valid.push(canonical);
        }
      }
      return valid;
    } catch {
      return [];
    }
  }

  function savePinnedTheaters() {
    try {
      if (pinnedTheaters.length > 0) {
        localStorage.setItem(PINNED_THEATERS_KEY, JSON.stringify(pinnedTheaters));
      } else {
        localStorage.removeItem(PINNED_THEATERS_KEY);
      }
    } catch {
      // ignore storage quota errors
    }
  }

  function getOrderedTheaters() {
    if (!pinnedTheaters.length) return KARUR_THEATERS;
    const pinnedSet = new Set(pinnedTheaters);
    const orderedPinned = pinnedTheaters.filter((t) => KARUR_THEATERS.includes(t));
    const unpinned = KARUR_THEATERS.filter((t) => !pinnedSet.has(t));
    return [...orderedPinned, ...unpinned];
  }

  function clearSuppressedClickSoon(delayMs = 350) {
    clearTimeout(suppressResetTimer);
    suppressResetTimer = setTimeout(() => {
      suppressNextBarClick = false;
    }, delayMs);
  }

  function resetSuppressedClickNow() {
    clearTimeout(suppressResetTimer);
    suppressNextBarClick = false;
  }

  function togglePinnedTheater(theater) {
    if (!theater || theater === 'all') return;
    const isCurrentlyPinned = pinnedTheaters.includes(theater);
    const nowPinned = !isCurrentlyPinned;
    pinnedTheaters = nowPinned
      ? [...pinnedTheaters, theater]
      : pinnedTheaters.filter((t) => t !== theater);
    savePinnedTheaters();

    try {
      if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
        navigator.vibrate(30);
      }
    } catch {
      // ignore vibration errors
    }

    renderTheaterFilterBar(currentData.openings, { scrollToStart: nowPinned });
    showToast(
      nowPinned
        ? `Pinned ${theater} to front • Long press again to unpin`
        : `Unpinned ${theater}`
    );
  }

  function attachLongPressHandlers(btn, theater) {
    let pressTimer = null;
    let feedbackTimer = null;
    let pressing = false;
    let triggered = false;
    let lastPointerType = '';
    let startX = 0;
    let startY = 0;

    const cleanup = () => {
      clearTimeout(pressTimer);
      clearTimeout(feedbackTimer);
      pressTimer = null;
      feedbackTimer = null;
      pressing = false;
      btn.classList.remove('is-pressing');
      if (cancelActiveLongPress === cleanup) {
        cancelActiveLongPress = null;
      }
    };

    const begin = (clientX, clientY) => {
      resetSuppressedClickNow();
      cancelActiveLongPress?.();
      pressing = true;
      triggered = false;
      startX = Number(clientX) || 0;
      startY = Number(clientY) || 0;
      cancelActiveLongPress = cleanup;

      feedbackTimer = setTimeout(() => {
        if (pressing) {
          btn.classList.add('is-pressing');
        }
      }, LONG_PRESS_FEEDBACK_MS);

      pressTimer = setTimeout(() => {
        if (!pressing) return;
        triggered = true;
        suppressNextBarClick = true;
        clearTimeout(suppressResetTimer);
        suppressResetTimer = setTimeout(() => {
          suppressNextBarClick = false;
        }, typeof document.addEventListener === 'function' ? 15000 : 1500);
        cleanup();
        togglePinnedTheater(theater);
      }, LONG_PRESS_MS);
    };

    const maybeCancelOnMove = (clientX, clientY) => {
      if (!pressing) return;
      const dx = (Number(clientX) || 0) - startX;
      const dy = (Number(clientY) || 0) - startY;
      if (Math.hypot(dx, dy) > LONG_PRESS_MOVE_THRESHOLD_PX) {
        cleanup();
      }
    };

    const finish = () => {
      if (triggered) {
        clearSuppressedClickSoon(350);
        triggered = false;
      }
      cleanup();
    };

    btn.addEventListener('pointerdown', (e) => {
      lastPointerType = e?.pointerType || '';
      if (e && e.pointerType === 'mouse' && e.button !== undefined && e.button !== 0) return;
      begin(e?.clientX, e?.clientY);
    });
    btn.addEventListener('pointermove', (e) => {
      maybeCancelOnMove(e?.clientX, e?.clientY);
    });
    btn.addEventListener('pointerup', finish);
    btn.addEventListener('pointercancel', cleanup);

    if (typeof PointerEvent === 'undefined') {
      btn.addEventListener('touchstart', (e) => {
        lastPointerType = 'touch';
        const touch = e?.touches?.[0];
        begin(touch?.clientX, touch?.clientY);
      });
      btn.addEventListener('touchmove', (e) => {
        const touch = e?.touches?.[0];
        maybeCancelOnMove(touch?.clientX, touch?.clientY);
      });
      btn.addEventListener('touchend', finish);
      btn.addEventListener('touchcancel', cleanup);

      btn.addEventListener('mousedown', (e) => {
        lastPointerType = 'mouse';
        if (e && e.button !== undefined && e.button !== 0) return;
        begin(e?.clientX, e?.clientY);
      });
      btn.addEventListener('mousemove', (e) => {
        maybeCancelOnMove(e?.clientX, e?.clientY);
      });
      btn.addEventListener('mouseup', finish);
      btn.addEventListener('mouseleave', cleanup);
    }

    btn.addEventListener('contextmenu', (e) => {
      if (
        pressing ||
        triggered ||
        suppressNextBarClick ||
        (lastPointerType && lastPointerType !== 'mouse')
      ) {
        e?.preventDefault?.();
      }
    });

    btn.addEventListener('keydown', (e) => {
      if (e && (e.key === 'p' || e.key === 'P') && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault?.();
        togglePinnedTheater(theater);
      }
    });
  }

  function renderTheaterFilterBar(openings, options = {}) {
    if (!dom.theaterFilterBar) return;
    cancelActiveLongPress?.();
    const prevScrollLeft = Number(dom.theaterFilterBar.scrollLeft) || 0;
    dom.theaterFilterBar.innerHTML = '';

    const counts = new Map();
    const newByTheater = new Set();
    for (const t of KARUR_THEATERS) counts.set(t, 0);

    for (const item of openings) {
      const itemNew = isItemNewActive(item);
      const newSet = new Set(getItemCanonicalTheaters(item, 'newTheaters'));
      for (const canonical of getItemCanonicalTheaters(item, 'theaters')) {
        if (counts.has(canonical)) {
          counts.set(canonical, counts.get(canonical) + 1);
        }
        if (itemNew && newSet.has(canonical)) {
          newByTheater.add(canonical);
        }
      }
    }

    const pinnedSet = new Set(pinnedTheaters);
    const frag = document.createDocumentFragment();
    const makeChip = (label, value, count, hasNew, isLiveTheater, isPinned) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      const active = selectedTheater === value;
      btn.className = `theater-filter-btn${active ? ' active' : ''}${hasNew ? ' has-new' : ''}${
        isLiveTheater ? ' has-live' : ''
      }${isPinned ? ' is-pinned' : ''}`;
      btn.dataset.theater = value;

      if (value !== 'all') {
        btn.dataset.pinned = isPinned ? 'true' : 'false';
        btn.title = isPinned
          ? 'Pinned • Tap to filter • Long press to unpin'
          : 'Tap to filter • Long press to pin first';
        btn.setAttribute(
          'aria-label',
          isPinned
            ? `${label} (${count}), pinned. Long press to unpin`
            : `${label} (${count}). Long press to pin`
        );

        const dot = document.createElement('span');
        dot.className = 'tf-dot';
        dot.setAttribute('aria-hidden', 'true');
        btn.appendChild(dot);

        if (isPinned) {
          const pinIcon = document.createElement('span');
          pinIcon.className = 'tf-pin-icon';
          pinIcon.setAttribute('aria-hidden', 'true');
          pinIcon.innerHTML =
            '<svg viewBox="0 0 16 16" width="12" height="12" fill="currentColor" aria-hidden="true">' +
            '<path d="M9.828.722a.5.5 0 0 1 .354.146l4.95 4.95a.5.5 0 0 1 0 .707c-.48.48-1.072.588-1.503.588-.177 0-.335-.018-.46-.039l-3.134 3.134a5.927 5.927 0 0 1 .16 1.013c.046.702-.032 1.687-.72 2.375a.5.5 0 0 1-.707 0l-2.829-2.828-3.182 3.182c-.195.195-1.219.902-1.414.707-.195-.195.512-1.22.707-1.414l3.182-3.182-2.828-2.829a.5.5 0 0 1 0-.707c.688-.688 1.673-.767 2.375-.72a5.922 5.922 0 0 1 1.013.16l3.134-3.133a2.772 2.772 0 0 1-.04-.461c0-.43.108-1.022.589-1.503a.5.5 0 0 1 .353-.146z"/>' +
            '</svg>';
          btn.appendChild(pinIcon);
        }
      }

      const textSpan = document.createElement('span');
      textSpan.textContent = label;
      btn.appendChild(textSpan);

      const countSpan = document.createElement('span');
      countSpan.className = 'tf-count';
      countSpan.textContent = String(count);
      btn.appendChild(countSpan);

      btn.addEventListener('click', (e) => {
        if (suppressNextBarClick) {
          resetSuppressedClickNow();
          e?.preventDefault?.();
          return;
        }
        selectedTheater = value === selectedTheater && value !== 'all' ? 'all' : value;
        render(currentData, { fromNetwork: false });
      });

      if (value !== 'all') {
        attachLongPressHandlers(btn, value);
      }

      return btn;
    };

    frag.appendChild(makeChip('All Theaters', 'all', openings.length, false, openings.length > 0, false));
    for (const theater of getOrderedTheaters()) {
      const count = counts.get(theater) || 0;
      frag.appendChild(
        makeChip(theater, theater, count, newByTheater.has(theater), count > 0, pinnedSet.has(theater))
      );
    }
    dom.theaterFilterBar.appendChild(frag);

    if (prevScrollLeft > 0) {
      dom.theaterFilterBar.scrollLeft = prevScrollLeft;
    }
    if (options.scrollToStart) {
      if (typeof dom.theaterFilterBar.scrollTo === 'function') {
        dom.theaterFilterBar.scrollTo({ left: 0, behavior: 'smooth' });
      } else {
        dom.theaterFilterBar.scrollLeft = 0;
      }
    }
  }

  function syncKnownOpeningsSnapshot(openings, detectMissed) {
    const missedReleases = [];
    const nextSnapshot = new Map();

    for (const item of openings || []) {
      if (!item || item.isComingSoon) continue;
      const key = item.id || String(item.title || '').toLowerCase();
      if (!key) continue;
      const theaters = getItemCanonicalTheaters(item, 'theaters');
      const theaterSet = new Set(theaters);
      nextSnapshot.set(key, theaterSet);

      if (detectMissed && hasBaselineSynced && isItemNewActive(item)) {
        const prevSet = knownNewTheatersByMovie.get(key);
        const addedTheaters = prevSet
          ? theaters.filter((t) => !prevSet.has(t))
          : theaters;
        if (!prevSet || addedTheaters.length > 0) {
          const itemNewTheaters = getItemCanonicalTheaters(item, 'newTheaters');
          const reportTheaters =
            addedTheaters.length > 0
              ? addedTheaters
              : itemNewTheaters.length > 0
                ? itemNewTheaters
                : theaters;
          missedReleases.push({
            id: item.id || key,
            title: item.title || 'Karur Cinemas Release',
            addedTheaters: reportTheaters,
            isDoomsday: Boolean(item.isDoomsday || isDoomsdayTitle(item.title)),
            isComingSoon: false,
            eventType: 'tickets-open',
            releaseDate: item.releaseDate || null,
            bookingUrl: getBookingUrl(item),
            detectedAt: item.detectedAt || '',
          });
        }
      }
    }

    knownNewTheatersByMovie.clear();
    for (const [k, set] of nextSnapshot.entries()) {
      knownNewTheatersByMovie.set(k, set);
    }
    hasBaselineSynced = true;
    return missedReleases;
  }

  function render(data, options = {}) {
    const rawOpenings = Array.isArray(data?.openings) ? data.openings : [];
    const openings = rawOpenings.filter(isItemActive);

    if (options.fromNetwork) {
      const missedReleases = syncKnownOpeningsSnapshot(
        openings,
        Boolean(options.detectMissedReleases)
      );
      if (missedReleases.length > 0) {
        handleNewReleasesDetected(missedReleases, {
          triggerLocalNotification: !hasLocalPushSubscription,
        });
      }
    }

    currentData = {
      lastChecked: data?.lastChecked || null,
      doomsdayThemeUntil: data?.doomsdayThemeUntil || null,
      openings,
    };

    const runningCount = openings.filter((o) => !o.isComingSoon).length;
    const newCount = openings.filter((o) => isItemNewActive(o)).length;
    const soonCount = openings.filter((o) => Boolean(o.isComingSoon)).length;

    if (dom.countAll) dom.countAll.textContent = String(runningCount);
    if (dom.countNew) dom.countNew.textContent = String(newCount);
    if (dom.countSoon) dom.countSoon.textContent = String(soonCount);

    const newTabBtn = dom.tabButtons.find((btn) => btn.dataset.tab === 'new');
    if (newTabBtn) {
      newTabBtn.classList.toggle('tab-has-new', newCount > 0);
    }
    const soonTabBtn = dom.tabButtons.find((btn) => btn.dataset.tab === 'soon');
    if (soonTabBtn) {
      soonTabBtn.classList.toggle('tab-has-soon', soonCount > 0);
    }

    if (dom.lastCheckedText) {
      dom.lastCheckedText.textContent = currentData.lastChecked
        ? `Last Checked: ${formatTimestamp(currentData.lastChecked)}`
        : 'Last Checked: Syncing baseline';
    }

    renderTheaterFilterBar(getTabOpenings(openings, activeTab));
    updateDoomsdayTheme(openings, data?.doomsdayThemeUntil);

    const visible = filterOpenings(openings, activeTab);
    dom.cardsGrid.innerHTML = '';

    if (visible.length === 0) {
      dom.emptyState.classList.remove('hidden');
      if (selectedTheater !== 'all') {
        dom.emptyState.textContent =
          'No movies match the selected theater filter. Clear filter to see all listings.';
      } else if (activeTab === 'new') {
        dom.emptyState.textContent =
          'No new movie releases detected yet. Monitoring live...';
      } else if (activeTab === 'soon') {
        dom.emptyState.textContent =
          'No coming soon movies listed yet on https://karurcinemas.com.';
      } else {
        dom.emptyState.textContent =
          'No movies are currently running on https://karurcinemas.com.';
      }
      return;
    }

    dom.emptyState.classList.add('hidden');
    const frag = document.createDocumentFragment();
    for (const item of visible) {
      frag.appendChild(createMovieCard(item));
    }
    dom.cardsGrid.appendChild(frag);
  }

  function urlBase64ToUint8Array(base64String) {
    const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
    const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
    const rawData = window.atob(base64);
    const outputArray = new Uint8Array(rawData.length);
    for (let i = 0; i < rawData.length; i += 1) {
      outputArray[i] = rawData.charCodeAt(i);
    }
    return outputArray;
  }

  async function fetchStatus(options = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const res = await fetch('/api/status', {
        cache: 'no-store',
        signal: controller.signal,
      });
      if (!res.ok) return null;
      const data = await res.json();
      if (data && data.ok) {
        try {
          localStorage.setItem(CACHE_KEY, JSON.stringify(data));
        } catch {
          // ignore storage quota limits
        }
        render(data, {
          fromNetwork: true,
          detectMissedReleases: Boolean(options.detectMissedReleases),
        });
        return data;
      }
    } catch {
      // Silently preserve rendered state and retry on the next poll.
    } finally {
      clearTimeout(timer);
    }
    return null;
  }

  function getInitialTabFromUrl() {
    try {
      const params = new URLSearchParams(window.location?.search || '');
      const tab = String(params.get('tab') || '').trim().toLowerCase();
      if (tab === 'new' || tab === 'soon' || tab === 'all') {
        return tab;
      }
    } catch {
      // ignore invalid URL search params
    }
    return 'all';
  }

  function syncTabButtonsDom(targetTab) {
    for (const btn of dom.tabButtons) {
      const isSelected = (btn.dataset.tab || 'all') === targetTab;
      btn.classList.toggle('active', isSelected);
      btn.setAttribute('aria-selected', String(isSelected));
    }
  }

  function setActiveTab(tab, options = {}) {
    const targetTab = tab === 'new' || tab === 'soon' || tab === 'all' ? tab : 'all';
    activeTab = targetTab;
    syncTabButtonsDom(targetTab);
    if (options.syncUrl !== false && typeof window.history?.replaceState === 'function') {
      try {
        const nextUrl = targetTab === 'all' ? '/' : `/?tab=${encodeURIComponent(targetTab)}`;
        window.history.replaceState(null, '', nextUrl);
      } catch {
        // ignore history API errors
      }
    }
    render(currentData, { fromNetwork: false });
  }

  function resolveTabFromNotificationData(data) {
    const explicitTab = String(data?.tab || '').trim().toLowerCase();
    if (explicitTab === 'new' || explicitTab === 'soon' || explicitTab === 'all') {
      return explicitTab;
    }
    if (data?.url) {
      try {
        const parsed = new URL(data.url, window.location?.origin || 'http://localhost');
        const paramTab = String(parsed.searchParams.get('tab') || '').trim().toLowerCase();
        if (paramTab === 'new' || paramTab === 'soon' || paramTab === 'all') {
          return paramTab;
        }
      } catch {
        // ignore invalid URL
      }
    }
    return 'new';
  }

  async function showBrowserNotification(title, options) {
    if (!('Notification' in window) || Notification.permission !== 'granted') return;
    try {
      const reg =
        'serviceWorker' in navigator && navigator.serviceWorker?.ready
          ? await Promise.race([
              navigator.serviceWorker.ready,
              new Promise((resolve) => setTimeout(() => resolve(null), 1000)),
            ])
          : null;
      if (reg && reg.showNotification) {
        await reg.showNotification(title, options);
        return;
      }
    } catch {
      // Fall back to Notification constructor if Service Worker showNotification is unavailable.
    }
    try {
      const notif = new Notification(title, options);
      notif.onclick = () => {
        try {
          window.focus?.();
          const targetTab = resolveTabFromNotificationData(options?.data);
          selectedTheater = 'all';
          setActiveTab(targetTab);
          notif.close?.();
        } catch {
          // ignore click errors
        }
      };
    } catch {
      // Ignore environments where window.Notification constructor is disallowed.
    }
  }

  function triggerLocalReleaseNotification(release) {
    if (!release) return;
    const theatersList = Array.isArray(release.addedTheaters) ? release.addedTheaters : [];
    const eventType = release.eventType || 'tickets-open';
    const releaseKey = `${release.id || release.title || ''}::${eventType}::${theatersList.join(',')}::${release.detectedAt || ''}`;
    if (notifiedReleaseKeys.has(releaseKey)) return;
    notifiedReleaseKeys.add(releaseKey);

    if (!('Notification' in window) || Notification.permission !== 'granted') return;

    const title = release.title || 'Karur Cinemas Release';
    const theaterText = theatersList.length > 0 ? theatersList.join(', ') : 'Karur Cinemas';
    const soonMode =
      eventType === 'coming-soon-added' ||
      eventType === 'coming-soon-updated' ||
      (Boolean(release.isComingSoon) && theatersList.length === 0);
    const targetTab = soonMode ? 'soon' : 'new';
    const targetUrl = `/?tab=${targetTab}`;
    const notifData = { url: targetUrl, tab: targetTab, movieId: release.id || '' };
    localBatchSeq = (localBatchSeq + 1) % 1000000;
    const batchId = `${Date.now()}-${localBatchSeq}`;

    if (release.isDoomsday) {
      for (let i = 1; i <= 5; i += 1) {
        showBrowserNotification(`🚨 URGENT (${i}/5): ${title} — Bookings LIVE!`, {
          body: `${title} open at ${theaterText} in Karur! Tap to view in New Updates.`,
          icon: '/icons/icon-192.png',
          badge: '/icons/icon-192.png',
          tag: `doomsday-release-${batchId}-${i}`,
          renotify: true,
          requireInteraction: true,
          vibrate: [250, 100, 250, 100, 350],
          data: notifData,
        });
      }
      return;
    }

    if (soonMode) {
      const isUpdate = eventType === 'coming-soon-updated';
      const releaseLabel = formatReleaseDate(release.releaseDate);
      const fieldsList =
        Array.isArray(release.updatedFields) && release.updatedFields.length > 0
          ? release.updatedFields.join(', ')
          : '';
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

      showBrowserNotification(
        isUpdate ? `🔔 Coming Soon Updated: ${title}` : `🗓️ Coming Soon: ${title}`,
        {
          body: parts.join(' • '),
          icon: '/icons/icon-192.png',
          badge: '/icons/icon-192.png',
          tag: `${isUpdate ? 'coming-soon-update' : 'coming-soon'}-${release.id || batchId}-${batchId}`,
          renotify: true,
          requireInteraction: false,
          data: notifData,
        }
      );
      return;
    }

    showBrowserNotification(`🎬 New Tickets Open: ${title}`, {
      body: `Now booking at ${theaterText} • Karur Cinemas`,
      icon: '/icons/icon-192.png',
      badge: '/icons/icon-192.png',
      tag: `opening-release-${release.id || batchId}-${batchId}`,
      renotify: true,
      requireInteraction: false,
      data: notifData,
    });
  }

  function handleNewReleasesDetected(newReleases, options = {}) {
    if (!Array.isArray(newReleases) || newReleases.length === 0) return;
    const summary = newReleases
      .map((item) => {
        const theaters =
          Array.isArray(item.addedTheaters) && item.addedTheaters.length > 0
            ? ` (${item.addedTheaters.join(', ')})`
            : item.eventType === 'coming-soon-updated'
              ? ' (Coming Soon updated)'
              : item.eventType === 'coming-soon-added' || item.isComingSoon
                ? ' (Coming Soon)'
                : '';
        return `${item.title || 'New Movie'}${theaters}`;
      })
      .join(' • ');
    showToast(`New update in Karur: ${summary}`);
    if (options.triggerLocalNotification) {
      for (const release of newReleases) {
        triggerLocalReleaseNotification(release);
      }
    }
  }

  function scheduleSseReconnect(delayMs = 2000) {
    if (sseReconnectTimer) return;
    sseReconnectTimer = setTimeout(() => {
      sseReconnectTimer = null;
      connectEventsStream();
    }, delayMs);
  }

  function reconnectEventsStreamNow() {
    if (typeof EventSource === 'undefined') return;
    if (eventsSource) {
      try {
        eventsSource.close();
      } catch {
        // ignore
      }
      eventsSource = null;
    }
    if (sseReconnectTimer) {
      clearTimeout(sseReconnectTimer);
      sseReconnectTimer = null;
    }
    connectEventsStream();
  }

  function connectEventsStream() {
    if (typeof EventSource === 'undefined' || eventsSource) return;
    try {
      eventsSource = new EventSource('/api/events');
      lastSseActivityAt = Date.now();
      eventsSource.onopen = () => {
        lastSseActivityAt = Date.now();
        updateSseStatus(true);
      };
      eventsSource.addEventListener('ping', () => {
        lastSseActivityAt = Date.now();
        updateSseStatus(true);
      });
      eventsSource.addEventListener('scan-update', (event) => {
        lastSseActivityAt = Date.now();
        updateSseStatus(true);
        try {
          const payload = JSON.parse(event.data);
          if (!payload || !payload.ok) return;
          try {
            localStorage.setItem(
              CACHE_KEY,
              JSON.stringify({
                ok: true,
                lastChecked: payload.lastChecked || null,
                doomsdayThemeUntil: payload.doomsdayThemeUntil || null,
                openings: payload.openings || [],
              })
            );
          } catch {
            // ignore storage quota limits
          }
          render(payload, { fromNetwork: true, detectMissedReleases: false });
          if (Number(payload.newAdded || 0) > 0 && Array.isArray(payload.newReleases)) {
            handleNewReleasesDetected(payload.newReleases, {
              triggerLocalNotification: !hasLocalPushSubscription,
            });
          }
        } catch {
          // ignore malformed event payload
        }
      });
      eventsSource.addEventListener('local-notification-fallback', (event) => {
        lastSseActivityAt = Date.now();
        try {
          const payload = JSON.parse(event.data);
          if (payload && Array.isArray(payload.newReleases)) {
            handleNewReleasesDetected(payload.newReleases, { triggerLocalNotification: true });
          }
        } catch {
          // ignore malformed event payload
        }
      });
      eventsSource.onerror = () => {
        updateSseStatus(false);
        if (eventsSource && eventsSource.readyState === 2) {
          eventsSource.close();
          eventsSource = null;
          scheduleSseReconnect(2000);
        }
      };
    } catch {
      updateSseStatus(false);
      eventsSource = null;
      scheduleSseReconnect(3000);
    }
  }

  async function runManualCheck() {
    if (!dom.checkNowBtn) return;
    dom.checkNowBtn.disabled = true;
    dom.checkNowBtn.textContent = 'Checking...';
    try {
      const res = await fetch('/api/check-now', {
        method: 'POST',
        cache: 'no-store',
      });
      const result = await res.json().catch(() => null);
      if (result && result.ok && Array.isArray(result.openings)) {
        try {
          localStorage.setItem(
            CACHE_KEY,
            JSON.stringify({
              ok: true,
              lastChecked: result.lastChecked || null,
              doomsdayThemeUntil: result.doomsdayThemeUntil || null,
              openings: result.openings,
            })
          );
        } catch {
          // ignore storage quota limits
        }
        render(result, { fromNetwork: true, detectMissedReleases: false });
      } else {
        await fetchStatus({ detectMissedReleases: false });
      }
      if (result && result.ok) {
        const added = Number(result.newAdded || 0);
        if (added > 0 && Array.isArray(result.newReleases) && result.newReleases.length > 0) {
          handleNewReleasesDetected(result.newReleases, {
            triggerLocalNotification:
              !hasLocalPushSubscription || Number(result.subscribedCount || 0) === 0,
          });
        } else {
          showToast(
            added > 0
              ? `Scan complete: ${added} new opening(s) detected!`
              : 'Scan complete: Karur Cinemas outer listings are up to date.'
          );
        }
      }
    } catch {
      showToast('Scan queued — refreshing status.');
    } finally {
      dom.checkNowBtn.disabled = false;
      dom.checkNowBtn.textContent = 'Check Now';
    }
  }

  async function ensureServiceWorker() {
    if (!('serviceWorker' in navigator)) return null;
    await navigator.serviceWorker.register('/sw.js');
    return navigator.serviceWorker.ready;
  }

  async function syncPushSubscription() {
    if (!('Notification' in window) || !('PushManager' in window)) {
      return { supported: false, subscription: null };
    }
    const reg = await ensureServiceWorker();
    if (!reg) return { supported: false, subscription: null };

    let subscription = await reg.pushManager.getSubscription();
    if (!subscription) {
      const keyRes = await fetch('/api/vapid-public-key', { cache: 'no-store' });
      const keyData = await keyRes.json();
      subscription = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(keyData.publicKey),
      });
    }

    await fetch('/api/push/subscribe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(subscription),
    });

    hasLocalPushSubscription = Boolean(subscription);
    return { supported: true, subscription };
  }

  async function updateNotificationButtonState() {
    if (!dom.enableNotificationsBtn || !('Notification' in window)) return;
    if (Notification.permission === 'granted') {
      dom.enableNotificationsBtn.textContent = 'Notifications Enabled';
    } else if (Notification.permission === 'denied') {
      dom.enableNotificationsBtn.textContent = 'Notifications Blocked';
    } else {
      dom.enableNotificationsBtn.textContent = 'Enable Notifications';
    }
  }

  async function handleEnableNotifications() {
    if (!('Notification' in window)) {
      showToast('This browser does not support Web Push notifications.');
      return;
    }

    try {
      const permission = await Notification.requestPermission();
      await updateNotificationButtonState();
      if (permission !== 'granted') {
        showToast('Please allow notifications in browser settings to receive live ticket alerts.');
        return;
      }

      const { supported } = await syncPushSubscription();
      if (supported) {
        showToast('Notifications enabled! You will receive instant Karur Cinemas alerts.');
      } else {
        showToast('Notification permission granted.');
      }
    } catch {
      if ('Notification' in window && Notification.permission === 'granted') {
        showToast('Browser notifications enabled while this tracker is open.');
      } else {
        showToast('Could not complete push registration on this origin.');
      }
    }
  }

  function bindEvents() {
    for (const btn of dom.tabButtons) {
      btn.addEventListener('click', () => {
        setActiveTab(btn.dataset.tab || 'all');
      });
    }

    if (dom.theaterFilterBar) {
      dom.theaterFilterBar.addEventListener('scroll', () => {
        cancelActiveLongPress?.();
      });
      dom.theaterFilterBar.addEventListener(
        'click',
        (e) => {
          if (suppressNextBarClick) {
            resetSuppressedClickNow();
            e?.preventDefault?.();
            e?.stopPropagation?.();
          }
        },
        true
      );
    }

    if (typeof document.addEventListener === 'function') {
      const handleGlobalPointerRelease = () => {
        cancelActiveLongPress?.();
        if (suppressNextBarClick) {
          clearSuppressedClickSoon(350);
        }
      };
      document.addEventListener('pointerup', handleGlobalPointerRelease);
      document.addEventListener('pointercancel', () => cancelActiveLongPress?.());
      if (typeof PointerEvent === 'undefined') {
        document.addEventListener('touchend', handleGlobalPointerRelease);
        document.addEventListener('touchcancel', () => cancelActiveLongPress?.());
        document.addEventListener('mouseup', handleGlobalPointerRelease);
      }
    }

    dom.checkNowBtn?.addEventListener('click', runManualCheck);
    dom.enableNotificationsBtn?.addEventListener('click', handleEnableNotifications);

    if (
      typeof navigator !== 'undefined' &&
      navigator.serviceWorker &&
      typeof navigator.serviceWorker.addEventListener === 'function'
    ) {
      navigator.serviceWorker.addEventListener('message', (event) => {
        const msg = event?.data;
        if (msg && msg.type === 'OPEN_NOTIFICATION_TAB') {
          const targetTab =
            msg.tab === 'new' || msg.tab === 'soon' || msg.tab === 'all' ? msg.tab : 'new';
          selectedTheater = 'all';
          setActiveTab(targetTab);
          window.focus?.();
        } else if (msg && msg.type === 'PUSH_RECEIVED') {
          fetchStatus({ detectMissedReleases: false });
        }
      });
    }

    const handleNetworkRecovery = () => {
      const now = Date.now();
      if (now - lastNetworkRecoveryAt < 1500) return;
      lastNetworkRecoveryAt = now;
      fetchStatus({ detectMissedReleases: true });
      const sseStale = !eventsSource || eventsSource.readyState === 2 || (lastSseActivityAt > 0 && now - lastSseActivityAt > 45000);
      if (sseStale) {
        reconnectEventsStreamNow();
      }
      if ('Notification' in window && Notification.permission === 'granted' && !hasLocalPushSubscription) {
        syncPushSubscription().catch(() => {});
      }
    };

    if (typeof window.addEventListener === 'function') {
      window.addEventListener('online', handleNetworkRecovery);
      window.addEventListener('focus', handleNetworkRecovery);
    }
    if (typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') {
          handleNetworkRecovery();
        }
      });
    }
  }

  async function init() {
    activeTab = getInitialTabFromUrl();
    syncTabButtonsDom(activeTab);
    bindEvents();
    updateNotificationButtonState();

    // Instant <5ms cache hydration if available, immediately followed by fresh no-store API sync.
    try {
      const cached = localStorage.getItem(CACHE_KEY);
      if (cached) {
        const parsed = JSON.parse(cached);
        if (parsed && parsed.ok) render(parsed, { fromNetwork: false });
      }
    } catch {
      // ignore invalid cache
    }

    if ('Notification' in window && Notification.permission === 'granted') {
      syncPushSubscription().catch(() => {});
    } else {
      ensureServiceWorker().catch(() => {});
    }

    connectEventsStream();

    const status = await fetchStatus();
    if (status && status.lastChecked === null) {
      // If server booted milliseconds ago and baseline is still finishing, sync quickly.
      let retries = 0;
      const quickSync = async () => {
        retries += 1;
        const nextStatus = await fetchStatus();
        if ((!nextStatus || nextStatus.lastChecked === null) && retries < 6) {
          setTimeout(quickSync, 500);
        }
      };
      setTimeout(quickSync, 500);
    }

    setInterval(() => {
      updateDoomsdayTheme(currentData.openings, currentData.doomsdayThemeUntil);
      fetchStatus({ detectMissedReleases: true });
      if (
        typeof EventSource !== 'undefined' &&
        (!eventsSource ||
          eventsSource.readyState === 2 ||
          (lastSseActivityAt > 0 && Date.now() - lastSseActivityAt > 50000))
      ) {
        reconnectEventsStreamNow();
      }
      if ('Notification' in window && Notification.permission === 'granted' && !hasLocalPushSubscription) {
        syncPushSubscription().catch(() => {});
      }
    }, 30000);
  }

  init();
})();
