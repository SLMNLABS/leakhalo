
let activeProbePromise = null;
let queuedForceProbePromise = null;
let queuedForceIsManual = false;
const PROBE_INTERVAL_MS = 30_000;
const POPUP_PROBE_INTERVAL_MS = 3_000;
let POPUP_PROBE_WITH_WATCHER_MS = 10_000;
let WATCH_INTERVAL_MS = 3_000;
let IDLE_SECONDS = 120;
let ERR_GRACE_MS = 8_000;
const ERR_RETRY_DELAYS_MS = [2_000, 4_000, 8_000];
let errFailureStartedAt = 0;
let errRetryTimer = null;
let errRetryStep = 0;
let watcherRunning = false;
let watcherTimer = null;
let watcherGeneration = 0; // a loop from before a stop/start never schedules itself again
let lastUnverifiedWatcherAt = 0;
let traceSucceededOnce = false;
let traceFailureTriggered = false;
let lastTraceKey = '';
const GEO_RETRY_INTERVAL_MS = 15 * 60_000;
const MANUAL_GEO_REFRESH_MS = 5 * 60_000;
const ALT_GEO_MANUAL_RETRY_MS = 30_000;
const GEO_MEMORY_CACHE_MS = 30 * 60_000;
const STALE_RESULT_MS = 180_000;
const LOCAL_CHECKED_SYNC_MS = 60_000;
let WATCHER_COOLDOWN_SHORT_MS = 15 * 60_000;
let WATCHER_COOLDOWN_LONG_MS = 60 * 60_000;
let IPV4_HEDGE_MS = 500;
const FALLBACK_FETCH_TIMEOUT_MS = 3000;
let GEO_HEDGE_MS = 500;
let V6_REST_AFTER_MISSES = 3;
let V6_REST_INTERVAL_MS = 4 * 60_000;
const V6_MISSES_TO_DROP = 2;
const CF_TRACE_V6_SKIP_MS = 10 * 60_000;
let cfTraceV6Until = 0;
const v6RestState = { missCount: 0, nextProbeAt: 0 };
// Upper bounds so no single step can leave the extension stuck (e.g. on "Locating...").
let GEO_LOOKUP_TIMEOUT_MS = 15_000;
let PROBE_WATCHDOG_MS = 30_000;
let TOOLBAR_WAIT_MS = 5_000;
let NOTIFY_GEO_WAIT_MS = 2_500;
let probeGeneration = 0;
let clearGeneration = 0;
// While a check reports "offline", retry soon so the return of the connection shows within seconds
// (the alarm alone would take up to 30 s), then every 15 s for as long as the worker runs.
// Requests fail locally while offline, so this is cheap.
const OFFLINE_RETRY_MS = [3_000, 5_000, 10_000, 15_000];
const offlineRetry = { timer: null, step: 0 };
const deviceOnline = () => typeof navigator === 'undefined' || navigator.onLine !== false;
const nowPerfMs = () => (typeof performance !== 'undefined' && typeof performance.now === 'function') ? performance.now() : Date.now();
function sanitizeLatencyMs(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return null;
  return Math.min(30_000, Math.max(1, Math.round(ms)));
}
let lastMeasuredV6LatencyMs = null;
function withTimeout(promise, ms, onTimeout) {
  let timer;
  return Promise.race([
    promise,
    new Promise(resolve => { timer = setTimeout(() => resolve(onTimeout()), ms); })
  ]).finally(() => clearTimeout(timer));
}
// Probe bookkeeping that only matters while the browser runs lives in session storage (memory),
// so frequent checks do not rewrite the disk; it falls back to local storage where unavailable.
const sessionStore = chrome.storage.session || chrome.storage.local;
function persistSessionState(patch) {
  return sessionStore.set(patch).catch(() => {});
}
function setCfTraceV6Until(until) {
  const next = until || 0;
  if (cfTraceV6Until === next) return;
  cfTraceV6Until = next;
  persistSessionState({ cfTraceV6Until });
}
function setV6RestState(missCount, nextProbeAt) {
  if (v6RestState.missCount === missCount && v6RestState.nextProbeAt === nextProbeAt) return;
  v6RestState.missCount = missCount;
  v6RestState.nextProbeAt = nextProbeAt;
  persistSessionState({ v6RestState: { ...v6RestState } });
}
function resetV6RestState() {
  setV6RestState(0, 0);
}
function isDisplayStale(sessionStale, lastCheckedAt, now = Date.now()) {
  if (sessionStale === true) return true;
  return typeof lastCheckedAt === 'number' && lastCheckedAt > 0 && (now - lastCheckedAt > STALE_RESULT_MS);
}
const geoMemoryCache = new Map();
const providerCooldowns = {};
const providerCooldownReady = chrome.storage.local.get('providerCooldowns').then(({ providerCooldowns: saved }) => {
  if (saved && typeof saved === 'object') Object.assign(providerCooldowns, saved);
}).catch(() => {});

// Keeps a provider out of rotation until `until`, and drops cooldowns that have run out.
async function markProviderCooldown(origin, delayMs) {
  const now = Date.now();
  if (origin) providerCooldowns[origin] = now + delayMs;
  for (const [key, until] of Object.entries(providerCooldowns)) if (!(until > now)) delete providerCooldowns[key];
  await chrome.storage.local.set({ providerCooldowns: { ...providerCooldowns } }).catch(() => {});
}
async function clearProviderCooldowns() {
  if (!Object.keys(providerCooldowns).length) return;
  for (const key of Object.keys(providerCooldowns)) delete providerCooldowns[key];
  await chrome.storage.local.set({ providerCooldowns: {} }).catch(() => {});
}

const networkCooldowns = {};
const sessionStateReady = sessionStore.get(['networkCooldowns', 'cfTraceV6Until', 'v6RestState']).then((saved) => {
  if (saved?.networkCooldowns && typeof saved.networkCooldowns === 'object') {
    for (const [origin, entry] of Object.entries(saved.networkCooldowns)) {
      if (!(origin in networkCooldowns)) networkCooldowns[origin] = entry;
    }
  }
  if (typeof saved?.cfTraceV6Until === 'number' && !cfTraceV6Until) cfTraceV6Until = saved.cfTraceV6Until;
  if (saved?.v6RestState && typeof saved.v6RestState === 'object' && !v6RestState.missCount && !v6RestState.nextProbeAt) {
    v6RestState.missCount = Number(saved.v6RestState.missCount) || 0;
    v6RestState.nextProbeAt = Number(saved.v6RestState.nextProbeAt) || 0;
  }
}).catch(() => {});

function markNetworkCooldown(origin, delayMs) {
  if (!origin) return;
  const now = Date.now();
  const prev = networkCooldowns[origin];
  const strikes = typeof delayMs === 'number' ? 1 : ((prev?.strikes || 0) >= 1 ? 2 : 1);
  const ms = typeof delayMs === 'number' ? delayMs : (strikes >= 2 ? WATCHER_COOLDOWN_LONG_MS : WATCHER_COOLDOWN_SHORT_MS);
  networkCooldowns[origin] = { until: now + ms, strikes };
  persistSessionState({ networkCooldowns: { ...networkCooldowns } });
}
function resetNetworkCooldown(origin) {
  if (!origin || !(origin in networkCooldowns)) return;
  delete networkCooldowns[origin];
  persistSessionState({ networkCooldowns: { ...networkCooldowns } });
}
function clearNetworkCooldowns() {
  if (!Object.keys(networkCooldowns).length) return;
  for (const key of Object.keys(networkCooldowns)) delete networkCooldowns[key];
  persistSessionState({ networkCooldowns: {} });
}
function isOriginCoolingDown(origin) {
  const now = Date.now();
  if ((providerCooldowns[origin] || 0) > now) return true;
  const entry = networkCooldowns[origin];
  const until = typeof entry === 'number' ? entry : (entry?.until || 0);
  if (until > now) return true;
  return false;
}

async function loadBitmap(path) {
  try {
    const response = await fetch(chrome.runtime.getURL(path));
    if (!response.ok) return null;
    return await createImageBitmap(await response.blob());
  } catch (e) {
    return null;
  }
}

function loadFlagBitmap(countryCode) {
  if (!/^[a-z]{2}$/i.test(countryCode || '')) return Promise.resolve(null);
  return loadBitmap(`assets/flags/flag-${countryCode.toLowerCase()}.png`);
}

function iconCanvas(size) {
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(size, size);
  if (typeof document === 'undefined') return null;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  return canvas;
}

const ICON_SIZES = [16, 32, 48];

// Both flags are decoded once and drawn at every toolbar size; the bitmaps are released after.
async function renderSplitFlagIcon(code1, code2) {
  const [bitmap1, bitmap2] = await Promise.all([loadFlagBitmap(code1), loadFlagBitmap(code2)]);
  try {
    if (!bitmap1 || !bitmap2) return null;
    const imageData = {};
    for (const size of ICON_SIZES) {
      const canvas = iconCanvas(size);
      if (!canvas) return null;
      const ctx = canvas.getContext('2d');
      const splitX = Math.round(size / 2);
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, 0, splitX, size);
      ctx.clip();
      ctx.drawImage(bitmap1, 0, 0, size, size);
      ctx.restore();
      ctx.save();
      ctx.beginPath();
      ctx.rect(splitX, 0, size - splitX, size);
      ctx.clip();
      ctx.drawImage(bitmap2, 0, 0, size, size);
      ctx.restore();
      // A whole-pixel divider (fillRect, not a half-pixel stroke) drawn only over the flags
      // themselves, so it stays sharp at 16 and 32 px and never runs past rounded corners.
      const width = Math.max(1, Math.round(size / 24));
      ctx.globalCompositeOperation = 'source-atop';
      ctx.fillStyle = '#0b0e14';
      ctx.fillRect(splitX - Math.floor(width / 2), 0, width, size);
      imageData[size] = ctx.getImageData(0, 0, size, size);
    }
    return { imageData };
  } catch (err) {
    return null;
  } finally {
    bitmap1?.close?.();
    bitmap2?.close?.();
  }
}

const RING_COLORS = { warn: '#f59e0b', danger: '#ef4444' };

// LeakHalo Toolbar Ring: crisp 1px (16px) / 2px (32px) / 3px (48px) alert frame over flag or split flag,
// backed by a 1px inner dark contrast edge so the ring stands out on both light and dark toolbars.
async function renderFlagWithRing(codes, ringLevel) {
  const ringColor = RING_COLORS[ringLevel];
  if (!ringColor || !Array.isArray(codes) || !codes.length) return null;
  const isSplit = codes.length >= 2;
  const [bitmap1, bitmap2] = await Promise.all([
    loadFlagBitmap(codes[0]),
    isSplit ? loadFlagBitmap(codes[1]) : Promise.resolve(null)
  ]);
  try {
    if (!bitmap1 || (isSplit && !bitmap2)) return null;
    const imageData = {};
    for (const size of ICON_SIZES) {
      const canvas = iconCanvas(size);
      if (!canvas) return null;
      const ctx = canvas.getContext('2d');
      if (isSplit) {
        const splitX = Math.round(size / 2);
        ctx.save();
        ctx.beginPath();
        ctx.rect(0, 0, splitX, size);
        ctx.clip();
        ctx.drawImage(bitmap1, 0, 0, size, size);
        ctx.restore();
        ctx.save();
        ctx.beginPath();
        ctx.rect(splitX, 0, size - splitX, size);
        ctx.clip();
        ctx.drawImage(bitmap2, 0, 0, size, size);
        ctx.restore();
        const divW = Math.max(1, Math.round(size / 24));
        ctx.globalCompositeOperation = 'source-atop';
        ctx.fillStyle = '#0b0e14';
        ctx.fillRect(splitX - Math.floor(divW / 2), 0, divW, size);
        ctx.globalCompositeOperation = 'source-over';
      } else {
        ctx.drawImage(bitmap1, 0, 0, size, size);
      }
      const ringW = size <= 16 ? 1 : (size <= 32 ? 2 : 3);
      // Inner contrast stroke so amber/red stays legible over bright flags & light toolbars.
      ctx.fillStyle = 'rgba(11, 14, 20, 0.72)';
      const inner = ringW;
      const span = size - 2 * inner;
      if (span > 2) {
        ctx.fillRect(inner, inner, span, 1);
        ctx.fillRect(inner, size - inner - 1, span, 1);
        ctx.fillRect(inner, inner, 1, span);
        ctx.fillRect(size - inner - 1, inner, 1, span);
      }
      // Crisp outer alert frame.
      ctx.fillStyle = ringColor;
      ctx.fillRect(0, 0, size, ringW);
      ctx.fillRect(0, size - ringW, size, ringW);
      ctx.fillRect(0, 0, ringW, size);
      ctx.fillRect(size - ringW, 0, ringW, size);
      imageData[size] = ctx.getImageData(0, 0, size, size);
    }
    return { imageData };
  } catch (err) {
    return null;
  } finally {
    bitmap1?.close?.();
    bitmap2?.close?.();
  }
}

// The grey offline icon never changes, so it is drawn once per worker and reused.
let disconnectedIcon = null;
async function renderDisconnectedIcon() {
  if (disconnectedIcon) return disconnectedIcon;
  const bitmap = await loadBitmap('assets/icons/icon48.png');
  try {
    if (!bitmap) return null;
    const imageData = {};
    for (const size of ICON_SIZES) {
      const canvas = iconCanvas(size);
      if (!canvas) return null;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(bitmap, 0, 0, size, size);
      const imgData = ctx.getImageData(0, 0, size, size);
      const d = imgData.data;
      for (let i = 0; i < d.length; i += 4) {
        const avg = Math.round(d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114);
        d[i] = avg;
        d[i + 1] = avg;
        d[i + 2] = avg;
        d[i + 3] = Math.round(d[i + 3] * 0.45);
      }
      imageData[size] = imgData;
    }
    disconnectedIcon = { imageData };
    return disconnectedIcon;
  } catch (e) {
    return null;
  } finally {
    bitmap?.close?.();
  }
}

const DEFAULT_ACTION_ICON = { path: { "16": "/assets/icons/icon16.png", "32": "/assets/icons/icon32.png", "48": "/assets/icons/icon48.png" } };
let toolbarRenderSeq = 0;
let toolbarApplyChain = Promise.resolve();
// What the toolbar shows now, so an unchanged state (most checks) costs no rendering or API calls.
let appliedToolbarKey = '';

// Badge text colours chosen for contrast on each badge background.
const BADGE_TEXT = { '#f59e0b': '#192b35', '#0284c7': '#ffffff', '#64748b': '#ffffff', '#dc2626': '#ffffff' };

// Compact zero-dependency ISO country -> primary browser UI languages (Item 9).
// Unmapped countries are treated as neutral so there are never false positives.
const COUNTRY_LANGUAGES = {
  US: ['en'], GB: ['en'], CA: ['en', 'fr'], AU: ['en'], NZ: ['en'], IE: ['en', 'ga'], SG: ['en', 'zh', 'ms', 'ta'],
  DE: ['de'], AT: ['de'], CH: ['de', 'fr', 'it', 'rm'], LI: ['de'], LU: ['fr', 'de', 'lb'],
  FR: ['fr'], BE: ['nl', 'fr', 'de'], MC: ['fr'],
  NL: ['nl'],
  ES: ['es'], MX: ['es'], AR: ['es'], CO: ['es'], CL: ['es'], PE: ['es'], VE: ['es'], EC: ['es'], UY: ['es'], CR: ['es'], PA: ['es'],
  PT: ['pt'], BR: ['pt'],
  IT: ['it'], SM: ['it'],
  TR: ['tr'],
  IR: ['fa'], AF: ['fa', 'ps'], TJ: ['tg', 'fa'],
  RU: ['ru'], BY: ['be', 'ru'], KZ: ['kk', 'ru'],
  UA: ['uk', 'ru'],
  PL: ['pl'], CZ: ['cs'], SK: ['sk'], HU: ['hu'], RO: ['ro'], BG: ['bg'], HR: ['hr'], RS: ['sr'], SI: ['sl'], GR: ['el'], CY: ['el', 'tr'],
  SE: ['sv'], NO: ['no', 'nb', 'nn'], FI: ['fi', 'sv'], DK: ['da'], IS: ['is'], EE: ['et'], LV: ['lv'], LT: ['lt'],
  JP: ['ja'], KR: ['ko'], CN: ['zh'], TW: ['zh'], HK: ['zh', 'en'], MO: ['zh', 'pt'],
  VN: ['vi'], TH: ['th'], ID: ['id'], MY: ['ms', 'en'], PH: ['tl', 'fil', 'en'],
  IN: ['hi', 'en'], PK: ['ur', 'en'], BD: ['bn'],
  IL: ['he', 'iw', 'ar'], PS: ['ar'],
  SA: ['ar'], AE: ['ar'], EG: ['ar'], QA: ['ar'], KW: ['ar'], BH: ['ar'], OM: ['ar'], JO: ['ar'], LB: ['ar'], IQ: ['ar'], MA: ['ar', 'fr'], TN: ['ar', 'fr'], DZ: ['ar', 'fr'],
  ZA: ['en', 'af', 'zu'], NG: ['en'], KE: ['en', 'sw'],
  AZ: ['az'], AM: ['hy'], GE: ['ka'], UZ: ['uz']
};

function getBrowserLangCode() {
  const raw = chrome.i18n?.getUILanguage?.() || (typeof navigator !== 'undefined' && navigator.language) || '';
  return String(raw).split(/[-_]/)[0].trim().toLowerCase();
}

function evaluateLanguageConsistency(countryCode) {
  const code = normalizeCountryCode(countryCode);
  const expected = code ? COUNTRY_LANGUAGES[code] : null;
  const browserLang = getBrowserLangCode();
  if (!expected || !browserLang) return { known: false, match: true, browserLang, expected: [] };
  return { known: true, match: expected.includes(browserLang), browserLang, expected };
}

