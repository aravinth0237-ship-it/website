(() => {
  const WEBSITE_URL = 'https://karurcinemas.com';
  const CACHE_KEY = 'kc_tracker_state_v4';
  const DOOMSDAY_THEME_KEY = 'kc_doomsday_theme_until_v1';
  const PINNED_THEATERS_KEY = 'kc_pinned_theaters_v1';
  const DAY_MS = 24 * 60 * 60 * 1000;
  const LONG_PRESS_MS = 450;
  const LONG_PRESS_FEEDBACK_MS = 70;
  const LONG_PRESS_MOVE_THRESHOLD_PX = 8;
  const KARUR_THEATERS = [
    'Ajantha',
    'Ellora',
    'Thinnappa',
    'Amutha',
    'PonAmutha',
    'Kalaiarangam',
    'Kavithalaya',
  ];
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
  let hasLocalPushSubscription = false;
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
    return /\bavengers\b/i.test(val) && /\bdoomsday\b/i.test(val);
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
    if (item.newUntil) {
      const untilMs = Date.parse(item.newUntil);
      if (Number.isFinite(untilMs)) return untilMs > Date.now();
    }
    return Boolean(item.isNew);
  }

  function isDetectedTimeActive(item) {
    if (!isItemNewActive(item)) return false;
    const doomsday = Boolean(item.isDoomsday || isDoomsdayTitle(item.title));
    if (item.detectedAt && (!item.newUntil || doomsday)) {
      const detectedMs = Date.parse(item.detectedAt);
      if (Number.isFinite(detectedMs)) {
        return Date.now() - detectedMs < DAY_MS;
      }
    }
    return true;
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
      dom.doomsdayBanner?.classList.remove('hidden');
      if (dom.metaThemeColor) dom.metaThemeColor.setAttribute('content', '#1d761c');
    } else {
      document.documentElement.classList.remove('theme-doomsday');
      dom.doomsdayBanner?.classList.add('hidden');
      if (dom.metaThemeColor) dom.metaThemeColor.setAttribute('content', '#e50914');
    }
  }

  function formatPriceRange(priceRange) {
    if (!priceRange || typeof priceRange !== 'object') return '';
    const min = Number(priceRange.min);
    const max = Number(priceRange.max);
    if (!Number.isFinite(min) || min <= 0) return '';
    if (!Number.isFinite(max) || max === min) return `₹${min}`;
    return `₹${min}–₹${max}`;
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

  function filterOpenings(openings, tab) {
    let list = openings;
    if (tab === 'new') list = list.filter((item) => isItemNewActive(item));
    else if (tab === 'soon') list = list.filter((item) => Boolean(item.isComingSoon));

    if (selectedTheater && selectedTheater !== 'all') {
      const target = selectedTheater.toLowerCase();
      list = list.filter((item) => {
        const tList = Array.isArray(item.theaters) ? item.theaters : [];
        return tList.some((t) => String(t || '').trim().toLowerCase() === target);
      });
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

  function matchCanonicalTheater(text) {
    const source = String(text || '');
    if (!source) return '';
    if (/\bpon[\s_-]*amutha\b/i.test(source)) return 'PonAmutha';
    const withoutPon = source.replace(/\bpon[\s_-]*amutha\b/gi, ' ');
    const list = [
      { name: 'Ajantha', regex: /\bajantha\b/i },
      { name: 'Ellora', regex: /\bellora\b/i },
      { name: 'Thinnappa', regex: /\bthinnappa\b/i },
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
    const theater =
      matchCanonicalTheater(rawTheater) ||
      matchCanonicalTheater(rawScreen) ||
      String(rawTheater || rawScreen || 'Karur Cinemas').trim();
    const screenStr = String(rawScreen || '').trim();
    if (!screenStr) {
      return { theater, meta: '' };
    }
    const escapedTheater = theater.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    let meta = screenStr
      .replace(/\bpon[\s_-]*amutha\b/gi, '')
      .replace(new RegExp(`\\b${escapedTheater}\\b`, 'i'), '')
      .replace(/^[\s\-:•,|]+|[\s\-:•,|]+$/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (/^screen$/i.test(meta)) meta = '';
    return { theater, meta };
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
      const baseKey = `${theater.toLowerCase()}${screenNum ? `::screen-${screenNum}` : ''}`;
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

    const priceText = formatPriceRange(item.priceRange);
    if (priceText) {
      const rateBadge = document.createElement('span');
      rateBadge.className = 'badge rate-highlight';
      rateBadge.textContent = `Rate: ${priceText}`;
      badges.appendChild(rateBadge);
    }

    body.appendChild(badges);

    const hasTheaters = Array.isArray(item.theaters) && item.theaters.length > 0;
    if (isComingSoon && !hasTheaters) {
      const metaParts = [
        releaseLabel ? `Release: ${releaseLabel}` : '',
        item.genre || '',
        item.certificate || '',
      ].filter(Boolean);
      if (metaParts.length > 0) {
        const soonDetailEl = document.createElement('p');
        soonDetailEl.className = 'screen-detail';
        soonDetailEl.textContent = metaParts.join(' • ');
        body.appendChild(soonDetailEl);
      }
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
    const newTheaterSet = new Set(Array.isArray(item.newTheaters) ? item.newTheaters : []);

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
        const canonical = matchCanonicalTheater(entry) || String(entry || '').trim();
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
      const newSet = new Set(Array.isArray(item.newTheaters) ? item.newTheaters : []);
      for (const rawT of Array.isArray(item.theaters) ? item.theaters : []) {
        const canonical = matchCanonicalTheater(rawT) || rawT;
        if (counts.has(canonical)) {
          counts.set(canonical, counts.get(canonical) + 1);
        }
        if (itemNew && (newSet.has(canonical) || newSet.has(rawT))) {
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

  function render(data, options = {}) {
    const rawOpenings = Array.isArray(data?.openings) ? data.openings : [];
    const openings = rawOpenings.filter(isItemActive);

    currentData = {
      lastChecked: data?.lastChecked || null,
      doomsdayThemeUntil: data?.doomsdayThemeUntil || null,
      openings,
    };

    const newCount = openings.filter((o) => isItemNewActive(o)).length;
    const soonCount = openings.filter((o) => Boolean(o.isComingSoon)).length;

    if (dom.countAll) dom.countAll.textContent = String(openings.length);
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

    renderTheaterFilterBar(openings);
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
          'Baseline scan initialized. Movie openings from https://karurcinemas.com appear here automatically.';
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

  async function fetchStatus() {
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
        render(data, { fromNetwork: true });
        return data;
      }
    } catch {
      // Silently preserve rendered state and retry on the next poll.
    } finally {
      clearTimeout(timer);
    }
    return null;
  }

  function setActiveTab(tab) {
    const targetTab = tab || 'all';
    activeTab = targetTab;
    for (const btn of dom.tabButtons) {
      const isSelected = (btn.dataset.tab || 'all') === targetTab;
      btn.classList.toggle('active', isSelected);
      btn.setAttribute('aria-selected', String(isSelected));
    }
    render(currentData, { fromNetwork: false });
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
          const url = options?.data?.url;
          if (url) window.open(url, '_blank', 'noopener,noreferrer');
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
    const targetUrl = getBookingUrl(release);
    const batchId = Date.now();

    if (release.isDoomsday) {
      for (let i = 1; i <= 5; i += 1) {
        const timerId = setTimeout(() => {
          showBrowserNotification(`🚨 URGENT (${i}/5): ${title} — Bookings LIVE!`, {
            body: `${title} open at ${theaterText} in Karur! Book now at karurcinemas.com`,
            icon: '/icons/icon-192.png',
            badge: '/icons/icon-192.png',
            tag: `doomsday-release-${batchId}-${i}`,
            renotify: true,
            requireInteraction: true,
            data: { url: targetUrl },
          });
        }, (i - 1) * 2000);
        localReleasePushTimers.push(timerId);
      }
      return;
    }

    const soonMode =
      eventType === 'coming-soon-added' ||
      eventType === 'coming-soon-updated' ||
      (Boolean(release.isComingSoon) && theatersList.length === 0);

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
          data: { url: targetUrl },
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
      data: { url: targetUrl },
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

  function connectEventsStream() {
    if (typeof EventSource === 'undefined' || eventsSource) return;
    try {
      eventsSource = new EventSource('/api/events');
      eventsSource.onopen = () => updateSseStatus(true);
      eventsSource.addEventListener('scan-update', (event) => {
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
          render(payload, { fromNetwork: true });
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
          setTimeout(connectEventsStream, 3000);
        }
      };
    } catch {
      updateSseStatus(false);
      eventsSource = null;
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
        render(result, { fromNetwork: true });
      } else {
        await fetchStatus();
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
  }

  async function init() {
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
      fetchStatus();
    }, 30000);
  }

  init();
})();
