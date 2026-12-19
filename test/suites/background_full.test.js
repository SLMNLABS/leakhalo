const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createSuiteRunner } = require('../harness/test_runner');
const { createChromeMock } = require('../harness/chrome_mock');
const { OffscreenCanvas } = require('../harness/dom_env');

const { test, run } = createSuiteRunner('BACKGROUND SERVICE WORKER FULL SUITE');
const ROOT = path.resolve(__dirname, '../..');
const BG_SOURCE = fs.readFileSync(path.join(ROOT, 'background/background.js'), 'utf8');
const MANIFEST = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));

function createBackgroundHarness(overrides = {}) {
  const localData = {
    latestV4Info: null,
    latestV6Info: null,
    appSettings: { enableNotifications: true, enableAntiLeakShield: true, badgeMode: 'flag' },
    ...(overrides.initialLocal || {})
  };
  const sessionData = { ...(overrides.initialSession || {}) };
  const requests = [];
  const notifications = [];
  const alarms = new Map();
  const toolbar = { icon: null, badge: '', color: null, textColor: null, title: '' };

  let policyValue = 'default';
  let predictionValue = true;
  let idleState = overrides.idleState || 'active';
  let idleInterval = 120;
  let listeners = {
    installed: null,
    startup: null,
    message: null,
    alarm: null,
    idle: null,
    storage: null,
    policy: null
  };

  const chrome = {
    runtime: {
      id: 'leakhalo-test-id',
      getURL: (p) => `chrome-extension://leakhalo-test-id/${p}`,
      getManifest: () => ({ ...MANIFEST, ...(overrides.manifest || {}) }),
      onInstalled: { addListener(fn) { listeners.installed = fn; } },
      onStartup: { addListener(fn) { listeners.startup = fn; } },
      onMessage: { addListener(fn) { listeners.message = fn; } },
      sendMessage() {},
      lastError: null
    },
    storage: {
      local: {
        get(keys, callback) {
          const list = Array.isArray(keys) ? keys : typeof keys === 'string' ? [keys] : Object.keys(keys || localData);
          const out = {};
          for (const k of list) if (k in localData) out[k] = localData[k];
          if (callback) { callback(out); return; }
          return Promise.resolve(out);
        },
        async set(values) {
          const changes = {};
          for (const [k, v] of Object.entries(values || {})) {
            changes[k] = { oldValue: localData[k], newValue: v };
            localData[k] = v;
          }
          if (listeners.storage) listeners.storage(changes, 'local');
        },
        async remove(keys) {
          const list = Array.isArray(keys) ? keys : [keys];
          for (const k of list) delete localData[k];
        }
      },
      session: {
        async get(keys) {
          const list = Array.isArray(keys) ? keys : typeof keys === 'string' ? [keys] : Object.keys(keys || sessionData);
          const out = {};
          for (const k of list) if (k in sessionData) out[k] = sessionData[k];
          return out;
        },
        async set(values) {
          const changes = {};
          for (const [k, v] of Object.entries(values || {})) {
            changes[k] = { oldValue: sessionData[k], newValue: v };
            sessionData[k] = v;
          }
          if (listeners.storage && Object.keys(changes).length) listeners.storage(changes, 'session');
        },
        async clear() {
          const changes = {};
          for (const k of Object.keys(sessionData)) {
            changes[k] = { oldValue: sessionData[k], newValue: undefined };
            delete sessionData[k];
          }
          if (listeners.storage && Object.keys(changes).length) listeners.storage(changes, 'session');
        }
      },
      onChanged: { addListener(fn) { listeners.storage = fn; } }
    },
    action: {
      async setIcon(details) { toolbar.icon = details; },
      async setBadgeText({ text }) { toolbar.badge = text; },
      async setBadgeBackgroundColor({ color }) { toolbar.color = color; },
      async setBadgeTextColor({ color }) { toolbar.textColor = color; },
      async setTitle({ title }) { toolbar.title = title; }
    },
    alarms: {
      async get(name) { return alarms.get(name); },
      async create(name, info) { alarms.set(name, { name, ...info }); },
      async clear(name) { return alarms.delete(name); },
      onAlarm: { addListener(fn) { listeners.alarm = fn; } }
    },
    notifications: {
      create(id, opts, cb) {
        notifications.push({ id, ...opts });
        cb?.(id);
      },
      clear(id, cb) { cb?.(true); },
      onClicked: { addListener() {} }
    },
    privacy: {
      network: {
        webRTCIPHandlingPolicy: {
          async get() { return { value: policyValue, levelOfControl: 'controlled_by_this_extension' }; },
          async set({ value }) { policyValue = value; },
          async clear() { policyValue = 'default'; },
          onChange: { addListener(fn) { listeners.policy = fn; } }
        },
        networkPredictionEnabled: {
          async set({ value }) { predictionValue = value; },
          async clear() { predictionValue = true; }
        }
      }
    },
    idle: {
      async queryState() { return idleState; },
      setDetectionInterval(s) { idleInterval = s; },
      onStateChanged: { addListener(fn) { listeners.idle = fn; } }
    },
    tabs: { async create() {} },
    i18n: { getMessage: () => '' }
  };

  const defaultFetch = async (url, opts) => {
    if (opts?.signal?.aborted) {
      const err = new Error('The operation was aborted');
      err.name = 'AbortError';
      throw err;
    }
    requests.push(url);
    const body = (obj, ok = true, status = 200, headers = {}) => ({
      ok, status,
      headers: { get: (n) => headers[n] || null },
      text: async () => typeof obj === 'string' ? obj : JSON.stringify(obj),
      json: async () => obj,
      blob: async () => ({ size: 32 })
    });

    if (url.startsWith('https://cloudflare.com/')) return body('ip=198.51.100.22\nloc=US\n');
    if (url.startsWith('https://ipv4.icanhazip.com')) return body('198.51.100.22\n');
    if (url.startsWith('https://api.ipify.org')) return body({ ip: '198.51.100.22' });
    if (url.startsWith('https://ipv6.icanhazip.com')) return body('2001:db8::1\n');
    if (url.startsWith('https://api6.ipify.org')) return body({ ip: '2001:db8::1' });
    if (url.includes('assets/')) return body('fake-image-bytes', true, 200);
    if (url.startsWith('https://ipwho.is/')) {
      return body({
        success: true,
        country_code: 'US',
        country: 'United States',
        city: 'New York',
        region: 'NY',
        connection: { isp: 'TestISP', asn: 64500 },
        timezone: { id: 'America/New_York' },
        latitude: 40.71,
        longitude: -74.0
      });
    }
    return body('', false, 404);
  };

  const fetchHandler = overrides.fetch || defaultFetch;

  const selfEvents = {};
  const context = {
    chrome,
    AbortController,
    URL,
    TextDecoder,
    Uint8Array,
    Uint8ClampedArray,
    Intl,
    console,
    Date,
    setTimeout,
    clearTimeout,
    navigator: { onLine: true },
    createImageBitmap: async () => ({ width: 48, height: 48, close() {} }),
    fetch: async (url, opts) => {
      if (opts?.signal?.aborted) {
        const err = new Error('The operation was aborted');
        err.name = 'AbortError';
        throw err;
      }
      return fetchHandler(url, opts);
    },
    addEventListener(event, fn) { selfEvents[event] = fn; },
    OffscreenCanvas
  };
  context.self = context;
  vm.createContext(context);
  vm.runInContext(BG_SOURCE, context, { filename: path.join(ROOT, 'background/background.js') });

  return {
    context,
    chrome,
    localData,
    sessionData,
    requests,
    notifications,
    alarms,
    toolbar,
    listeners,
    selfEvents,
    teardown() {
      try {
        vm.runInContext(`
          if (typeof stopWatcher === "function") stopWatcher();
          if (typeof resetOfflineRetry === "function") resetOfflineRetry();
          if (typeof resetErrGrace === "function") resetErrGrace();
          if (typeof offlineRetry !== "undefined" && offlineRetry.timer) {
            clearTimeout(offlineRetry.timer);
            offlineRetry.timer = null;
          }
          if (typeof errRetryTimer !== "undefined" && errRetryTimer) {
            clearTimeout(errRetryTimer);
            errRetryTimer = null;
          }
          watcherGeneration++;
          clearGeneration++;
          probeGeneration++;
        `, context);
      } catch (e) {}
    },
    get policyValue() { return policyValue; },
    get predictionValue() { return predictionValue; }
  };
}

test('Validation utilities, coordinate normalization, and connection type classifier', () => {
  const h = createBackgroundHarness();
  const c = h.context;

  assert.equal(vm.runInContext('isValidIPv4("198.51.100.1")', c), true);
  assert.equal(vm.runInContext('isValidIPv4("256.0.0.1")', c), false);
  assert.equal(vm.runInContext('isValidIPv4("not-an-ip")', c), false);

  assert.equal(vm.runInContext('isValidIPv6("2001:db8::1")', c), true);
  assert.equal(vm.runInContext('isValidIPv6(":::1")', c), false);
  assert.equal(vm.runInContext('isValidIPv6("bad:v6")', c), false);

  assert.equal(vm.runInContext('isNonPublicIPv4([127, 0, 0, 1])', c), true);
  assert.equal(vm.runInContext('isNonPublicIPv4([10, 0, 0, 1])', c), true);
  assert.equal(vm.runInContext('isNonPublicIPv4([192, 168, 1, 1])', c), true);
  assert.equal(vm.runInContext('isNonPublicIPv4([8, 8, 8, 8])', c), false);
  assert.equal(vm.runInContext('isValidIPv4("127.0.0.1")', c), false);
  assert.equal(vm.runInContext('isValidIPv6("::1")', c), false);
  assert.equal(vm.runInContext('isValidIPv6("fc00::1")', c), false);

  assert.equal(vm.runInContext('normalizeCoordinate(45.5, 90)', c), 45.5);
  assert.equal(vm.runInContext('normalizeCoordinate(120, 90)', c), null);
  assert.equal(vm.runInContext('normalizeCoordinate("invalid", 90)', c), null);

  assert.equal(vm.runInContext('classifyConnectionType({ isp: "DigitalOcean Datacenter" })', c), 'Datacenter');
  assert.equal(vm.runInContext('classifyConnectionType({ isp: "Verizon Wireless Mobile" })', c), 'Mobile');
  assert.equal(vm.runInContext('classifyConnectionType({ type: "residential" })', c), 'Unknown');
  assert.equal(vm.runInContext('classifyConnectionType({ type: "isp" })', c), 'Unknown');
  assert.equal(vm.runInContext('classifyConnectionType({ type: "broadband" })', c), 'Unknown');
  assert.equal(vm.runInContext('classifyConnectionType({ isp: "Cloudflare, Inc.", asn: "AS13335" })', c), 'Datacenter');
  assert.equal(vm.runInContext('classifyConnectionType({ asn: 13335 })', c), 'Datacenter');
  assert.equal(vm.runInContext('classifyConnectionType({ isp: "Cloudflare WARP", asn: "AS13335" })', c), 'VPN / Relay');
  assert.equal(vm.runInContext('classifyConnectionType({ asn: "AS39351" })', c), 'VPN / Relay');
  assert.equal(vm.runInContext('classifyConnectionType({ asn: "AS44244" })', c), 'Mobile');
  assert.equal(vm.runInContext('classifyConnectionType({ asn: "AS24940" })', c), 'Datacenter');
  assert.equal(vm.runInContext('classifyConnectionType({ isp: "NordVPN Server" })', c), 'VPN / Relay');
  assert.equal(vm.runInContext('classifyConnectionType({ isp: "Standard ISP" })', c), 'Unknown');
});

test('fetchWithTimeout stream reader, timeout signal abortion, and byte limit protection', async () => {
  const h = createBackgroundHarness({
    fetch: async (url, opts) => {
      if (url.includes('stream-timeout')) {
        return {
          ok: true, status: 200,
          headers: { get: () => null },
          body: {
            getReader() {
              return {
                async read() {
                  await new Promise(r => setTimeout(r, 25));
                  return { done: false, value: new Uint8Array([65]) };
                },
                async cancel() {}
              };
            }
          }
        };
      }
      if (url.includes('stream-toolarge')) {
        return {
          ok: true, status: 200,
          headers: { get: () => null },
          body: {
            getReader() {
              let count = 0;
              return {
                async read() {
                  count++;
                  if (count > 10) return { done: true };
                  return { done: false, value: new Uint8Array(20_000) };
                },
                async cancel() {}
              };
            }
          }
        };
      }
      return { ok: true, status: 200, headers: { get: () => null }, text: async () => 'ok' };
    }
  });

  const c = h.context;
  await assert.rejects(
    async () => vm.runInContext('fetchWithTimeout("https://example.com/stream-timeout", {}, 10)', c),
    /Timed out/
  );

  await assert.rejects(
    async () => vm.runInContext('fetchWithTimeout("https://example.com/stream-toolarge", {}, 5000)', c),
    /Response too large/
  );
});

test('Cloudflare primary & fallback probes, rate-limit 429 backoff, body stall, and dual-stack IPv6', async () => {
  let cf429 = true;
  let cfV6 = true;

  const h = createBackgroundHarness({
    fetch: async (url) => {
      const body = (obj, ok = true, status = 200) => ({
        ok, status, headers: { get: () => null },
        text: async () => typeof obj === 'string' ? obj : JSON.stringify(obj),
        json: async () => obj
      });

      if (url.startsWith('https://cloudflare.com/')) {
        if (cf429) {
          cf429 = false;
          return body('', false, 429);
        }
        if (cfV6) {
          return body('ip=2001:db8::cloudflare\nloc=DE\n');
        }
        return body('ip=198.51.100.100\nloc=US\n');
      }
      if (url.startsWith('https://ipv4.icanhazip.com')) return body('198.51.100.100\n');
      if (url.startsWith('https://api.ipify.org')) return body({ ip: '198.51.100.100' });
      if (url.startsWith('https://ipv6.icanhazip.com')) return body('2001:db8::1\n');
      if (url.startsWith('https://api6.ipify.org')) return body({ ip: '2001:db8::1' });
      if (url.startsWith('https://ipwho.is/')) {
        return body({ success: true, country_code: 'US', country: 'United States', connection: { isp: 'CF' } });
      }
      return body('', false, 404);
    }
  });

  const c = h.context;
  vm.runInContext('ROUTE_MIN_PERSIST_MS = 0', c);
  const snap = await vm.runInContext('fetchAllBackgroundLocations(true)', c);
  assert.equal(snap.v4Info?.ip, '198.51.100.100');
});

test('Ipify IPv4/IPv6 probes, valid/invalid JSON responses (covering L785), and error branches', async () => {
  const h = createBackgroundHarness({
    fetch: async (url) => {
      const body = (obj, ok = true, status = 200) => ({
        ok, status, headers: { get: () => null },
        text: async () => typeof obj === 'string' ? obj : JSON.stringify(obj),
        json: async () => obj
      });
      if (url.startsWith('https://api6.ipify.org')) {
        // Return JSON with invalid IPv6 to cover L785 throw branch!
        return body({ ip: 'not-an-ipv6' });
      }
      if (url.startsWith('https://ipv6.icanhazip.com')) {
        return body('2001:db8::beef\n');
      }
      if (url.startsWith('https://cloudflare.com/')) return body('ip=198.51.100.20\nloc=US\n');
      if (url.startsWith('https://api.ipify.org')) return body({ ip: '198.51.100.20' });
      if (url.startsWith('https://ipwho.is/')) return body({ success: true, country_code: 'US', country: 'US' });
      return body('', false, 404);
    }
  });

  const c = h.context;
  vm.runInContext('ROUTE_MIN_PERSIST_MS = 0', c);
  const snap = await vm.runInContext('fetchAllBackgroundLocations(true)', c);
  assert.equal(snap.v6Info?.ip, '2001:db8::beef');
});

test('GeoIP enrichment (ipwho.is, geojs.io, ipinfo.io, and all-geo down fallback)', async () => {
  let ipwhoDown = true;
  let geojsDown = true;

  const h = createBackgroundHarness({
    fetch: async (url) => {
      const body = (obj, ok = true, status = 200) => ({
        ok, status, headers: { get: () => null },
        text: async () => typeof obj === 'string' ? obj : JSON.stringify(obj),
        json: async () => obj
      });
      if (url.startsWith('https://cloudflare.com/')) return body('ip=198.51.100.30\nloc=DE\n');
      if (url.startsWith('https://api.ipify.org')) return body({ ip: '198.51.100.30' });
      if (url.startsWith('https://ipwho.is/')) {
        if (ipwhoDown) return body('', false, 500);
        return body({ success: true, country_code: 'DE', country: 'Germany', city: 'Berlin' });
      }
      if (url.startsWith('https://get.geojs.io/')) {
        if (geojsDown) return body('', false, 500);
        return body({ country_code: 'DE', country: 'Germany', city: 'Berlin' });
      }
      if (url.startsWith('https://ipinfo.io/')) {
        return body({ country: 'DE', city: 'Munich', org: 'AS123 TestOrg' });
      }
      return body('', false, 404);
    }
  });

  const c = h.context;
  vm.runInContext('ROUTE_MIN_PERSIST_MS = 0', c);
  const snap = await vm.runInContext('fetchAllBackgroundLocations(true)', c);
  assert.equal(snap.v4Info?.city, 'Munich');
});