function hasActiveLanguageMismatch(v4Code, v6Code) {
  for (const code of [v4Code, v6Code]) {
    if (!code) continue;
    const res = evaluateLanguageConsistency(code);
    if (res.known && !res.match) return true;
  }
  return false;
}

function zoneOffsetMinutes(timeZone) {
  try {
    const name = new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'longOffset' })
      .formatToParts(new Date()).find(part => part.type === 'timeZoneName')?.value || '';
    if (name === 'GMT' || name === 'UTC') return 0;
    const m = name.match(/^(?:GMT|UTC)([+\-−])(\d{1,2})(?::?(\d{2}))?$/i);
    return m ? (m[1] === '+' ? 1 : -1) * (Number(m[2]) * 60 + Number(m[3] || 0)) : null;
  } catch (e) {
    return null;
  }
}

function hasActiveTimezoneMismatch(v4Info, v6Info) {
  let browserZone = '';
  try { browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (e) {}
  const browserOffset = browserZone ? zoneOffsetMinutes(browserZone) : null;
  if (browserOffset === null) return false;
  for (const info of [v4Info, v6Info]) {
    if (!info?.ip || info.pending === true || !info.timezone || info.timezone === 'N/A') continue;
    const ipOffset = zoneOffsetMinutes(info.timezone);
    if (ipOffset !== null && ipOffset !== browserOffset) return true;
  }
  return false;
}

function exitIpKey(v4Info, v6Info) {
  const v4 = v4Info?.ip ? String(v4Info.ip).trim().toLowerCase() : '';
  const v6 = v6Info?.ip ? canonicalIPv6(v6Info.ip) : '';
  return [v4, v6].filter(Boolean).join('|');
}

function sanitizeCountryRuleList(list) {
  if (!Array.isArray(list)) return null;
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    const code = normalizeCountryCode(raw);
    if (code && !seen.has(code)) {
      seen.add(code);
      out.push(code);
      if (out.length >= 100) break;
    }
  }
  return out;
}

function evaluateCountryRule(v4Info, v6Info, settings, isOffline = false, isStale = false) {
  const mode = settings?.countryRuleMode === 'allow' || settings?.countryRuleMode === 'block' ? settings.countryRuleMode : 'off';
  const list = sanitizeCountryRuleList(settings?.countryRuleList) || [];
  if (mode === 'off' || !list.length || isOffline || isStale) {
    return { violated: false, mode, offendingCodes: [], offendingEntries: [] };
  }
  const listSet = new Set(list);
  const offendingEntries = [];
  const offendingCodes = [];
  const seenCodes = new Set();
  const candidates = [
    { family: 'IPv4', info: v4Info },
    { family: 'IPv6', info: v6Info }
  ];
  for (const { family, info } of candidates) {
    if (!info?.ip || info.pending === true) continue;
    const code = normalizeCountryCode(info.countryCode);
    if (!code) continue;
    const bad = mode === 'allow' ? !listSet.has(code) : listSet.has(code);
    if (bad) {
      offendingEntries.push({ family, code, country: getFullCountryName(code, info.country) });
      if (!seenCodes.has(code)) {
        seenCodes.add(code);
        offendingCodes.push(code);
      }
    }
  }
  return { violated: offendingEntries.length > 0, mode, offendingCodes, offendingEntries };
}

let countryRuleNotifyChain = Promise.resolve(false);
function checkAndNotifyCountryRule(v4Info, v6Info, settings, isOffline = false, isStale = false) {
  const run = countryRuleNotifyChain.catch(() => false).then(() =>
    deliverCountryRuleNotification(v4Info, v6Info, settings, isOffline, isStale)
  );
  countryRuleNotifyChain = run;
  return run;
}

async function deliverCountryRuleNotification(v4Info, v6Info, settings, isOffline = false, isStale = false) {
  try {
    const evalRes = evaluateCountryRule(v4Info, v6Info, settings, isOffline, isStale);
    const sess = await sessionStore.get('lastCountryRuleAlertKey').catch(() => ({}));
    const prevKey = sess?.lastCountryRuleAlertKey || '';
    if (!evalRes.violated) {
      if (prevKey) await persistSessionState({ lastCountryRuleAlertKey: '' });
      return false;
    }
    const key = `${evalRes.mode}|${[...evalRes.offendingCodes].sort().join(',')}`;
    if (key === prevKey) return false;
    if (settings && settings.enableNotifications === false) {
      await persistSessionState({ lastCountryRuleAlertKey: key });
      return true;
    }
    const firstCode = evalRes.offendingCodes[0];
    let iconUrl = chrome.runtime.getURL('assets/icons/icon48.png');
    if (firstCode) {
      const flagCandidate = chrome.runtime.getURL(`assets/flags/flag-${firstCode.toLowerCase()}.png`);
      try {
        const flagRes = await fetch(flagCandidate);
        if (flagRes.ok) {
          iconUrl = flagCandidate;
          flagRes.body?.cancel?.().catch(() => {});
        }
      } catch (e) {}
    }
    const names = [...new Set(evalRes.offendingEntries.map(e => `${e.country} (${e.code})`))].join(', ');
    const title = evalRes.mode === 'block'
      ? 'VPN Alert: Blocked Country Detected'
      : 'VPN Alert: Outside Allowed Countries';
    const message = evalRes.mode === 'block'
      ? `${names} is on your blocked country list.`
      : `${names} is not in your allowed country list.`;
    const delivered = await createNotification('leakhalo-country-rule', {
      type: 'basic',
      iconUrl,
      title,
      message,
      priority: 2
    });
    if (delivered) await persistSessionState({ lastCountryRuleAlertKey: key });
    return delivered;
  } catch (e) {
    return false;
  }
}

// Item 8: RAM-only session IP/country history — strictly chrome.storage.session, NEVER chrome.storage.local.
const SESSION_HISTORY_MAX = 10;
let historyChain = Promise.resolve();
function recordSessionHistoryEntry(info, family, settings) {
  const run = historyChain.catch(() => {}).then(async () => {
    if (!chrome.storage.session) return;
    if (settings?.enableSessionHistory === false) return;
    const latestSettings = (await chrome.storage.local.get('appSettings').catch(() => ({})))?.appSettings;
    if (latestSettings?.enableSessionHistory === false) return;
    if (!info?.ip || info.pending === true) return;
    const ip = family === 'v6' ? canonicalIPv6(info.ip) : String(info.ip).trim();
    const countryCode = normalizeCountryCode(info.countryCode);
    const country = countryCode ? getFullCountryName(countryCode, info.country) : (info.country || 'Unknown Country');
    const saved = await chrome.storage.session.get('sessionHistory').catch(() => ({}));
    const list = Array.isArray(saved?.sessionHistory) ? [...saved.sessionHistory] : [];
    const lastForFamilyIdx = list.findIndex(entry => entry && entry.family === family);
    if (lastForFamilyIdx !== -1) {
      const prev = list[lastForFamilyIdx];
      if (prev.ip === ip && prev.countryCode === countryCode) return;
      if (prev.ip === ip && !prev.countryCode && countryCode) {
        list[lastForFamilyIdx] = { ...prev, countryCode, country };
        await chrome.storage.session.set({ sessionHistory: list }).catch(() => {});
        return;
      }
    }
    const next = [{ ip, countryCode, country, family, ts: Date.now() }, ...list].slice(0, SESSION_HISTORY_MAX);
    await chrome.storage.session.set({ sessionHistory: next }).catch(() => {});
  });
  historyChain = run;
  return run;
}

function clearSessionHistoryStorage() {
  const run = historyChain.catch(() => {}).then(async () => {
    if (!chrome.storage.session) return;
    if (typeof chrome.storage.session.remove === 'function') {
      await chrome.storage.session.remove('sessionHistory').catch(() => {});
    } else {
      await chrome.storage.session.set({ sessionHistory: [] }).catch(() => {});
    }
  });
  historyChain = run;
  return run;
}

// Item 13: RAM-only Connection Stability Timer.
function buildStableAnchorKey(v4Info, v6Info) {
  const v4Ip = v4Info?.ip && v4Info.pending !== true ? String(v4Info.ip).trim() : '';
  const v4Code = v4Ip ? normalizeCountryCode(v4Info.countryCode) : '';
  const v6Ip = v6Info?.ip && v6Info.pending !== true ? canonicalIPv6(v6Info.ip) : '';
  const v6Code = v6Ip ? normalizeCountryCode(v6Info.countryCode) : '';
  if (!v4Ip && !v6Ip) return '';
  return `${v4Ip}|${v4Code}|${v6Ip}|${v6Code}`;
}

async function syncConnectionStability(v4Info, v6Info, isOffline = false, probeError = false, isStale = false) {
  const saved = await sessionStore.get(['connectionStableSince', 'stableAnchorKey']).catch(() => ({}));
  if (isOffline || probeError || isStale) {
    if (saved?.connectionStableSince || saved?.stableAnchorKey) {
      await persistSessionState({ connectionStableSince: null, stableAnchorKey: '' });
    }
    return;
  }
  const anchor = buildStableAnchorKey(v4Info, v6Info);
  if (!anchor) {
    if (saved?.connectionStableSince || saved?.stableAnchorKey) {
      await persistSessionState({ connectionStableSince: null, stableAnchorKey: '' });
    }
    return;
  }
  if (anchor !== saved?.stableAnchorKey || typeof saved?.connectionStableSince !== 'number' || !(saved.connectionStableSince > 0)) {
    await persistSessionState({ connectionStableSince: Date.now(), stableAnchorKey: anchor });
  }
}

// Item 12: Smart LeakHalo Toolbar Ring state machine (active ONLY in flag mode over flag/split icons).
function computeToolbarRingLevel({
  badgeMode, iconKind, settings, shieldEffective, webRtcPolicyState,
  webrtcAuditState, exitKey, countryRule, divergence, isV4V6Split, v4Info, v6Info, v4Code, v6Code
}) {
  if (badgeMode !== 'flag' || settings?.enableToolbarRing === false) return 'none';
  if (iconKind !== 'flag' && iconKind !== 'split') return 'none';

  const scanEnabled = settings?.enableWebRtcScan !== false;
  const audit = scanEnabled && webrtcAuditState && webrtcAuditState.exitIp && webrtcAuditState.exitIp === exitKey
    ? webrtcAuditState
    : null;

  if (countryRule?.violated === true || audit?.hasPublicLeak === true) {
    return 'danger';
  }

  const externalProtected = webRtcPolicyState?.levelOfControl === 'controlled_by_other_extensions' &&
    webRtcPolicyState?.value === 'disable_non_proxied_udp';
  const armorWarn = settings?.enableAntiLeakShield === false ||
    (settings?.enableAntiLeakShield !== false && shieldEffective === false && !externalProtected);
  const webrtcWarn = !!(audit && (audit.hasLanVisible === true || audit.hasDifferentRoute === true));
  const routeWarn = settings?.warnRouteDivergence === true && (!!divergence || isV4V6Split);
  const tzWarn = settings?.showTimeZone === true && hasActiveTimezoneMismatch(v4Info, v6Info);
  const langWarn = settings?.showLanguageCheck === true && hasActiveLanguageMismatch(v4Code, v6Code);

  if (armorWarn || webrtcWarn || routeWarn || tzWarn || langWarn) {
    return 'warn';
  }
  return 'none';
}

// Works out icon, badge and title for the current state without rendering anything: the icon is
// described ({ kind, codes }) so an unchanged state can be recognised before any drawing.
async function planToolbar(v4Info, v6Info, isOffline, probeError) {
  const [res, sess] = await Promise.all([
    chrome.storage.local.get(['appSettings', 'routeDivergence', 'v4Unverified', 'lastCheckedAt', 'shieldEffective', 'webRtcPolicyState']),
    sessionStore.get(['sessionStale', 'lastCheckedAt', 'webrtcAuditState']).catch(() => ({}))
  ]);
  const badgeMode = (res.appSettings && res.appSettings.badgeMode) ? res.appSettings.badgeMode : 'flag';

  // Failure states take precedence over cached locations: a stale flag must not look verified.
  if (isOffline || probeError) {
    return {
      icon: { kind: 'grey' },
      ringLevel: 'none',
      // Offline is the grey icon alone; only a provider error adds a badge.
      badgeText: probeError ? 'ERR' : '',
      badgeColor: probeError ? '#f59e0b' : '#64748b',
      title: probeError ? 'LeakHalo: Unable to verify network' : 'LeakHalo: Disconnected / No Internet Connection'
    };
  }
  const effectiveCheckedAt = typeof sess?.lastCheckedAt === 'number' ? sess.lastCheckedAt : res.lastCheckedAt;
  const stale = isDisplayStale(sess?.sessionStale, effectiveCheckedAt);
  if (stale || (!v4Info?.ip && !v6Info?.ip)) {
    const isPaused = res.appSettings?.enableAutoRefresh === false;
    return {
      icon: { kind: 'default' },
      ringLevel: 'none',
      badgeText: '',
      badgeColor: null,
      title: isPaused ? 'LeakHalo: Auto-check paused (click to check)' : (chrome.i18n?.getMessage?.('defaultTitle') || 'LeakHalo: Checking your connection…')
    };
  }

  // The split-route warning is opt-in (Settings): by default the main country is shown alone.
  const divergence = res.appSettings?.warnRouteDivergence === true &&
    res.routeDivergence && v4Info?.ip && v4Info.ip === res.routeDivergence.primaryIp &&
    Array.isArray(res.routeDivergence.alts) && res.routeDivergence.alts.length ? res.routeDivergence : null;
  const v4Code = normalizeCountryCode(v4Info?.countryCode);
  const v6Code = normalizeCountryCode(v6Info?.countryCode);
  const altCode = divergence
    ? divergence.alts.map(alt => normalizeCountryCode(alt.geo?.countryCode)).find(code => code && code !== v4Code) || ''
    : '';
  const primaryCode = v4Code || v6Code;
  const primaryName = primaryCode ? getFullCountryName(primaryCode, v4Code ? v4Info.country : v6Info.country) : '';
  const isV4V6Split = !v4Info?.pending && !v6Info?.pending && !res.v4Unverified &&
    !!(v4Code && v6Code && v4Code !== v6Code);
  const countryRule = evaluateCountryRule(v4Info, v6Info, res.appSettings, false, false);

  const lines = [];
  if (countryRule.violated) {
    const ruleCodes = countryRule.offendingCodes.join(', ');
    lines.push(countryRule.mode === 'block'
      ? `Country Rule Alert: Blocked country (${ruleCodes})`
      : `Country Rule Alert: Outside allowed countries (${ruleCodes})`);
  }
  if (divergence) {
    lines.push('Sites see different IPs',
      `${divergence.primarySource}: ${divergence.primaryIp}${v4Code ? ` (${v4Code})` : ''}`,
      ...divergence.alts.map(alt => {
        const code = normalizeCountryCode(alt.geo?.countryCode);
        return `${alt.source}: ${alt.ip}${code ? ` (${code})` : ''}`;
      }));
  }
  if (isV4V6Split) {
    lines.push('Split Route Detected', `IPv4: ${getFullCountryName(v4Code, v4Info?.country)} (${v4Code}) | IPv6: ${getFullCountryName(v6Code, v6Info?.country)} (${v6Code})`);
  }
  const locating = v4Info?.pending === true || (!v4Info?.ip && v6Info?.pending === true);
  lines.push(primaryCode ? `Location: ${primaryName} (${primaryCode})`
    : `LeakHalo: ${locating ? 'locating…' : 'location unknown'} · ${v4Info?.ip || v6Info?.ip}`);
  const title = lines.join('\n');
  const warning = !!divergence || isV4V6Split;

  if (badgeMode === 'off') {
    return {
      icon: { kind: 'default' },
      ringLevel: 'none',
      badgeText: countryRule.violated ? '!' : (warning ? '!' : ''),
      badgeColor: countryRule.violated ? '#dc2626' : '#f59e0b',
      title
    };
  }

  // Two flags: IPv4/IPv6 split first, otherwise a divergence whose routes are in different countries.
  const secondCode = isV4V6Split ? v6Code : (v4Code ? altCode : '');
  const icon = primaryCode && secondCode ? { kind: 'split', codes: [v4Code || primaryCode, secondCode] }
    : primaryCode ? { kind: 'flag', codes: [primaryCode] } : { kind: 'default' };

  const ringLevel = computeToolbarRingLevel({
    badgeMode,
    iconKind: icon.kind,
    settings: res.appSettings,
    shieldEffective: res.shieldEffective,
    webRtcPolicyState: res.webRtcPolicyState,
    webrtcAuditState: sess?.webrtcAuditState,
    exitKey: exitIpKey(v4Info, v6Info),
    countryRule,
    divergence,
    isV4V6Split,
    v4Info,
    v6Info,
    v4Code: v4Info?.pending === true ? '' : v4Code,
    v6Code: v6Info?.pending === true ? '' : v6Code
  });

  let badgeText = '';
  let badgeColor = null;
  if (badgeMode === 'text' && primaryCode) {
    badgeText = primaryCode;
    badgeColor = countryRule.violated ? '#dc2626' : (warning ? '#f59e0b' : '#0284c7');
  } else if (countryRule.violated) {
    badgeText = '!';
    badgeColor = '#dc2626';
  } else if (divergence) {
    // Same-country or unknown-country divergence still needs a visible marker.
    badgeText = '!';
    badgeColor = '#f59e0b';
  }
  return { icon, ringLevel, badgeText, badgeColor, title };
}

