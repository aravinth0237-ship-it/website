(() => {
  const WEBSITE_URL = 'https://karurcinemas.com';
  const CACHE_KEY = 'kc_tracker_state_v4';
  const DOOMSDAY_THEME_KEY = 'kc_doomsday_theme_until_v1';
  const ACTIVITY_KEY = 'kc_radar_activity_v1';
  const SOUND_KEY = 'kc_radar_sound_v1';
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
  let searchQuery = '';
  let sortBy = 'priority';
  let soundEnabled = false;
  let sseConnected = false;
  let scanIntervalMs = 120000;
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
    nextScanText: document.getElementById('next-scan-text'),
    liveStreamPill: document.getElementById('live-stream-pill'),
    liveStreamLabel: document.getElementById('live-stream-label'),
    soundToggleBtn: document.getElementById('sound-toggle-btn'),
    statMovies: document.getElementById('stat-movies'),
    statMoviesSub: document.getElementById('stat-movies-sub'),
    statScreens: document.getElementById('stat-screens'),
    statScreensSub: document.getElementById('stat-screens-sub'),
    statShows: document.getElementById('stat-shows'),
    statShowsSub: document.getElementById('stat-shows-sub'),
    statSoon: document.getElementById('stat-soon'),
    statSoonSub: document.getElementById('stat-soon-sub'),
    cardsGrid: document.getElementById('cards-grid'),
    emptyState: document.getElementById('empty-state'),
    countAll: document.getElementById('count-all'),
    countNew: document.getElementById('count-new'),
    countSoon: document.getElementById('count-soon'),
    tabButtons: Array.from(document.querySelectorAll('.tab-btn')),
    movieSearchInput: document.getElementById('movie-search-input'),
    sortSelect: document.getElementById('sort-select'),
    theaterFilterBar: document.getElementById('theater-filter-bar'),
    activityList: document.getElementById('activity-list'),
    clearActivityBtn: document.getElementById('clear-activity-btn'),
    checkNowBtn: document.getElementById('check-now-btn'),
    enableNotificationsBtn: document.getElementById('enable-notifications-btn'),
    testAlertBtn: document.getElementById('test-alert-btn'),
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

  function formatShowDayTag(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const now = new Date();
    const sameDay =
      d.getFullYear() === now.getFullYear() &&
      d.getMonth() === now.getMonth() &&
      d.getDate() === now.getDate();
    if (sameDay) return 'Today';
    const tomorrow = new Date(now);
    tomorrow.setDate(now.getDate() + 1);
    const isTomorrow =
      d.getFullYear() === tomorrow.getFullYear() &&
      d.getMonth() === tomorrow.getMonth() &&
      d.getDate() === tomorrow.getDate();
    if (isTomorrow) return 'Tomorrow';
    return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  }

  function formatShowTimeShort(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleTimeString(undefined, {
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
    });
  }

  function formatNextShowSummary(iso) {
    if (!iso) return '';
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return '';
    const diffMs = ms - Date.now();
    if (diffMs < -60000) return '';

    const d = new Date(ms);
    const now = new Date();
    const sameDay =
      d.getFullYear() === now.getFullYear() &&
      d.getMonth() === now.getMonth() &&
      d.getDate() === now.getDate();
    const tomorrow = new Date(now);
    tomorrow.setDate(now.getDate() + 1);
    const isTomorrow =
      d.getFullYear() === tomorrow.getFullYear() &&
      d.getMonth() === tomorrow.getMonth() &&
      d.getDate() === tomorrow.getDate();

    const dayLabel = sameDay
      ? 'Today'
      : isTomorrow
        ? 'Tomorrow'
        : d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
    const timeLabel = formatShowTimeShort(iso);

    if (diffMs >= 0 && diffMs < 6 * 60 * 60 * 1000) {
      const totalMins = Math.max(1, Math.round(diffMs / 60000));
      const h = Math.floor(totalMins / 60);
      const m = totalMins % 60;
      const inText = h > 0 ? (m > 0 ? `in ${h}h ${m}m` : `in ${h}h`) : `in ${m}m`;
      return `Next show: ${dayLabel} ${timeLabel} (${inText})`;
    }
    return `Next show: ${dayLabel} ${timeLabel}`;
  }

  function formatPriceRange(priceRange) {
    if (!priceRange || typeof priceRange !== 'object') return '';
    const min = Number(priceRange.min);
    const max = Number(priceRange.max);
    if (!Number.isFinite(min) || min <= 0) return '';
    if (!Number.isFinite(max) || max === min) return `₹${min}`;
    return `₹${min}–₹${max}`;
  }

  function playRadarChime(isUrgent = false) {
    if (!soundEnabled) return;
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = new AudioCtx();
      const notes = isUrgent ? [587.33, 783.99, 1046.5, 783.99, 1046.5] : [659.25, 880];
      notes.forEach((freq, idx) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = isUrgent ? 'triangle' : 'sine';
        osc.frequency.value = freq;
        const start = ctx.currentTime + idx * 0.11;
        gain.gain.setValueAtTime(0.0001, start);
        gain.gain.exponentialRampToValueAtTime(0.08, start + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.22);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(start);
        osc.stop(start + 0.24);
      });
    } catch {
      // ignore audio context restrictions
    }
  }

  function updateSoundButtonUi() {
    if (!dom.soundToggleBtn) return;
    dom.soundToggleBtn.textContent = soundEnabled ? 'Sound: On' : 'Sound: Off';
    dom.soundToggleBtn.setAttribute('aria-pressed', String(soundEnabled));
    dom.soundToggleBtn.classList.toggle('btn-sound-on', soundEnabled);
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

  function updateNextScanCountdown() {
    if (!dom.nextScanText) return;
    if (!currentData.lastChecked) {
      dom.nextScanText.textContent = 'Auto-scan: Syncing';
      return;
    }
    const lastMs = Date.parse(currentData.lastChecked);
    if (!Number.isFinite(lastMs)) return;
    const interval = Number(scanIntervalMs) > 0 ? Number(scanIntervalMs) : 120000;
    const remainingSec = Math.ceil((lastMs + interval - Date.now()) / 1000);
    if (remainingSec <= 0) {
      dom.nextScanText.textContent = 'Auto-scan: Checking soon';
      return;
    }
    const mins = Math.floor(remainingSec / 60);
    const secs = remainingSec % 60;
    dom.nextScanText.textContent =
      mins > 0 ? `Next scan: ${mins}m ${String(secs).padStart(2, '0')}s` : `Next scan: ${secs}s`;
  }

  function loadActivityFeed() {
    try {
      const raw = localStorage.getItem(ACTIVITY_KEY);
      const list = raw ? JSON.parse(raw) : [];
      return Array.isArray(list) ? list : [];
    } catch {
      return [];
    }
  }

  function saveActivityFeed(list) {
    try {
      localStorage.setItem(ACTIVITY_KEY, JSON.stringify((list || []).slice(0, 15)));
    } catch {
      // ignore storage limits
    }
  }

  function appendActivityRelease(releases) {
    if (!Array.isArray(releases) || releases.length === 0) return;
    const existing = loadActivityFeed();
    const seen = new Set(existing.map((e) => e.key));
    const additions = [];
    for (const rel of releases) {
      const key = `${rel.id || rel.title}::${rel.eventType || 'tickets-open'}::${(rel.addedTheaters || []).join(',')}::${rel.detectedAt || ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      let detail = 'Live on Karur Cinemas';
      if (rel.eventType === 'coming-soon-updated') {
        detail = `Coming Soon updated${Array.isArray(rel.updatedFields) && rel.updatedFields.length ? ` (${rel.updatedFields.join(', ')})` : ''}`;
      } else if (rel.eventType === 'coming-soon-added' || (rel.isComingSoon && (!rel.addedTheaters || rel.addedTheaters.length === 0))) {
        const rd = formatReleaseDate(rel.releaseDate);
        detail = rd ? `Added to Coming Soon • Release: ${rd}` : 'Added to Coming Soon';
      } else if (Array.isArray(rel.addedTheaters) && rel.addedTheaters.length > 0) {
        detail = `Tickets open at ${rel.addedTheaters.join(', ')}`;
      }
      additions.push({
        key,
        title: rel.title || 'Karur Cinemas Release',
        detail,
        bookingUrl: getBookingUrl(rel),
        at: rel.detectedAt || new Date().toISOString(),
        kind: rel.isDoomsday ? 'doomsday' : rel.isComingSoon ? 'soon' : 'open',
      });
    }
    if (additions.length === 0) return;
    const merged = [...additions, ...existing].slice(0, 15);
    saveActivityFeed(merged);
    renderActivityFeed();
  }

  function renderActivityFeed() {
    if (!dom.activityList) return;
    const list = loadActivityFeed().slice(0, 8);
    dom.activityList.innerHTML = '';

    if (list.length === 0) {
      const empty = document.createElement('li');
      empty.className = 'activity-empty';
      empty.textContent = currentData.lastChecked
        ? `Monitoring active — last scanned ${formatTimestamp(currentData.lastChecked)}. New openings & Coming Soon changes appear here.`
        : 'Monitoring active — live events appear here automatically.';
      dom.activityList.appendChild(empty);
      return;
    }

    const frag = document.createDocumentFragment();
    for (const item of list) {
      const li = document.createElement('li');
      li.className = `activity-item activity-${item.kind || 'open'}`;

      const left = document.createElement('div');
      left.className = 'activity-main';

      const title = document.createElement('strong');
      title.className = 'activity-movie';
      title.textContent = item.title;
      left.appendChild(title);

      const desc = document.createElement('span');
      desc.className = 'activity-desc';
      desc.textContent = item.detail;
      left.appendChild(desc);

      const right = document.createElement('div');
      right.className = 'activity-meta';

      const time = document.createElement('span');
      time.className = 'activity-time';
      time.textContent = formatRelativeTime(item.at) || formatTimestamp(item.at);
      right.appendChild(time);

      if (item.bookingUrl) {
        const link = document.createElement('a');
        link.className = 'activity-link';
        link.href = item.bookingUrl;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.textContent = 'Open ↗';
        right.appendChild(link);
      }

      li.appendChild(left);
      li.appendChild(right);
      frag.appendChild(li);
    }
    dom.activityList.appendChild(frag);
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

    if (searchQuery) {
      const q = searchQuery.toLowerCase();
      list = list.filter((item) => {
        const hay = [
          item.title,
          ...(Array.isArray(item.theaters) ? item.theaters : []),
          ...(Array.isArray(item.screens) ? item.screens : []),
          item.language,
          item.genre,
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        return hay.includes(q);
      });
    }

    if (sortBy === 'next-show') {
      return [...list].sort((a, b) => {
        const am = a.nextShowAt ? Date.parse(a.nextShowAt) : Infinity;
        const bm = b.nextShowAt ? Date.parse(b.nextShowAt) : Infinity;
        return (Number.isFinite(am) ? am : Infinity) - (Number.isFinite(bm) ? bm : Infinity);
      });
    }
    if (sortBy === 'newest') {
      return [...list].sort(
        (a, b) => Date.parse(b.detectedAt || 0) - Date.parse(a.detectedAt || 0)
      );
    }
    if (sortBy === 'title') {
      return [...list].sort((a, b) =>
        String(a.title || '').localeCompare(String(b.title || ''))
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
    const hasOpenTickets =
      item.hasOpenTickets !== undefined
        ? Boolean(item.hasOpenTickets)
        : !isComingSoon || (Array.isArray(item.theaters) && item.theaters.length > 0);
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
      if (hasOpenTickets) {
        const liveBadge = document.createElement('span');
        liveBadge.className = 'badge badge-live';
        liveBadge.textContent = 'Tickets Open';
        badges.appendChild(liveBadge);
      }
    } else {
      const liveBadge = document.createElement('span');
      liveBadge.className = 'badge badge-live';
      liveBadge.textContent = 'Website Live';
      badges.appendChild(liveBadge);
    }

    if (newActive) {
      const newBadge = document.createElement('span');
      newBadge.className = 'badge badge-new';
      newBadge.textContent = doomsday ? 'Doomsday Alert' : 'New';
      badges.appendChild(newBadge);
    }

    const priceText = formatPriceRange(item.priceRange);
    if (item.language || priceText) {
      const metaBadge = document.createElement('span');
      metaBadge.className = 'badge badge-meta';
      metaBadge.textContent = [item.language, priceText].filter(Boolean).join(' • ');
      badges.appendChild(metaBadge);
    }

    body.appendChild(badges);

    const titleEl = document.createElement('h2');
    titleEl.className = 'movie-title';
    titleEl.textContent = item.title || 'Karur Cinemas Release';
    body.appendChild(titleEl);

    const nextShowText = !isComingSoon || hasOpenTickets ? formatNextShowSummary(item.nextShowAt) : '';
    if (nextShowText) {
      const nextEl = document.createElement('p');
      nextEl.className = 'next-show-line';
      nextEl.textContent = nextShowText;
      body.appendChild(nextEl);
    }

    const theatersRow = document.createElement('div');
    theatersRow.className = 'theaters-row';
    const hasTheaters = Array.isArray(item.theaters) && item.theaters.length > 0;
    const theaters = hasTheaters
      ? item.theaters
      : isComingSoon
        ? ['Coming Soon']
        : ['Karur Cinemas'];
    const newTheaterSet = new Set(Array.isArray(item.newTheaters) ? item.newTheaters : []);

    for (const theater of theaters) {
      const pill = document.createElement('span');
      const isSoonPill = !hasTheaters && isComingSoon;
      pill.className = `theater-pill${isSoonPill ? ' pill-soon' : ''}${
        newActive && newTheaterSet.has(theater) ? ' theater-new' : ''
      }`;
      pill.textContent = theater;
      theatersRow.appendChild(pill);
    }
    body.appendChild(theatersRow);

    const upcomingShowtimes = Array.isArray(item.upcomingShowtimes) ? item.upcomingShowtimes : [];
    const groupedShowtimes = new Map();
    for (const st of upcomingShowtimes) {
      if (!st || !st.startTime) continue;
      const stMs = Date.parse(st.startTime);
      if (Number.isFinite(stMs) && stMs + 60000 < Date.now()) continue;
      const scrName = String(st.screen || st.theater || 'Showtimes').trim();
      if (!groupedShowtimes.has(scrName)) groupedShowtimes.set(scrName, []);
      groupedShowtimes.get(scrName).push(st);
    }

    if (groupedShowtimes.size > 0) {
      const showtimesBox = document.createElement('div');
      showtimesBox.className = 'showtimes-strip';
      for (const [scrName, slots] of groupedShowtimes.entries()) {
        const group = document.createElement('div');
        group.className = 'showtime-group';

        const scrLabel = document.createElement('span');
        scrLabel.className = 'showtime-screen-name';
        const dayTag = formatShowDayTag(slots[0]?.startTime);
        scrLabel.textContent = dayTag ? `${scrName} · ${dayTag}` : scrName;
        group.appendChild(scrLabel);

        const chipsWrap = document.createElement('div');
        chipsWrap.className = 'showtime-chips';
        for (const slot of slots) {
          const timeText = formatShowTimeShort(slot.startTime);
          if (!timeText) continue;
          const canBookSlot = !slot.isPast && !slot.onlineClosed && slot.bookingUrl;
          const chip = document.createElement(canBookSlot ? 'a' : 'span');
          chip.className = `showtime-chip${canBookSlot ? ' showtime-chip-open' : ' showtime-chip-counter'}`;
          chip.textContent = slot.onlineClosed ? `${timeText} · Counter` : timeText;
          if (canBookSlot) {
            chip.href = normalizeUrlValue(slot.bookingUrl, getBookingUrl(item));
            chip.target = '_blank';
            chip.rel = 'noopener noreferrer';
            chip.setAttribute('aria-label', `${item.title || 'Movie'} ${scrName} at ${timeText}`);
          }
          chipsWrap.appendChild(chip);
        }
        group.appendChild(chipsWrap);
        showtimesBox.appendChild(group);
      }
      body.appendChild(showtimesBox);
    } else if (Array.isArray(item.screens) && item.screens.length > 0) {
      const screenEl = document.createElement('p');
      screenEl.className = 'screen-detail';
      screenEl.textContent = item.screens.join(' • ');
      body.appendChild(screenEl);
    } else if (isComingSoon) {
      const metaParts = [
        releaseLabel ? `Release: ${releaseLabel}` : '',
        item.language || '',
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

    const detectedEl = document.createElement('p');
    detectedEl.className = 'detected-time';
    const relative = formatRelativeTime(item.detectedAt);
    detectedEl.textContent = `Detected: ${formatTimestamp(item.detectedAt)}${relative ? ` (${relative})` : ''}`;
    body.appendChild(detectedEl);

    const footer = document.createElement('div');
    footer.className = 'card-footer';

    const screenActions = document.createElement('div');
    screenActions.className = `screen-actions ${
      screenEntries.length > 1 ? 'screen-actions-multi' : 'screen-actions-single'
    }`;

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

  function renderRadarStats(openings) {
    if (!dom.statMovies && !dom.statScreens && !dom.statShows && !dom.statSoon) return;

    const running = openings.filter((o) => !o.isComingSoon || o.hasOpenTickets);
    const soon = openings.filter((o) => Boolean(o.isComingSoon));
    const screenKeys = new Set();
    let totalShows = 0;
    let earliestShowIso = '';
    let earliestMs = Infinity;

    for (const item of running) {
      for (const entry of getScreenEntries(item)) {
        const t = String(entry.theater || '').trim().toLowerCase();
        if (!t || t === 'karur cinemas') continue;
        const m = String(entry.meta || '').match(/screen[\s_-]*(\d+)/i);
        screenKeys.add(m ? `${t}::${m[1]}` : t);
      }
      totalShows += Number(item.showCount || 0);
      if (item.nextShowAt) {
        const ms = Date.parse(item.nextShowAt);
        if (Number.isFinite(ms) && ms > Date.now() - 60000 && ms < earliestMs) {
          earliestMs = ms;
          earliestShowIso = item.nextShowAt;
        }
      }
    }

    if (dom.statMovies) dom.statMovies.textContent = String(running.length);
    if (dom.statScreens) dom.statScreens.textContent = `${Math.min(screenKeys.size, 8)} / 8`;
    if (dom.statShows) {
      dom.statShows.textContent = totalShows > 0 ? String(totalShows) : String(running.length);
    }
    if (dom.statShowsSub) {
      dom.statShowsSub.textContent = earliestShowIso
        ? formatNextShowSummary(earliestShowIso)
        : 'Upcoming online slots';
    }
    if (dom.statSoon) dom.statSoon.textContent = String(soon.length);
  }

  function renderTheaterFilterBar(openings) {
    if (!dom.theaterFilterBar) return;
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

    const frag = document.createDocumentFragment();
    const makeChip = (label, value, count, hasNew, isLiveTheater) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      const active = selectedTheater === value;
      btn.className = `theater-filter-btn${active ? ' active' : ''}${hasNew ? ' has-new' : ''}${
        isLiveTheater ? ' has-live' : ''
      }`;
      btn.dataset.theater = value;

      if (value !== 'all') {
        const dot = document.createElement('span');
        dot.className = 'tf-dot';
        dot.setAttribute('aria-hidden', 'true');
        btn.appendChild(dot);
      }

      const textSpan = document.createElement('span');
      textSpan.textContent = label;
      btn.appendChild(textSpan);

      const countSpan = document.createElement('span');
      countSpan.className = 'tf-count';
      countSpan.textContent = String(count);
      btn.appendChild(countSpan);

      btn.addEventListener('click', () => {
        selectedTheater = value === selectedTheater && value !== 'all' ? 'all' : value;
        render(currentData, { fromNetwork: false });
      });
      return btn;
    };

    frag.appendChild(makeChip('All Theaters', 'all', openings.length, false, openings.length > 0));
    for (const theater of KARUR_THEATERS) {
      const count = counts.get(theater) || 0;
      frag.appendChild(
        makeChip(theater, theater, count, newByTheater.has(theater), count > 0)
      );
    }
    dom.theaterFilterBar.appendChild(frag);
  }

  function render(data, options = {}) {
    const rawOpenings = Array.isArray(data?.openings) ? data.openings : [];
    const openings = rawOpenings.filter(isItemActive);

    if (Number(data?.scanIntervalMs) > 0) {
      scanIntervalMs = Number(data.scanIntervalMs);
    }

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

    updateNextScanCountdown();
    renderRadarStats(openings);
    renderTheaterFilterBar(openings);
    renderActivityFeed();
    updateDoomsdayTheme(openings, data?.doomsdayThemeUntil);

    const visible = filterOpenings(openings, activeTab);
    dom.cardsGrid.innerHTML = '';

    if (visible.length === 0) {
      dom.emptyState.classList.remove('hidden');
      if (searchQuery || selectedTheater !== 'all') {
        dom.emptyState.textContent =
          'No movies match your current theater/search filter. Clear filters to see all listings.';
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
    appendActivityRelease(newReleases);
    playRadarChime(newReleases.some((r) => Boolean(r.isDoomsday)));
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
                scanIntervalMs: payload.scanIntervalMs || scanIntervalMs,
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

  async function handleTestAlert() {
    if (!dom.testAlertBtn) return;
    dom.testAlertBtn.disabled = true;
    try {
      let currentSub = null;
      if ('Notification' in window && Notification.permission === 'granted') {
        try {
          const synced = await syncPushSubscription();
          currentSub = synced.subscription;
        } catch {
          // ignore if PushManager unavailable in local preview
        }
      }

      const res = await fetch('/api/push/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ subscription: currentSub }),
      });
      const data = await res.json().catch(() => ({}));

      if (data.sent > 0) {
        showToast(`Test alert sent via Web Push (${data.sent} active device${data.sent > 1 ? 's' : ''})!`);
      } else if ('Notification' in window && Notification.permission === 'granted') {
        await showBrowserNotification(data.payload?.title || 'Karur Cinemas Test Alert', {
          body: data.payload?.body || 'Push notifications are ready!',
          icon: '/icons/icon-192.png',
          data: { url: data.payload?.url || WEBSITE_URL },
        });
        showToast('Test alert displayed!');
      } else {
        showToast('Click "Enable Notifications" first to receive real Web Push alerts.');
      }
    } catch {
      showToast('Test alert triggered.');
    } finally {
      dom.testAlertBtn.disabled = false;
    }
  }

  function bindEvents() {
    for (const btn of dom.tabButtons) {
      btn.addEventListener('click', () => {
        setActiveTab(btn.dataset.tab || 'all');
      });
    }

    dom.checkNowBtn?.addEventListener('click', runManualCheck);
    dom.enableNotificationsBtn?.addEventListener('click', handleEnableNotifications);
    dom.testAlertBtn?.addEventListener('click', handleTestAlert);

    dom.soundToggleBtn?.addEventListener('click', () => {
      soundEnabled = !soundEnabled;
      try {
        localStorage.setItem(SOUND_KEY, soundEnabled ? '1' : '0');
      } catch {
        // ignore storage errors
      }
      updateSoundButtonUi();
      if (soundEnabled) playRadarChime(false);
    });

    dom.movieSearchInput?.addEventListener('input', (e) => {
      searchQuery = String(e?.target?.value || '').trim();
      render(currentData, { fromNetwork: false });
    });

    dom.sortSelect?.addEventListener('change', (e) => {
      sortBy = String(e?.target?.value || 'priority');
      render(currentData, { fromNetwork: false });
    });

    dom.clearActivityBtn?.addEventListener('click', () => {
      saveActivityFeed([]);
      renderActivityFeed();
    });
  }

  async function init() {
    try {
      soundEnabled = localStorage.getItem(SOUND_KEY) === '1';
    } catch {
      soundEnabled = false;
    }
    updateSoundButtonUi();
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
        const next = await fetchStatus();
        if ((!next || next.lastChecked === null) && retries < 6) {
          setTimeout(quickSync, 500);
        }
      };
      setTimeout(quickSync, 500);
    }

    if (dom.nextScanText) {
      setInterval(updateNextScanCountdown, 1000);
    }

    setInterval(() => {
      updateDoomsdayTheme(currentData.openings, currentData.doomsdayThemeUntil);
      fetchStatus();
    }, 30000);
  }

  init();
})();