test('Route divergence detection, consecutive mismatch tracking, and minimum persistence', async () => {
  let ipifyIp = '203.0.113.77';

  const h = createBackgroundHarness({
    fetch: async (url) => {
      const body = (obj, ok = true, status = 200) => ({
        ok, status, headers: { get: () => null },
        text: async () => typeof obj === 'string' ? obj : JSON.stringify(obj),
        json: async () => obj
      });
      if (url.startsWith('https://cloudflare.com/')) return body('ip=198.51.100.40\nloc=US\n');
      if (url.startsWith('https://api.ipify.org')) return body({ ip: ipifyIp });
      if (url.startsWith('https://ipwho.is/')) {
        return body({ success: true, country_code: 'US', country: 'United States', city: 'New York' });
      }
      return body('', false, 404);
    }
  });

  const c = h.context;
  vm.runInContext('ROUTE_MIN_PERSIST_MS = 0', c);
  h.localData.appSettings = { warnRouteDivergence: true };

  // Probe 1: first mismatch recorded
  await vm.runInContext('fetchAllBackgroundLocations(true)', c);
  // Probe 2: confirmed divergence
  await vm.runInContext('fetchAllBackgroundLocations(true)', c);

  assert.equal(h.localData.routeDivergence?.primaryIp, '198.51.100.40');
  assert.equal(h.localData.routeDivergence?.alts[0]?.ip, '203.0.113.77');
});

test('Decision function evaluateIPv4Route state machine, alternate evidence, and announcements', () => {
  const h = createBackgroundHarness();
  const c = h.context;

  const res = vm.runInContext(`
    const E = (ip, country = 'US') => ({ ip, source: 'Cloudflare', country });
    const I = (ip, source = 'ipify') => ({ ip, source });
    const at = (ip) => ({ ip, countryCode: 'US' });

    let st = null, div = null;
    const r1 = evaluateIPv4Route({ edge: E('198.51.100.1'), independent: I('203.0.113.1') }, at('198.51.100.1'), st, div, 1000);
    const r2 = evaluateIPv4Route({ edge: E('198.51.100.1'), independent: I('203.0.113.1') }, at('198.51.100.1'), r1.state, r1.divergence, 1000 + 20_000);
    ({ r1Confirmed: r1.confirmed.length, r2Confirmed: r2.confirmed.length, alts: r2.divergence?.alts?.length })
  `, c);

  assert.equal(res.r1Confirmed, 0);
  assert.equal(res.r2Confirmed, 1);
  assert.equal(res.alts, 1);
});

test('WebRTC policy management, network prediction, anti-leak armor, and privacy shield', async () => {
  const h = createBackgroundHarness();
  const c = h.context;

  // Apply privacy shield
  await vm.runInContext('applyPrivacyShield()', c);
  assert.equal(h.policyValue, 'disable_non_proxied_udp');

  // Policy change event from chrome.privacy
  if (h.listeners.policy) {
    await h.listeners.policy({ value: 'default', levelOfControl: 'controlled_by_this_extension' });
  }

  // Disable shield
  h.localData.appSettings = { enableAntiLeakShield: false };
  await vm.runInContext('applyPrivacyShield()', c);
  assert.equal(h.policyValue, 'default');
});

test('Alarms lifecycle (heartbeat, geo-watchdog, watchdog timeout covering L1388-1389)', async () => {
  let hangWork = false;
  const h = createBackgroundHarness({
    fetch: async (url) => {
      if (hangWork) return new Promise(() => {}); // hang forever to trigger watchdog!
      return {
        ok: true, status: 200, headers: { get: () => null },
        text: async () => 'ip=198.51.100.55\nloc=US\n',
        json: async () => ({ ip: '198.51.100.55', success: true, country_code: 'US' })
      };
    }
  });

  const c = h.context;
  vm.runInContext('ROUTE_MIN_PERSIST_MS = 0', c);
  await vm.runInContext('ensureAlarm()', c);
  assert.equal(h.alarms.has('fetchLocationsAlarm'), true);

  // Trigger heartbeat alarm
  if (h.listeners.alarm) {
    await h.listeners.alarm({ name: 'fetchLocationsAlarm' });
  }

  // Trigger Watchdog timeout covering L1388-1389
  hangWork = true;
  vm.runInContext('PROBE_WATCHDOG_MS = 20', c);
  const watchdogResult = await vm.runInContext('fetchAllBackgroundLocations(true)', c);
  assert(watchdogResult !== null);
});

test('Idle state listener and background network change detection', async () => {
  const h = createBackgroundHarness();
  const c = h.context;
  vm.runInContext('ROUTE_MIN_PERSIST_MS = 0', c);

  // Let initial background async syncWatcher settle
  await new Promise(r => setTimeout(r, 40));

  if (h.listeners.idle) {
    await h.listeners.idle('idle');
    assert.equal(vm.runInContext('watcherRunning', c), false);
    await h.listeners.idle('active');
    assert.equal(vm.runInContext('watcherRunning', c), true);
    const probe = vm.runInContext('activeProbePromise', c);
    if (probe) await probe;
    await new Promise(r => setTimeout(r, 20));
  }
  assert.equal(h.localData.isOffline, false);
});

test('Message routing (CHECK_NETWORK, UPDATE_SETTINGS, FORCE_REFRESH, CLEAR_IP_DATA, GET_STATE), toolbar planning, badge modes, and notifications', async () => {
  const h = createBackgroundHarness();
  const c = h.context;
  vm.runInContext('ROUTE_MIN_PERSIST_MS = 0', c);

  const send = (msg) => new Promise(resolve => {
    h.listeners.message(msg, { id: 'leakhalo-test-id' }, resolve);
  });

  // CHECK_NETWORK
  const rCheck = await send({ type: 'CHECK_NETWORK', force: true });
  assert.equal(rCheck.status, 'ok');

  // UPDATE_SETTINGS: text badge mode
  const rSettings = await send({ type: 'UPDATE_SETTINGS', patch: { badgeMode: 'text' } });
  assert.equal(rSettings.status, 'ok');
  assert.equal(h.toolbar.badge, 'US');

  // CLEAR_IP_DATA
  const rClear = await send({ type: 'CLEAR_IP_DATA' });
  assert.equal(rClear.status, 'ok');

  // Plan toolbar with error -> ERR badge
  await vm.runInContext('updateToolbarDisplay(null, null, false, true)', c);
  assert.equal(h.toolbar.badge, 'ERR');

  // Plan toolbar offline -> grey icon, empty badge
  await vm.runInContext('updateToolbarDisplay(null, null, true, false)', c);
  assert.equal(h.toolbar.badge, '');

  // Notifications
  await vm.runInContext('sendIPChangeNotification("IPv4", "198.51.100.1", { ip: "198.51.100.2", countryCode: "US", country: "United States" })', c);
  assert(h.notifications.length > 0);
});

test('Toolbar split flag rendering, disconnected icon rendering, and bitmap error handling', async () => {
  const h = createBackgroundHarness();
  const c = h.context;

  // renderSplitFlagIcon
  const splitIcon = await vm.runInContext('renderSplitFlagIcon("US", "FR")', c);
  assert(splitIcon && splitIcon.imageData);

  // renderDisconnectedIcon
  const discIcon = await vm.runInContext('renderDisconnectedIcon()', c);
  assert(discIcon && discIcon.imageData);

  // Cache reuse of renderDisconnectedIcon
  const discIcon2 = await vm.runInContext('renderDisconnectedIcon()', c);
  assert.equal(discIcon, discIcon2);

  // Invalid country code returns null
  const invalidFlag = await vm.runInContext('loadFlagBitmap("invalid-code")', c);
  assert.equal(invalidFlag, null);
});

test('Fallback geolocation providers (geojs.io, ipinfo.io), rate limiting, and unresolvable IPs', async () => {
  let mode = 'geojs';
  const h = createBackgroundHarness({
    fetch: async (url) => {
      const body = (obj, ok = true, status = 200) => ({
        ok, status, headers: { get: () => null },
        text: async () => typeof obj === 'string' ? obj : JSON.stringify(obj),
        json: async () => obj
      });
      if (url.includes('ipwho.is')) {
        if (mode === 'ipwho_ratelimit') {
          return body({ success: false, message: 'rate limit reached' });
        }
        return body('', false, 500);
      }
      if (url.includes('geojs.io')) {
        if (mode === 'geojs') {
          return body({
            country_code: 'DE', country: 'Germany', city: 'Berlin', region: 'BE',
            organization: 'AS1234 TestOrg', asn: 1234, timezone: 'Europe/Berlin',
            latitude: '52.52', longitude: '13.40'
          });
        }
        return body('', false, 500);
      }
      if (url.includes('ipinfo.io')) {
        if (mode === 'ipinfo_ratelimit') {
          return body({ error: { title: 'Rate limit exceeded' } });
        }
        return body({
          country: 'FR', city: 'Paris', region: 'IDF', org: 'AS5678 Free SAS',
          timezone: 'Europe/Paris', loc: '48.85,2.35'
        });
      }
      return body('', false, 404);
    }
  });
  const c = h.context;

  // 1. geojs.io fallback
  const resGeoJs = await vm.runInContext('getGeoLocation("198.51.100.44", "", false)', c);
  assert.equal(resGeoJs.countryCode, 'DE');

  // 2. ipwho.is rate limit cooldown branch
  mode = 'ipwho_ratelimit';
  await vm.runInContext('getGeoLocation("198.51.100.45", "", false)', c);

  // 3. ipinfo.io fallback
  mode = 'ipinfo';
  const resIpinfo = await vm.runInContext('getGeoLocation("198.51.100.46", "", false)', c);
  assert.equal(resIpinfo.countryCode, 'FR');

  // 4. ipinfo.io rate limit branch
  mode = 'ipinfo_ratelimit';
  await vm.runInContext('getGeoLocation("198.51.100.47", "", false)', c);

  // 5. Invalid IP error
  await assert.rejects(async () => vm.runInContext('fetchGeoLocation("invalid-ip")', c), /Invalid IP address/);

  // 6. Helpers
  assert.equal(vm.runInContext('unresolvedGeoInfo("198.51.100.1", "US")', c).countryCode, 'US');
  assert.equal(vm.runInContext('makePendingGeoInfo("198.51.100.1", "US")', c).pending, true);
  assert.equal(vm.runInContext('geoIncomplete({ countryCode: "" })', c), true);
  assert.equal(vm.runInContext('geoIncomplete({ countryCode: "US", city: "NYC", isp: "Test" })', c), false);
});

test('Internet reachability, offline/error retries, and announcements', async () => {
  let pingOk = true;
  const h = createBackgroundHarness({
    fetch: async (url) => {
      if (!pingOk) throw new Error('network unreachable');
      return { ok: true, status: 200, headers: { get: () => null }, text: async () => 'ok', json: async () => ({}) };
    }
  });
  const c = h.context;

  // internetReachable
  assert.equal(await vm.runInContext('internetReachable()', c), true);
  pingOk = false;
  assert.equal(await vm.runInContext('internetReachable()', c), false);

  // Schedulers & resets
  vm.runInContext('scheduleOfflineRetry(true)', c);
  vm.runInContext('scheduleOfflineRetry(false)', c);
  vm.runInContext('resetOfflineRetry()', c);
  vm.runInContext('scheduleErrRetry(5000)', c);
  vm.runInContext('resetErrGrace()', c);

  // Announced countries
  await vm.runInContext('rememberAnnouncedCountry("IPv4", "US")', c);
  assert.equal((await h.chrome.storage.local.get('announcedCountries')).announcedCountries?.IPv4, 'US');
  await vm.runInContext('forgetAnnouncedCountry("IPv4")', c);
  assert.equal((await h.chrome.storage.local.get('announcedCountries')).announcedCountries?.IPv4, undefined);
});

test('Watcher tick loop, idle state query, and force queueing', async () => {
  const h = createBackgroundHarness();
  const c = h.context;
  vm.runInContext('ROUTE_MIN_PERSIST_MS = 0', c);

  // Run watcher tick while online
  await vm.runInContext('runWatcherTick()', c);

  // Run watcher loop
  await vm.runInContext('watcherLoop()', c);
  vm.runInContext('stopWatcher()', c);

  // Force probe while another probe is active (queuedForceProbePromise)
  const p1 = vm.runInContext('fetchAllBackgroundLocations(true)', c);
  const p2 = vm.runInContext('fetchAllBackgroundLocations(true, 30000, true)', c);
  assert(p2 !== null);
  await Promise.all([p1, p2]);
});

test('Lifecycle events: onInstalled, onStartup, online, offline, and updateSettings', async () => {
  const h = createBackgroundHarness();
  const c = h.context;

  // onInstalled (install vs update)
  if (h.listeners.installed) {
    await h.listeners.installed({ reason: 'install' });
    await h.listeners.installed({ reason: 'update' });
  }

  // onStartup
  if (h.listeners.startup) {
    await h.listeners.startup();
  }

  // Online & offline window events
  if (h.selfEvents.online) {
    await h.selfEvents.online();
  }
  if (h.selfEvents.offline) {
    await h.selfEvents.offline();
  }

  // updateSettings options theme and badge modes
  await vm.runInContext('updateSettings({ enableAutoRefresh: false })', c);
  assert.equal(h.localData.appSettings.enableAutoRefresh, false);

  await vm.runInContext('updateSettings({ enableAutoRefresh: true, badgeMode: "off" })', c);
  assert.equal(h.localData.appSettings.badgeMode, 'off');

  await vm.runInContext('updateSettings({ badgeMode: "flag", enableAntiLeakShield: false })', c);
  assert.equal(h.localData.appSettings.enableAntiLeakShield, false);

  await vm.runInContext('updateSettings({ enableAntiLeakShield: true })', c);
  assert.equal(h.localData.appSettings.enableAntiLeakShield, true);

  // clearStoredIpData
  await vm.runInContext('clearStoredIpData()', c);
  assert.equal(h.localData.latestV4Info, undefined);
});

test('Device offline detection, failure grace period, and ERR badge states', async () => {
  let failAll = false;
  let canReach = false;
  const h = createBackgroundHarness({
    fetch: async (url) => {
      if (failAll) {
        if (canReach && url.includes('cloudflare.com/cdn-cgi/trace')) {
          return { ok: true, status: 200, headers: { get: () => null }, text: async () => 'trace' };
        }
        throw new Error('connection refused');
      }
      return {
        ok: true, status: 200, headers: { get: () => null },
        text: async () => 'ip=198.51.100.99\nloc=US\n',
        json: async () => ({ ip: '198.51.100.99', success: true, country_code: 'US' })
      };
    }
  });
  const c = h.context;
  vm.runInContext('ROUTE_MIN_PERSIST_MS = 0', c);

  // 1. Browser reports device offline (!deviceOnline())
  c.navigator.onLine = false;
  const snapOffline = await vm.runInContext('fetchAllBackgroundLocations(true)', c);
  assert.equal(snapOffline.isOffline, true);
  c.navigator.onLine = true;

  // 2. All providers fail and internetReachable() returns false -> isOffline
  failAll = true;
  canReach = false;
  const snapUnreachable = await vm.runInContext('fetchAllBackgroundLocations(true)', c);
  assert.equal(snapUnreachable.isOffline, true);

  // 3. All providers fail but internetReachable() returns true -> probeError (ERR)
  canReach = true;
  const snapErr = await vm.runInContext('fetchAllBackgroundLocations(true, 30000, true)', c);
  assert.equal(snapErr.probeError, true);
});

test('Decision engine evaluateIPv4Route fallback confirmations, route withdrawal, and notifications', async () => {
  const h = createBackgroundHarness();
  const c = h.context;

  // 1. Fallback independent discovery: step 1 held, step 2 confirmed
  const obs1 = { edge: null, independent: { ip: '198.51.100.200', source: 'ipify' } };
  const r1 = vm.runInContext(`evaluateIPv4Route(${JSON.stringify(obs1)}, { ip: '198.51.100.1' }, null, null)`, c);
  assert.equal(r1.held, true);

  const r2 = vm.runInContext(`evaluateIPv4Route(${JSON.stringify(obs1)}, { ip: '198.51.100.1' }, ${JSON.stringify(r1.state)}, null)`, c);
  assert.equal(r2.primary?.ip, '198.51.100.200');

  // 2. Agreement from secondary independent provider ('checkip')
  const obsCheckip = {
    edge: { ip: '198.51.100.50', source: 'cloudflare' },
    independent: { ip: '198.51.100.50', source: 'checkip' }
  };
  const divBefore = { primaryIp: '198.51.100.50', primarySource: 'cloudflare', alts: [{ source: 'checkip', ip: '198.51.100.99' }] };
  const r3 = vm.runInContext(`evaluateIPv4Route(${JSON.stringify(obsCheckip)}, null, null, ${JSON.stringify(divBefore)})`, c);
  assert.equal(r3.divergence, null);

  // 3. IPv4 change announcement trigger
  const obsNew = { edge: { ip: '198.51.100.60', source: 'cloudflare' }, independent: { ip: '198.51.100.60', source: 'ipify' } };
  const stAnnounced = { announcedIp: '198.51.100.1', edgeMisses: 0, indepMisses: 0, altSeen: { primaryIp: '198.51.100.1', list: [] }, lastPairKeys: [], pairSince: {}, pairSeen: {} };
  const r4 = vm.runInContext(`evaluateIPv4Route(${JSON.stringify(obsNew)}, null, ${JSON.stringify(stAnnounced)}, null)`, c);
  assert.equal(r4.notify?.to, '198.51.100.60');

  // 4. IPv6 address change announcement during probe
  h.localData.lastKnownV6Ip = '2001:db8::1';
  h.localData.appSettings = { notifyIPv6: true };
  const snapV6 = await vm.runInContext('fetchAllBackgroundLocations(true)', c);
  assert(snapV6 !== null);

  // 5. Offline and online events when autoRefresh is disabled
  h.localData.appSettings = { enableAutoRefresh: false };
  h.localData.isOffline = true;
  if (h.listeners.startup) await h.listeners.startup();
  if (h.selfEvents.online) await h.selfEvents.online();
  if (h.selfEvents.offline) await h.selfEvents.offline();
  h.teardown();
});