async function renderPlannedIcon(icon, ringLevel = 'none') {
  if (icon.kind === 'grey') return (await renderDisconnectedIcon().catch(() => null)) || DEFAULT_ACTION_ICON;
  if ((icon.kind === 'split' || icon.kind === 'flag') && (ringLevel === 'warn' || ringLevel === 'danger')) {
    const ringed = await renderFlagWithRing(icon.codes, ringLevel).catch(() => null);
    if (ringed) return ringed;
  }
  if (icon.kind === 'split') {
    const split = await renderSplitFlagIcon(icon.codes[0], icon.codes[1]).catch(() => null);
    if (split) return split;
  }
  if (icon.kind === 'split' || icon.kind === 'flag') {
    const flagPath = `/assets/flags/flag-${icon.codes[0].toLowerCase()}.png`;
    return { path: { "16": flagPath, "32": flagPath, "48": flagPath } };
  }
  return DEFAULT_ACTION_ICON;
}

// Renders are planned concurrently but applied one at a time, and a plan superseded by a newer
// call is dropped, so an older render can never overwrite newer state.
async function updateToolbarDisplay(v4Info, v6Info, isOffline = false, probeError = false) {
  const seq = ++toolbarRenderSeq;
  const plan = await planToolbar(v4Info, v6Info, isOffline, probeError).catch(() => null);
  if (!plan) return;
  toolbarApplyChain = toolbarApplyChain.catch(() => {}).then(async () => {
    if (seq !== toolbarRenderSeq) return;
    const key = JSON.stringify(plan);
    if (key === appliedToolbarKey) return;
    appliedToolbarKey = '';
    let iconOk = true;
    try {
      const rendered = await renderPlannedIcon(plan.icon, plan.ringLevel);
      if (seq !== toolbarRenderSeq) return;
      await chrome.action.setIcon(rendered);
    } catch (e) {
      if (seq !== toolbarRenderSeq) return;
      try {
        await chrome.action.setIcon(DEFAULT_ACTION_ICON);
      } catch (err) {
        iconOk = false;
      }
    }
    if (seq !== toolbarRenderSeq) return;
    await chrome.action.setBadgeText({ text: plan.badgeText });
    if (seq !== toolbarRenderSeq) return;
    if (plan.badgeColor) {
      await chrome.action.setBadgeBackgroundColor({ color: plan.badgeColor });
      await chrome.action.setBadgeTextColor?.({ color: BADGE_TEXT[plan.badgeColor] || '#ffffff' });
    }
    if (seq !== toolbarRenderSeq) return;
    await chrome.action.setTitle({ title: plan.title });
    if (iconOk) appliedToolbarKey = key;
  });
  return toolbarApplyChain;
}

// Returns true when the change counts as announced (shown, or notifications are switched off) and
// false when it was throttled or failed, so the caller can retry it on a later probe.
// Resolves true only when Chrome actually created the notification.
function createNotification(id, options) {
  return new Promise((resolve) => {
    try {
      chrome.notifications.create(id, options, () => resolve(!chrome.runtime.lastError));
    } catch (e) {
      resolve(false);
    }
  });
}

// One alert at a time per address family, so the throttle check and its timestamp cannot
// interleave between two checks.
const notifyChains = {};
function sendIPChangeNotification(type, oldIp, newGeo) {
  const run = (notifyChains[type] || Promise.resolve()).catch(() => false).then(() => deliverIPChangeNotification(type, oldIp, newGeo));
  notifyChains[type] = run;
  return run;
}

async function deliverIPChangeNotification(type, oldIp, newGeo) {
  try {
    const now = Date.now();
    // Throttled per address family, so an IPv4 and an IPv6 change in the same check both arrive.
    const throttleKey = `lastNotifTime${type}`;
    const stored = await chrome.storage.local.get([throttleKey, 'appSettings', 'announcedCountries']);
    const enableNotifs = stored.appSettings ? stored.appSettings.enableNotifications !== false : true;
    const newCode = normalizeCountryCode(newGeo.countryCode);
    const oldCode = normalizeCountryCode(stored.announcedCountries?.[type]);
    if (!enableNotifs) {
      if (newCode) await rememberAnnouncedCountry(type, newCode);
      else await forgetAnnouncedCountry(type);
      return true;
    }
    const lastNotif = stored[throttleKey] || 0;
    if (now - lastNotif < 4000) return false;

    // One notification per kind: a newer alert replaces the older one instead of piling up.
    const notifId = `leakhalo_ip_change_${type}`;
    // A new country is what matters most (a VPN that dropped, say), so it gets its own alert;
    // a new address in the same country is a routine change.
    const countryChanged = !!(oldCode && newCode && oldCode !== newCode);
    const flagEmoji = newCode ? ` (${newCode})` : '';
    const newCountryName = newCode ? getFullCountryName(newCode, newGeo.country) : '';
    const knownCountry = newCountryName ? ` in ${newCountryName}` : '';
    const message = countryChanged
      ? `Changed from ${oldIp} to ${newGeo.ip}: ${getFullCountryName(oldCode, '')} → ${newCountryName}`
      : oldIp
        ? `Changed from ${oldIp} to ${newGeo.ip}${knownCountry}`
        : `Connected with ${newGeo.ip}${knownCountry}`;

    let iconUrl = chrome.runtime.getURL('assets/icons/icon48.png');
    if (newCode) {
      const flagCandidate = chrome.runtime.getURL(`assets/flags/flag-${newCode.toLowerCase()}.png`);
      try {
        const flagRes = await fetch(flagCandidate);
        if (flagRes.ok) {
          iconUrl = flagCandidate;
          flagRes.body?.cancel?.().catch(() => {});
        }
      } catch (e) {}
    }

    const delivered = await createNotification(notifId, {
      type: 'basic',
      iconUrl: iconUrl,
      title: countryChanged ? `Country changed: ${oldCode} → ${newCode}` : `${type} IP Changed${flagEmoji}`,
      message: message,
      priority: 2
    });
    if (delivered) {
      await chrome.storage.local.set({ [throttleKey]: now });
      if (newCode) await rememberAnnouncedCountry(type, newCode);
      else await forgetAnnouncedCountry(type);
    }
    return delivered;
  } catch (e) {
    return false;
  }
}

// The country of the address the user was last told about, per family, so an alert can say
// whether the country changed.
async function rememberAnnouncedCountry(type, code) {
  const { announcedCountries } = await chrome.storage.local.get('announcedCountries');
  if (announcedCountries?.[type] !== code) await chrome.storage.local.set({ announcedCountries: { ...(announcedCountries || {}), [type]: code } });
}

async function forgetAnnouncedCountry(type) {
  const { announcedCountries } = await chrome.storage.local.get('announcedCountries');
  if (announcedCountries?.[type]) {
    const updated = { ...announcedCountries };
    delete updated[type];
    await chrome.storage.local.set({ announcedCountries: updated });
  }
}

// Resolves true once the divergence counts as announced (shown, or notifications are off). False
// while the opt-in warning is off or the alert was throttled or failed, so it is retried later.
async function sendRouteDivergenceNotification(divergence, primaryInfo) {
  try {
    const now = Date.now();
    // Separate throttle: an IP-change notification a moment earlier must not swallow this one.
    const stored = await chrome.storage.local.get(['lastRouteNotifTime', 'appSettings']);
    if (stored.appSettings?.warnRouteDivergence !== true) return false; // warning is opt-in
    if (stored.appSettings && stored.appSettings.enableNotifications === false) return true;
    if (now - (stored.lastRouteNotifTime || 0) < 4000) return false;
    const where = (ip, info) => normalizeCountryCode(info?.countryCode) ? `${ip} (${info.country})` : ip;
    const alts = divergence.alts.map(alt => `${alt.source}: ${where(alt.ip, alt.geo)}`).join('\n');
    const delivered = await createNotification('leakhalo_route_divergence', {
      type: 'basic',
      iconUrl: chrome.runtime.getURL('assets/icons/icon48.png'),
      title: 'Sites see different IPs',
      message: `${divergence.primarySource}: ${where(divergence.primaryIp, primaryInfo)}\n${alts}\nA proxy, VPN rule or your internet provider's routing sends some sites through a different IP.`,
      priority: 2
    });
    if (delivered) await chrome.storage.local.set({ lastRouteNotifTime: now });
    return delivered;
  } catch (e) {
    return false;
  }
}

chrome.notifications?.onClicked?.addListener((id) => chrome.notifications.clear(id));

// Answers from IP and location services are a few hundred bytes; anything far larger is not one.
const MAX_RESPONSE_BYTES = 64 * 1024;
async function fetchWithTimeout(url, options = {}, timeoutMs = 3500) {
  await Promise.all([providerCooldownReady, sessionStateReady]);
  const origin = new URL(url).origin;
  if (isOriginCoolingDown(origin)) throw new Error('Provider cooling down');
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), timeoutMs);
  let onExternalAbort = null;
  if (options.signal) {
    if (options.signal.aborted) {
      clearTimeout(id);
      controller.abort();
    } else {
      onExternalAbort = () => controller.abort();
      options.signal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }
  try {
    const res = await fetch(url, {
      ...options,
      cache: 'no-store',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      signal: controller.signal
    });
    if (res.status === 429) {
      const retryAfter = res.headers?.get?.('Retry-After');
      const seconds = Number(retryAfter);
      const parsed = Number.isFinite(seconds) && seconds > 0
        ? seconds * 1000
        : Math.max(0, Date.parse(retryAfter || '') - Date.now());
      await markProviderCooldown(origin, Math.min(24 * 60 * 60_000, Math.max(5 * 60_000, parsed || 0)));
    }
    if (res.status === 403) {
      await markProviderCooldown(origin, 120_000);
    }
    // Error answers are never read by the callers: release the body instead of downloading it.
    const length = Number(res.headers?.get?.('Content-Length'));
    if (!res.ok || length > MAX_RESPONSE_BYTES) {
      res.body?.cancel?.().catch(() => {});
      if (res.ok) throw new Error('Response too large');
      return { ok: false, status: res.status, headers: res.headers, text: async () => '', json: async () => { throw new Error('No body'); } };
    }
    let body = '';
    if (res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let totalBytes = 0;
      const onAbort = () => { reader.cancel().catch(() => {}); };
      if (controller.signal.aborted) onAbort();
      else controller.signal.addEventListener('abort', onAbort, { once: true });
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (controller.signal.aborted) throw new Error('Timed out');
          if (done) break;
          totalBytes += value.byteLength;
          if (totalBytes > MAX_RESPONSE_BYTES) {
            await reader.cancel().catch(() => {});
            throw new Error('Response too large');
          }
          body += decoder.decode(value, { stream: true });
        }
        if (controller.signal.aborted) throw new Error('Timed out');
        body += decoder.decode();
      } catch (err) {
        if (controller.signal.aborted) throw new Error('Timed out');
        throw err;
      } finally {
        controller.signal.removeEventListener('abort', onAbort);
      }
    } else {
      const aborted = new Promise((_, reject) => {
        if (controller.signal.aborted) reject(new Error('Timed out'));
        controller.signal.addEventListener('abort', () => reject(new Error('Timed out')), { once: true });
      });
      body = await Promise.race([res.text(), aborted]);
      if (body.length > MAX_RESPONSE_BYTES) throw new Error('Response too large');
    }
    return {
      ok: res.ok,
      status: res.status,
      headers: res.headers,
      text: async () => body,
      json: async () => JSON.parse(body)
    };
  } finally {
    clearTimeout(id);
    if (options.signal && onExternalAbort) {
      options.signal.removeEventListener('abort', onExternalAbort);
    }
  }
}

// A public IP is never in these ranges: a captive portal or local proxy answering a request must
// not be taken for the address websites see. (Documentation ranges stay valid; tests use them.)
function isNonPublicIPv4(parts) {
  const [a, b] = parts;
  return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
    (a === 192 && b === 0 && parts[2] === 0) || (a === 198 && (b === 18 || b === 19));
}

function isValidIPv4(ip) {
  if (typeof ip !== 'string') return false;
  const parts = ip.trim().split('.');
  return parts.length === 4 && parts.every(part => /^(0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255) &&
    !isNonPublicIPv4(parts.map(Number));
}

function isValidIPv6(ip) {
  if (typeof ip !== 'string') return false;
  ip = ip.trim();
  if (!ip.includes(':') || ip.length > 39 || !/^[0-9a-f:]+$/i.test(ip)) return false;
  let canonical;
  try {
    canonical = new URL(`http://[${ip}]/`).hostname.slice(1, -1);
  } catch (e) {
    return false;
  }
  // Unspecified, loopback, IPv4-mapped, NAT64, discard-only, link-local, site-local, unique-local and multicast addresses.
  return !(canonical === '::' || canonical === '::1' || canonical.startsWith('::ffff:') ||
    canonical.startsWith('64:ff9b:') || canonical.startsWith('100::') || /^fe[89abcdef][0-9a-f]:/.test(canonical) ||
    /^f[cd][0-9a-f]{2}:/.test(canonical) || /^ff[0-9a-f]{2}:/.test(canonical));
}

// IPv4 is discovered from two independent vantage points at once:
//   edge        – Cloudflare's network (trace endpoint, then icanhazip, which Cloudflare operates)
//   independent – ipify, then LaFibre (Scaleway), RIPEstat (RIPE NCC), ident.me, GeoJS, and Amazon's checkip
// Proxies, VPN rules and provider routing can send some destinations through another public IP,
// so the two may legitimately see different public IPs. The displayed IP always comes from the
// edge group (falling back to the independent group), so the answer never depends on which
// endpoint happened to respond first or on whether the popup is open.
function firstIPv4(sources, hedgeMs = IPV4_HEDGE_MS) {
  const active = sources.filter(s => !isOriginCoolingDown(s.origin));
  if (!active.length) return Promise.resolve(null);
  return new Promise((resolve) => {
    const controller = new AbortController();
    const failedOrigins = new Set();
    let settled = false;
    let nextIndex = 0;
    let inFlight = 0;
    let hedgeTimer = null;

    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(hedgeTimer);
      try { controller.abort(); } catch (e) {}
      if (value) {
        resetNetworkCooldown(value.origin);
        for (const failed of failedOrigins) markNetworkCooldown(failed);
      }
      resolve(value ? value.result : null);
    };

    const startNext = () => {
      if (settled || nextIndex >= active.length) return;
      const item = active[nextIndex++];
      inFlight++;
      clearTimeout(hedgeTimer);
      if (nextIndex < active.length) {
        hedgeTimer = setTimeout(startNext, hedgeMs);
      }
      item.run(controller.signal).then((result) => {
        finish({ origin: item.origin, result });
      }).catch((err) => {
        inFlight--;
        if (!settled && err?.code !== 'CF_V6_ONLY' && err?.code !== 'RIPE_V6_ONLY' && !controller.signal.aborted) {
          failedOrigins.add(item.origin);
        }
        if (!settled) {
          if (nextIndex < active.length) startNext();
          else if (inFlight <= 0) finish(null);
        }
      });
    };

    startNext();
  });
}

async function probePublicIPv4(isManual = false) {
  await Promise.all([providerCooldownReady, sessionStateReady]);
  if (isManual) {
    setCfTraceV6Until(0);
    clearNetworkCooldowns();
  }
  const buster = `_t=${Date.now()}`;
  const plain = (url, source, timeoutMs = 2000) => (signal) => {
    const t0 = nowPerfMs();
    return fetchWithTimeout(url, { signal }, timeoutMs).then(async (res) => {
      if (!res.ok) throw new Error();
      const ip = ((await res.text()) || '').trim();
      if (isValidIPv4(ip)) return { ip, countryCode: '', source, latencyMs: sanitizeLatencyMs(nowPerfMs() - t0) };
      throw new Error();
    });
  };
  const cloudflare = (signal) => {
    const t0 = nowPerfMs();
    return fetchWithTimeout(`https://cloudflare.com/cdn-cgi/trace?${buster}`, { signal }, 2000).then(async (res) => {
      if (!res.ok) throw new Error();
      const text = await res.text();
      const ipMatch = text.match(/^ip=([^\r\n]+)/m);
      const locMatch = text.match(/^loc=([^\r\n]+)/m);
      if (ipMatch && ipMatch[1].includes(':')) {
        setCfTraceV6Until(Date.now() + CF_TRACE_V6_SKIP_MS);
        const err = new Error('CF IPv6 trace');
        err.code = 'CF_V6_ONLY';
        throw err;
      }
      if (ipMatch && isValidIPv4(ipMatch[1].trim())) {
        return {
          ip: ipMatch[1].trim(),
          countryCode: locMatch && locMatch[1] ? normalizeCountryCode(locMatch[1]) : '',
          source: 'Cloudflare',
          latencyMs: sanitizeLatencyMs(nowPerfMs() - t0)
        };
      }
      throw new Error();
    });
  };
  const ipify = (signal) => {
    const t0 = nowPerfMs();
    return fetchWithTimeout(`https://api.ipify.org?format=json&${buster}`, { signal }, 2000).then(async (res) => {
      if (!res.ok) throw new Error();
      const data = await res.json();
      if (data && isValidIPv4(data.ip)) return { ip: data.ip.trim(), countryCode: '', source: 'ipify', latencyMs: sanitizeLatencyMs(nowPerfMs() - t0) };
      throw new Error();
    });
  };
  const ripeStat = (timeoutMs) => (signal) => {
    const t0 = nowPerfMs();
    return fetchWithTimeout(`https://stat.ripe.net/data/whats-my-ip/data.json?${buster}`, { signal }, timeoutMs).then(async (res) => {
      if (!res.ok) throw new Error();
      const data = await res.json();
      const ip = typeof data?.data?.ip === 'string' ? data.data.ip.trim() : '';
      if (isValidIPv4(ip)) return { ip, countryCode: '', source: 'RIPEstat', latencyMs: sanitizeLatencyMs(nowPerfMs() - t0) };
      if (isValidIPv6(ip)) {
        const err = new Error('RIPEstat IPv6 response');
        err.code = 'RIPE_V6_ONLY';
        throw err;
      }
      throw new Error();
    });
  };

  const edgeSources = [];
  if (Date.now() >= cfTraceV6Until) {
    edgeSources.push({ origin: 'https://cloudflare.com', run: cloudflare });
  }
  edgeSources.push({ origin: 'https://ipv4.icanhazip.com', run: plain(`https://ipv4.icanhazip.com?${buster}`, 'icanhazip') });

  const independentSources = [
    { origin: 'https://api.ipify.org', run: ipify },
    { origin: 'https://ipv4.lafibre.info', run: plain(`https://ipv4.lafibre.info/ip.php?${buster}`, 'lafibre', FALLBACK_FETCH_TIMEOUT_MS) },
    { origin: 'https://stat.ripe.net', run: ripeStat(FALLBACK_FETCH_TIMEOUT_MS) },
    { origin: 'https://v4.ident.me', run: plain(`https://v4.ident.me?${buster}`, 'ident.me', FALLBACK_FETCH_TIMEOUT_MS) },
    { origin: 'https://ipv4.geojs.io', run: plain(`https://ipv4.geojs.io/v1/ip?${buster}`, 'GeoJS', FALLBACK_FETCH_TIMEOUT_MS) },
    { origin: 'https://checkip.amazonaws.com', run: plain(`https://checkip.amazonaws.com?${buster}`, 'Amazon', FALLBACK_FETCH_TIMEOUT_MS) }
  ];

  const [edge, independent] = await Promise.all([
    firstIPv4(edgeSources),
    firstIPv4(independentSources)
  ]);

  return { edge, independent };
}

const ROUTE_PAIR_TTL_MS = 2 * 60_000;   // "consecutive" probes must also be close in time
// A mismatch must also last this long: while a VPN connects, old connections keep the previous
// route for a few seconds, and fast checks would otherwise report that transition as a split.
let ROUTE_MIN_PERSIST_MS = 15_000;
const PRIMARY_INDEPENDENT_SOURCE = 'ipify'; // the independent group's first provider
const FALLBACK_CONFIRMATIONS = 2;        // independent-only answers needed to replace an edge IP
const GROUP_MISSES_AS_KNOWN = 2;         // a group silent this long no longer vouches for an old IP
// After the edge group has been silent this long, earlier alternate-route evidence no longer holds
// the shown IP: a new independent answer is then accepted after FALLBACK_CONFIRMATIONS probes.
let EDGE_SILENT_RELEASE_MS = 3 * 60_000;

// Pure decision step for one IPv4 probe (no I/O). Inputs:
//   observation  { edge, independent } answers ({ ip, countryCode, source }) or null
//   cachedV4     the IPv4 currently shown ({ ip, vantage: 'edge' | 'independent', ... }) or null
//   state        persisted { announcedIp, lastPairKeys, lastPairAt, edgeMisses, indepMisses, fallback }
//   divergence   persisted { primaryIp, primarySource, alts: [{ source, ip, geo, geoAt, since }], since }
// Model:
//   * Shown IP: the edge answer. Without it, an independent answer that is known alternate-route
//     evidence never replaces the shown IP (held, "Verifying"); a new independent value replaces an
//     edge-derived IP only after it is seen in FALLBACK_CONFIRMATIONS consecutive probes.
//   * Divergence evidence is kept per independent provider. A provider's evidence is confirmed by
//     the same mismatch in two strictly consecutive probes and removed only when that provider
//     itself agrees with the edge or reports a different IP. Fallback providers never erase it.
//   * Notifications compare the shown IP with announcedIp, the last IP the user was told about.
//     A change is announced once no vantage point that could still see the old IP does, so
//     staggered switches, reverts and successive changes produce exactly one correct message.
function evaluateIPv4Route(observation, cachedV4, state, divergence, now = Date.now()) {
  const { edge, independent } = observation;
  // IPv4 identity survives probes where IPv4 is briefly absent (IPv6-only answers), so evidence
  // and holds keep applying when it returns.
  const ref = cachedV4?.ip ? cachedV4 : (state?.lastV4?.ip ? state.lastV4 : null);
  const cachedIp = ref?.ip || null;
  const st = {
    announcedIp: state?.announcedIp || cachedIp,
    // A split candidate survives while it keeps being observed (TTL between observations).
    lastPairKeys: (state?.lastPairKeys || []).filter(k => now - (state?.pairSeen?.[k] || state?.lastPairAt || 0) <= ROUTE_PAIR_TTL_MS),
    pairSince: {},
    pairSeen: {},
    lastPairAt: now,
    edgeMisses: edge ? 0 : Math.min(GROUP_MISSES_AS_KNOWN, (state?.edgeMisses || 0) + 1),
    indepMisses: independent ? 0 : Math.min(GROUP_MISSES_AS_KNOWN, (state?.indepMisses || 0) + 1),
    edgeSilentSince: edge ? null : (state?.edgeSilentSince || now),
    fallback: null, // strictly consecutive: only the independent-only branch below keeps it
    lastV4: ref ? { ip: ref.ip, vantage: ref.vantage || 'edge' } : null,
    // Independent IPs seen disagreeing with the edge for the IP currently shown (confirmed or not).
    altSeen: state?.altSeen && state.altSeen.primaryIp === cachedIp ? { primaryIp: cachedIp, list: [...state.altSeen.list] } : { primaryIp: cachedIp, list: [] }
  };
  let div = divergence && cachedIp && divergence.primaryIp === cachedIp && Array.isArray(divergence.alts)
    ? { ...divergence, alts: divergence.alts.map(alt => ({ ...alt })) }
    : null;

  // 1. The IPv4 to show.
  let primary = null;
  let held = false;
  if (edge) {
    primary = { ...edge, vantage: 'edge' };
    st.fallback = null;
  } else if (independent) {
    const edgeLongSilent = now - st.edgeSilentSince >= EDGE_SILENT_RELEASE_MS;
    const knownAlternate = !edgeLongSilent && ((!!div && div.alts.some(alt => alt.ip === independent.ip)) ||
      st.altSeen.list.some(seen => seen.ip === independent.ip));
    if (independent.ip === cachedIp) {
      primary = { ...independent, vantage: ref.vantage || 'independent' };
    } else if (cachedIp && knownAlternate) {
      held = true;
    } else if (!cachedIp || ref.vantage === 'independent') {
      primary = { ...independent, vantage: 'independent' };
    } else {
      const prev = state?.fallback;
      st.fallback = prev?.ip === independent.ip
        ? { ip: independent.ip, count: prev.count + 1 }
        : { ip: independent.ip, count: 1 };
      if (st.fallback.count >= FALLBACK_CONFIRMATIONS) {
        primary = { ...independent, vantage: 'independent' };
        st.fallback = null;
      } else {
        held = true;
      }
    }
  }
  // With no IPv4 answer at all nothing was learned, so keep what is shown and all evidence. The
  // shown IPv4 is held ("Verifying") until both groups have missed GROUP_MISSES_AS_KNOWN probes in
  // a row: a single timeout on a dual-stack network must not drop the IPv4 card.
  const noAnswer = !edge && !independent;
  if (noAnswer && cachedIp && !(st.edgeMisses >= GROUP_MISSES_AS_KNOWN && st.indepMisses >= GROUP_MISSES_AS_KNOWN)) held = true;
  const shownIp = primary ? primary.ip : (held ? cachedIp : null);
  if (div && shownIp !== div.primaryIp) div = null; // the shown IP moved: old evidence is stale
  if (st.altSeen.primaryIp !== shownIp) st.altSeen = { primaryIp: shownIp, list: [] };
  if (primary) st.lastV4 = { ip: primary.ip, vantage: primary.vantage };

  // 2. Divergence evidence, per independent provider.
  const confirmed = [];
  const pairKeys = [];
  if (edge && independent) {
    const own = div ? div.alts.find(alt => alt.source === independent.source) : null;
    if (edge.ip === independent.ip) {
      if (independent.source === PRIMARY_INDEPENDENT_SOURCE) {
        // The independent group's main provider agrees: evidence a fallback provider left while it
        // was unavailable is no longer backed by anything (that fallback is asked only when it fails).
        if (div) div.alts = [];
        st.altSeen.list = [];
      } else {
        if (own) div.alts = div.alts.filter(alt => alt !== own); // this provider now agrees
        st.altSeen.list = st.altSeen.list.filter(seen => seen.source !== independent.source);
      }
    } else {
      if (edge.ip === shownIp && !st.altSeen.list.some(seen => seen.source === independent.source && seen.ip === independent.ip)) {
        st.altSeen.list = [...st.altSeen.list.filter(seen => seen.source !== independent.source), { source: independent.source, ip: independent.ip }].slice(-4);
      }
      // Keyed by the IP pair, not the provider: ipify and its fallback seeing the same alternate
      // IP is the same evidence.
      const key = `${edge.ip}|${independent.ip}`;
      pairKeys.push(key);
      const since = st.lastPairKeys.includes(key) && state?.pairSince?.[key] ? state.pairSince[key] : now;
      st.pairSince[key] = since;
      st.pairSeen[key] = now;
      if (own && own.ip !== independent.ip) div.alts = div.alts.filter(alt => alt !== own); // contradicted
      const still = !!div && div.alts.some(alt => alt.ip === independent.ip);
      if (!still && st.lastPairKeys.includes(key) && now - since >= ROUTE_MIN_PERSIST_MS) {
        if (!div) div = { primaryIp: edge.ip, primarySource: edge.source, alts: [], since: now };
        const alt = { source: independent.source, ip: independent.ip, geo: null, geoAt: 0, since: now };
        div.alts.push(alt);
        confirmed.push(alt);
      }
    }
    if (div) div.primarySource = edge.source;
  } else if (independent) {
    // Without an edge answer a provider can still withdraw its own evidence: it no longer sees
    // the alternate IP it reported.
    if (div) div.alts = div.alts.filter(alt => alt.source !== independent.source || alt.ip === independent.ip);
    st.altSeen.list = st.altSeen.list.filter(seen => seen.source !== independent.source || seen.ip === independent.ip);
  }
  if (div && !div.alts.length) div = null;
  if (edge && independent) {
    st.lastPairKeys = pairKeys; // agreement or a different pair replaces the candidate
  } else {
    // An incomplete probe (one side or both missing) is neutral unless an answering side
    // contradicts the candidate; on a flaky network it must not restart the persistence clock.
    st.lastPairKeys = st.lastPairKeys.filter(k => {
      const [kEdge, kAlt] = k.split('|');
      return !(edge && edge.ip !== kEdge) && !(independent && independent.ip !== kAlt);
    });
    for (const k of st.lastPairKeys) {
      st.pairSince[k] = state?.pairSince?.[k] || now;
      st.pairSeen[k] = state?.pairSeen?.[k] || state?.lastPairAt || now;
    }
  }

  // 3. Change notification against the last announced IP.
  let notify = null;
  if (!st.announcedIp) {
    st.announcedIp = shownIp; // first result: a baseline, not a change
  } else if (!noAnswer && shownIp && shownIp !== st.announcedIp) {
    const stillSeen = [edge?.ip, independent?.ip].includes(st.announcedIp);
    const edgeSettled = !!edge || st.edgeMisses >= GROUP_MISSES_AS_KNOWN;
    const indepSettled = !!independent || st.indepMisses >= GROUP_MISSES_AS_KNOWN;
    const isKnownSplit = !!div && div.alts.some(alt => alt.ip === st.announcedIp);
    // The caller advances announcedIp only after the notification is delivered (or notifications
    // are off), so a throttled announcement is retried with the correct "from".
    if (!stillSeen && !isKnownSplit && edgeSettled && indepSettled) notify = { from: st.announcedIp, to: shownIp };
  }

  return { primary, held, state: st, divergence: div, confirmed, notify };
}

// Canonical (compressed, lower-case) IPv6, so two spellings of one address compare equal.
function canonicalIPv6(ip) {
  try { return new URL(`http://[${ip.trim()}]/`).hostname.slice(1, -1); } catch (e) { return ip.trim().toLowerCase(); }
}

// Cloudflare's edge first (icanhazip), like IPv4, so a Split Route compares the two address
// families from the same vantage point. Networks that silently drop IPv6 (VPN kill switches)
// would otherwise cost two full timeouts: ipify starts after IPV6_HEDGE_MS or as soon as
// icanhazip fails, and the wait never exceeds IPV6_TIMEOUT_MS.
const IPV6_TIMEOUT_MS = 2200;
const IPV6_HEDGE_MS = 700;
function getFastPublicIPv6() {
  const buster = `_t=${Date.now()}`;
  const recordV6 = (ip, t0) => {
    lastMeasuredV6LatencyMs = sanitizeLatencyMs(nowPerfMs() - t0);
    return canonicalIPv6(ip);
  };
  const icanhazip = () => {
    const t0 = nowPerfMs();
    return fetchWithTimeout(`https://ipv6.icanhazip.com?${buster}`, {}, IPV6_TIMEOUT_MS).then(async (res) => {
      if (!res.ok) throw new Error();
      const text = await res.text();
      if (isValidIPv6(text?.trim())) return recordV6(text, t0);
      throw new Error();
    });
  };
  const ipify = (timeoutMs) => {
    const t0 = nowPerfMs();
    return fetchWithTimeout(`https://api6.ipify.org?format=json&${buster}`, {}, timeoutMs).then(async (res) => {
      if (!res.ok) throw new Error();
      const data = await res.json();
      if (data && isValidIPv6(data.ip)) return recordV6(data.ip, t0);
      throw new Error();
    });
  };
  const identMe = (timeoutMs) => {
    const t0 = nowPerfMs();
    return fetchWithTimeout(`https://v6.ident.me?${buster}`, {}, timeoutMs).then(async (res) => {
      if (!res.ok) throw new Error();
      const text = await res.text();
      if (isValidIPv6(text?.trim())) return recordV6(text, t0);
      throw new Error();
    });
  };
  const lafibreV6 = (timeoutMs) => {
    const t0 = nowPerfMs();
    return fetchWithTimeout(`https://ipv6.lafibre.info/ip.php?${buster}`, {}, timeoutMs).then(async (res) => {
      if (!res.ok) throw new Error();
      const text = await res.text();
      if (isValidIPv6(text?.trim())) return recordV6(text, t0);
      throw new Error();
    });
  };
  const geoJsV6 = (timeoutMs) => {
    const t0 = nowPerfMs();
    return fetchWithTimeout(`https://ipv6.geojs.io/v1/ip?${buster}`, {}, timeoutMs).then(async (res) => {
      if (!res.ok) throw new Error();
      const text = await res.text();
      if (isValidIPv6(text?.trim())) return recordV6(text, t0);
      throw new Error();
    });
  };
  return new Promise((resolve) => {
    const started = Date.now();
    let primaryDone = false, primaryIp = null, backup = null, settled = false;
    const finish = (ip) => { if (!settled) { settled = true; clearTimeout(hedge); resolve(ip); } };
    const startBackup = () => {
      if (backup) return;
      const remainingMs = Math.max(300, IPV6_TIMEOUT_MS - (Date.now() - started));
      backup = Promise.any([
        ipify(remainingMs),
        lafibreV6(remainingMs),
        identMe(remainingMs),
        geoJsV6(remainingMs)
      ])
        .then(ip => { if (!primaryDone || !primaryIp) finish(ip); return ip; })
        .catch(() => { if (primaryDone) finish(primaryIp); return null; });
    };
    const hedge = setTimeout(startBackup, IPV6_HEDGE_MS);
    icanhazip().then(ip => { primaryDone = true; primaryIp = ip; finish(ip); }).catch(() => {
      primaryDone = true;
      if (backup) backup.then(() => finish(null)); else { clearTimeout(hedge); startBackup(); backup.then(() => finish(null)); }
    });
  });
}

const regionNames = (() => {
  try { return new Intl.DisplayNames(['en'], { type: 'region' }); } catch (e) { return null; }
})();

function getFullCountryName(code, fallbackName) {
  const cleanCode = typeof code === 'string' ? code.trim().toUpperCase() : '';
  const shortNames = { PS: 'Palestine' };
  if (cleanCode && shortNames[cleanCode]) return shortNames[cleanCode];
  if (cleanCode && regionNames) {
    try {
      const name = regionNames.of(cleanCode);
      if (name && name !== cleanCode) return name;
    } catch (e) {}
  }
  const cleanFallback = (typeof fallbackName === 'string' && !fallbackName.startsWith('Unknown') && !fallbackName.startsWith('Detected')) ? fallbackName : '';
  if (cleanFallback && cleanFallback.length > 2) {
    return cleanFallback;
  }
  return cleanCode || cleanFallback || 'Unknown Country';
}

// Pseudo codes that are not countries: XX/ZZ unknown, T1 Tor, A1/A2 anonymous proxy and
// satellite, O1 other, EU/AP regions. They must never show as a country or a flag.
const PSEUDO_COUNTRY_CODES = new Set(['XX', 'ZZ', 'T1', 'A1', 'A2', 'O1', 'EU', 'AP']);
function normalizeCountryCode(code) {
  if (typeof code !== 'string' || !/^[a-z]{2}$/i.test(code.trim())) return '';
  const upper = code.trim().toUpperCase();
  return PSEUDO_COUNTRY_CODES.has(upper) ? '' : upper;
}

function normalizeCoordinate(value, limit) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) && Math.abs(number) <= limit ? number : null;
}

// Some services answer 0,0 ("Null Island") when they have no location: that is no location.
function normalizeLatLon(lat, lon) {
  const la = normalizeCoordinate(lat, 90), lo = normalizeCoordinate(lon, 180);
  return la === null || lo === null || (la === 0 && lo === 0) ? { lat: null, lon: null } : { lat: la, lon: lo };
}

// Placeholder words some services use for an unknown city or region.
function cleanPlace(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  return /^(unknown|n\/?a|none|null|-+)$/i.test(text) ? '' : text;
}

// "AS13335 Cloudflare, Inc." → { asn: 'AS13335', name: 'Cloudflare, Inc.' }
function splitAsnPrefix(org) {
  const match = (org || '').match(/^(AS\d+)\s*[-_:|]?\s*(.*)$/i);
  return match ? { asn: match[1].toUpperCase(), name: match[2] || match[1].toUpperCase() } : { asn: '', name: org || '' };
}