test('Memory cache hit, 403 cooldown, 429 Retry-After date, country change alerts, and ensureAlarm', async () => {
  const h = createBackgroundHarness({
    fetch: async (url) => {
      if (url.includes('cooldown-403')) return { ok: false, status: 403, headers: { get: () => null }, text: async () => '' };
      if (url.includes('cooldown-429')) return { ok: false, status: 429, headers: { get: (h) => h === 'Retry-After' ? 'Wed, 21 Oct 2026 07:28:00 GMT' : null }, text: async () => '' };
      if (url.startsWith('https://cloudflare.com/')) return { ok: true, status: 200, headers: { get: () => null }, text: async () => 'ip=198.51.100.1\nloc=US\n' };
      const payload = { success: true, country_code: 'US', country: 'United States', city: 'NYC', connection: { isp: 'ISP' } };
      if (url.startsWith('https://ipwho.is/')) return {
        ok: true, status: 200, headers: { get: () => null },
        json: async () => payload,
        text: async () => JSON.stringify(payload)
      };
      return { ok: true, status: 200, headers: { get: () => null }, text: async () => 'ok', json: async () => ({}) };
    }
  });
  const c = h.context;

  // 1. Geo memory cache hit
  const geo1 = await vm.runInContext('getGeoLocation("198.51.100.1")', c);
  assert.equal(geo1.countryCode, 'US');
  const geo2 = await vm.runInContext('getGeoLocation("198.51.100.1")', c); // hits cache!
  assert.equal(geo2.countryCode, 'US');

  // 2. Fetch with 403 cooldown
  const res403 = await vm.runInContext('fetchWithTimeout("https://cooldown-403.example.com/test")', c);
  assert.equal(res403.ok, false);

  // 3. Fetch with 429 Retry-After date
  const res429 = await vm.runInContext('fetchWithTimeout("https://cooldown-429.example.com/test")', c);
  assert.equal(res429.ok, false);

  // 4. Country change alert (old code US -> new code FR)
  await h.chrome.storage.local.set({
    announcedCountries: { IPv4: 'US' },
    appSettings: { enableNotifications: true }
  });
  const notifDelivered = await vm.runInContext('sendIPChangeNotification("IPv4", "198.51.100.1", { ip: "198.51.100.2", countryCode: "FR", country: "France" })', c);
  assert(notifDelivered !== false);

  // 5. Notifications disabled with country code vs empty code
  await h.chrome.storage.local.set({ appSettings: { enableNotifications: false } });
  await vm.runInContext('sendIPChangeNotification("IPv4", "198.51.100.1", { ip: "198.51.100.2", countryCode: "DE", country: "Germany" })', c);
  await vm.runInContext('sendIPChangeNotification("IPv4", "198.51.100.1", { ip: "198.51.100.2", countryCode: "", country: "" })', c);

  // 6. ensureAlarm when autoRefresh is disabled
  await h.chrome.storage.local.set({ appSettings: { enableAutoRefresh: false } });
  await vm.runInContext('ensureAlarm()', c);

  // 7. queryIdleState callback style
  h.chrome.idle.queryState = (secs, cb) => { if (cb) cb('active'); else return Promise.resolve('active'); };
  const qState = await vm.runInContext('queryIdleState(120)', c);
  assert.equal(qState, 'active');

  // 8. Action setIcon error fallback in updateToolbarDisplay
  h.chrome.action.setIcon = async () => { throw new Error('icon error'); };
  await vm.runInContext('updateToolbarDisplay({ countryCode: "US" }, null, false, false)', c);
  h.teardown();
});

test('evaluateIPv4Route matrix, cached probe skips, IPv6 notices, and idle watcher', async () => {
  const h = createBackgroundHarness({
    idleState: 'idle'
  });
  const c = h.context;
  vm.runInContext('ROUTE_MIN_PERSIST_MS = 0', c);

  // 1. evaluateIPv4Route branches
  // st.lastV4 and independent.ip === cachedIp
  const r1 = vm.runInContext('evaluateIPv4Route({ edge: null, independent: { ip: "198.51.100.1", source: "ipify" } }, { ip: "198.51.100.1" }, { lastV4: { ip: "198.51.100.1", vantage: "edge" } }, null)', c);
  assert.equal(r1.primary?.ip, '198.51.100.1');

  // knownAlternate -> held
  const r2 = vm.runInContext('evaluateIPv4Route({ edge: null, independent: { ip: "198.51.100.2", source: "ipify" } }, { ip: "198.51.100.1" }, { lastV4: { ip: "198.51.100.1" } }, { primaryIp: "198.51.100.1", alts: [{ ip: "198.51.100.2" }] })', c);
  assert.equal(r2.held, true);

  // !cachedIp -> primary vantage independent
  const r3 = vm.runInContext('evaluateIPv4Route({ edge: null, independent: { ip: "198.51.100.3", source: "ipify" } }, null, null, null)', c);
  assert.equal(r3.primary?.vantage, 'independent');

  // Incomplete probe preserving pair keys
  const r4 = vm.runInContext('evaluateIPv4Route({ edge: null, independent: null }, null, { lastPairKeys: ["198.51.100.1|198.51.100.2"], lastPairAt: Date.now(), pairSince: {}, pairSeen: {} }, null)', c);
  assert.equal(r4.state.lastPairKeys.length, 1);

  // 2. Cached probe skip (line 1200)
  await h.chrome.storage.session.set({ lastProbeAt: Date.now() });
  await h.chrome.storage.local.set({ latestV4Info: { ip: '198.51.100.1' } });
  const cachedRes = await vm.runInContext('fetchAllBackgroundLocations(false, 30000)', c);
  assert.equal(cachedRes.v4Info?.ip, '198.51.100.1');

  // 3. IPv6 change notice delivery (lines 1336-1346)
  await h.chrome.storage.local.set({
    lastKnownV6Ip: '2001:db8::10',
    latestV6Info: { ip: '2001:db8::10', countryCode: 'US' },
    appSettings: { notifyIPv6: true, enableNotifications: true }
  });
  await vm.runInContext('fetchAllBackgroundLocations(true)', c);

  // 4. Watcher tick while idle (lines 1466-1467)
  await vm.runInContext('runWatcherTick()', c);
  assert.equal(vm.runInContext('watcherRunning', c), false);

  // 5. Watcher tick while device offline (lines 1473-1475)
  c.navigator.onLine = false;
  await vm.runInContext('runWatcherTick()', c);
  c.navigator.onLine = true;

  // 6. scheduleErrRetry timer firing
  vm.runInContext('scheduleErrRetry(5)', c);
  await new Promise(r => setTimeout(r, 15));
  h.teardown();
});

test('Background deep edge branches: canvas fallback, notification error, streams, probes, and watcher', async () => {
  const h = createBackgroundHarness();
  const c = h.context;
  vm.runInContext('ROUTE_MIN_PERSIST_MS = 0', c);

  // 1. iconCanvas document.createElement fallback and canvas render errors (covers L79-82, L120, L154)
  const origOffscreen = c.OffscreenCanvas;
  c.OffscreenCanvas = undefined;
  c.document = {
    createElement: () => ({
      width: 0,
      height: 0,
      getContext: () => ({
        save: () => {}, restore: () => {}, beginPath: () => {}, rect: () => {}, clip: () => {},
        drawImage: () => { throw new Error('canvas draw error'); },
        fillRect: () => {}, getImageData: () => ({ data: new Uint8ClampedArray(16 * 16 * 4) })
      })
    })
  };
  const canvasElem = vm.runInContext('iconCanvas(16)', c);
  assert.equal(canvasElem.width, 16);
  assert.equal(await vm.runInContext('renderSplitFlagIcon("US", "FR")', c), null);
  c.disconnectedIcon = null;
  assert.equal(await vm.runInContext('renderDisconnectedIcon()', c), null);
  c.OffscreenCanvas = origOffscreen;

  // 2. Notification errors and empty country branch (covers L308, L372, L376, L418)
  const origCreate = h.chrome.notifications.create;
  h.chrome.notifications.create = () => { throw new Error('sync notif error'); };
  assert.equal(await vm.runInContext('createNotification("err-test", {})', c), false);
  h.chrome.notifications.create = origCreate;

  await h.chrome.storage.local.set({ appSettings: { enableNotifications: true } });
  await vm.runInContext('deliverIPChangeNotification("IPv4", "198.51.100.1", { ip: "198.51.100.2", countryCode: "" })', c);
  assert.equal(await vm.runInContext('deliverIPChangeNotification("IPv4", null, null)', c), false);

  const origLocalGet = h.chrome.storage.local.get;
  h.chrome.storage.local.get = () => { throw new Error('storage throw'); };
  assert.equal(await vm.runInContext('sendRouteDivergenceNotification({ alts: [] }, {})', c), false);
  h.chrome.storage.local.get = origLocalGet;

  // 3. fetchWithTimeout 429 numeric seconds and stream body decoding (covers L444, L479)
  const h429 = createBackgroundHarness({
    fetch: async () => ({
      ok: false,
      status: 429,
      headers: { get: (name) => name === 'Retry-After' ? '120' : null },
      text: async () => ''
    })
  });
  await h429.context.fetchWithTimeout('https://cooldown-numeric.example.com/check').catch(() => {});

  const hStream = createBackgroundHarness({
    fetch: async () => {
      let readCount = 0;
      return {
        ok: true,
        status: 200,
        headers: { get: () => '11' },
        body: {
          getReader: () => ({
            read: async () => {
              if (readCount++ === 0) return { done: false, value: new Uint8Array([104, 101, 108, 108, 111]) };
              return { done: true };
            },
            cancel: async () => {}
          })
        }
      };
    }
  });
  const streamRes = await hStream.context.fetchWithTimeout('https://stream-ok.example.com/test');
  assert.equal(streamRes.ok, true);

  // 4. probePublicIPv4 error branches and cfTraceV6Until (covers L565, L586, L590)
  const hProbeErr = createBackgroundHarness({
    fetch: async (url) => {
      if (url.includes('icanhazip.com')) return { ok: true, status: 200, headers: { get: () => null }, text: async () => 'not-an-ipv4\n' };
      if (url.includes('api.ipify.org')) return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ ip: 'bad.ip.123' }), text: async () => '{}' };
      if (url.includes('checkip.amazonaws.com')) return { ok: true, status: 200, headers: { get: () => null }, text: async () => '198.51.100.99\n' };
      return { ok: true, status: 200, headers: { get: () => null }, text: async () => 'ip=198.51.100.1\nloc=US\n' };
    }
  });
  hProbeErr.context.cfTraceV6Until = Date.now() + 60_000;
  await vm.runInContext('probePublicIPv4(true)', hProbeErr.context).catch(() => {});
  hProbeErr.teardown();

  // 5. getFastPublicIPv6 error branches (covers L779, L783, L785)
  const hV6Err = createBackgroundHarness({
    fetch: async (url) => {
      if (url.includes('icanhazip.com')) return { ok: true, status: 200, headers: { get: () => null }, text: async () => 'not-an-ipv6' };
      if (url.includes('api6.ipify.org')) return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ ip: 'bad-ipv6' }), text: async () => '{}' };
      return { ok: false, status: 500 };
    }
  });
  await vm.runInContext('getFastPublicIPv6()', hV6Err.context);
  hV6Err.teardown();

  // 6. getFullCountryName custom fallback (covers L821)
  assert.equal(vm.runInContext('getFullCountryName("XX", "CustomCountryName")', c), 'CustomCountryName');

  // 7. scheduleOfflineRetry timer scheduling check (covers L1202-1205)
  vm.runInContext(`
    scheduleOfflineRetry(true);
    if (offlineRetry.timer) {
      clearTimeout(offlineRetry.timer);
      offlineRetry.timer = null;
    }
    resetOfflineRetry();
  `, c);

  // 8. errRetryStep progression within grace period (covers L1256, L1257, L1260)
  const hGrace = createBackgroundHarness({
    fetch: async (url) => {
      if (url.includes('cloudflare.com/cdn-cgi/trace')) return { ok: true, status: 200, headers: { get: () => null }, text: async () => 'trace' };
      throw new Error('fetch error');
    }
  });
  await vm.runInContext('fetchAllBackgroundLocations(true)', hGrace.context);
  hGrace.teardown();

  // 9. retainedV4 pending true in fetchAllBackgroundLocations (covers L1299-1301)
  const hRetainedPending = createBackgroundHarness({
    fetch: async (url) => {
      if (url.includes('cloudflare.com/cdn-cgi/trace') || url.includes('ipify.org')) throw new Error('probe fail');
      return {
        ok: true, status: 200, headers: { get: () => null },
        json: async () => ({ success: true, country_code: 'US', country: 'United States' }),
        text: async () => '{"success":true,"country_code":"US"}'
      };
    }
  });
  await hRetainedPending.chrome.storage.local.set({
    latestV4Info: { ip: '198.51.100.77', countryCode: 'US', pending: true, vantage: 'independent' },
    routeState: { announcedIp: '198.51.100.77' }
  });
  await vm.runInContext('fetchAllBackgroundLocations(true)', hRetainedPending.context);
  hRetainedPending.teardown();

  // 10. pendingV6Notice from === to (covers L1341-1342)
  const hV6Notice = createBackgroundHarness();
  await hV6Notice.chrome.storage.local.set({
    pendingV6Notice: { from: '2001:db8::beef', to: '2001:db8::beef' },
    appSettings: { notifyIPv6: false }
  });
  await vm.runInContext('fetchAllBackgroundLocations(true)', hV6Notice.context);
  hV6Notice.teardown();

  // 11. applyPrivacyShieldNow dns prefetch clear branch (covers L1428)
  await h.chrome.storage.local.set({ appSettings: { enableDnsPrefetchBlock: false, enableAntiLeakShield: false } });
  await vm.runInContext('applyPrivacyShieldNow()', c);

  // 12. queryIdleState callback & throw branches (covers L1453, L1454, L1455)
  h.chrome.idle.queryState = (secs, cb) => cb('active');
  assert.equal(await vm.runInContext('queryIdleState(120)', c), 'active');
  h.chrome.idle.queryState = () => { throw new Error('idle query throw'); };
  assert.equal(await vm.runInContext('queryIdleState(120)', c), 'active');

  // 13. runWatcherTick device offline & online events (covers L1473-1475, L1834)
  c.navigator.onLine = false;
  await h.chrome.storage.local.set({ isOffline: false });
  await vm.runInContext('runWatcherTick()', c);
  c.navigator.onLine = true;

  await h.chrome.storage.local.set({
    appSettings: { enableAutoRefresh: false },
    isOffline: true,
    latestV4Info: { ip: '198.51.100.1', countryCode: 'US' }
  });
  if (h.selfEvents.online) await h.selfEvents.online();
  h.teardown();
});

test('background review prompt synchronization and edge cases', async () => {
  const h = createBackgroundHarness();
  const c = h.context;

  // 1. parseMajorMinor edge cases
  assert.equal(vm.runInContext('parseMajorMinor("1.2.1")', c), '1.2');
  assert.equal(vm.runInContext('parseMajorMinor("invalid")', c), '0.0');
  assert.equal(vm.runInContext('parseMajorMinor(null)', c), '0.0');

  const [cMaj, cMin] = MANIFEST.version.split('.').map(Number);
  const currentMinor = `${cMaj}.${cMin}`;
  const olderMinor = `${cMaj}.${Math.max(0, cMin - 1)}`;

  // 2. syncReviewPromptState when reviewPrompt is empty -> initializes defaults
  await vm.runInContext('syncReviewPromptState()', c);
  const data1 = await h.chrome.storage.local.get('reviewPrompt');
  assert.equal(data1.reviewPrompt.trackedMinor, currentMinor);
  assert.equal(data1.reviewPrompt.opensInMinor, 0);
  assert.equal(data1.reviewPrompt.dismissCount, 0);
  assert.equal(data1.reviewPrompt.completed, false);

  // 3. syncReviewPromptState when reviewPrompt has older minor -> resets opensInMinor, updates minor
  await h.chrome.storage.local.set({
    reviewPrompt: {
      installedAt: 1000,
      trackedMinor: olderMinor,
      opensInMinor: 7,
      dismissCount: 1,
      dismissedAt: 2000,
      dismissedMinor: olderMinor,
      completed: false
    }
  });
  await vm.runInContext('syncReviewPromptState()', c);
  const data2 = await h.chrome.storage.local.get('reviewPrompt');
  assert.equal(data2.reviewPrompt.trackedMinor, currentMinor);
  assert.equal(data2.reviewPrompt.opensInMinor, 0);
  assert.equal(data2.reviewPrompt.dismissCount, 1);

  // 4. syncReviewPromptState when storage throws (error handling)
  const hErr = createBackgroundHarness();
  const origGet = hErr.chrome.storage.local.get;
  hErr.chrome.storage.local.get = (keys, cb) => {
    if (keys === 'reviewPrompt' || (Array.isArray(keys) && keys.includes('reviewPrompt'))) {
      throw new Error('storage simulated error');
    }
    return origGet.call(hErr.chrome.storage.local, keys, cb);
  };
  await vm.runInContext('syncReviewPromptState()', hErr.context);
  hErr.teardown();

  // 5. clearStoredIpData does NOT delete reviewPrompt
  await h.chrome.storage.local.set({
    reviewPrompt: { trackedMinor: '1.2', completed: true },
    latestV4Info: { ip: '198.51.100.1' }
  });
  await vm.runInContext('clearStoredIpData()', c);
  const data3 = await h.chrome.storage.local.get('reviewPrompt');
  assert.equal(data3.reviewPrompt.completed, true);
  h.teardown();
});