// Matched as whole words, so "cloud" no longer catches an ISP in St. Cloud and "aws" no word
// that merely contains it. Relay and mobile networks are checked before datacenters: Cloudflare
// WARP runs on Cloudflare's network (AS13335) but is a relay, while AS13335 alone is Datacenter.
const RELAY_PATTERN = /\b(cloudflare warp|icloud private relay|private relay|mullvad|proton ?vpn|proton ag|nordvpn|nord security|expressvpn|express vpn|surfshark|windscribe|ivpn|private internet access|cyberghost|hide\.me|tor exit|tailscale|wireguard|openvpn|mysterium|adguard vpn|hotspot shield|tunnelbear|vyprvpn|ipvanish|purevpn|airvpn|perfect privacy|vpn)\b/i;
const MOBILE_PATTERN = /\b(mobile|cellular|irancell|mtn irancell|mobile communication company of iran|mci|rightel|t-mobile|verizon wireless|vodafone mobile|at&t mobility|orange mobile|china mobile|jio|airtel mobile|turkcell|megafon|beeline mobile)\b/i;
const DATACENTER_PATTERN = new RegExp('\\b(' + [
  'hetzner', 'ovh', 'ovhcloud', 'digitalocean', 'amazon', 'aws', 'google cloud', 'linode', 'akamai',
  'vultr', 'm247', 'leaseweb', 'choopa', 'oracle', 'cloudflare', 'fastly', 'serverius', 'contabo',
  'hostinger', 'tencent', 'alibaba', 'azure', 'microsoft', 'datacenter', 'data center', 'data centre', 'hosting',
  '(?<!st\\.? )cloud', 'servers?', 'vps', 'dedicated', 'colocation', 'hivelocity', 'cogent', 'psychz', 'quadranet',
  'scaleway', 'equinix', 'ipvolume', 'datacamp', 'stark industries', 'aeza',
  'frantech', 'buyvm', 'constant company', 'amanah', 'tzulo', 'zenlayer', 'packet', 'iomart', 'upcloud', 'kamatera',
  'worldstream', 'velia', 'ionos', '1and1', 'strato', 'aruba', 'selectel', 'timeweb', 'reg\\.ru', 'beget',
  'gcore', 'edgecenter', 'cdn77', 'latitude\\.sh', 'cherry servers'
].join('|') + ')\\b', 'i');
const RELAY_ASNS = new Set(['AS209103', 'AS62371', 'AS39351']);
const MOBILE_ASNS = new Set(['AS44244', 'AS197207', 'AS57218', 'AS21928', 'AS22394', 'AS20057']);
// AS13335 is Cloudflare's global infrastructure (Datacenter); only explicit Cloudflare WARP is VPN / Relay.
const DATACENTER_ASNS = new Set([
  'AS13335', 'AS16509', 'AS14618', 'AS15169', 'AS396982', 'AS8075', 'AS14061', 'AS24940', 'AS16276',
  'AS63949', 'AS20473', 'AS31898', 'AS51167', 'AS12876', 'AS9009', 'AS60068', 'AS54113', 'AS45102',
  'AS132203', 'AS60781', 'AS16265', 'AS47583', 'AS202425', 'AS212238', 'AS199524', 'AS210644',
  'AS44477', 'AS53667'
]);

function normalizeAsn(rawAsn, org) {
  const raw = rawAsn === null || rawAsn === undefined ? '' : String(rawAsn).trim().toUpperCase();
  if (/^AS\d+$/.test(raw)) return raw;
  if (/^\d+$/.test(raw)) return `AS${raw}`;
  return splitAsnPrefix(org).asn;
}

function classifyConnectionType(data) {
  const text = [data.isp, data.org, data.domain].filter(Boolean).join(' ');
  const rawType = (data.type || '').toLowerCase();
  const asn = normalizeAsn(data.asn, data.org);

  if (data.isVpn || data.isProxy || rawType === 'vpn' || rawType === 'proxy') return 'VPN / Relay';
  if (RELAY_PATTERN.test(text) || (asn && RELAY_ASNS.has(asn))) return 'VPN / Relay';
  if (data.isMobile || rawType === 'cellular' || rawType === 'mobile') return 'Mobile';
  if (MOBILE_PATTERN.test(text) || (asn && MOBILE_ASNS.has(asn))) return 'Mobile';
  if (data.isHosting || rawType === 'hosting' || rawType === 'datacenter') return 'Datacenter';
  if (DATACENTER_PATTERN.test(text) || (asn && DATACENTER_ASNS.has(asn))) return 'Datacenter';
  return 'Unknown';
}

// Recent lookups survive the service worker being stopped (session storage is memory only), so
// switching back and forth between VPN exits does not ask the location services again.
const GEO_CACHE_KEY = 'geoMemoryCache';
const geoCacheReady = (chrome.storage.session?.get(GEO_CACHE_KEY) || Promise.resolve({})).then((saved) => {
  for (const [ip, info] of Object.entries(saved?.[GEO_CACHE_KEY] || {})) if (!geoMemoryCache.has(ip)) geoMemoryCache.set(ip, info);
}).catch(() => {});

function rememberGeo(ip, info) {
  const now = Date.now();
  for (const [k, v] of geoMemoryCache.entries()) {
    if (!v?.updatedAt || now - v.updatedAt >= GEO_MEMORY_CACHE_MS) geoMemoryCache.delete(k);
  }
  geoMemoryCache.delete(ip);
  geoMemoryCache.set(ip, info);
  if (geoMemoryCache.size > 8) geoMemoryCache.delete(geoMemoryCache.keys().next().value);
  chrome.storage.session?.set({ [GEO_CACHE_KEY]: Object.fromEntries(geoMemoryCache) }).catch(() => {});
}

async function getGeoLocation(ip, initialCountryCode = '', useRecentCache = true) {
  await geoCacheReady;
  const cached = useRecentCache ? geoMemoryCache.get(ip) : null;
  if (cached && Date.now() - cached.updatedAt < GEO_MEMORY_CACHE_MS) {
    geoMemoryCache.delete(ip);
    geoMemoryCache.set(ip, cached);
    return { ...cached, updatedAt: Date.now() };
  }
  const deadline = Date.now() + GEO_LOOKUP_TIMEOUT_MS;
  const result = await withTimeout(fetchGeoLocation(ip, initialCountryCode, deadline), GEO_LOOKUP_TIMEOUT_MS,
    () => unresolvedGeoInfo(ip, initialCountryCode));
  // Only complete answers are remembered: a failed or country-only lookup is retried later.
  if (!geoIncomplete(result)) rememberGeo(ip, result);
  return result;
}

// After a provider fails, the next one is tried only while the lookup's deadline has not passed,
// so a lookup that already timed out stops sending requests.
// Hedged waterfall: starts primary geo provider, and hedges with fallbacks if delayed or errored.
async function fetchGeoLocation(ip, initialCountryCode = '', deadline = Infinity) {
  if (!isValidIPv4(ip) && !isValidIPv6(ip)) throw new Error('Invalid IP address');
  const hedgeController = new AbortController();
  const hedgeSignal = hedgeController.signal;
  const timeLeft = (ms) => Math.min(ms, deadline - Date.now());

  const tryIpwho = async () => {
    if (timeLeft(3000) <= 0) throw new Error('Timeout');
    const res = await fetchWithTimeout(`https://ipwho.is/${ip}`, { signal: hedgeSignal }, timeLeft(3000));
    if (!res.ok) throw new Error('ipwho failed');
    const data = await res.json();
    if (data && data.success === false && /limit|quota|too many/i.test(data.message || '')) {
      await markProviderCooldown('https://ipwho.is', 15 * 60_000);
    }
    if (!data || !data.success) throw new Error('ipwho invalid');
    const countryCode = normalizeCountryCode(data.country_code) || normalizeCountryCode(initialCountryCode);
    const countryName = getFullCountryName(countryCode, data.country);
    const ispStr = (data.connection && (data.connection.isp || data.connection.org)) || 'N/A';
    const asnStr = data.connection && data.connection.asn ? `AS${data.connection.asn}` : 'N/A';
    const connType = classifyConnectionType({
      isp: ispStr,
      org: data.connection?.org,
      asn: asnStr,
      domain: data.connection?.domain,
      type: data.connection?.type,
      isVpn: data.connection?.is_vpn,
      isProxy: data.connection?.is_proxy,
      isHosting: data.connection?.is_datacenter
    });
    return {
      ip, country: countryName, countryCode,
      city: cleanPlace(data.city), region: cleanPlace(data.region),
      isp: ispStr, asn: asnStr,
      timezone: (data.timezone && data.timezone.id) || 'N/A',
      connectionType: connType, ...normalizeLatLon(data.latitude, data.longitude), updatedAt: Date.now()
    };
  };

  const tryGeojs = async () => {
    if (timeLeft(3000) <= 0) throw new Error('Timeout');
    const res = await fetchWithTimeout(`https://get.geojs.io/v1/ip/geo/${ip}.json`, { signal: hedgeSignal }, timeLeft(3000));
    if (!res.ok) throw new Error('geojs failed');
    const data = await res.json();
    if (!data || (!data.country_code && !data.country)) throw new Error('geojs invalid');
    const countryCode = normalizeCountryCode(data.country_code) || normalizeCountryCode(initialCountryCode);
    const countryName = getFullCountryName(countryCode, data.country);
    const org = splitAsnPrefix(data.organization);
    const asnStr = data.asn ? `AS${data.asn}` : (org.asn || 'N/A');
    const ispStr = data.organization_name || org.name || 'N/A';
    const connType = classifyConnectionType({ isp: ispStr, org: data.organization || data.organization_name, asn: asnStr });
    return {
      ip, country: countryName, countryCode,
      city: cleanPlace(data.city), region: cleanPlace(data.region),
      isp: ispStr, asn: asnStr, timezone: data.timezone || 'N/A',
      connectionType: connType, ...normalizeLatLon(data.latitude, data.longitude), updatedAt: Date.now()
    };
  };

  const tryIpinfo = async () => {
    if (timeLeft(3000) <= 0) throw new Error('Timeout');
    const res = await fetchWithTimeout(`https://ipinfo.io/${ip}/json`, { signal: hedgeSignal }, timeLeft(3000));
    if (!res.ok) throw new Error('ipinfo failed');
    const data = await res.json();
    if (data?.error && /limit|quota|too many/i.test(JSON.stringify(data.error))) {
      await markProviderCooldown('https://ipinfo.io', 15 * 60_000);
    }
    if (!data || (!data.country && !data.org) || data.error) throw new Error('ipinfo invalid');
    const countryCode = normalizeCountryCode(data.country) || normalizeCountryCode(initialCountryCode);
    const countryName = getFullCountryName(countryCode, '');
    const [lat, lon] = typeof data.loc === 'string' ? data.loc.split(',') : [];
    const org = splitAsnPrefix(data.org);
    const asnStr = org.asn || 'N/A';
    const ispStr = org.name || 'N/A';
    const connType = classifyConnectionType({ isp: ispStr, org: data.org, asn: asnStr });
    return {
      ip, country: countryName, countryCode,
      city: cleanPlace(data.city), region: cleanPlace(data.region),
      isp: ispStr, asn: asnStr, timezone: data.timezone || 'N/A',
      connectionType: connType, ...normalizeLatLon(lat, lon), updatedAt: Date.now()
    };
  };

  const tryIpquery = async () => {
    if (timeLeft(3000) <= 0) throw new Error('Timeout');
    const res = await fetchWithTimeout(`https://api.ipquery.io/${ip}?format=json`, { signal: hedgeSignal }, timeLeft(3000));
    if (!res.ok) throw new Error('ipquery failed');
    const data = await res.json();
    if (!data || (!data.location?.country_code && !data.location?.country && !data.isp?.org && !data.isp?.isp)) {
      throw new Error('ipquery invalid');
    }
    const countryCode = normalizeCountryCode(data.location?.country_code) || normalizeCountryCode(initialCountryCode);
    const countryName = getFullCountryName(countryCode, data.location?.country || '');
    const ispStr = data.isp?.isp || data.isp?.org || 'N/A';
    const asnStr = normalizeAsn(data.isp?.asn, data.isp?.org) || 'N/A';
    const connType = classifyConnectionType({
      isp: ispStr,
      org: data.isp?.org,
      asn: asnStr,
      isVpn: data.risk?.is_vpn,
      isProxy: data.risk?.is_proxy || data.risk?.is_tor,
      isMobile: data.risk?.is_mobile,
      isHosting: data.risk?.is_datacenter
    });
    return {
      ip, country: countryName, countryCode,
      city: cleanPlace(data.location?.city), region: cleanPlace(data.location?.state),
      isp: ispStr, asn: asnStr, timezone: data.location?.timezone || 'N/A',
      connectionType: connType, ...normalizeLatLon(data.location?.latitude, data.location?.longitude), updatedAt: Date.now()
    };
  };

  return new Promise((resolve) => {
    let resolved = false;
    let pendingCount = 0;
    const timers = [];

    const finish = (result) => {
      if (resolved) return;
      resolved = true;
      timers.forEach(t => clearTimeout(t));
      try { hedgeController.abort(); } catch (e) {}
      resolve(result || unresolvedGeoInfo(ip, initialCountryCode));
    };

    let p2Started = false;
    let p3Started = false;
    let p4Started = false;

    const startP4 = () => {
      if (p4Started || resolved) return;
      p4Started = true;
      pendingCount++;
      tryIpquery().then(finish).catch(() => {
        pendingCount--;
        if (pendingCount <= 0) finish(null);
      });
    };

    const startP3 = () => {
      if (p3Started || resolved) return;
      p3Started = true;
      pendingCount++;
      const timerP4 = setTimeout(startP4, GEO_HEDGE_MS);
      timers.push(timerP4);
      tryIpinfo().then(finish).catch(() => {
        clearTimeout(timerP4);
        startP4();
        pendingCount--;
        if (pendingCount <= 0) finish(null);
      });
    };

    const startP2 = () => {
      if (p2Started || resolved) return;
      p2Started = true;
      pendingCount++;
      const timerP3 = setTimeout(startP3, GEO_HEDGE_MS);
      timers.push(timerP3);
      tryGeojs().then(finish).catch(() => {
        clearTimeout(timerP3);
        startP3();
        pendingCount--;
        if (pendingCount <= 0) finish(null);
      });
    };

    pendingCount++;
    const timerP2 = setTimeout(startP2, GEO_HEDGE_MS);
    timers.push(timerP2);
    tryIpwho().then(finish).catch(() => {
      clearTimeout(timerP2);
      startP2();
      pendingCount--;
      if (pendingCount <= 0) finish(null);
    });
  });
}

// Result when no geolocation provider answered: never a "Locating..." placeholder.
function unresolvedGeoInfo(ip, initialCountryCode = '') {
  const resolvedCode = normalizeCountryCode(initialCountryCode);
  return {
    ip: ip,
    country: getFullCountryName(resolvedCode, ''),
    countryCode: resolvedCode,
    city: '',
    region: '',
    isp: 'N/A',
    asn: 'N/A',
    timezone: 'N/A',
    connectionType: 'Unknown',
    lat: null,
    lon: null,
    updatedAt: Date.now()
  };
}

function makePendingGeoInfo(ip, countryCode = '') {
  const code = normalizeCountryCode(countryCode);
  return {
    ip,
    country: code ? getFullCountryName(code, '') : 'Locating...',
    countryCode: code,
    pending: true, // placeholder until geolocation answers; always re-enriched on the next probe
    city: '',
    region: '',
    isp: 'N/A',
    asn: 'N/A',
    timezone: 'N/A',
    connectionType: 'Unknown',
    lat: null,
    lon: null,
    updatedAt: Date.now()
  };
}

// Plain reachability check, independent of CORS headers and provider cooldowns: any HTTP answer,
// even an error page, proves a working connection.
async function internetReachable() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3_000);
  const ping = (url) => fetch(url, { mode: 'no-cors', cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer', signal: controller.signal });
  const urls = [
    'https://cloudflare.com/cdn-cgi/trace',
    'https://api.ipify.org/',
    'https://checkip.amazonaws.com/',
    'https://stat.ripe.net/data/whats-my-ip/data.json',
    'https://ipv4.lafibre.info/ip.php'
  ];
  try {
    await Promise.any(urls.map(ping));
    return true;
  } catch (e) {
    return false;
  } finally {
    clearTimeout(timer);
    controller.abort(); // the first answer decides; the others need not finish
  }
}

// repeat: keep retrying every 15 s after the quick steps. Without it (the browser itself reports
// offline, so the 'online' event will follow) only the quick steps run, as a safety net in case
// that event never reaches this worker, e.g. when Chrome starts before the network is up.
// A lookup that produced no country, or only a country (every location service failed and the
// country came from Cloudflare), is retried on GEO_RETRY_INTERVAL_MS.
function geoIncomplete(info) {
  return !normalizeCountryCode(info?.countryCode) || (!info.city && (!info.isp || info.isp === 'N/A'));
}

function scheduleOfflineRetry(repeat = true) {
  if (offlineRetry.timer || (!repeat && offlineRetry.step >= OFFLINE_RETRY_MS.length)) return;
  const delay = OFFLINE_RETRY_MS[Math.min(offlineRetry.step++, OFFLINE_RETRY_MS.length - 1)];
  offlineRetry.timer = setTimeout(async () => {
    offlineRetry.timer = null;
    if (!(await autoChecksEnabled())) return;
    fetchAllBackgroundLocations(true).catch(() => {});
  }, delay);
}

async function autoChecksEnabled() {
  const { appSettings } = await chrome.storage.local.get('appSettings');
  return appSettings?.enableAutoRefresh !== false;
}

function resetOfflineRetry() {
  clearTimeout(offlineRetry.timer);
  offlineRetry.timer = null;
  offlineRetry.step = 0;
}

function resetErrGrace() {
  errFailureStartedAt = 0;
  errRetryStep = 0;
  clearTimeout(errRetryTimer);
  errRetryTimer = null;
}

function scheduleErrRetry(delay) {
  clearTimeout(errRetryTimer);
  errRetryTimer = setTimeout(async () => {
    errRetryTimer = null;
    if (!(await autoChecksEnabled())) return;
    fetchAllBackgroundLocations(true).catch(() => {});
  }, delay);
  if (typeof errRetryTimer === 'object' && typeof errRetryTimer?.unref === 'function') errRetryTimer.unref();
}

// Same fields as routeState apart from the probe timestamp, to skip rewriting an unchanged state.
const sameRouteState = (a, b) => JSON.stringify({ ...(a || {}), lastPairAt: 0, pairSeen: null }) === JSON.stringify({ ...(b || {}), lastPairAt: 0, pairSeen: null });

async function fetchAllBackgroundLocations(forceRefresh = false, minimumIntervalMs = PROBE_INTERVAL_MS, isManual = false) {
  if (activeProbePromise) {
    if (!forceRefresh) return activeProbePromise;
    if (isManual) queuedForceIsManual = true;
    if (!queuedForceProbePromise) {
      const qClear = clearGeneration;
      queuedForceProbePromise = activeProbePromise.catch(() => {}).then(() => {
        if (qClear !== clearGeneration) return null;
        const manual = queuedForceIsManual;
        queuedForceProbePromise = null;
        queuedForceIsManual = false;
        return fetchAllBackgroundLocations(true, minimumIntervalMs, manual);
      });
    }
    return queuedForceProbePromise;
  }

  // A probe abandoned by the watchdog may still finish later; it must not overwrite newer state.
  const generation = ++probeGeneration;
  const current = () => generation === probeGeneration;
  const commit = async (values) => { if (current() && Object.keys(values).length) await chrome.storage.local.set(values); };
  const work = (async () => {
    {
      await Promise.all([providerCooldownReady, sessionStateReady]);
      const [stored, sessionData] = await Promise.all([
        chrome.storage.local.get([
          'latestV4Info',
          'latestV6Info',
          'isOffline',
          'probeError',
          'v4Unverified',
          'appSettings',
          'routeState',
          'routeDivergence',
          'pendingV6Notice',
          'lastKnownV6Ip',
          'lastCheckedAt'
        ]),
        sessionStore.get(['lastProbeAt', 'lastCheckedAt', 'sessionStale']).catch(() => ({}))
      ]);
      const lastProbeAt = sessionData?.lastProbeAt;
      const effectiveCheckedAt = typeof sessionData?.lastCheckedAt === 'number' ? sessionData.lastCheckedAt : stored.lastCheckedAt;
      const wasStale = isDisplayStale(sessionData?.sessionStale, effectiveCheckedAt);

      const cachedV4 = stored.latestV4Info || null;
      const cachedV6 = stored.latestV6Info || null;
      const result = (v4Info, v6Info, isOffline = false, probeError = false) => ({ v4Info, v6Info, isOffline, probeError });
      // Without any stored result there is nothing to fall back on, so the interval never applies.
      const hasPending = cachedV4?.pending === true || cachedV6?.pending === true;
      const hasResult = !!((cachedV4 && !cachedV4.pending) || (cachedV6 && !cachedV6.pending) || stored.isOffline || stored.probeError);
      // The slower interval does not apply after a failed or offline check (recovery shows at
      // once) or while a different route is shown: the server only sees its own route.
      const watchRoutes = !!stored.routeDivergence && stored.appSettings?.warnRouteDivergence === true;
      const fastPopupWatch = minimumIntervalMs < PROBE_INTERVAL_MS && (stored.isOffline || stored.probeError || watchRoutes);
      const interval = fastPopupWatch ? Math.min(minimumIntervalMs, POPUP_PROBE_INTERVAL_MS) : minimumIntervalMs;
      if (!forceRefresh && !hasPending && !wasStale && hasResult && Date.now() - (lastProbeAt || 0) < interval) {
        return result(cachedV4, cachedV6, stored.isOffline === true, stored.probeError === true);
      }

      if (current()) await persistSessionState({ lastProbeAt: Date.now() });

      // The browser knows it has no network: show that at once, without requests that can only fail.
      // Mostly the 'online' event (or the alarm, if the worker slept) ends this state.
      if (!deviceOnline()) {
        resetErrGrace();
        const nowOff = Date.now();
        if (current()) {
          await persistSessionState({
            lastCheckedAt: nowOff,
            sessionStale: false,
            lastLatencyMs: null,
            connectionStableSince: null,
            stableAnchorKey: '',
            lastCountryRuleAlertKey: ''
          });
        }
        await commit({ isOffline: true, probeError: false, lastCheckedAt: nowOff });
        if (stored.appSettings?.enableAutoRefresh !== false && current()) scheduleOfflineRetry(false);
        await withTimeout(current() && updateToolbarDisplay(cachedV4, cachedV6, true, false).catch(() => {}), TOOLBAR_WAIT_MS, () => {});
        return result(cachedV4, cachedV6, true, false);
      }

      if (isManual) resetV6RestState();
      const nowStart = Date.now();
      const shouldProbeV6 = isManual || v6RestState.missCount < V6_REST_AFTER_MISSES || nowStart >= (v6RestState.nextProbeAt || 0);
      const v4Promise = probePublicIPv4(isManual);
      let v6Promise = shouldProbeV6 ? getFastPublicIPv6() : null;
      let v6Probed = shouldProbeV6;

      const observation = await v4Promise;
      if (!current()) return result(cachedV4, cachedV6, stored.isOffline === true, stored.probeError === true);
      const route = evaluateIPv4Route(observation, cachedV4, stored.routeState, stored.routeDivergence || null);
      const fastV4 = route.primary;
      const v4Held = route.held;

      let fastV6 = null;
      let v6Resolved = false;
      const noV4Answer = !fastV4 && (!v4Held || (!observation.edge && !observation.independent));
      if (noV4Answer) {
        // IPv6-only guard: always check IPv6 before declaring offline or provider error.
        if (!v6Promise) {
          resetV6RestState();
          v6Promise = getFastPublicIPv6();
          v6Probed = true;
        }
        fastV6 = await v6Promise;
        v6Resolved = true;
        if (!current()) return result(cachedV4, cachedV6, stored.isOffline === true, stored.probeError === true);
      }

      if (!fastV4 && !fastV6 && noV4Answer) {
        // Every provider failed. If not even a plain request gets an answer, there is no working
        // connection, although the browser may still report one (virtual network adapters, Wi-Fi
        // without internet). Otherwise the providers are the problem ("ERR"). Either way nothing
        // was learned about the routes, so the route state is left as it was.
        const isOffline = !deviceOnline() || !(await internetReachable());
        const autoEnabled = stored.appSettings?.enableAutoRefresh !== false;
        const nowFail = Date.now();
        if (isOffline) {
          resetErrGrace();
          if (current()) {
            await persistSessionState({
              lastCheckedAt: nowFail,
              sessionStale: false,
              lastLatencyMs: null,
              connectionStableSince: null,
              stableAnchorKey: '',
              lastCountryRuleAlertKey: ''
            });
          }
          await commit({ isOffline: true, probeError: false, lastCheckedAt: nowFail });
          if (autoEnabled && current()) scheduleOfflineRetry();
          await withTimeout(current() && updateToolbarDisplay(cachedV4, cachedV6, true, false).catch(() => {}), TOOLBAR_WAIT_MS, () => {});
          return result(cachedV4, cachedV6, true, false);
        }

        resetOfflineRetry();
        if (stored.isOffline === true) {
          if (current()) await persistSessionState({ lastCheckedAt: nowFail });
          await chrome.storage.local.set({ isOffline: false, lastCheckedAt: nowFail }).catch(() => {});
          if (current()) await updateToolbarDisplay(cachedV4, cachedV6, false, false).catch(() => {});
        }
        if (!errFailureStartedAt) {
          errFailureStartedAt = Date.now();
          errRetryStep = 0;
        }
        const failureDuration = Date.now() - errFailureStartedAt;
        if (!autoEnabled || isManual || failureDuration >= ERR_GRACE_MS) {
          if (current()) {
            await persistSessionState({
              lastCheckedAt: nowFail,
              sessionStale: false,
              lastLatencyMs: null,
              connectionStableSince: null,
              stableAnchorKey: ''
            });
          }
          await commit({ isOffline: false, probeError: true, lastCheckedAt: nowFail });
          if (autoEnabled && current()) scheduleErrRetry(10_000);
          await withTimeout(current() && updateToolbarDisplay(cachedV4, cachedV6, false, true).catch(() => {}), TOOLBAR_WAIT_MS, () => {});
          return result(cachedV4, cachedV6, false, true);
        }

        const delay = errRetryStep < ERR_RETRY_DELAYS_MS.length
          ? ERR_RETRY_DELAYS_MS[errRetryStep++]
          : 8_000;
        if (current()) scheduleErrRetry(delay);
        return result(cachedV4, cachedV6, false, false);
      }
      resetOfflineRetry();
      resetErrGrace();

      const effectiveHeld = v4Held && !!cachedV4?.ip;
      const v4Changed = !!fastV4 && cachedV4?.ip !== fastV4.ip;
      if (v4Changed) {
        setCfTraceV6Until(0);
        clearNetworkCooldowns();
        await clearProviderCooldowns();
        resetV6RestState();
        if (!v6Promise && !v6Resolved) {
          v6Promise = getFastPublicIPv6();
          v6Probed = true;
        }
      }

      const retainedV4 = effectiveHeld ? cachedV4 : null;
      const pendingV4 = fastV4
        ? (v4Changed ? { ...makePendingGeoInfo(fastV4.ip, fastV4.countryCode), vantage: fastV4.vantage } : cachedV4)
        : retainedV4;
      const midV6 = v4Changed ? null
        : (v6Resolved ? (fastV6 ? (cachedV6?.ip && canonicalIPv6(cachedV6.ip) === fastV6 ? cachedV6 : makePendingGeoInfo(fastV6)) : null) : cachedV6);
      const keepStale = wasStale && !fastV4 && !(v6Resolved && fastV6);
      const nowChecked = Date.now();
      const measuredLatency = fastV4?.latencyMs ?? observation.edge?.latencyMs ?? observation.independent?.latencyMs ?? (v6Resolved && fastV6 ? lastMeasuredV6LatencyMs : null);
      if (current()) {
        const sessPatch = keepStale ? { lastCheckedAt: nowChecked } : { lastCheckedAt: nowChecked, sessionStale: false };
        if (typeof measuredLatency === 'number') sessPatch.lastLatencyMs = measuredLatency;
        if (v4Changed) sessPatch.webrtcAuditState = null;
        await persistSessionState(sessPatch);
      }
      const updateObj = {};
      if (stored.isOffline !== false) updateObj.isOffline = false;
      if (stored.probeError !== false) updateObj.probeError = false;
      if (stored.v4Unverified !== effectiveHeld) updateObj.v4Unverified = effectiveHeld;
      const syncLocalChecked = v4Changed || stored.isOffline === true || stored.probeError === true ||
        (wasStale && !keepStale) || !stored.lastCheckedAt || (nowChecked - stored.lastCheckedAt >= LOCAL_CHECKED_SYNC_MS);
      if (syncLocalChecked) updateObj.lastCheckedAt = nowChecked;

      // Commit IPv4 immediately mid-probe (non-blocking w.r.t. IPv6) and clear stale IPv6 on v4Changed
      // so switching from dual-stack VPN to IPv4-only VPN never flashes a false Split Route.
      if (v4Changed || (wasStale && !keepStale) || stored.isOffline === true || stored.probeError === true) {
        const midPatch = { ...updateObj, latestV4Info: pendingV4, routeState: route.state };
        if (v4Changed && cachedV6) midPatch.latestV6Info = null;
        await commit(midPatch);
        await withTimeout(current() && updateToolbarDisplay(pendingV4, midV6, false).catch(() => {}), TOOLBAR_WAIT_MS, () => {});
      }

      // Geolocate alternate routes when first confirmed, and retry missing metadata on the same
      // schedule as the primary IP (a manual refresh retries a missing country after 30 s).
      const divergence = route.divergence;
      if (divergence && route.confirmed.length) divergence.notified = false;
      const altsNeedingGeo = divergence && stored.appSettings?.warnRouteDivergence === true ? divergence.alts.filter(alt => {
        const age = Date.now() - (alt.geoAt || 0);
        return !normalizeCountryCode(alt.geo?.countryCode) &&
          (age >= GEO_RETRY_INTERVAL_MS || (forceRefresh && age >= ALT_GEO_MANUAL_RETRY_MS));
      }) : [];
      // A refresh of an unchanged IP must not replace a complete location with a failed lookup.
      const keepComplete = (cached, info) => cached && !cached.pending && !geoIncomplete(cached) && geoIncomplete(info)
        ? { ...cached, updatedAt: Date.now() } : info;
      const geoV4 = (async () => {
        if (!fastV4) {
          // A held IP may still be an unfinished placeholder from an interrupted probe.
          if (!retainedV4?.pending) return retainedV4;
          const info = await getGeoLocation(retainedV4.ip, retainedV4.countryCode);
          return { ...info, vantage: retainedV4.vantage };
        }
        const age = Date.now() - (cachedV4?.updatedAt || 0);
        const needsEnrichment = v4Changed || !cachedV4?.updatedAt || cachedV4.pending === true ||
          (geoIncomplete(cachedV4) && (age >= GEO_RETRY_INTERVAL_MS || isManual)) ||
          (forceRefresh && age >= MANUAL_GEO_REFRESH_MS);
        // The memory cache serves a new or unfinished IP; retries and manual refreshes ask again.
        const useCache = v4Changed || cachedV4?.pending === true;
        let info = needsEnrichment ? await getGeoLocation(fastV4.ip, fastV4.countryCode, useCache) : cachedV4;
        if (needsEnrichment && !v4Changed) info = keepComplete(cachedV4, info);
        return info && info.vantage !== fastV4.vantage ? { ...info, vantage: fastV4.vantage } : info;
      })();
      const geoAlts = Promise.all(altsNeedingGeo.map(alt => getGeoLocation(alt.ip).catch(() => null)));

      // IPv6 finishes concurrently under the same probeGeneration while IPv4 updates immediately.
      let v6StageDone = false;
      const v6Stage = (async () => {
        const ip6 = v6Resolved ? fastV6 : (v6Promise ? await v6Promise : null);
        if (!current()) {
          v6StageDone = true;
          return { finalV6: cachedV6, v6Changed: false, v6Notice: null };
        }
        if (v6Probed) {
          if (ip6) {
            resetV6RestState();
          } else {
            const nextMisses = (v6RestState.missCount || 0) + 1;
            setV6RestState(nextMisses, nextMisses >= V6_REST_AFTER_MISSES ? Date.now() + V6_REST_INTERVAL_MS : 0);
          }
        }
        if (!ip6) {
          if (stored.pendingV6Notice && (stored.pendingV6Notice.from === stored.pendingV6Notice.to || stored.appSettings?.notifyIPv6 === false)) {
            await commit({ pendingV6Notice: null });
          }
          const keepV6 = (!v6Probed || (!v4Changed && !isManual && v6RestState.missCount < V6_MISSES_TO_DROP)) && !!cachedV6?.ip;
          v6StageDone = true;
          return { finalV6: keepV6 ? cachedV6 : null, v6Changed: false, v6Notice: null };
        }
        if (keepStale) await persistSessionState({ lastCheckedAt: Date.now(), sessionStale: false });
        const changed6 = !cachedV6?.ip || canonicalIPv6(cachedV6.ip) !== ip6;
        const pending6 = changed6 ? makePendingGeoInfo(ip6) : cachedV6;
        if (changed6) {
          await commit({ ...updateObj, latestV6Info: pending6, routeState: route.state });
        }
        const age = Date.now() - (cachedV6?.updatedAt || 0);
        const needsEnrichment = changed6 || !cachedV6?.updatedAt || cachedV6.pending === true ||
          (geoIncomplete(cachedV6) && (age >= GEO_RETRY_INTERVAL_MS || isManual)) ||
          (forceRefresh && age >= MANUAL_GEO_REFRESH_MS);
        const geoPromise6 = needsEnrichment
          ? getGeoLocation(ip6, '', changed6 || cachedV6?.pending === true).then(info => (changed6 ? info : keepComplete(cachedV6, info)))
          : Promise.resolve(cachedV6);
        const alert6 = await withTimeout(geoPromise6, NOTIFY_GEO_WAIT_MS, () => pending6);
        let notice6 = null;
        if (current()) {
          // IPv6: compared with the last address seen, even if IPv6 was briefly absent in between.
          const v6From = cachedV6?.ip ? canonicalIPv6(cachedV6.ip) : (stored.lastKnownV6Ip ? canonicalIPv6(stored.lastKnownV6Ip) : null);
          notice6 = changed6 && v6From && v6From !== ip6
            ? { from: stored.pendingV6Notice?.from || v6From, to: ip6 }
            : (stored.pendingV6Notice || null);
          if (notice6) {
            const superseded = alert6?.ip !== notice6.to;
            if (notice6.from === notice6.to || superseded || stored.appSettings?.notifyIPv6 === false) {
              notice6 = null;
              if (stored.pendingV6Notice) await commit({ pendingV6Notice: null });
            } else if (alert6?.ip === notice6.to) {
              const delivered = await sendIPChangeNotification('IPv6', notice6.from, alert6);
              notice6 = delivered ? null : notice6;
              await commit({ pendingV6Notice: notice6 });
            }
          }
        }
        const final6 = await geoPromise6;
        v6StageDone = true;
        return { finalV6: final6, v6Changed: changed6, v6Notice: notice6 };
      })();

      // Change alerts carry the new country when geolocation answers within NOTIFY_GEO_WAIT_MS;
      // a slow lookup must not delay the alert itself.
      const alertV4 = await withTimeout(geoV4, NOTIFY_GEO_WAIT_MS, () => pendingV4);
      if (current() && route.notify && await sendIPChangeNotification('IPv4', route.notify.from, alertV4)) {
        route.state.announcedIp = route.notify.to;
      }
      const finalV4 = await geoV4;
      if (current()) {
        const v4Code = normalizeCountryCode(finalV4?.countryCode);
        if (v4Code && finalV4.ip === route.state.announcedIp) await rememberAnnouncedCountry('IPv4', v4Code);
        if (!v6StageDone && (v4Changed || JSON.stringify(cachedV4) !== JSON.stringify(finalV4))) {
          await commit({ ...updateObj, latestV4Info: finalV4, routeState: route.state });
          await withTimeout(current() && updateToolbarDisplay(finalV4, midV6, false).catch(() => {}), TOOLBAR_WAIT_MS, () => {});
        }
      }

      const [{ finalV6, v6Changed, v6Notice }, altGeos] = await Promise.all([v6Stage, geoAlts]);
      if (!current()) return result(finalV4, finalV6);

      altsNeedingGeo.forEach((alt, i) => {
        const geo = altGeos[i];
        alt.geoAt = Date.now();
        if (geo && (normalizeCountryCode(geo.countryCode) || geo.isp !== 'N/A')) {
          alt.geo = { country: geo.country, countryCode: geo.countryCode, city: geo.city, isp: geo.isp, asn: geo.asn };
        }
      });
      // Retried on later checks until delivered, like the IP change alerts.
      if (divergence && !divergence.notified && current() && await sendRouteDivergenceNotification(divergence, finalV4)) {
        divergence.notified = true;
      }
      if (!sameRouteState(route.state, stored.routeState) || v4Changed || v6Changed) updateObj.routeState = route.state;
      if (JSON.stringify(divergence || null) !== JSON.stringify(stored.routeDivergence || null)) updateObj.routeDivergence = divergence;
      if (finalV6?.ip && finalV6.ip !== stored.lastKnownV6Ip) updateObj.lastKnownV6Ip = finalV6.ip;
      if (v6Changed) updateObj.lastCheckedAt = Date.now();
      // The announced address's country, once known: the "from" of the next country-change alert.
      if (current()) {
        const v6Code = normalizeCountryCode(finalV6?.countryCode);
        if (v6Code && !v6Notice) await rememberAnnouncedCountry('IPv6', v6Code);
      }

      if (JSON.stringify(cachedV4) !== JSON.stringify(finalV4)) updateObj.latestV4Info = finalV4;
      if (JSON.stringify(cachedV6) !== JSON.stringify(finalV6)) updateObj.latestV6Info = finalV6;
      await commit(updateObj);
      if (current()) {
        if (v6Changed) await persistSessionState({ webrtcAuditState: null });
        const freshSettings = (await chrome.storage.local.get('appSettings').catch(() => ({})))?.appSettings || stored.appSettings;
        await recordSessionHistoryEntry(finalV4, 'v4', freshSettings);
        await recordSessionHistoryEntry(finalV6, 'v6', freshSettings);
        await syncConnectionStability(finalV4, finalV6, false, false, false);
        await checkAndNotifyCountryRule(finalV4, finalV6, freshSettings, false, false);
      }
      await withTimeout(current() && updateToolbarDisplay(finalV4, finalV6, false).catch(() => {}), TOOLBAR_WAIT_MS, () => {});

      return result(finalV4, finalV6);
    }
  })();
  // Watchdog: a probe that hangs anywhere must not block every later check.
  const probe = withTimeout(work, PROBE_WATCHDOG_MS, async () => {
    if (generation === probeGeneration) probeGeneration++;
    const saved = await chrome.storage.local.get(['latestV4Info', 'latestV6Info', 'isOffline', 'probeError']);
    return { v4Info: saved.latestV4Info || null, v6Info: saved.latestV6Info || null, isOffline: saved.isOffline === true, probeError: saved.probeError === true };
  }).finally(() => {
    if (activeProbePromise === probe) activeProbePromise = null;
  });
  activeProbePromise = probe;
  return probe;
}

// Serialized: an older application finishing late must not overwrite a newer result.
let privacyChain = Promise.resolve();
function applyPrivacyShield() {
  const run = privacyChain.catch(() => false).then(() => applyPrivacyShieldNow());
  privacyChain = run;
  return run;
}

const WEBRTC_POLICIES = ['disable_non_proxied_udp', 'default_public_interface_only'];
const requestedWebRtcPolicy = (settings) => WEBRTC_POLICIES.includes(settings?.antiLeakPolicy) ? settings.antiLeakPolicy : WEBRTC_POLICIES[0];

// The two browser settings are applied independently: a failure of one never skips the other.
async function applyPrivacyShieldNow() {
  let effective = false;
  let webRtcPolicyState = null;
  const settings = (await chrome.storage.local.get('appSettings').catch(() => ({}))).appSettings || {};
  const network = chrome.privacy?.network;
  if (network?.webRTCIPHandlingPolicy) {
    const policyMode = requestedWebRtcPolicy(settings);
    try {
      if (settings.enableAntiLeakShield !== false) {
        await network.webRTCIPHandlingPolicy.set({ value: policyMode });
      } else {
        await network.webRTCIPHandlingPolicy.clear({});
      }
    } catch (err) {}
    try {
      const current = await network.webRTCIPHandlingPolicy.get({});
      if (current && typeof current === 'object') {
        webRtcPolicyState = { value: current.value || '', levelOfControl: current.levelOfControl || '' };
        if (settings.enableAntiLeakShield !== false) {
          effective = current.value === policyMode && current.levelOfControl === 'controlled_by_this_extension';
        }
      }
    } catch (err) {}
  }
  try {
    if (network?.networkPredictionEnabled) {
      if (settings.enableDnsPrefetchBlock !== false) await network.networkPredictionEnabled.set({ value: false });
      else await network.networkPredictionEnabled.clear({});
    }
  } catch (err) {}
  const strictProtected = (settings.enableAntiLeakShield !== false && effective && requestedWebRtcPolicy(settings) === 'disable_non_proxied_udp') ||
    (webRtcPolicyState?.levelOfControl === 'controlled_by_other_extensions' && webRtcPolicyState?.value === 'disable_non_proxied_udp');
  if (strictProtected) await persistSessionState({ webrtcAuditState: null });
  await chrome.storage.local.set({ shieldEffective: effective, webRtcPolicyState });
  return effective;
}

/* ---------- Fast change detection (Serverless Watcher) ----------
 * Periodically queries a lightweight IP/trace signal every WATCH_INTERVAL_MS (3 s) while the user
 * is actively using the computer, without keeping an open socket or contacting any developer-operated
 * server. Cloudflare trace is always preferred unless it is cooling down or returning IPv6 on a
 * dual-stack network (in which case the watcher switches to 1 request/tick on ipv4.icanhazip.com).
 * Calling an extension API (chrome.idle.queryState) each tick keeps the background service worker
 * aware of user activity. When idle or locked, the loop pauses so the worker can sleep; the
 * 30-second alarm continues. When the user becomes active again, the watcher resumes.
 */
const WATCHER_CF_TRACE_URL = 'https://cloudflare.com/cdn-cgi/trace';
const WATCHER_CF_V4_URL = 'https://ipv4.icanhazip.com';
const WATCHER_FALLBACK_URLS = [
  'https://ipv4.lafibre.info/ip.php',
  'https://v4.ident.me',
  'https://ipv4.geojs.io/v1/ip',
  'https://stat.ripe.net/data/whats-my-ip/data.json'
];

function parseWatcherTrace(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  const ipMatch = text.match(/^ip=([^\r\n]+)/m);
  const locMatch = text.match(/^loc=([^\r\n]+)/m);
  let ip = ipMatch ? ipMatch[1].trim() : text.trim();
  if (!isValidIPv4(ip) && !isValidIPv6(ip)) {
    try {
      const parsed = JSON.parse(text);
      const topIp = typeof parsed?.ip === 'string' ? parsed.ip.trim() : '';
      const nestedIp = typeof parsed?.data?.ip === 'string' ? parsed.data.ip.trim() : '';
      const candidate = topIp || nestedIp;
      if (candidate) ip = candidate;
    } catch (e) {}
  }
  if (!isValidIPv4(ip) && !isValidIPv6(ip)) return null;
  return {
    ip,
    loc: locMatch && locMatch[1] ? normalizeCountryCode(locMatch[1].trim()) : ''
  };
}

async function queryIdleState(seconds) {
  if (!chrome.idle?.queryState) return 'active';
  try {
    const res = chrome.idle.queryState(seconds);
    if (res && typeof res.then === 'function') return await res;
    return await new Promise(resolve => chrome.idle.queryState(seconds, resolve));
  } catch (e) {
    return 'active';
  }
}

async function runWatcherTick() {
  const cGen = clearGeneration;
  // Avoid firing a duplicate request while a full probe is already running (e.g. startup/install).
  if (activeProbePromise) return;
  // While active, queries idle state to detect whether the user is active or away. In modern
  // Chromium (120+), the service worker is governed by Chrome's lifecycle and alarms ensure
  // ongoing 30s checks even after the worker sleeps; the 3s watcher loop runs while the worker is active.
  const idleState = await queryIdleState(IDLE_SECONDS);
  if (idleState === 'idle' || idleState === 'locked') {
    stopWatcher();
    return;
  }

  // Offline: no request. The 'offline' event normally records it; if that event never reached
  // this worker, the check (which makes no requests while offline) records it now.
  if (!deviceOnline()) {
    const { isOffline } = await chrome.storage.local.get('isOffline');
    if (isOffline !== true && !activeProbePromise) fetchAllBackgroundLocations(true).catch(() => {});
    return;
  }

  await Promise.all([providerCooldownReady, sessionStateReady]);
  const now = Date.now();
  // Strictly 1 primary signal per 3s tick: switch from cloudflare.com trace to IPv4-only
  // ipv4.icanhazip.com when dual-stack IPv6 was detected on cloudflare.com.
  const primaryUrl = now < cfTraceV6Until ? WATCHER_CF_V4_URL : WATCHER_CF_TRACE_URL;
  const orderedUrls = [primaryUrl, ...WATCHER_FALLBACK_URLS];
  const candidates = [];
  for (const url of orderedUrls) {
    const origin = new URL(url).origin;
    if (!isOriginCoolingDown(origin)) candidates.push({ url, origin, timeoutMs: url === primaryUrl ? 2000 : FALLBACK_FETCH_TIMEOUT_MS });
  }
  if (!candidates.length) return;

  let parsedTrace = null;
  const failedOrigins = [];
  let successfulOrigin = null;

  for (const item of candidates) {
    try {
      const res = await fetchWithTimeout(item.url, {}, item.timeoutMs);
      if (cGen !== clearGeneration) return;
      if (res?.ok) {
        const parsed = parseWatcherTrace(await res.text());
        if (parsed) {
          parsedTrace = parsed;
          successfulOrigin = item.origin;
          break;
        }
      }
      failedOrigins.push(item.origin);
    } catch (e) {
      failedOrigins.push(item.origin);
    }
  }

  if (successfulOrigin) {
    resetNetworkCooldown(successfulOrigin);
    for (const origin of failedOrigins) {
      markNetworkCooldown(origin);
    }
  }

  const traceIp = parsedTrace ? parsedTrace.ip : null;
  const traceLoc = parsedTrace ? parsedTrace.loc : '';

  const stored = await chrome.storage.local.get(['latestV4Info', 'latestV6Info', 'isOffline', 'probeError', 'v4Unverified']);
  if (cGen !== clearGeneration) return;
  if (stored.v4Unverified !== true) lastUnverifiedWatcherAt = 0;

  // A probe is started only when the trace answer itself changes (or after a failed check): the
  // shown IP can legitimately differ from the trace (Cloudflare's country database, an IPv6 the
  // main check cannot confirm, a fallback IP), and that must not cause a probe every tick.
  let shouldTrigger = false;
  let key = lastTraceKey;
  if (traceIp) {
    traceSucceededOnce = true;
    traceFailureTriggered = false;
    const isV6 = traceIp.includes(':');
    if (isV6 && successfulOrigin === 'https://cloudflare.com') {
      setCfTraceV6Until(now + CF_TRACE_V6_SKIP_MS);
    } else if (!isV6 && successfulOrigin === 'https://cloudflare.com') {
      setCfTraceV6Until(0);
    }
    const ip = isV6 ? canonicalIPv6(traceIp) : traceIp;
    const shown = isV6 ? stored.latestV6Info : stored.latestV4Info;
    const shownIp = shown?.ip ? (isV6 ? canonicalIPv6(shown.ip) : shown.ip) : null;
    const shownCountry = normalizeCountryCode(shown?.countryCode);
    const effectiveLoc = traceLoc || (shownIp === ip ? shownCountry : '');
    key = `${ip}|${effectiveLoc}`;
    const differs = !shownIp || ip !== shownIp || (!!shownCountry && !!traceLoc && shownCountry !== traceLoc);
    const retryUnverified = !isV6 && stored.v4Unverified === true && (now - lastUnverifiedWatcherAt >= 15_000);
    shouldTrigger = stored.isOffline === true || stored.probeError === true || retryUnverified || (differs && key !== lastTraceKey);
  } else {
    // A connection lost or changing: one probe for the whole failure streak (it decides between
    // offline and ERR, with its own grace period).
    shouldTrigger = traceSucceededOnce && !traceFailureTriggered;
  }

  // While a probe runs, the trigger is kept for the next tick instead of being dropped.
  if (!watcherRunning) return;
  if (shouldTrigger && activeProbePromise) return;
  lastTraceKey = key;
  if (shouldTrigger) {
    if (!traceIp) traceFailureTriggered = true;
    else if (stored.v4Unverified === true && !traceIp.includes(':')) lastUnverifiedWatcherAt = now;
    const expectedIp = traceIp ? (traceIp.includes(':') ? canonicalIPv6(traceIp) : traceIp) : '';
    const isV6Trace = !!traceIp && traceIp.includes(':');
    fetchAllBackgroundLocations(true).then((res) => {
      if (!expectedIp || isV6Trace) return;
      // Clear only when the probe failed or still shows a different IP (including held edge IP),
      // never merely because Cloudflare's loc differs from GeoIP countryCode for the same IP.
      if (lastTraceKey === key && (res?.probeError || res?.isOffline || res?.v4Info?.ip !== expectedIp)) {
        lastTraceKey = '';
      }
    }).catch(() => {
      if (lastTraceKey === key) lastTraceKey = '';
    });
  }
}

async function watcherLoop(generation = watcherGeneration) {
  if (!watcherRunning || generation !== watcherGeneration) return;
  try {
    await runWatcherTick();
  } catch (e) {}
  if (watcherRunning && generation === watcherGeneration) {
    clearTimeout(watcherTimer);
    watcherTimer = setTimeout(() => watcherLoop(generation), WATCH_INTERVAL_MS);
    if (typeof watcherTimer === 'object' && typeof watcherTimer?.unref === 'function') watcherTimer.unref();
  }
}

function startWatcher(delayMs = 0) {
  if (watcherRunning) return;
  watcherRunning = true;
  const generation = ++watcherGeneration;
  try { chrome.idle?.setDetectionInterval?.(IDLE_SECONDS); } catch (e) {}
  clearTimeout(watcherTimer);
  watcherTimer = setTimeout(() => watcherLoop(generation), delayMs);
  if (typeof watcherTimer === 'object' && typeof watcherTimer?.unref === 'function') watcherTimer.unref();
}

function stopWatcher() {
  watcherRunning = false;
  clearTimeout(watcherTimer);
  watcherTimer = null;
}

function fastDetectionEnabled(settings) {
  return settings?.enableFastDetection !== false && settings?.enableAutoRefresh !== false;
}

async function syncWatcher(delayMs = 0) {
  const { appSettings } = await chrome.storage.local.get('appSettings');
  if (fastDetectionEnabled(appSettings)) {
    startWatcher(delayMs);
  } else {
    stopWatcher();
  }
}

if (chrome.idle?.onStateChanged) {
  try { chrome.idle.setDetectionInterval(IDLE_SECONDS); } catch (e) {}
  chrome.idle.onStateChanged.addListener(async (state) => {
    if (state === 'active') {
      const { appSettings } = await chrome.storage.local.get('appSettings');
      if (appSettings?.enableAutoRefresh !== false) {
        if (fastDetectionEnabled(appSettings)) startWatcher(WATCH_INTERVAL_MS);
        fetchAllBackgroundLocations(true).finally(() => syncWatcher().catch(() => {}));
      }
    } else if (state === 'idle' || state === 'locked') {
      stopWatcher();
    }
  });
}

// The 30-second alarm exists only while automatic checks are on, so with them off the worker is
// not woken twice a minute for nothing.
const PROBE_ALARM = 'fetchLocationsAlarm';
let alarmCheck = null;
function ensureAlarm() {
  alarmCheck = alarmCheck || (async () => {
    try {
      if (!(await autoChecksEnabled())) {
        await chrome.alarms.clear(PROBE_ALARM);
        return;
      }
      const alarm = await chrome.alarms.get(PROBE_ALARM);
      if (alarm?.periodInMinutes !== 0.5) await chrome.alarms.create(PROBE_ALARM, { periodInMinutes: 0.5 });
    } catch (e) {} finally {
      alarmCheck = null;
    }
  })();
  return alarmCheck;
}
ensureAlarm();

async function autoRefresh() {
  // Revive the watcher if the worker was restarted; the worker stays busy until both finish.
  const { appSettings } = await chrome.storage.local.get('appSettings');
  // Slightly below the alarm period, so a probe that ran just before does not skip a whole tick.
  await Promise.all([
    syncWatcher().catch(() => {}),
    appSettings?.enableAutoRefresh !== false ? fetchAllBackgroundLocations(false, PROBE_INTERVAL_MS - 5_000).catch(() => {}) : null
  ]);
}

function parseMajorMinor(version) {
  const m = String(version || '').match(/^(\d+)\.(\d+)/);
  return m ? `${Number(m[1])}.${Number(m[2])}` : '0.0';
}

async function syncReviewPromptState() {
  try {
    const currentMinor = parseMajorMinor(chrome.runtime.getManifest?.()?.version);
    const { reviewPrompt } = await chrome.storage.local.get('reviewPrompt');
    const now = Date.now();
    if (!reviewPrompt || typeof reviewPrompt !== 'object') {
      await chrome.storage.local.set({
        reviewPrompt: {
          installedAt: now,
          trackedMinor: currentMinor,
          opensInMinor: 0,
          dismissCount: 0,
          dismissedAt: 0,
          dismissedMinor: '',
          completed: false
        }
      });
      return;
    }
    if (reviewPrompt.trackedMinor !== currentMinor) {
      await chrome.storage.local.set({
        reviewPrompt: {
          ...reviewPrompt,
          trackedMinor: currentMinor,
          opensInMinor: 0
        }
      });
    }
  } catch (e) {}
}

// Every worker start already runs the setup at the bottom of this file (alarm, policies, toolbar,
// watcher); these events add only what is specific to them.
chrome.runtime.onInstalled.addListener((details) => {
  syncReviewPromptState().catch(() => {});
  syncWatcher(WATCH_INTERVAL_MS).catch(() => {});
  if (details?.reason === 'install') {
    fetchAllBackgroundLocations(true).catch(() => {});
  } else {
    autoChecksEnabled().then(on => {
      if (on) fetchAllBackgroundLocations(true).catch(() => {});
    }).catch(() => {});
  }
  if (details?.reason === 'install') {
    chrome.tabs.create({ url: chrome.runtime.getURL('welcome/welcome.html') }).catch(() => {});
  }
});

chrome.runtime.onStartup.addListener(() => {
  persistSessionState({
    sessionStale: true,
    connectionStableSince: null,
    stableAnchorKey: '',
    lastLatencyMs: null,
    webrtcAuditState: null,
    lastCountryRuleAlertKey: ''
  }).then(() => {
    chrome.storage.local.get(['latestV4Info', 'latestV6Info', 'isOffline', 'probeError'], (res) => {
      updateToolbarDisplay(res.latestV4Info || null, res.latestV6Info || null, res.isOffline || false, res.probeError === true).catch(() => {});
    });
  });
  syncWatcher(WATCH_INTERVAL_MS).catch(() => {});
  autoChecksEnabled().then(on => {
    if (on) return fetchAllBackgroundLocations(true);
    if (deviceOnline()) {
      chrome.storage.local.get(['latestV4Info', 'latestV6Info', 'isOffline'], (res) => {
        if (res.isOffline === true) {
          chrome.storage.local.set({ isOffline: false });
          updateToolbarDisplay(res.latestV4Info || null, res.latestV6Info || null, false, false);
        }
      });
    }
  }).catch(() => {});
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === PROBE_ALARM) autoRefresh().catch(() => {});
});