test('Russian and blocked-region multi-cloud failover, hedged geo, and sticky watcher', async () => {
  const requests = [];
  const body = (obj, ok = true, status = 200) => ({
    ok, status, headers: { get: () => null },
    text: async () => typeof obj === 'string' ? obj : JSON.stringify(obj),
    json: async () => obj
  });
  const h = createBackgroundHarness({
    fetch: async (url, opts = {}) => {
      requests.push(url);
      if (url.includes('cloudflare.com') || url.includes('icanhazip.com')) {
        throw new Error('Blocked by RKN / DPI');
      }
      if (url.includes('api.ipify.org') || url.includes('api6.ipify.org')) {
        throw new Error('Blocked by RKN / DPI');
      }
      if (url.startsWith('https://ipv4.lafibre.info/ip.php')) {
        return body('198.51.100.99\n');
      }
      if (url.startsWith('https://v4.ident.me')) {
        return body('198.51.100.99\n');
      }
      if (url.startsWith('https://v6.ident.me')) {
        return body('2001:db8::99\n');
      }
      if (url.startsWith('https://ipv4.geojs.io/v1/ip')) {
        return body('198.51.100.99\n');
      }
      if (url.startsWith('https://ipv6.geojs.io/v1/ip')) {
        return body('2001:db8::99\n');
      }
      if (url.startsWith('https://stat.ripe.net/data/whats-my-ip/data.json')) {
        return body({ data: { ip: '198.51.100.99' } });
      }
      if (url.includes('ipwho.is') || url.includes('geojs.io')) {
        throw new Error('Service down or blocked');
      }
      if (url.startsWith('https://ipinfo.io')) {
        return body({
          ip: '198.51.100.99',
          country: 'RU',
          region: 'Moscow',
          org: 'AS12389 Rostelecom'
        });
      }
      return body('', false, 500);
    }
  });
  const c = h.context;
  vm.runInContext('ROUTE_MIN_PERSIST_MS = 0', c);

  // 1. Initial probes when Cloudflare is down: takes 2 consecutive probes to promote fallback
  await vm.runInContext('fetchAllBackgroundLocations(true)', c);
  const res = await vm.runInContext('fetchAllBackgroundLocations(true)', c);
  assert.equal(res.v4Info.ip, '198.51.100.99');
  assert.equal(res.v4Info.countryCode, 'RU');
  assert.equal(res.v4Info.vantage, 'independent');
  assert.equal(res.v4Info.asn, 'AS12389');
  assert.equal(res.v4Info.isp, 'Rostelecom');
  assert.equal(res.v6Info.ip, '2001:db8::99');

  // 2. Watcher Cloudflare-first priority with tiered cooldown in storage.session:
  await vm.runInContext('watcherRunning = true; traceSucceededOnce = true', c);
  await vm.runInContext('runWatcherTick()', c);
  assert.equal(vm.runInContext('isOriginCoolingDown("https://cloudflare.com")', c), true, 'Cloudflare origin is placed in cooldown');
  assert.equal(h.sessionData.networkCooldowns['https://cloudflare.com']?.strikes, 1, 'First failure records strike 1 in storage.session');

  // Subsequent tick: while Cloudflare is cooling down, ipv4.lafibre.info is queried directly first
  const reqLenBefore = requests.length;
  await vm.runInContext('runWatcherTick()', c);
  const newRequests = requests.slice(reqLenBefore);
  assert.ok(!newRequests.some(u => u.includes('cloudflare.com')), 'No Cloudflare probe while cooling down');
  assert.ok(newRequests.some(u => u.includes('ipv4.lafibre.info')), 'ipv4.lafibre.info is queried directly first');

  // Once cooldown expires, Cloudflare is retried first; a repeated failure escalates to strike 2 (long cooldown)
  vm.runInContext('networkCooldowns["https://cloudflare.com"].until = Date.now() - 1', c);
  const reqBeforeExpiry = requests.length;
  await vm.runInContext('runWatcherTick()', c);
  const afterExpiryReqs = requests.slice(reqBeforeExpiry);
  assert.ok(afterExpiryReqs.some(u => u.includes('cloudflare.com')), 'Cloudflare retried first once cooldown expires');
  assert.equal(h.sessionData.networkCooldowns['https://cloudflare.com']?.strikes, 2, 'Repeated failure escalates cooldown tier');

  // 3. Cooldown reset on manual refresh
  await vm.runInContext('probePublicIPv4(true)', c);
  assert.equal(vm.runInContext('isOriginCoolingDown("https://cloudflare.com")', c), false, 'Cooldown cleared on manual probe');

  h.teardown();
});

test('Response stream cancellation, error body readers, legacy idle callback queries, and watcher trace key divergence reset', async () => {
  const h = createBackgroundHarness();
  const c = h.context;

  // 1. Pre-aborted signal in fetchWithTimeout (L449-450)
  const ac = new c.AbortController();
  ac.abort();
  c.testAc = ac;
  await assert.rejects(
    async () => vm.runInContext('fetchWithTimeout("https://some-isolated-host.org", { signal: testAc.signal })', c),
    /The operation was aborted|AbortError/i
  );

  // 2. Fetch error body .text() returns empty string and .json() rejects with /no body/ (L480)
  const hErr = createBackgroundHarness({
    fetch: async () => ({
      ok: false,
      status: 502,
      headers: { get: () => null },
      body: { cancel: async () => {} }
    })
  });
  const errRes = await vm.runInContext('fetchWithTimeout("https://some-502-endpoint.org")', hErr.context);
  assert.equal(errRes.ok, false);
  assert.equal(await errRes.text(), '');
  await assert.rejects(async () => errRes.json(), /no body/i);
  hErr.teardown();

  // 3. Response body cancellation on oversized payload (>64KB) (L478)
  let cancelled = false;
  const hOversized = createBackgroundHarness({
    fetch: async () => ({
      ok: true,
      status: 200,
      headers: { get: (n) => n.toLowerCase() === 'content-length' ? '100000' : null },
      body: {
        cancel: async () => { cancelled = true; }
      }
    })
  });
  await assert.rejects(
    async () => vm.runInContext('fetchWithTimeout("https://oversized-payload.org")', hOversized.context),
    /too large/i
  );
  assert.equal(cancelled, true, 'Stream reader cancelled on oversized payload');
  hOversized.teardown();

  // 4. queryIdleState callback-only legacy signature (L1550)
  h.chrome.idle.queryState = (seconds, resolve) => {
    if (typeof resolve === 'function') resolve('active');
  };
  const idleState = await vm.runInContext('queryIdleState(60)', c);
  assert.equal(idleState, 'active');
  h.teardown();

  // 5. Watcher trace key reset on route divergence (L1674)
  const hWatcher = createBackgroundHarness({
    initialLocal: {
      appSettings: { enableFastDetection: false },
      isOffline: false,
      probeError: false,
      v4Unverified: false,
      latestV4Info: { ip: '1.2.3.4', countryCode: 'FR', vantage: 'independent' }
    },
    fetch: async (url) => {
      if (url.includes('cdn-cgi/trace') && !url.includes('_t=')) {
        return { ok: true, status: 200, headers: { get: () => null }, text: async () => 'ip=198.51.100.22\nloc=US\n' };
      }
      if (url.includes('cdn-cgi/trace') && url.includes('_t=')) {
        return { ok: false, status: 500, headers: { get: () => null }, body: { cancel: async () => {} } };
      }
      if (url.includes('ipify.org') || url.includes('ident.me')) {
        return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ ip: '198.51.100.99' }), text: async () => '198.51.100.99' };
      }
      if (url.includes('ipwho.is') || url.includes('geojs.io')) {
        return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ ip: '198.51.100.99', country_code: 'DE', country: 'Germany' }), text: async () => JSON.stringify({ ip: '198.51.100.99', country_code: 'DE', country: 'Germany' }) };
      }
      return { ok: false, status: 500, headers: { get: () => null }, body: { cancel: async () => {} } };
    }
  });
  const cWatcher = hWatcher.context;
  const watcherRes = await vm.runInContext(`
    (async () => {
      ROUTE_MIN_PERSIST_MS = 0;
      await new Promise(r => setTimeout(r, 20));
      watcherRunning = true;
      traceSucceededOnce = true;
      clearNetworkCooldowns();
      for (const k in providerCooldowns) delete providerCooldowns[k];
      await runWatcherTick();
      if (activeProbePromise) await activeProbePromise;
      const { latestV4Info } = await chrome.storage.local.get('latestV4Info');
      const key = lastTraceKey;
      return { latestV4Info, key };
    })();
  `, cWatcher);
  assert.equal(watcherRes?.latestV4Info?.ip, '198.51.100.99');
  assert.equal(watcherRes?.latestV4Info?.vantage, 'independent');
  assert.equal(watcherRes?.key, '', 'lastTraceKey cleared on independent divergence');
  hWatcher.teardown();

  // 6. scheduleOfflineRetry timer callback execution in isolated harness (L1205-1209)
  const hRetry = createBackgroundHarness({
    initialLocal: { appSettings: { enableAutoRefresh: true } }
  });
  const cRetry = hRetry.context;
  await vm.runInContext(`
    (async () => {
      scheduleOfflineRetry(true);
      assert.ok(offlineRetry.timer !== null, 'offlineRetry.timer was scheduled');
      const timerFn = offlineRetry.timer._onTimeout || offlineRetry.timer;
      if (offlineRetry.timer) {
        clearTimeout(offlineRetry.timer);
        offlineRetry.timer = null;
      }
      if (typeof timerFn === 'function') await timerFn();
      if (activeProbePromise) await activeProbePromise;
      assert.equal(offlineRetry.timer, null, 'timer reference cleared after execution');
    })();
  `, Object.assign(cRetry, { assert }));
  hRetry.teardown();

  // 7. Retained pending IPv4 geolocation enrichment in isolated harness (L1395-1397)
  const geoPayload = {
    success: true,
    ip: '198.51.100.33',
    country_code: 'FR',
    country: 'France',
    city: 'Paris',
    connection: { isp: 'FrenchISP', org: 'FrenchISP', asn: 1234 }
  };
  const hRetained = createBackgroundHarness({
    initialLocal: {
      latestV4Info: { ip: '198.51.100.33', countryCode: 'FR', pending: true, vantage: 'edge' }
    },
    fetch: async (url) => {
      if (url.includes('cdn-cgi/trace')) return { ok: false, status: 500, headers: { get: () => null } };
      if (url.includes('ident.me') || url.includes('ipify.org')) {
        return { ok: true, status: 200, headers: { get: () => null }, text: async () => '198.51.100.99', json: async () => ({ ip: '198.51.100.99' }) };
      }
      if (url.includes('ipwho.is') || url.includes('geojs.io')) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          text: async () => JSON.stringify(geoPayload),
          json: async () => geoPayload
        };
      }
      return { ok: false, status: 500, headers: { get: () => null } };
    }
  });
  const cRetained = hRetained.context;
  await vm.runInContext(`
    (async () => {
      ROUTE_MIN_PERSIST_MS = 100_000;
      await fetchAllBackgroundLocations(true);
      ROUTE_MIN_PERSIST_MS = 15_000;
      const { latestV4Info } = await chrome.storage.local.get('latestV4Info');
      assert.equal(latestV4Info?.ip, '198.51.100.33');
      assert.equal(latestV4Info?.countryCode, 'FR');
      assert.equal(latestV4Info?.city, 'Paris');
      assert.equal(latestV4Info?.isp, 'FrenchISP');
      assert.equal(latestV4Info?.pending, undefined);
      assert.equal(latestV4Info?.vantage, 'edge');
    })();
  `, Object.assign(cRetained, { assert }));
  hRetained.teardown();
});

test('v1.3.3 Watcher resilience: captive portal HTTP 200 fallthrough, dual-stack 1-request switch, lastTraceKey held-edge reset, and startup dedupe', async () => {
  const body = (obj, ok = true, status = 200) => ({
    ok, status, headers: { get: () => null },
    text: async () => typeof obj === 'string' ? obj : JSON.stringify(obj),
    json: async () => obj
  });

  // 1. Captive portal HTTP 200 HTML must NOT break watcher loop; falls through to v4.ident.me
  const seen1 = [];
  const hCaptive = createBackgroundHarness({
    initialLocal: {
      appSettings: { enableFastDetection: false },
      latestV4Info: { ip: '198.51.100.10', countryCode: 'US' }
    },
    fetch: async (url) => {
      seen1.push(url);
      if (url.startsWith('https://cloudflare.com/')) return body('<html><body>Captive Portal Login</body></html>', true, 200);
      if (url.startsWith('https://v4.ident.me')) return body('198.51.100.10\n');
      return body('', false, 500);
    }
  });
  await new Promise(r => setTimeout(r, 20));
  await vm.runInContext('(async () => { watcherRunning = true; traceSucceededOnce = true; await runWatcherTick(); })()', hCaptive.context);
  assert.ok(seen1.some(u => u.startsWith('https://cloudflare.com/')), 'Cloudflare attempted first');
  assert.ok(seen1.some(u => u.startsWith('https://v4.ident.me')), 'Captive portal 200 HTML fell through to fallback');
  assert.equal(hCaptive.sessionData.networkCooldowns['https://cloudflare.com']?.strikes, 1, 'Captive portal origin placed in cooldown');
  hCaptive.teardown();

  // 2. Dual-stack IPv6 trace sets cfTraceV6Until in session and switches next tick to 1 request on ipv4.icanhazip.com
  const seen2 = [];
  let v4Exit = '198.51.100.11';
  const hDual = createBackgroundHarness({
    initialLocal: {
      appSettings: { enableFastDetection: false },
      latestV4Info: { ip: '198.51.100.11', countryCode: 'US', vantage: 'edge' },
      latestV6Info: { ip: '2001:db8::5', countryCode: 'US' }
    },
    fetch: async (url) => {
      seen2.push(url);
      if (url.startsWith('https://cloudflare.com/')) return body('ip=2001:db8::5\nloc=US\n');
      if (url.startsWith('https://ipv4.icanhazip.com')) return body(`${v4Exit}\n`);
      if (url.startsWith('https://api.ipify.org')) return body({ ip: v4Exit });
      if (url.startsWith('https://ipv6.icanhazip.com')) return body('2001:db8::5\n');
      if (url.startsWith('https://ipwho.is/')) return body({ success: true, country_code: 'DE', country: 'Germany', city: 'Berlin', connection: { isp: 'TestISP', asn: 64500 } });
      return body('', false, 404);
    }
  });
  await new Promise(r => setTimeout(r, 20));
  await vm.runInContext('(async () => { watcherRunning = true; traceSucceededOnce = true; await runWatcherTick(); })()', hDual.context);
  assert.ok(hDual.sessionData.cfTraceV6Until > Date.now(), 'cfTraceV6Until persisted in storage.session');
  // Next tick: strictly 1 request to ipv4.icanhazip.com, ZERO to cloudflare.com
  const mark2 = seen2.length;
  v4Exit = '198.51.100.99';
  await vm.runInContext('runWatcherTick()', hDual.context);
  const firstTickReq = seen2[mark2];
  assert.ok(firstTickReq.startsWith('https://ipv4.icanhazip.com'), `Watcher switched to ipv4.icanhazip.com, got ${firstTickReq}`);
  // Ensure no cloudflare.com/cdn-cgi/trace request was issued during the dual-stack tick or probe
  assert.ok(!seen2.slice(mark2).some(u => u.startsWith('https://cloudflare.com/')), 'Dual-stack watcher never fires parallel cloudflare.com + icanhazip');
  const activeP = vm.runInContext('activeProbePromise', hDual.context);
  if (activeP) await activeP;
  assert.equal(hDual.localData.latestV4Info.ip, '198.51.100.99', 'IPv4 VPN drop detected immediately via single-request icanhazip');
  hDual.teardown();

  // 3. lastTraceKey clears on held edge IP (vantage === 'edge', ip !== expectedIp), NOT when ip === expectedIp with loc mismatch
  let probeCfDown = true;
  let probeLoc = 'FR';
  const hKey = createBackgroundHarness({
    initialLocal: {
      appSettings: { enableFastDetection: false },
      latestV4Info: { ip: '198.51.100.1', countryCode: 'US', vantage: 'edge' },
      routeState: { announcedIp: '198.51.100.1', edgeMisses: 0, indepMisses: 0 }
    },
    fetch: async (url) => {
      if (url.startsWith('https://cloudflare.com/') && !url.includes('_t=')) return body(`ip=198.51.100.2\nloc=${probeLoc}\n`);
      if (url.startsWith('https://cloudflare.com/') && url.includes('_t=')) {
        return probeCfDown ? body('', false, 500) : body(`ip=198.51.100.2\nloc=${probeLoc}\n`);
      }
      if (url.startsWith('https://ipv4.icanhazip.com')) return probeCfDown ? body('', false, 500) : body('198.51.100.2\n');
      if (url.startsWith('https://api.ipify.org')) return body({ ip: '198.51.100.2' });
      if (url.startsWith('https://ipwho.is/')) return body({ success: true, country_code: 'DE', country: 'Germany', city: 'Berlin', connection: { isp: 'TestISP', asn: 64500 } });
      return body('', false, 500);
    }
  });
  await new Promise(r => setTimeout(r, 20));
  await vm.runInContext(`
    (async () => {
      watcherRunning = true;
      traceSucceededOnce = true;
      await runWatcherTick();
      if (activeProbePromise) await activeProbePromise;
    })();
  `, hKey.context);
  // First probe held 198.51.100.1 with vantage === 'edge' (since only independent answered once) -> lastTraceKey MUST clear!
  assert.equal(hKey.localData.latestV4Info.ip, '198.51.100.1');
  assert.equal(vm.runInContext('lastTraceKey', hKey.context), '', 'lastTraceKey cleared when held edge IP != expectedIp');
  // Now edge recovers with 198.51.100.2 (loc=FR), while GeoIP reports DE -> ip === expectedIp so lastTraceKey MUST stay set!
  probeCfDown = false;
  await vm.runInContext(`
    (async () => {
      clearNetworkCooldowns();
      await runWatcherTick();
      if (activeProbePromise) await activeProbePromise;
    })();
  `, hKey.context);
  assert.equal(hKey.localData.latestV4Info.ip, '198.51.100.2');
  assert.equal(hKey.localData.latestV4Info.countryCode, 'DE');
  assert.equal(vm.runInContext('lastTraceKey', hKey.context), '198.51.100.2|FR', 'lastTraceKey preserved when IP matches despite loc vs GeoIP country mismatch');
  hKey.teardown();

  // 4. runWatcherTick skips when activeProbePromise is running (no duplicate startup fetch)
  let watcherFetchCount = 0;
  const hDedupe = createBackgroundHarness({
    initialLocal: { appSettings: { enableFastDetection: false } },
    fetch: async () => { watcherFetchCount++; return body('ip=198.51.100.1\nloc=US\n'); }
  });
  vm.runInContext('activeProbePromise = new Promise(() => {})', hDedupe.context);
  await vm.runInContext('runWatcherTick()', hDedupe.context);
  assert.equal(watcherFetchCount, 0, 'runWatcherTick does not send requests while a probe is already active');
  hDedupe.teardown();

  // 5. Session state hydration on SW wake (networkCooldowns, cfTraceV6Until, v6RestState)
  const futureTs = Date.now() + 600_000;
  const hWake = createBackgroundHarness({
    initialLocal: { appSettings: { enableFastDetection: false } },
    initialSession: {
      networkCooldowns: { 'https://cloudflare.com': { until: futureTs, strikes: 1 } },
      cfTraceV6Until: futureTs,
      v6RestState: { missCount: 3, nextProbeAt: futureTs }
    }
  });
  await vm.runInContext('sessionStateReady', hWake.context);
  assert.equal(vm.runInContext('isOriginCoolingDown("https://cloudflare.com")', hWake.context), true);
  assert.equal(vm.runInContext('cfTraceV6Until', hWake.context), futureTs);
  assert.equal(vm.runInContext('v6RestState.missCount', hWake.context), 3);
  hWake.teardown();
});