// Everything LeakHalo has stored about your addresses and routes, without your settings. A fresh
// check follows (when automatic checks are on), so the popup and toolbar fill again.
const IP_DATA_KEYS = ['latestV4Info', 'latestV6Info', 'routeState', 'routeDivergence', 'pendingV6Notice', 'lastKnownV6Ip',
  'fastChannelIp', 'announcedCountries', 'lastNotifTimeIPv4', 'lastNotifTimeIPv6', 'lastRouteNotifTime', 'providerCooldowns',
  'isOffline', 'probeError', 'v4Unverified', 'lastCheckedAt', 'lastProbeAt'];
async function clearStoredIpData() {
  clearGeneration++;
  probeGeneration++; // a check still running must not write its result back
  await Promise.all([providerCooldownReady, sessionStateReady]);
  resetErrGrace();
  resetOfflineRetry();
  cfTraceV6Until = 0;
  v6RestState.missCount = 0;
  v6RestState.nextProbeAt = 0;
  lastTraceKey = '';
  lastUnverifiedWatcherAt = 0;
  lastMeasuredV6LatencyMs = null;
  traceSucceededOnce = false;
  traceFailureTriggered = false;
  await chrome.storage.local.remove(IP_DATA_KEYS);
  await chrome.storage.session?.clear().catch(() => {});
  geoMemoryCache.clear();
  for (const key of Object.keys(providerCooldowns)) delete providerCooldowns[key];
  for (const key of Object.keys(networkCooldowns)) delete networkCooldowns[key];
  appliedToolbarKey = '';
  activeProbePromise = null;
  queuedForceProbePromise = null;
  queuedForceIsManual = false;
  await updateToolbarDisplay(null, null, false, false);
  if (await autoChecksEnabled()) fetchAllBackgroundLocations(true).catch(() => {});
}

// The settings pages may change, with their allowed values. Anything else in a patch is ignored.
const BOOLEAN_SETTINGS = ['enableNotifications', 'notifyIPv6', 'enableAutoRefresh', 'enableFastDetection', 'warnRouteDivergence',
  'enableSessionHistory', 'showMap', 'enableAntiLeakShield', 'enableDnsPrefetchBlock', 'enableWebRtcScan', 'showTimeZone',
  'showLanguageCheck', 'enableToolbarRing', 'showStabilityTimer', 'maskIp'];
const CHOICE_SETTINGS = {
  antiLeakPolicy: WEBRTC_POLICIES,
  badgeMode: ['flag', 'text', 'off'],
  optionsTheme: ['light', 'dark', 'system'],
  countryRuleMode: ['off', 'allow', 'block']
};
function validSettingsPatch(patch) {
  const clean = {};
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return clean;
  for (const [key, value] of Object.entries(patch)) {
    if (key === 'countryRuleList') {
      const list = sanitizeCountryRuleList(value);
      if (list !== null) clean.countryRuleList = list;
    } else if (BOOLEAN_SETTINGS.includes(key) ? typeof value === 'boolean' : CHOICE_SETTINGS[key]?.includes(value)) {
      clean[key] = value;
    }
  }
  return clean;
}
const PRIVACY_KEYS = ['enableAntiLeakShield', 'antiLeakPolicy', 'enableDnsPrefetchBlock'];
const TOOLBAR_KEYS = ['badgeMode', 'warnRouteDivergence', 'enableToolbarRing', 'enableAntiLeakShield',
  'antiLeakPolicy', 'enableWebRtcScan', 'showTimeZone', 'showLanguageCheck', 'countryRuleMode', 'countryRuleList'];

// Every page changes settings through this queue, field by field, so two pages saving at the same
// time can never overwrite each other's choice with a stale copy.
let settingsChain = Promise.resolve();
// patch: fields to set, or a function of the current settings returning those fields. Only the
// effects of fields that actually changed run (browser policies, toolbar, checks).
function updateSettings(patch) {
  const run = settingsChain.catch(() => {}).then(async () => {
    const { appSettings, shieldEffective: storedEffective } = await chrome.storage.local.get(['appSettings', 'shieldEffective']);
    const previous = appSettings || {};
    const fields = validSettingsPatch(typeof patch === 'function' ? patch(previous) : patch);
    const next = { ...previous, ...fields };
    const changed = (key) => {
      if (!(key in fields)) return false;
      if (Array.isArray(fields[key]) || Array.isArray(previous[key])) {
        return JSON.stringify(fields[key] || []) !== JSON.stringify(previous[key] || []);
      }
      return fields[key] !== previous[key];
    };
    if (Object.keys(fields).some(changed)) await chrome.storage.local.set({ appSettings: next });
    if (changed('enableSessionHistory') && next.enableSessionHistory === false) {
      await clearSessionHistoryStorage();
    }
    // Re-applied when a privacy field changed, and as a retry while the policy is not confirmed.
    const privacyChanged = PRIVACY_KEYS.some(changed);
    const retryNeeded = next.enableAntiLeakShield !== false && storedEffective !== true;
    const shieldEffective = privacyChanged || retryNeeded
      ? await applyPrivacyShield() : (next.enableAntiLeakShield === false ? false : true);
    const autoWasOff = previous.enableAutoRefresh === false;
    if (next.enableAutoRefresh === false) {
      resetOfflineRetry();
      resetErrGrace();
      await chrome.alarms.clear(PROBE_ALARM).catch(() => {});
    } else if (autoWasOff) {
      ensureAlarm();
    }
    if (changed('enableFastDetection') || changed('enableAutoRefresh')) {
      syncWatcher().catch(() => {});
    }
    if (changed('countryRuleMode') || changed('countryRuleList')) {
      const [res, sess] = await Promise.all([
        chrome.storage.local.get(['latestV4Info', 'latestV6Info', 'isOffline', 'probeError', 'lastCheckedAt']),
        sessionStore.get(['sessionStale', 'lastCheckedAt']).catch(() => ({}))
      ]);
      const effChecked = typeof sess?.lastCheckedAt === 'number' ? sess.lastCheckedAt : res.lastCheckedAt;
      const stale = isDisplayStale(sess?.sessionStale, effChecked);
      await checkAndNotifyCountryRule(res.latestV4Info || null, res.latestV6Info || null, next, res.isOffline === true || res.probeError === true, stale);
    }
    if (TOOLBAR_KEYS.some(changed)) {
      const res = await chrome.storage.local.get(['latestV4Info', 'latestV6Info', 'isOffline', 'probeError']);
      await updateToolbarDisplay(res.latestV4Info || null, res.latestV6Info || null, res.isOffline || false, res.probeError === true);
    }
    // Checks switched back on, or the route warning turned on (its other routes still need a
    // location): check now instead of waiting for the next alarm.
    if ((autoWasOff && next.enableAutoRefresh !== false) || (changed('warnRouteDivergence') && next.warnRouteDivergence === true)) {
      fetchAllBackgroundLocations(true).catch(() => {});
    }
    return { settings: next, shieldEffective };
  });
  settingsChain = run;
  return run;
}

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  // Only this extension's own pages talk to the worker.
  if (!request || typeof request !== 'object' || sender?.id !== chrome.runtime.id) return false;
  if (request.type === 'UPDATE_SETTINGS' && request.patch && typeof request.patch === 'object' && !Array.isArray(request.patch)) {
    updateSettings(request.patch)
      .then(({ settings, shieldEffective }) => sendResponse({ status: 'ok', settings, shieldEffective }))
      .catch(() => sendResponse({ status: 'error' }));
    return true;
  }
  if (request.type === 'CLEAR_IP_DATA') {
    clearStoredIpData().then(() => sendResponse({ status: 'ok' })).catch(() => sendResponse({ status: 'error' }));
    return true;
  }
  if (request.type === 'CLEAR_SESSION_HISTORY') {
    clearSessionHistoryStorage().then(() => sendResponse({ status: 'ok' })).catch(() => sendResponse({ status: 'error' }));
    return true;
  }
  if (request.type === 'RESOLVE_IP_GEO') {
    const ip = typeof request.ip === 'string' ? request.ip.trim() : '';
    if (!isValidIPv4(ip) && !isValidIPv6(ip)) {
      sendResponse({ status: 'error', error: 'invalid_ip' });
      return false;
    }
    getGeoLocation(ip, '', true)
      .then((geo) => sendResponse({ status: 'ok', geo }))
      .catch(() => sendResponse({ status: 'error' }));
    return true;
  }
  if (request.type === 'WEBRTC_AUDIT_RESULT') {
    const auditState = {
      exitIp: typeof request.exitIp === 'string' ? request.exitIp.trim() : '',
      status: typeof request.status === 'string' ? request.status.trim() : '',
      hasPublicLeak: request.hasPublicLeak === true,
      hasLanVisible: request.hasLanVisible === true,
      hasDifferentRoute: request.hasDifferentRoute === true,
      updatedAt: Date.now()
    };
    persistSessionState({ webrtcAuditState: auditState })
      .then(() => chrome.storage.local.get(['latestV4Info', 'latestV6Info', 'isOffline', 'probeError']))
      .then((res) => updateToolbarDisplay(res.latestV4Info || null, res.latestV6Info || null, res.isOffline || false, res.probeError === true))
      .then(() => sendResponse({ status: 'ok' }))
      .catch(() => sendResponse({ status: 'error' }));
    return true;
  }
  if (request.type === 'REFRESH_NOW') {
    fetchAllBackgroundLocations(true, PROBE_INTERVAL_MS, true).then((data) => sendResponse({ status: 'ok', data })).catch(() => sendResponse({ status: 'error' }));
    return true;
  }
  if (request.type === 'CHECK_NETWORK') {
    // While the watcher is running it reports a changed IP within seconds, so the open popup asks
    // the providers less often.
    const interval = watcherRunning ? POPUP_PROBE_WITH_WATCHER_MS : POPUP_PROBE_INTERVAL_MS;
    fetchAllBackgroundLocations(request.force === true, interval).then((data) => sendResponse({ status: 'ok', data })).catch(() => sendResponse({ status: 'error' }));
    return true;
  }
  if (request.type === 'TOGGLE_SHIELD') {
    (async () => {
      const explicit = typeof request.explicitState === 'boolean' ? request.explicitState : null;
      const { settings, shieldEffective } = await updateSettings(current =>
        ({ enableAntiLeakShield: explicit ?? current.enableAntiLeakShield === false }));
      sendResponse({ status: 'ok', shieldActive: settings.enableAntiLeakShield, shieldEffective });
    })().catch(() => sendResponse({ status: 'error' }));
    return true;
  }
});

applyPrivacyShield().finally(() => {
  chrome.storage.local.get(['latestV4Info', 'latestV6Info', 'isOffline', 'probeError'], (res) => {
    updateToolbarDisplay(res.latestV4Info || null, res.latestV6Info || null, res.isOffline || false, res.probeError === true);
  });
});
chrome.storage.local.remove?.('fastChannelIp');
// Removing the extension opens a one-tap "why?" page; it receives only the version and UI language.
try {
  const lang = chrome.i18n?.getUILanguage?.() || '';
  chrome.runtime.setUninstallURL?.(`https://slmnlabs.github.io/leakhalo/bye.html?v=${encodeURIComponent(chrome.runtime.getManifest().version)}&l=${encodeURIComponent(lang)}`)?.catch?.(() => {});
} catch (e) {}
syncWatcher(WATCH_INTERVAL_MS).catch(() => {});
chrome.storage.onChanged?.addListener((changes, area) => {
  if (area === 'local' && changes.appSettings) syncWatcher().catch(() => {});
});
// Network events: back online, reconnect and check right away; offline, show it right away.
if (typeof self !== 'undefined' && typeof self.addEventListener === 'function') {
  self.addEventListener('online', () => {
    setCfTraceV6Until(0);
    clearNetworkCooldowns();
    resetV6RestState();
    syncWatcher(WATCH_INTERVAL_MS).catch(() => {});
    resetOfflineRetry();
    resetErrGrace();
    autoChecksEnabled().then(async (on) => {
      if (on) return fetchAllBackgroundLocations(true);
      const res = await chrome.storage.local.get(['latestV4Info', 'latestV6Info', 'isOffline']);
      if (res.isOffline !== true) return;
      await chrome.storage.local.set({ isOffline: false });
      await updateToolbarDisplay(res.latestV4Info || null, res.latestV6Info || null, false, false);
    }).catch(() => {});
  });
  // Lost the network: show it in the toolbar at once (the check makes no requests while offline).
  // With automatic checks off, the lost connection is still shown (a local fact, no requests) and
  // cleared again when it returns, so the grey icon never outlives the outage.
  self.addEventListener('offline', () => {
    autoChecksEnabled().then(async (on) => {
      if (on) return fetchAllBackgroundLocations(true);
      const res = await chrome.storage.local.get(['latestV4Info', 'latestV6Info']);
      await persistSessionState({ lastLatencyMs: null, connectionStableSince: null, stableAnchorKey: '' });
      await chrome.storage.local.set({ isOffline: true, probeError: false });
      await updateToolbarDisplay(res.latestV4Info || null, res.latestV6Info || null, true, false);
    }).catch(() => {});
  });
}

const webRtcPolicy = chrome.privacy?.network?.webRTCIPHandlingPolicy;
if (webRtcPolicy?.onChange) {
  // Queued behind any policy change in progress, so a late event cannot overwrite a newer result.
  webRtcPolicy.onChange.addListener((details) => {
    if (details.incognitoSpecific) return;
    privacyChain = privacyChain.catch(() => false).then(async () => {
      const { appSettings, latestV4Info, latestV6Info, isOffline, probeError } = await chrome.storage.local.get([
        'appSettings', 'latestV4Info', 'latestV6Info', 'isOffline', 'probeError'
      ]);
      const webRtcPolicyState = { value: details.value || '', levelOfControl: details.levelOfControl || '' };
      const shieldEffective = appSettings?.enableAntiLeakShield !== false &&
        details.value === requestedWebRtcPolicy(appSettings) && details.levelOfControl === 'controlled_by_this_extension';
      const strictProtected = (shieldEffective && requestedWebRtcPolicy(appSettings) === 'disable_non_proxied_udp') ||
        (webRtcPolicyState.levelOfControl === 'controlled_by_other_extensions' && webRtcPolicyState.value === 'disable_non_proxied_udp');
      if (strictProtected) await persistSessionState({ webrtcAuditState: null });
      await chrome.storage.local.set({ shieldEffective, webRtcPolicyState });
      await updateToolbarDisplay(latestV4Info || null, latestV6Info || null, isOffline || false, probeError === true).catch(() => {});
      return shieldEffective;
    });
    return privacyChain;
  });
}