test('v1.3.3 Non-blocking IPv4 display, false Split-Route prevention, IPv6-only guard, IPv6 grace parity, and smart IPv6 rest', async () => {
  const body = (obj, ok = true, status = 200) => ({
    ok, status, headers: { get: () => null },
    text: async () => typeof obj === 'string' ? obj : JSON.stringify(obj),
    json: async () => obj
  });

  // 1. Non-blocking IPv4 + false Split-Route guard while IPv6 hangs
  let releaseV6;
  const v6Gate = new Promise(r => { releaseV6 = r; });
  let v6RequestCount = 0;
  let v4Exit = '203.0.113.44';
  const hSplit = createBackgroundHarness({
    initialLocal: {
      appSettings: { enableFastDetection: false, enableNotifications: false },
      latestV4Info: { ip: '198.51.100.10', countryCode: 'US', country: 'United States', vantage: 'edge', updatedAt: Date.now() },
      latestV6Info: { ip: '2001:db8::1', countryCode: 'US', country: 'United States', updatedAt: Date.now() },
      routeState: { announcedIp: '198.51.100.10' }
    },
    fetch: async (url) => {
      if (url.startsWith('https://cloudflare.com/')) return body(`ip=${v4Exit}\nloc=DE\n`);
      if (url.startsWith('https://api.ipify.org')) return body({ ip: v4Exit });
      if (url.includes('ipv6.') || url.includes('api6.') || url.includes('v6.')) {
        v6RequestCount++;
        await v6Gate;
        return body('', false, 500);
      }
      if (url.startsWith('https://ipwho.is/')) {
        return body({ success: true, country_code: 'DE', country: 'Germany', city: 'Berlin', connection: { isp: 'TestISP', asn: 64500 } });
      }
      return body('', false, 404);
    }
  });
  const probeP = vm.runInContext('fetchAllBackgroundLocations(true)', hSplit.context);
  // Wait briefly for fast IPv4 + GeoIP to commit while IPv6 is STILL blocked on v6Gate
  await new Promise(r => setTimeout(r, 40));
  assert.equal(hSplit.localData.latestV4Info?.ip, '203.0.113.44', 'IPv4 committed immediately without waiting for IPv6');
  assert.equal(hSplit.localData.latestV4Info?.city, 'Berlin', 'IPv4 GeoIP committed immediately while IPv6 still pending');
  assert.equal(hSplit.localData.latestV6Info, null, 'Stale US IPv6 cleared immediately on v4Changed to prevent fake DE|US split flash');
  assert.doesNotMatch(hSplit.toolbar.title || '', /Split Route/, 'Toolbar never flashed false Split Route');
  assert.ok(vm.runInContext('activeProbePromise !== null', hSplit.context), 'activeProbePromise remains alive until IPv6 finishes');
  releaseV6();
  const finalSnap = await probeP;
  assert.equal(finalSnap.v4Info.ip, '203.0.113.44');
  assert.equal(finalSnap.v6Info, null);
  assert.equal(hSplit.sessionData.v6RestState?.missCount, 1);

  // Two more IPv6 misses -> enters smart IPv6 rest (missCount === 3, nextProbeAt > now)
  await vm.runInContext('fetchAllBackgroundLocations(true)', hSplit.context);
  await vm.runInContext('fetchAllBackgroundLocations(true)', hSplit.context);
  assert.equal(hSplit.sessionData.v6RestState?.missCount, 3);
  assert.ok(hSplit.sessionData.v6RestState?.nextProbeAt > Date.now(), 'IPv6 smart rest timer set in storage.session');

  // Next automatic probe MUST skip all IPv6 requests!
  const v6CountBeforeRest = v6RequestCount;
  await vm.runInContext('fetchAllBackgroundLocations(false, 0)', hSplit.context);
  assert.equal(v6RequestCount, v6CountBeforeRest, 'Smart IPv6 rest skipped all IPv6 requests');

  // Manual refresh resets smart IPv6 rest and re-probes IPv6 immediately
  await vm.runInContext('fetchAllBackgroundLocations(true, 30000, true)', hSplit.context);
  assert.ok(v6RequestCount > v6CountBeforeRest, 'Manual refresh reset IPv6 rest and re-probed IPv6');
  hSplit.teardown();

  // 2. IPv6-only guard: even when IPv6 was resting, no IPv4 answer waits for IPv6 before declaring offline/ERR
  const hV6Only = createBackgroundHarness({
    initialLocal: { appSettings: { enableFastDetection: false } },
    initialSession: { v6RestState: { missCount: 3, nextProbeAt: Date.now() + 600_000 } },
    fetch: async (url) => {
      if (url.includes('ipv6.icanhazip.com')) return body('2001:db8::77\n');
      if (url.startsWith('https://ipwho.is/')) return body({ success: true, country_code: 'NL', country: 'Netherlands', city: 'Amsterdam', connection: { isp: 'V6ISP', asn: 64501 } });
      return body('', false, 500);
    }
  });
  const snapV6Only = await vm.runInContext('fetchAllBackgroundLocations(true)', hV6Only.context);
  assert.equal(snapV6Only.isOffline, false, 'IPv6-only must never falsely report offline');
  assert.equal(snapV6Only.probeError, false, 'IPv6-only must never falsely report probeError');
  assert.equal(snapV6Only.v6Info?.ip, '2001:db8::77');
  assert.equal(hV6Only.sessionData.v6RestState?.missCount, 0);
  hV6Only.teardown();

  // 3. IPv6 grace parity: single transient IPv6 miss when IPv4 is unchanged preserves latestV6Info; 2nd miss drops it
  let v6Fails = false;
  const hV6Grace = createBackgroundHarness({
    initialLocal: { appSettings: { enableFastDetection: false } },
    fetch: async (url) => {
      if (url.startsWith('https://cloudflare.com/')) return body('ip=198.51.100.50\nloc=US\n');
      if (url.startsWith('https://api.ipify.org')) return body({ ip: '198.51.100.50' });
      if (url.includes('ipv6.') || url.includes('api6.') || url.includes('v6.')) {
        return v6Fails ? body('', false, 500) : body('2001:db8::50\n');
      }
      if (url.startsWith('https://ipwho.is/')) return body({ success: true, country_code: 'US', country: 'United States', city: 'NYC', connection: { isp: 'TestISP', asn: 64500 } });
      return body('', false, 404);
    }
  });
  await vm.runInContext('fetchAllBackgroundLocations(true)', hV6Grace.context);
  assert.equal(hV6Grace.localData.latestV6Info?.ip, '2001:db8::50');
  v6Fails = true;
  await vm.runInContext('fetchAllBackgroundLocations(true)', hV6Grace.context);
  assert.equal(hV6Grace.localData.latestV6Info?.ip, '2001:db8::50', 'Single transient IPv6 miss keeps valid latestV6Info');
  await vm.runInContext('fetchAllBackgroundLocations(true)', hV6Grace.context);
  assert.equal(hV6Grace.localData.latestV6Info, null, 'Second consecutive IPv6 miss drops latestV6Info');
  hV6Grace.teardown();
});

test('v1.3.3 Hedged IPv4 + Amazon fallback, 429 cooldown clear on v4Changed, session lastCheckedAt no disk churn, startup stale guard, notification GET, and chrome_mock session events', async () => {
  const body = (obj, ok = true, status = 200) => ({
    ok, status, headers: { get: () => null },
    text: async () => typeof obj === 'string' ? obj : JSON.stringify(obj),
    json: async () => obj
  });

  // 1. Hedged IPv4 falls back to checkip.amazonaws.com when other independent sources hang/fail
  const hHedge = createBackgroundHarness({
    initialLocal: { appSettings: { enableFastDetection: false } },
    fetch: async (url, opts) => {
      if (url.startsWith('https://cloudflare.com/')) return body('ip=198.51.100.70\nloc=US\n');
      if (url.startsWith('https://api.ipify.org')) return new Promise((_, rej) => opts?.signal?.addEventListener('abort', () => rej(new Error('aborted'))));
      if (url.startsWith('https://ipv4.lafibre.info') || url.startsWith('https://stat.ripe.net') || url.startsWith('https://v4.ident.me') || url.startsWith('https://ipv4.geojs.io')) return body('', false, 500);
      if (url.startsWith('https://checkip.amazonaws.com')) return body('198.51.100.70\n');
      if (url.startsWith('https://ipwho.is/')) return body({ success: true, country_code: 'US', country: 'United States', city: 'LA', connection: { isp: 'TestISP', asn: 64500 } });
      return body('', false, 500);
    }
  });
  vm.runInContext('IPV4_HEDGE_MS = 25', hHedge.context);
  const t0 = Date.now();
  const obs = await vm.runInContext('probePublicIPv4(false)', hHedge.context);
  assert.equal(obs.independent?.source, 'Amazon');
  assert.equal(obs.independent?.ip, '198.51.100.70');
  assert.ok(Date.now() - t0 < 1000, 'Hedged IPv4 finished without waiting full 2000ms timeout');
  hHedge.teardown();

  // 2. 429 providerCooldowns cleared when exit IP changes (v4Changed), and steady-state checks avoid local disk writes
  let currentIp = '198.51.100.80';
  let ipwhoCalls = 0;
  const h429Clear = createBackgroundHarness({
    initialLocal: {
      appSettings: { enableFastDetection: false, enableNotifications: false },
      latestV4Info: { ip: '198.51.100.80', countryCode: 'US', country: 'United States', city: 'NYC', isp: 'TestISP', asn: 'AS64500', vantage: 'edge', updatedAt: Date.now() },
      lastCheckedAt: Date.now(),
      providerCooldowns: { 'https://ipwho.is': Date.now() + 300_000 }
    },
    fetch: async (url) => {
      if (url.startsWith('https://cloudflare.com/')) return body(`ip=${currentIp}\nloc=DE\n`);
      if (url.startsWith('https://api.ipify.org')) return body({ ip: currentIp });
      if (url.startsWith('https://ipwho.is/')) {
        ipwhoCalls++;
        return body({ success: true, country_code: 'DE', country: 'Germany', city: 'Munich', connection: { isp: 'NewVPN', asn: 64502 } });
      }
      return body('', false, 500);
    }
  });
  // Let initial boot + baseline probe settle, then verify steady-state unchanged check performs zero local disk writes
  await vm.runInContext('fetchAllBackgroundLocations(true)', h429Clear.context);
  await new Promise(r => setTimeout(r, 10));
  let localWrites = 0;
  const origLocalSet = h429Clear.chrome.storage.local.set;
  h429Clear.chrome.storage.local.set = async (vals) => { localWrites++; return origLocalSet(vals); };
  await vm.runInContext('fetchAllBackgroundLocations(true)', h429Clear.context);
  assert.ok(typeof h429Clear.sessionData.lastCheckedAt === 'number', 'lastCheckedAt written to storage.session');
  assert.equal(localWrites, 0, 'Steady-state unchanged check performs zero local storage disk writes');
  h429Clear.chrome.storage.local.set = origLocalSet;

  // Switch exit IP (v4Changed) -> clears 429 cooldown so ipwho.is is immediately restored!
  currentIp = '198.51.100.81';
  const switched = await vm.runInContext('fetchAllBackgroundLocations(true)', h429Clear.context);
  assert.equal(switched.v4Info?.city, 'Munich');
  assert.ok(ipwhoCalls >= 1, 'ipwho.is immediately restored after exit IP change');
  assert.equal(Object.keys(h429Clear.localData.providerCooldowns || {}).length, 0);
  h429Clear.teardown();

  // 3. Startup stale flag guard: preserves latestV4Info, shows neutral icon until verified, and handles paused auto-refresh
  let startupEdgeDown = true;
  const hStale = createBackgroundHarness({
    initialLocal: {
      appSettings: { enableFastDetection: false, enableAutoRefresh: false },
      latestV4Info: { ip: '198.51.100.1', countryCode: 'DE', country: 'Germany', vantage: 'edge', updatedAt: Date.now() - 3600_000 },
      routeState: { announcedIp: '198.51.100.1' },
      lastCheckedAt: Date.now() - 3600_000
    },
    fetch: async (url) => {
      if (url.startsWith('https://cloudflare.com/') || url.startsWith('https://ipv4.icanhazip.com')) {
        return startupEdgeDown ? body('', false, 500) : body('ip=198.51.100.1\nloc=DE\n');
      }
      if (url.startsWith('https://api.ipify.org')) return body({ ip: '198.51.100.99' });
      return body('', false, 500);
    }
  });
  await hStale.listeners.startup();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(hStale.sessionData.sessionStale, true, 'onStartup sets sessionStale in storage.session');
  assert.equal(hStale.localData.latestV4Info.ip, '198.51.100.1', 'onStartup preserves latestV4Info in local storage');
  assert.equal(hStale.toolbar.icon?.path?.['16'], '/assets/icons/icon16.png', 'Toolbar shows neutral default icon while stale');
  assert.equal(hStale.toolbar.title, 'LeakHalo: Auto-check paused (click to check)', 'Paused startup shows paused neutral tooltip');

  // Transient v4Held while stale must NOT clear sessionStale or flash yesterday's flag
  await vm.runInContext('fetchAllBackgroundLocations(true)', hStale.context);
  assert.equal(hStale.sessionData.sessionStale, true, 'Transient v4Held keeps sessionStale true');
  assert.equal(hStale.toolbar.icon?.path?.['16'], '/assets/icons/icon16.png', 'Toolbar does not flash stale flag during transient v4Held');

  // Once verified, sessionStale clears and country flag displays
  startupEdgeDown = false;
  await vm.runInContext('fetchAllBackgroundLocations(true)', hStale.context);
  assert.equal(hStale.sessionData.sessionStale, false, 'sessionStale cleared once verified');
  assert.match(hStale.toolbar.icon?.path?.['16'] || '', /flag-de\.png/, 'Fresh verified flag displayed');

  // Old local lastCheckedAt (> 180s) alone marks display stale; missing lastCheckedAt stays non-stale
  assert.equal(vm.runInContext('isDisplayStale(false, Date.now() - 200_000)', hStale.context), true);
  assert.equal(vm.runInContext('isDisplayStale(false, undefined)', hStale.context), false);
  hStale.teardown();

  // 4. Watchdog increments probeGeneration++ so abandoned hung probe cannot overwrite storage, while queued force still runs
  let releaseAbandoned;
  const hWatch = createBackgroundHarness({
    initialLocal: { appSettings: { enableFastDetection: false } },
    fetch: async (url) => {
      if (releaseAbandoned === undefined && url.startsWith('https://cloudflare.com/')) {
        return new Promise((res) => { releaseAbandoned = () => res(body('ip=198.51.100.1\nloc=US\n')); });
      }
      if (url.startsWith('https://cloudflare.com/')) return body('ip=198.51.100.2\nloc=FR\n');
      if (url.startsWith('https://api.ipify.org')) return body({ ip: '198.51.100.2' });
      if (url.startsWith('https://ipwho.is/')) return body({ success: true, country_code: 'FR', country: 'France', city: 'Paris', connection: { isp: 'Test', asn: 64500 } });
      return body('', false, 500);
    }
  });
  vm.runInContext('PROBE_WATCHDOG_MS = 30', hWatch.context);
  const genBefore = vm.runInContext('probeGeneration', hWatch.context);
  const pHung = vm.runInContext('fetchAllBackgroundLocations(true)', hWatch.context);
  const pQueued = vm.runInContext('fetchAllBackgroundLocations(true, 30000, true)', hWatch.context);
  await pHung;
  assert.ok(vm.runInContext('probeGeneration', hWatch.context) > genBefore + 1, 'Watchdog incremented probeGeneration');
  const qRes = await pQueued;
  assert.equal(qRes?.v4Info?.ip, '198.51.100.2', 'Queued force probe still ran after watchdog release');
  releaseAbandoned?.();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(hWatch.localData.latestV4Info?.ip, '198.51.100.2', 'Abandoned hung probe did not overwrite storage');
  hWatch.teardown();

  // 5. Notification flag icon uses GET (not HEAD) and sets flag URL
  const notifMethods = [];
  const hNotif = createBackgroundHarness({
    initialLocal: { appSettings: { enableNotifications: true } },
    fetch: async (url, opts) => {
      notifMethods.push({ url, method: opts?.method || 'GET' });
      return body('png-bytes', true, 200);
    }
  });
  await vm.runInContext('deliverIPChangeNotification("IPv4", "198.51.100.1", { ip: "198.51.100.2", countryCode: "FR", country: "France" })', hNotif.context);
  assert.ok(notifMethods.some(m => m.url.includes('flag-fr.png') && m.method === 'GET'), 'Notification flag checked with GET');
  assert.ok(!notifMethods.some(m => m.method === 'HEAD'), 'No HEAD method used on chrome-extension:// URL');
  assert.match(hNotif.notifications.at(-1)?.iconUrl || '', /flag-fr\.png/, 'Notification uses country flag icon');
  hNotif.teardown();

  // 6. chrome_mock.js session.set, session.remove, and session.clear emit onChanged(..., 'session')
  const mock = createChromeMock();
  const sessionEvents = [];
  mock.chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'session') sessionEvents.push(changes);
  });
  await mock.chrome.storage.session.set({ sessionStale: true, lastCheckedAt: 12345 });
  await Promise.resolve();
  assert.equal(sessionEvents.length, 1);
  assert.equal(sessionEvents[0].sessionStale.newValue, true);
  assert.equal(sessionEvents[0].lastCheckedAt.newValue, 12345);
  await mock.chrome.storage.session.remove('lastCheckedAt');
  await Promise.resolve();
  assert.equal(sessionEvents.length, 2);
  assert.equal(sessionEvents[1].lastCheckedAt.newValue, undefined);
  await mock.chrome.storage.session.clear();
  await Promise.resolve();
  assert.equal(sessionEvents.length, 3);
  assert.equal(sessionEvents[2].sessionStale.newValue, undefined);

  // 7. Cooldown recovery resets strikes, dual-stack probePublicIPv4 sets cfTraceV6Until without network cooldown,
  //    v4Changed wakes IPv6 from smart rest, superseded v6Stage exits cleanly, and absent-IPv6 cleans pendingV6Notice
  let cfRecover = false;
  const hEdgeCases = createBackgroundHarness({
    initialLocal: {
      appSettings: { enableFastDetection: false, notifyIPv6: false },
      latestV4Info: { ip: '198.51.100.1', countryCode: 'US', vantage: 'edge', updatedAt: Date.now() },
      pendingV6Notice: { from: '2001:db8::1', to: '2001:db8::2' }
    },
    initialSession: {
      networkCooldowns: { 'https://cloudflare.com': { until: Date.now() - 10, strikes: 1 } },
      v6RestState: { missCount: 3, nextProbeAt: Date.now() + 600_000 }
    },
    fetch: async (url) => {
      if (url.startsWith('https://cloudflare.com/')) {
        return cfRecover ? body('ip=198.51.100.2\nloc=DE\n') : body('ip=2001:db8::cf\nloc=US\n');
      }
      if (url.startsWith('https://ipv4.icanhazip.com')) return body('198.51.100.2\n');
      if (url.startsWith('https://api.ipify.org')) return body({ ip: '198.51.100.2' });
      if (url.startsWith('https://ipwho.is/')) return body({ success: true, country_code: 'DE', country: 'Germany', city: 'Berlin', connection: { isp: 'Test', asn: 64500 } });
      return body('', false, 500);
    }
  });
  await new Promise(r => setTimeout(r, 20));
  // Dual-stack cloudflare IPv6 inside probePublicIPv4 -> falls back to icanhazip, does NOT put cloudflare in networkCooldowns,
  // AND v4Changed (198.51.100.1 -> 198.51.100.2) wakes IPv6 out of smart rest and cleans pendingV6Notice
  const wokeRes = await vm.runInContext('fetchAllBackgroundLocations(true)', hEdgeCases.context);
  assert.equal(wokeRes.v4Info?.ip, '198.51.100.2');
  assert.equal(hEdgeCases.localData.pendingV6Notice, null, 'pendingV6Notice cleaned when IPv6 absent and notifyIPv6 is false');
  assert.equal(hEdgeCases.sessionData.v6RestState?.missCount, 1, 'v4Changed woke IPv6 out of smart rest');
  // Cooldown recovery on Cloudflare clears entry in networkCooldowns
  cfRecover = true;
  vm.runInContext('networkCooldowns["https://cloudflare.com"] = { until: Date.now() - 1, strikes: 1 }', hEdgeCases.context);
  await vm.runInContext('(async () => { watcherRunning = true; await runWatcherTick(); })()', hEdgeCases.context);
  assert.equal('https://cloudflare.com' in (hEdgeCases.sessionData.networkCooldowns || {}), false, 'Successful Cloudflare tick resets its network cooldown');
  // Superseded v6Stage returns safely when probeGeneration advances mid-probe
  let releaseLateV6;
  const hLateV6 = createBackgroundHarness({
    initialLocal: { appSettings: { enableFastDetection: false } },
    fetch: async (url) => {
      if (url.startsWith('https://cloudflare.com/')) return body('ip=198.51.100.5\nloc=US\n');
      if (url.startsWith('https://api.ipify.org')) return body({ ip: '198.51.100.5' });
      if (url.includes('ipv6.') || url.includes('api6.') || url.includes('v6.')) {
        return new Promise(r => { releaseLateV6 = () => r(body('2001:db8::5\n')); });
      }
      if (url.startsWith('https://ipwho.is/')) return body({ success: true, country_code: 'US', country: 'United States', city: 'NYC', connection: { isp: 'Test', asn: 64500 } });
      return body('', false, 500);
    }
  });
  const pSup = vm.runInContext('fetchAllBackgroundLocations(true)', hLateV6.context);
  await new Promise(r => setTimeout(r, 30));
  vm.runInContext('probeGeneration++', hLateV6.context);
  releaseLateV6?.();
  await pSup;
  assert.equal(hLateV6.localData.latestV6Info, null, 'Superseded v6Stage does not commit stale IPv6');
  hEdgeCases.teardown();
  hLateV6.teardown();
});

test('v1.4.0 Item 3 (RESOLVE_IP_GEO, webRtcPolicyState, WEBRTC_AUDIT_RESULT) & Item 12 (LeakHalo Toolbar Ring)', async () => {
  const body = (obj, ok = true, status = 200) => ({
    ok, status, headers: { get: () => null },
    text: async () => typeof obj === 'string' ? obj : JSON.stringify(obj),
    json: async () => obj,
    blob: async () => ({ size: 32 })
  });
  let geoHits = 0;
  let curV4 = '198.51.100.10';
  let curV6 = null;
  let policyCtrl = 'controlled_by_this_extension';
  let policyVal = 'disable_non_proxied_udp';

  const h = createBackgroundHarness({
    initialLocal: {
      appSettings: {
        enableFastDetection: false,
        enableAntiLeakShield: true,
        antiLeakPolicy: 'disable_non_proxied_udp',
        enableToolbarRing: true,
        badgeMode: 'flag'
      }
    },
    fetch: async (url) => {
      if (url.startsWith('chrome-extension://')) return body('png', true, 200);
      if (url.startsWith('https://cloudflare.com/')) return body(`ip=${curV4}\nloc=US\n`);
      if (url.startsWith('https://api.ipify.org')) return body({ ip: curV4 });
      if (url.startsWith('https://ipv6.icanhazip.com')) return curV6 ? body(`${curV6}\n`) : body('', false, 500);
      if (url.startsWith('https://ipwho.is/')) {
        geoHits++;
        if (url.includes('203.0.113.50')) {
          return body({ success: true, country_code: 'DE', country: 'Germany', city: 'Berlin', connection: { isp: 'Hetzner', asn: 24940 }, timezone: { id: 'Europe/Berlin' } });
        }
        return body({ success: true, country_code: 'US', country: 'United States', city: 'New York', connection: { isp: 'TestISP', asn: 64500 }, timezone: { id: 'America/New_York' } });
      }
      return body('', false, 500);
    }
  });
  // Override policy mock to expose external control transitions
  h.chrome.privacy.network.webRTCIPHandlingPolicy.get = async () => ({ value: policyVal, levelOfControl: policyCtrl });
  h.chrome.privacy.network.webRTCIPHandlingPolicy.set = async ({ value }) => {
    if (policyCtrl === 'controlled_by_this_extension') policyVal = value;
  };
  h.chrome.privacy.network.webRTCIPHandlingPolicy.clear = async () => {
    if (policyCtrl === 'controlled_by_this_extension') policyVal = 'default';
  };

  const send = (msg, senderId = 'leakhalo-test-id') => new Promise(resolve => {
    const ret = h.listeners.message(msg, { id: senderId }, resolve);
    if (ret === false) resolve({ rejected: true });
  });

  await vm.runInContext('fetchAllBackgroundLocations(true)', h.context);
  await vm.runInContext('applyPrivacyShield()', h.context);
  assert.equal(h.localData.webRtcPolicyState?.value, 'disable_non_proxied_udp');
  assert.equal(h.localData.webRtcPolicyState?.levelOfControl, 'controlled_by_this_extension');
  assert.equal(h.localData.shieldEffective, true);

  // 1. RESOLVE_IP_GEO validation & cache reuse
  const badPriv = await send({ type: 'RESOLVE_IP_GEO', ip: '192.168.1.1' });
  assert.equal(badPriv.status, 'error');
  const badLoop = await send({ type: 'RESOLVE_IP_GEO', ip: '127.0.0.1' });
  assert.equal(badLoop.status, 'error');
  const badNonStr = await send({ type: 'RESOLVE_IP_GEO', ip: 12345 });
  assert.equal(badNonStr.status, 'error');
  const badSender = await send({ type: 'RESOLVE_IP_GEO', ip: '203.0.113.50' }, 'other-ext');
  assert.equal(badSender.rejected, true);

  const hitsBefore = geoHits;
  const resolved1 = await send({ type: 'RESOLVE_IP_GEO', ip: '203.0.113.50' });
  assert.equal(resolved1.status, 'ok');
  assert.equal(resolved1.geo.countryCode, 'DE');
  const resolved2 = await send({ type: 'RESOLVE_IP_GEO', ip: '203.0.113.50' });
  assert.equal(resolved2.status, 'ok');
  assert.equal(geoHits, hitsBefore + 1, 'RESOLVE_IP_GEO reuses geoMemoryCache');

  const planNow = () => vm.runInContext('(async () => planToolbar((await chrome.storage.local.get("latestV4Info")).latestV4Info, null, false, false))()', h.context);

  // 2. Safe state -> clean flag path (ringLevel === 'none')
  const safePlan = await planNow();
  assert.equal(safePlan.ringLevel, 'none');
  await vm.runInContext('(async () => updateToolbarDisplay((await chrome.storage.local.get("latestV4Info")).latestV4Info, null, false, false))()', h.context);
  assert.match(h.toolbar.icon?.path?.['16'] || '', /flag-us\.png/, 'Safe flag renders cleanly with no ring');

  // 3. WEBRTC_AUDIT_RESULT public leak -> danger red ring (imageData)
  const rAuditLeak = await send({
    type: 'WEBRTC_AUDIT_RESULT',
    exitIp: '198.51.100.10',
    status: 'leak',
    hasPublicLeak: true,
    hasLanVisible: false,
    hasDifferentRoute: false
  });
  assert.equal(rAuditLeak.status, 'ok');
  assert.equal(h.sessionData.webrtcAuditState.hasPublicLeak, true);
  assert.ok(h.toolbar.icon?.imageData, 'Red danger ring rendered as OffscreenCanvas imageData');

  const dangerPlan = await planNow();
  assert.equal(dangerPlan.ringLevel, 'danger');

  // 4. Ring disabled when badgeMode !== 'flag' or enableToolbarRing === false
  await send({ type: 'UPDATE_SETTINGS', patch: { badgeMode: 'text' } });
  const textPlan = await planNow();
  assert.equal(textPlan.ringLevel, 'none', 'No ring in text badge mode');
  await send({ type: 'UPDATE_SETTINGS', patch: { badgeMode: 'flag', enableToolbarRing: false } });
  const offRingPlan = await planNow();
  assert.equal(offRingPlan.ringLevel, 'none', 'No ring when enableToolbarRing is false');
  await send({ type: 'UPDATE_SETTINGS', patch: { enableToolbarRing: true } });

  // 5. LAN visible / different route -> warn yellow ring; stale exitIp does not trigger ring
  await send({
    type: 'WEBRTC_AUDIT_RESULT',
    exitIp: '198.51.100.10',
    status: 'lan_visible',
    hasPublicLeak: false,
    hasLanVisible: true,
    hasDifferentRoute: false
  });
  const lanPlan = await planNow();
  assert.equal(lanPlan.ringLevel, 'warn');

  await send({
    type: 'WEBRTC_AUDIT_RESULT',
    exitIp: '198.51.100.99',
    status: 'leak',
    hasPublicLeak: true
  });
  const staleAuditPlan = await planNow();
  assert.equal(staleAuditPlan.ringLevel, 'none', 'Audit for different exitIp never triggers ring');

  // 6. External extension strict policy -> NO warn ring; looser external policy -> warn ring
  policyCtrl = 'controlled_by_other_extensions';
  policyVal = 'disable_non_proxied_udp';
  await h.listeners.policy({ value: 'disable_non_proxied_udp', levelOfControl: 'controlled_by_other_extensions' });
  assert.equal(h.localData.shieldEffective, false);
  assert.equal(h.localData.webRtcPolicyState.value, 'disable_non_proxied_udp');
  assert.equal(h.sessionData.webrtcAuditState, null, 'External strict policy clears webrtcAuditState');
  const extProtectedPlan = await planNow();
  assert.equal(extProtectedPlan.ringLevel, 'none', 'Protected (External) produces clean flag with no warn ring');

  policyVal = 'default';
  await h.listeners.policy({ value: 'default', levelOfControl: 'controlled_by_other_extensions' });
  const extLoosePlan = await planNow();
  assert.equal(extLoosePlan.ringLevel, 'warn', 'Unprotected external takeover shows warn ring');

  // Restore control and test Armor OFF -> warn ring, then Armor ON -> clears webrtcAuditState
  policyCtrl = 'controlled_by_this_extension';
  policyVal = 'disable_non_proxied_udp';
  await send({ type: 'UPDATE_SETTINGS', patch: { enableAntiLeakShield: false } });
  const armorOffPlan = await planNow();
  assert.equal(armorOffPlan.ringLevel, 'warn');
  await send({ type: 'WEBRTC_AUDIT_RESULT', exitIp: '198.51.100.10', status: 'leak', hasPublicLeak: true });
  await send({ type: 'UPDATE_SETTINGS', patch: { enableAntiLeakShield: true, antiLeakPolicy: 'disable_non_proxied_udp' } });
  assert.equal(h.sessionData.webrtcAuditState, null, 'Turning strict Armor ON clears webrtcAuditState');

  // 7. Split flag with ring + fallback when canvas unavailable + invalid ring args
  const splitRing = await vm.runInContext('renderFlagWithRing(["US", "DE"], "danger")', h.context);
  assert.ok(splitRing && splitRing.imageData, 'renderFlagWithRing renders split flag with danger ring');
  assert.equal(await vm.runInContext('renderFlagWithRing(["US"], "none")', h.context), null);
  assert.equal(await vm.runInContext('renderFlagWithRing(["invalid"], "warn")', h.context), null);

  // Canvas throwing inside renderFlagWithRing returns null cleanly
  const origOC = h.context.OffscreenCanvas;
  h.context.OffscreenCanvas = function() { throw new Error('canvas err'); };
  assert.equal(await vm.runInContext('renderFlagWithRing(["US"], "warn")', h.context), null);
  h.context.OffscreenCanvas = undefined;
  assert.equal(await vm.runInContext('renderFlagWithRing(["US"], "warn")', h.context), null);
  h.context.OffscreenCanvas = origOC;

  // 8. Timezone & Language mismatch trigger warn ring ONLY when enabled
  h.chrome.i18n.getUILanguage = () => 'de-DE';
  await send({ type: 'UPDATE_SETTINGS', patch: { showLanguageCheck: true } });
  const langWarnPlan = await planNow();
  assert.equal(langWarnPlan.ringLevel, 'warn', 'Language mismatch triggers warn ring when showLanguageCheck is on');
  assert.equal(vm.runInContext('evaluateLanguageConsistency("AQ").known', h.context), false, 'Unmapped country is neutral');
  h.chrome.i18n.getUILanguage = () => 'en-US';
  assert.equal(vm.runInContext('hasActiveLanguageMismatch("US", "")', h.context), false);
  await send({ type: 'UPDATE_SETTINGS', patch: { showLanguageCheck: false } });

  // Timezone mismatch triggers warn ring when showTimeZone is on
  h.localData.latestV4Info = { ...h.localData.latestV4Info, timezone: 'Pacific/Kiritimati' };
  await send({ type: 'UPDATE_SETTINGS', patch: { showTimeZone: true } });
  const tzWarnPlan = await planNow();
  assert.equal(tzWarnPlan.ringLevel, 'warn', 'Timezone mismatch triggers warn ring when showTimeZone is on');
  assert.equal(vm.runInContext('hasActiveTimezoneMismatch({ ip: "198.51.100.1", timezone: Intl.DateTimeFormat().resolvedOptions().timeZone }, null)', h.context), false);
  assert.equal(vm.runInContext('zoneOffsetMinutes("UTC")', h.context), 0);
  assert.equal(vm.runInContext('zoneOffsetMinutes("Invalid/Bad_Zone")', h.context), null);
  await send({ type: 'UPDATE_SETTINGS', patch: { showTimeZone: false } });

  // 9. v4Changed and v6Changed clear webrtcAuditState
  await send({ type: 'WEBRTC_AUDIT_RESULT', exitIp: '198.51.100.10', status: 'leak', hasPublicLeak: true });
  curV4 = '203.0.113.50';
  await vm.runInContext('fetchAllBackgroundLocations(true)', h.context);
  assert.equal(h.sessionData.webrtcAuditState, null, 'v4Changed clears webrtcAuditState');

  await send({ type: 'WEBRTC_AUDIT_RESULT', exitIp: '203.0.113.50', status: 'leak', hasPublicLeak: true });
  curV6 = '2001:db8::99';
  await vm.runInContext('fetchAllBackgroundLocations(true)', h.context);
  assert.equal(h.sessionData.webrtcAuditState, null, 'v6Changed clears webrtcAuditState');

  h.teardown();
});

test('v1.4.0 Item 7 (Country Rules), Item 8 (RAM-only sessionHistory), Item 9 (latencyMs), & Item 13 (Connection Stability Timer)', async () => {
  const body = (obj, ok = true, status = 200) => ({
    ok, status, headers: { get: () => null },
    text: async () => typeof obj === 'string' ? obj : JSON.stringify(obj),
    json: async () => obj,
    blob: async () => ({ size: 32 })
  });
  let curV4 = '198.51.100.1';
  let curCountry = { code: 'DE', name: 'Germany' };
  let curV6 = null;
  let forceOffline = false;

  const h = createBackgroundHarness({
    initialLocal: {
      appSettings: {
        enableFastDetection: false,
        enableNotifications: true,
        enableSessionHistory: true,
        badgeMode: 'flag',
        enableToolbarRing: true,
        countryRuleMode: 'off',
        countryRuleList: []
      }
    },
    fetch: async (url) => {
      if (url.startsWith('chrome-extension://')) return body('png', true, 200);
      if (forceOffline) throw new Error('offline');
      if (url.startsWith('https://cloudflare.com/')) return body(`ip=${curV4}\nloc=${curCountry.code}\n`);
      if (url.startsWith('https://api.ipify.org')) return body({ ip: curV4 });
      if (url.startsWith('https://ipv6.icanhazip.com')) return curV6 ? body(`${curV6}\n`) : body('', false, 500);
      if (url.startsWith('https://ipwho.is/')) {
        return body({
          success: true,
          country_code: curCountry.code,
          country: curCountry.name,
          city: 'City',
          connection: { isp: 'TestISP', asn: 64500 },
          timezone: { id: 'UTC' }
        });
      }
      return body('', false, 500);
    }
  });
  const send = (msg) => new Promise(resolve => h.listeners.message(msg, { id: 'leakhalo-test-id' }, resolve));

  // 1. Settings validation for countryRuleMode & countryRuleList (dedupe, uppercase, drop pseudo, cap 100)
  const manyCodes = Array.from({ length: 120 }, (_, i) => {
    const a = String.fromCharCode(65 + Math.floor(i / 26));
    const b = String.fromCharCode(65 + (i % 26));
    return a + b;
  });
  const sanitizedMany = vm.runInContext(`sanitizeCountryRuleList(${JSON.stringify(['de', 'DE', 'xx', 'eu', '123', ...manyCodes])})`, h.context);
  assert.equal(sanitizedMany.length, 100, 'countryRuleList capped cleanly at 100');
  assert.ok(!sanitizedMany.includes('XX') && !sanitizedMany.includes('EU'), 'Pseudo codes rejected');
  assert.equal(vm.runInContext('sanitizeCountryRuleList("not-array")', h.context), null);

  // 2. First probe records latencyMs, connectionStableSince, and RAM-only sessionHistory (NEVER in localData)
  await vm.runInContext('fetchAllBackgroundLocations(true)', h.context);
  assert.equal(typeof h.sessionData.lastLatencyMs, 'number');
  assert.ok(h.sessionData.lastLatencyMs >= 1 && h.sessionData.lastLatencyMs <= 30000);
  assert.equal(typeof h.sessionData.connectionStableSince, 'number');
  const initialStableSince = h.sessionData.connectionStableSince;
  assert.equal(h.sessionData.sessionHistory?.length, 1);
  assert.equal(h.sessionData.sessionHistory[0].ip, '198.51.100.1');
  assert.equal(h.sessionData.sessionHistory[0].countryCode, 'DE');
  assert.equal(h.sessionData.sessionHistory[0].family, 'v4');
  assert.equal('sessionHistory' in h.localData, false, 'sessionHistory must NEVER be written to chrome.storage.local');

  // Unchanged probe keeps connectionStableSince and does not duplicate history
  await vm.runInContext('fetchAllBackgroundLocations(true)', h.context);
  assert.equal(h.sessionData.connectionStableSince, initialStableSince, 'Unchanged route keeps stability timestamp');
  assert.equal(h.sessionData.sessionHistory.length, 1, 'Unchanged IP+country does not duplicate history');

  // 3. Country Rule Blocklist triggers alert, red '!' badge, red toolbar ring, and dedupes on repeated checks
  const notifsBefore = h.notifications.length;
  await send({ type: 'UPDATE_SETTINGS', patch: { countryRuleMode: 'block', countryRuleList: ['DE'] } });
  const ruleNotifs = h.notifications.slice(notifsBefore).filter(n => n.id === 'leakhalo-country-rule');
  assert.equal(ruleNotifs.length, 1, 'Blocklist match fires urgent country rule notification');
  assert.match(ruleNotifs[0].title, /Blocked Country Detected/);
  assert.equal(h.toolbar.badge, '!');
  assert.equal(h.toolbar.color, '#dc2626');
  assert.ok(h.toolbar.icon?.imageData, 'Red ring drawn on blocklist violation');

  // Repeated check with same violation does NOT spam notifications
  await vm.runInContext('fetchAllBackgroundLocations(true)', h.context);
  assert.equal(h.notifications.filter(n => n.id === 'leakhalo-country-rule').length, 1, 'Country rule alert deduped across ticks');

  // Allowlist mode & text/off badge modes
  await send({ type: 'UPDATE_SETTINGS', patch: { countryRuleMode: 'allow', countryRuleList: ['US', 'NL'] } });
  assert.equal(h.notifications.filter(n => n.id === 'leakhalo-country-rule').length, 2, 'Mode transition to allowlist violation notifies');
  assert.match(h.notifications.at(-1).title, /Outside Allowed Countries/);
  await send({ type: 'UPDATE_SETTINGS', patch: { badgeMode: 'text' } });
  assert.equal(h.toolbar.badge, 'DE');
  assert.equal(h.toolbar.color, '#dc2626');
  await send({ type: 'UPDATE_SETTINGS', patch: { badgeMode: 'off' } });
  assert.equal(h.toolbar.badge, '!');
  assert.equal(h.toolbar.color, '#dc2626');
  await send({ type: 'UPDATE_SETTINGS', patch: { badgeMode: 'flag' } });

  // Switch to allowed country US -> clears violation & resets connectionStableSince & appends history
  curV4 = '198.51.100.2';
  curCountry = { code: 'US', name: 'United States' };
  await new Promise(r => setTimeout(r, 10));
  await vm.runInContext('fetchAllBackgroundLocations(true)', h.context);
  assert.equal(h.sessionData.lastCountryRuleAlertKey, '', 'Compliant country clears alert dedupe key');
  assert.equal(h.sessionData.sessionHistory.length, 2);
  assert.equal(h.sessionData.sessionHistory[0].countryCode, 'US');
  assert.ok(h.sessionData.connectionStableSince >= initialStableSince, 'New IP updates connectionStableSince');

  // Notifications muted still updates dedupe key without throwing
  await send({ type: 'UPDATE_SETTINGS', patch: { enableNotifications: false, countryRuleMode: 'block', countryRuleList: ['US'] } });
  assert.equal(h.sessionData.lastCountryRuleAlertKey, 'block|US');
  await send({ type: 'UPDATE_SETTINGS', patch: { enableNotifications: true, countryRuleMode: 'off', countryRuleList: [] } });

  // 4. Cap sessionHistory at 10 entries + CLEAR_SESSION_HISTORY + disabling enableSessionHistory deletes it immediately
  for (let i = 3; i <= 14; i++) {
    await vm.runInContext(`recordSessionHistoryEntry({ ip: "198.51.100.${i}", countryCode: "NL", country: "Netherlands" }, "v4", { enableSessionHistory: true })`, h.context);
  }
  assert.equal(h.sessionData.sessionHistory.length, 10, 'sessionHistory capped at 10 entries');
  assert.equal(h.sessionData.sessionHistory[0].ip, '198.51.100.14', 'Newest entry is first');
  // In-place upgrade when countryCode resolves for same top IP
  await vm.runInContext('recordSessionHistoryEntry({ ip: "198.51.100.99", countryCode: "", country: "" }, "v4", { enableSessionHistory: true })', h.context);
  await vm.runInContext('recordSessionHistoryEntry({ ip: "198.51.100.99", countryCode: "FR", country: "France" }, "v4", { enableSessionHistory: true })', h.context);
  assert.equal(h.sessionData.sessionHistory[0].countryCode, 'FR');

  const rClearHist = await send({ type: 'CLEAR_SESSION_HISTORY' });
  assert.equal(rClearHist.status, 'ok');
  assert.equal(h.sessionData.sessionHistory.length, 0);

  // Turning enableSessionHistory false immediately deletes sessionHistory and stops recording
  await vm.runInContext('recordSessionHistoryEntry({ ip: "198.51.100.50", countryCode: "US", country: "United States" }, "v4", { enableSessionHistory: true })', h.context);
  assert.equal(h.sessionData.sessionHistory.length, 1);
  await send({ type: 'UPDATE_SETTINGS', patch: { enableSessionHistory: false } });
  assert.equal((h.sessionData.sessionHistory || []).length, 0, 'Disabling enableSessionHistory deletes sessionHistory immediately');
  await vm.runInContext('recordSessionHistoryEntry({ ip: "198.51.100.51", countryCode: "DE", country: "Germany" }, "v4", { enableSessionHistory: false })', h.context);
  assert.equal((h.sessionData.sessionHistory || []).length, 0, 'Recording stops when enableSessionHistory is false');

  // 5. Offline & onStartup clear stability timer & latencyMs
  await send({ type: 'UPDATE_SETTINGS', patch: { enableAutoRefresh: false } });
  await h.listeners.startup();
  await new Promise(r => setTimeout(r, 15));
  assert.equal(h.sessionData.connectionStableSince, null, 'onStartup clears connectionStableSince');
  assert.equal(h.sessionData.lastLatencyMs, null, 'onStartup clears lastLatencyMs');
  await send({ type: 'UPDATE_SETTINGS', patch: { enableAutoRefresh: true } });

  // IPv6-only latency measurement
  forceOffline = false;
  curV6 = '2001:db8::44';
  const v6Only = await vm.runInContext('getFastPublicIPv6()', h.context);
  assert.equal(v6Only, '2001:db8::44');
  assert.ok(vm.runInContext('lastMeasuredV6LatencyMs', h.context) >= 1);

  // sanitizeLatencyMs edge cases
  assert.equal(vm.runInContext('sanitizeLatencyMs(-5)', h.context), null);
  assert.equal(vm.runInContext('sanitizeLatencyMs(0)', h.context), 1);
  assert.equal(vm.runInContext('sanitizeLatencyMs(99999)', h.context), 30000);

  // syncConnectionStability clears when offline or empty anchor
  await vm.runInContext('persistSessionState({ connectionStableSince: Date.now(), stableAnchorKey: "x" })', h.context);
  await vm.runInContext('syncConnectionStability(null, null, true, false, false)', h.context);
  assert.equal(h.sessionData.connectionStableSince, null);
  await vm.runInContext('persistSessionState({ connectionStableSince: Date.now(), stableAnchorKey: "x" })', h.context);
  await vm.runInContext('syncConnectionStability(null, null, false, false, false)', h.context);
  assert.equal(h.sessionData.connectionStableSince, null);

  // When chrome.storage.session is absent, sessionHistory is NEVER written to chrome.storage.local
  const origSession = h.chrome.storage.session;
  h.chrome.storage.session = undefined;
  await vm.runInContext('recordSessionHistoryEntry({ ip: "198.51.100.77", countryCode: "US", country: "United States" }, "v4", { enableSessionHistory: true })', h.context);
  await vm.runInContext('clearSessionHistoryStorage()', h.context);
  assert.equal('sessionHistory' in h.localData, false, 'Without storage.session, sessionHistory must still NEVER be written to local');
  h.chrome.storage.session = origSession;

  // With session.remove present, clearSessionHistoryStorage removes the key
  h.chrome.storage.session.remove = async (k) => { delete h.sessionData[k]; };
  h.sessionData.sessionHistory = [{ ip: '198.51.100.1', countryCode: 'US', country: 'United States', family: 'v4', ts: Date.now() }];
  await vm.runInContext('clearSessionHistoryStorage()', h.context);
  assert.equal('sessionHistory' in h.sessionData, false);

  h.teardown();
});

test('v1.4.0 QA regression: mid-probe enableSessionHistory disable / Country Rule update & applyPrivacyShieldNow .set()/.clear() rejection', async () => {
  const body = (obj, ok = true, status = 200) => ({
    ok, status, headers: { get: () => null },
    text: async () => typeof obj === 'string' ? obj : JSON.stringify(obj),
    json: async () => obj,
    blob: async () => ({ size: 32 })
  });

  // 1. Disabling enableSessionHistory & updating countryRuleMode mid-probe uses fresh settings (never resurrects history)
  let releaseGeo;
  const geoGate = new Promise(r => { releaseGeo = r; });
  const hRace = createBackgroundHarness({
    initialLocal: {
      appSettings: {
        enableFastDetection: false,
        enableNotifications: true,
        enableSessionHistory: true,
        countryRuleMode: 'off',
        countryRuleList: []
      }
    },
    fetch: async (url) => {
      if (url.startsWith('chrome-extension://')) return body('png', true, 200);
      if (url.startsWith('https://cloudflare.com/')) return body('ip=203.0.113.70\nloc=DE\n');
      if (url.startsWith('https://api.ipify.org')) return body({ ip: '203.0.113.70' });
      if (url.startsWith('https://ipwho.is/')) {
        await geoGate;
        return body({ success: true, country_code: 'DE', country: 'Germany', city: 'Berlin', connection: { isp: 'TestISP', asn: 64500 }, timezone: { id: 'Europe/Berlin' } });
      }
      return body('', false, 500);
    }
  });
  const sendRace = (msg) => new Promise(resolve => hRace.listeners.message(msg, { id: 'leakhalo-test-id' }, resolve));

  const probeP = vm.runInContext('fetchAllBackgroundLocations(true)', hRace.context);
  await new Promise(r => setTimeout(r, 30));
  // User disables session history AND enables DE blocklist while the probe is mid-flight
  await sendRace({
    type: 'UPDATE_SETTINGS',
    patch: { enableSessionHistory: false, countryRuleMode: 'block', countryRuleList: ['DE'] }
  });
  releaseGeo();
  await probeP;

  assert.equal((hRace.sessionData.sessionHistory || []).length, 0, 'Mid-probe disable prevents resurrecting sessionHistory');
  assert.ok(hRace.notifications.some(n => n.id === 'leakhalo-country-rule'), 'Mid-probe Country Rule update evaluated with fresh settings');

  // Direct stale-settings call to recordSessionHistoryEntry still respects fresh appSettings inside historyChain
  await vm.runInContext('recordSessionHistoryEntry({ ip: "203.0.113.71", countryCode: "FR", country: "France" }, "v4", { enableSessionHistory: true })', hRace.context);
  assert.equal((hRace.sessionData.sessionHistory || []).length, 0, 'Inner historyChain check blocks stale settings write');
  hRace.teardown();

  // 2. applyPrivacyShieldNow still reads and persists webRtcPolicyState even when .set() or .clear() throws
  const hPriv = createBackgroundHarness({
    initialLocal: {
      appSettings: { enableFastDetection: false, enableAntiLeakShield: true, antiLeakPolicy: 'disable_non_proxied_udp' }
    },
    initialSession: {
      webrtcAuditState: { exitIp: '198.51.100.1', status: 'leak', hasPublicLeak: true }
    }
  });
  let setThrows = true;
  let clearThrows = true;
  hPriv.chrome.privacy.network.webRTCIPHandlingPolicy.set = async () => {
    if (setThrows) throw new Error('controlled_by_other_extensions');
  };
  hPriv.chrome.privacy.network.webRTCIPHandlingPolicy.clear = async () => {
    if (clearThrows) throw new Error('not_controllable');
  };
  hPriv.chrome.privacy.network.webRTCIPHandlingPolicy.get = async () => ({
    value: 'disable_non_proxied_udp',
    levelOfControl: 'controlled_by_other_extensions'
  });

  const effOn = await vm.runInContext('applyPrivacyShield()', hPriv.context);
  assert.equal(effOn, false);
  assert.equal(hPriv.localData.webRtcPolicyState?.value, 'disable_non_proxied_udp', 'webRtcPolicyState.value persisted even when .set() rejected');
  assert.equal(hPriv.localData.webRtcPolicyState?.levelOfControl, 'controlled_by_other_extensions', 'webRtcPolicyState.levelOfControl persisted even when .set() rejected');
  assert.equal(hPriv.sessionData.webrtcAuditState, null, 'External strict policy still clears stale webrtcAuditState');

  // Also when enableAntiLeakShield is false and .clear() rejects
  hPriv.localData.appSettings = { ...hPriv.localData.appSettings, enableAntiLeakShield: false };
  hPriv.localData.webRtcPolicyState = null;
  await vm.runInContext('applyPrivacyShield()', hPriv.context);
  assert.equal(hPriv.localData.webRtcPolicyState?.value, 'disable_non_proxied_udp', 'webRtcPolicyState.value persisted even when .clear() rejected');
  assert.equal(hPriv.localData.webRtcPolicyState?.levelOfControl, 'controlled_by_other_extensions', 'webRtcPolicyState.levelOfControl persisted even when .clear() rejected');

  hPriv.teardown();
});

test('v1.4.1 multi-backbone Russia resilience: RIPEstat parseWatcherTrace, RIPE_V6_ONLY, FALLBACK_FETCH_TIMEOUT_MS=3000, LaFibre, GeoJS, IPQuery & watcher failover', async () => {
  const body = (obj, ok = true, status = 200) => ({
    ok, status, headers: { get: () => null },
    text: async () => typeof obj === 'string' ? obj : JSON.stringify(obj),
    json: async () => obj
  });

  // 1. parseWatcherTrace handles RIPEstat JSON (IPv4 & IPv6), top-level JSON, and rejects invalid/private/HTML
  const hParse = createBackgroundHarness();
  const parse = (input) => vm.runInContext(`parseWatcherTrace(${JSON.stringify(input)})`, hParse.context);
  assert.equal(vm.runInContext('FALLBACK_FETCH_TIMEOUT_MS', hParse.context), 3000);
  assert.deepEqual(
    Array.from(vm.runInContext('WATCHER_FALLBACK_URLS', hParse.context)),
    [
      'https://ipv4.lafibre.info/ip.php',
      'https://v4.ident.me',
      'https://ipv4.geojs.io/v1/ip',
      'https://stat.ripe.net/data/whats-my-ip/data.json'
    ]
  );
  assert.deepEqual({ ...parse('{"status":"ok","data":{"ip":"198.51.100.42"}}') }, { ip: '198.51.100.42', loc: '' });
  assert.deepEqual({ ...parse('{"status":"ok","data":{"ip":" 2001:db8::42 "}}') }, { ip: '2001:db8::42', loc: '' });
  assert.deepEqual({ ...parse('{"ip":"203.0.113.5"}') }, { ip: '203.0.113.5', loc: '' });
  assert.deepEqual({ ...parse('{"ip":"   ","data":{"ip":"203.0.113.6"}}') }, { ip: '203.0.113.6', loc: '' });
  assert.equal(parse('{"data":{"ip":"not-an-ip"}}'), null);
  assert.equal(parse('{"data":{"ip":"192.168.1.1"}}'), null);
  assert.equal(parse('<html><body>Captive Portal</body></html>'), null);
  assert.equal(parse(''), null);
  hParse.teardown();

  // 2. probePublicIPv4 uses 2000ms for primary (cloudflare/icanhazip/ipify) and 3000ms for reserves,
  //    and fails over through Scaleway (lafibre.info), RIPE NCC (stat.ripe.net), Hetzner (ident.me/GeoJS), and AWS (Amazon)
  const probeTimeouts = {};
  let mode = 'lafibre';
  const hV4 = createBackgroundHarness({
    initialLocal: { appSettings: { enableFastDetection: false } },
    fetch: async (url) => {
      if (url.includes('cloudflare.com') || url.includes('icanhazip.com') || url.includes('api.ipify.org')) {
        return body('', false, 503);
      }
      if (url.startsWith('https://ipv4.lafibre.info/ip.php')) {
        return mode === 'lafibre' ? body('198.51.100.85\n') : body('', false, 503);
      }
      if (url.startsWith('https://stat.ripe.net/data/whats-my-ip/data.json')) {
        if (mode === 'ripe') return body({ status: 'ok', data: { ip: '198.51.100.86' } });
        if (mode === 'ripe_v6') return body({ status: 'ok', data: { ip: '2a01:f900:12:17f::1' } });
        if (mode === 'ripe_bad') return body({ status: 'ok', data: { ip: 'not-an-ip' } });
        return body('', false, 503);
      }
      if (url.startsWith('https://v4.ident.me')) return body('', false, 503);
      if (url.startsWith('https://ipv4.geojs.io/v1/ip')) {
        return mode === 'geojs' ? body('198.51.100.88\n') : body('', false, 503);
      }
      if (url.startsWith('https://checkip.amazonaws.com')) return body('198.51.100.89\n');
      return body('', false, 500);
    }
  });
  hV4.context.__recordedTimeouts = probeTimeouts;
  vm.runInContext(`
    IPV4_HEDGE_MS = 10;
    const __origFetchWithTimeout = fetchWithTimeout;
    fetchWithTimeout = function(url, options, timeoutMs) {
      __recordedTimeouts[new URL(url).origin] = timeoutMs;
      return __origFetchWithTimeout(url, options, timeoutMs);
    };
  `, hV4.context);
  const obsLafibre = await vm.runInContext('probePublicIPv4(false)', hV4.context);
  assert.equal(obsLafibre.edge, null);
  assert.equal(obsLafibre.independent?.source, 'lafibre');
  assert.equal(obsLafibre.independent?.ip, '198.51.100.85');
  assert.equal(probeTimeouts['https://cloudflare.com'], 2000);
  assert.equal(probeTimeouts['https://ipv4.icanhazip.com'], 2000);
  assert.equal(probeTimeouts['https://api.ipify.org'], 2000);
  assert.equal(probeTimeouts['https://ipv4.lafibre.info'], 3000);

  mode = 'ripe';
  const obsRipe = await vm.runInContext('probePublicIPv4(true)', hV4.context);
  assert.equal(obsRipe.independent?.source, 'RIPEstat');
  assert.equal(obsRipe.independent?.ip, '198.51.100.86');
  assert.equal(probeTimeouts['https://stat.ripe.net'], 3000);

  mode = 'geojs';
  const obsGeoJs = await vm.runInContext('probePublicIPv4(true)', hV4.context);
  assert.equal(obsGeoJs.independent?.source, 'GeoJS');
  assert.equal(obsGeoJs.independent?.ip, '198.51.100.88');
  assert.equal(probeTimeouts['https://v4.ident.me'], 3000);
  assert.equal(probeTimeouts['https://ipv4.geojs.io'], 3000);

  mode = 'ripe_v6';
  const obsRipeV6 = await vm.runInContext('probePublicIPv4(true)', hV4.context);
  assert.equal(obsRipeV6.independent?.source, 'Amazon');
  assert.equal(vm.runInContext('isOriginCoolingDown("https://stat.ripe.net")', hV4.context), false, 'RIPEstat IPv6 response must not trigger cooldown');

  mode = 'ripe_bad';
  const obsAmazon = await vm.runInContext('probePublicIPv4(true)', hV4.context);
  assert.equal(obsAmazon.independent?.source, 'Amazon');
  assert.equal(obsAmazon.independent?.ip, '198.51.100.89');
  assert.equal(probeTimeouts['https://checkip.amazonaws.com'], 3000);
  hV4.teardown();

  // 3. getFastPublicIPv6 fails over to ipv6.lafibre.info/ip.php and ipv6.geojs.io/v1/ip, handling invalid/non-ok responses cleanly
  let v6Mode = 'lafibre_ok';
  const hV6 = createBackgroundHarness({
    fetch: async (url) => {
      if (url.startsWith('https://ipv6.icanhazip.com') || url.startsWith('https://api6.ipify.org') || url.startsWith('https://v6.ident.me')) {
        return body('', false, 503);
      }
      if (url.startsWith('https://ipv6.lafibre.info/ip.php')) {
        if (v6Mode === 'lafibre_ok') return body('2001:DB8::66\n');
        if (v6Mode === 'bad') return body('not-ipv6\n');
        return body('', false, 503);
      }
      if (url.startsWith('https://ipv6.geojs.io/v1/ip')) {
        if (v6Mode === 'ok') return body('2001:DB8::77\n');
        if (v6Mode === 'bad') return body('not-ipv6\n');
        return body('', false, 500);
      }
      return body('', false, 500);
    }
  });
  assert.equal(await vm.runInContext('getFastPublicIPv6()', hV6.context), '2001:db8::66');
  v6Mode = 'ok';
  const gotV6 = await vm.runInContext('getFastPublicIPv6()', hV6.context);
  assert.equal(gotV6, '2001:db8::77');
  assert.ok(vm.runInContext('lastMeasuredV6LatencyMs', hV6.context) >= 1);
  v6Mode = 'bad';
  assert.equal(await vm.runInContext('getFastPublicIPv6()', hV6.context), null);
  v6Mode = 'err';
  assert.equal(await vm.runInContext('getFastPublicIPv6()', hV6.context), null);
  hV6.teardown();

  // 4. Watcher failover when Cloudflare is down -> ipv4.lafibre.info -> v4.ident.me -> ipv4.geojs.io/v1/ip -> stat.ripe.net
  //    with 2000ms primary timeout and 3000ms fallback timeout
  const watcherTimeouts = {};
  const watcherHits = [];
  let watcherStage = 'lafibre';
  const hW = createBackgroundHarness({
    initialLocal: {
      appSettings: { enableFastDetection: false },
      latestV4Info: { ip: '198.51.100.1', countryCode: 'US', vantage: 'edge' }
    },
    fetch: async (url) => {
      watcherHits.push(url);
      if (url.includes('cloudflare.com') || url.includes('icanhazip.com')) return body('', false, 503);
      if (url.startsWith('https://ipv4.lafibre.info/ip.php')) {
        return watcherStage === 'lafibre' ? body('198.51.100.1\n') : body('', false, 503);
      }
      if (url.startsWith('https://v4.ident.me')) {
        return watcherStage === 'ident' ? body('198.51.100.1\n') : body('', false, 503);
      }
      if (url.startsWith('https://ipv4.geojs.io/v1/ip')) {
        return watcherStage === 'geojs' ? body('198.51.100.1\n') : body('', false, 503);
      }
      if (url.startsWith('https://stat.ripe.net/data/whats-my-ip/data.json')) {
        return watcherStage === 'ripe' ? body({ status: 'ok', data: { ip: '203.0.113.88' } }) : body('', false, 503);
      }
      return body('', false, 500);
    }
  });
  hW.context.__watcherTimeouts = watcherTimeouts;
  vm.runInContext(`
    const __origWFetch = fetchWithTimeout;
    fetchWithTimeout = function(url, options, timeoutMs) {
      __watcherTimeouts[new URL(url).origin] = timeoutMs;
      return __origWFetch(url, options, timeoutMs);
    };
  `, hW.context);

  await new Promise(r => setTimeout(r, 20));
  await vm.runInContext('(async () => { watcherRunning = true; traceSucceededOnce = true; await runWatcherTick(); })()', hW.context);
  assert.equal(watcherTimeouts['https://cloudflare.com'], 2000);
  assert.equal(watcherTimeouts['https://ipv4.lafibre.info'], 3000);
  assert.ok(watcherHits.some(u => u.startsWith('https://ipv4.lafibre.info/ip.php')));
  const activeL = vm.runInContext('activeProbePromise', hW.context);
  if (activeL) await activeL;

  watcherStage = 'ident';
  await vm.runInContext('clearNetworkCooldowns(); runWatcherTick()', hW.context);
  assert.equal(watcherTimeouts['https://v4.ident.me'], 3000);
  assert.ok(watcherHits.some(u => u.startsWith('https://v4.ident.me')));
  const activeI = vm.runInContext('activeProbePromise', hW.context);
  if (activeI) await activeI;

  watcherStage = 'geojs';
  await vm.runInContext('clearNetworkCooldowns(); runWatcherTick()', hW.context);
  assert.equal(watcherTimeouts['https://ipv4.geojs.io'], 3000);
  assert.ok(watcherHits.some(u => u.startsWith('https://ipv4.geojs.io/v1/ip')));
  const activeG = vm.runInContext('activeProbePromise', hW.context);
  if (activeG) await activeG;

  watcherStage = 'ripe';
  await vm.runInContext('clearNetworkCooldowns(); runWatcherTick()', hW.context);
  assert.equal(watcherTimeouts['https://stat.ripe.net'], 3000);
  assert.ok(watcherHits.some(u => u.startsWith('https://stat.ripe.net/data/whats-my-ip/data.json')));
  assert.equal(vm.runInContext('lastTraceKey', hW.context), '203.0.113.88|', 'RIPEstat IP change updates lastTraceKey');
  const activeW = vm.runInContext('activeProbePromise', hW.context);
  if (activeW) await activeW;
  hW.teardown();

  // 5. Phase 2: fetchGeoLocation P4 failover to api.ipquery.io (OVH AS16276) + invalid/429 handling
  let iqMode = 'mobile';
  const hIq = createBackgroundHarness({
    fetch: async (url) => {
      if (url.includes('ipwho.is') || url.includes('get.geojs.io') || url.includes('ipinfo.io')) {
        return body('', false, 503);
      }
      if (url.startsWith('https://api.ipquery.io/')) {
        if (iqMode === 'mobile') {
          return body({
            ip: '213.87.129.1',
            location: { country: 'Russia', country_code: 'RU', city: 'Moscow', state: 'Moscow', timezone: 'Europe/Moscow', latitude: 55.75, longitude: 37.61 },
            isp: { isp: 'MTS PJSC', org: 'Mobile TeleSystems', asn: 'AS8359' },
            risk: { is_mobile: true, is_vpn: false, is_proxy: false, is_datacenter: false }
          });
        }
        if (iqMode === 'vpn') {
          return body({
            ip: '198.51.100.7',
            location: { country: 'Germany', country_code: 'DE', city: 'Frankfurt', state: 'Hesse', timezone: 'Europe/Berlin', latitude: 50.11, longitude: 8.68 },
            isp: { isp: 'Example Relay', org: 'Example Relay', asn: 'AS64500' },
            risk: { is_mobile: false, is_vpn: true, is_proxy: false, is_datacenter: true }
          });
        }
        if (iqMode === 'tor') {
          return body({
            ip: '198.51.100.11',
            location: { country: 'Netherlands', country_code: 'NL', city: 'Amsterdam', state: 'North Holland', timezone: 'Europe/Amsterdam', latitude: 52.37, longitude: 4.89 },
            isp: { isp: 'Example Exit', org: 'Example Exit', asn: 'AS64501' },
            risk: { is_mobile: false, is_vpn: false, is_proxy: false, is_tor: true, is_datacenter: false }
          });
        }
        if (iqMode === 'invalid') return body({ ip: '198.51.100.7' });
        if (iqMode === '429') return body('', false, 429);
      }
      return body('', false, 500);
    }
  });
  vm.runInContext('GEO_HEDGE_MS = 10', hIq.context);
  const iqMobile = await vm.runInContext('fetchGeoLocation("213.87.129.1", "", Date.now() + 5000)', hIq.context);
  assert.equal(iqMobile.countryCode, 'RU');
  assert.equal(iqMobile.city, 'Moscow');
  assert.equal(iqMobile.isp, 'MTS PJSC');
  assert.equal(iqMobile.asn, 'AS8359');
  assert.equal(iqMobile.connectionType, 'Mobile');
  assert.equal(iqMobile.timezone, 'Europe/Moscow');

  iqMode = 'vpn';
  const iqVpn = await vm.runInContext('fetchGeoLocation("198.51.100.7", "", Date.now() + 5000)', hIq.context);
  assert.equal(iqVpn.countryCode, 'DE');
  assert.equal(iqVpn.connectionType, 'VPN / Relay');

  iqMode = 'tor';
  const iqTor = await vm.runInContext('fetchGeoLocation("198.51.100.11", "", Date.now() + 5000)', hIq.context);
  assert.equal(iqTor.countryCode, 'NL');
  assert.equal(iqTor.connectionType, 'VPN / Relay');

  iqMode = 'invalid';
  const iqInvalid = await vm.runInContext('fetchGeoLocation("198.51.100.8", "TR", Date.now() + 5000)', hIq.context);
  assert.equal(iqInvalid.countryCode, 'TR');
  assert.equal(iqInvalid.isp, 'N/A');

  iqMode = '429';
  await vm.runInContext('fetchGeoLocation("198.51.100.9", "", Date.now() + 5000)', hIq.context);
  assert.ok(hIq.localData.providerCooldowns['https://api.ipquery.io'] > Date.now(), '429 from ipquery.io triggers cooldown');
  hIq.teardown();

  // 6. Phase 2: internetReachable stays true when Cloudflare + ipify + AWS fail but RIPEstat / LaFibre respond
  let reachMode = 'ripe';
  const hReach = createBackgroundHarness({
    fetch: async (url) => {
      if (reachMode === 'ripe' && url.startsWith('https://stat.ripe.net/')) return body({ status: 'ok' });
      if (reachMode === 'lafibre' && url.startsWith('https://ipv4.lafibre.info/')) return body('198.51.100.1\n');
      throw new Error('blocked');
    }
  });
  assert.equal(await vm.runInContext('internetReachable()', hReach.context), true);
  reachMode = 'lafibre';
  assert.equal(await vm.runInContext('internetReachable()', hReach.context), true);
  reachMode = 'none';
  assert.equal(await vm.runInContext('internetReachable()', hReach.context), false);
  hReach.teardown();
});

if (require.main === module) {
  run().then(r => process.exit(r.failed > 0 ? 1 : 0));
}

module.exports = { run, createBackgroundHarness };
