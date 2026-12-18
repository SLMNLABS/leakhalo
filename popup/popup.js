document.addEventListener('DOMContentLoaded', () => {
  const loader = document.getElementById('loader');
  const content = document.getElementById('content');
  const settingsToggleBtn = document.getElementById('settingsToggleBtn');
  const shieldToggleBtn = document.getElementById('shieldToggleBtn');
  const refreshBtn = document.getElementById('refreshBtn');
  const maskToggleBtn = document.getElementById('maskToggleBtn');
  const splitBadge = document.getElementById('splitBadge');
  const routeAlert = document.getElementById('routeAlert');
  const routeAlertRows = document.getElementById('routeAlertRows');
  const lastUpdatedTime = document.getElementById('lastUpdatedTime');
  const latencyPill = document.getElementById('latencyPill');
  const stabilityPill = document.getElementById('stabilityPill');
  const countryRuleAlert = document.getElementById('countryRuleAlert');
  const countryRuleAlertTitle = document.getElementById('countryRuleAlertTitle');
  const countryRuleAlertBody = document.getElementById('countryRuleAlertBody');
  const countryRuleSettingsBtn = document.getElementById('countryRuleSettingsBtn');

  const v4Country = document.getElementById('v4Country');
  const v4TypeTag = document.getElementById('v4TypeTag');
  const v4FlagImg = document.getElementById('v4FlagImg');
  const v4Watermark = document.getElementById('v4Watermark');
  const v4Ip = document.getElementById('v4Ip');
  const v4IpRow = document.getElementById('v4IpRow');
  const v4CopyStatus = document.getElementById('v4CopyStatus');
  const v4CityRegion = document.getElementById('v4CityRegion');
  const v4Isp = document.getElementById('v4Isp');
  const v4MapBtn = document.getElementById('v4MapBtn');
  const v4IspRow = document.getElementById('v4IspRow');
  const v4TzRow = document.getElementById('v4TzRow');
  const v4Card = document.getElementById('v4Card');
  const v4InactivePill = document.getElementById('v4InactivePill');
  const v6PillMsg = document.getElementById('v6PillMsg');
  const v4Tz = document.getElementById('v4Tz');
  const v4LangRow = document.getElementById('v4LangRow');
  const v4Lang = document.getElementById('v4Lang');

  const v6ActiveCard = document.getElementById('v6ActiveCard');
  const v6InactivePill = document.getElementById('v6InactivePill');
  const v6Country = document.getElementById('v6Country');
  const v6TypeTag = document.getElementById('v6TypeTag');
  const v6FlagImg = document.getElementById('v6FlagImg');
  const v6Watermark = document.getElementById('v6Watermark');
  const v6Ip = document.getElementById('v6Ip');
  const v6IpRow = document.getElementById('v6IpRow');
  const v6CopyStatus = document.getElementById('v6CopyStatus');
  const v6CityRegion = document.getElementById('v6CityRegion');
  const v6Isp = document.getElementById('v6Isp');
  const v6MapBtn = document.getElementById('v6MapBtn');
  const v6IspRow = document.getElementById('v6IspRow');
  const v6TzRow = document.getElementById('v6TzRow');
  const v6Tz = document.getElementById('v6Tz');
  const v6LangRow = document.getElementById('v6LangRow');
  const v6Lang = document.getElementById('v6Lang');
  const copyAnnouncer = document.getElementById('copyAnnouncer');

  const securityBar = document.getElementById('securityBar');
  const shieldStatusPill = document.getElementById('shieldStatusPill');
  const shieldDot = document.getElementById('shieldDot');
  const shieldStatusText = document.getElementById('shieldStatusText');
  const webrtcItem = document.getElementById('webrtcItem');
  const webrtcDot = document.getElementById('webrtcDot');
  const webrtcStatus = document.getElementById('webrtcStatus');

  const historyDrawer = document.getElementById('historyDrawer');
  const historyTitle = document.getElementById('historyTitle');
  const clearHistoryBtn = document.getElementById('clearHistoryBtn');
  const historyList = document.getElementById('historyList');

  const reviewNudge = document.getElementById('reviewNudge');
  const reviewActionBtn = document.getElementById('reviewActionBtn');
  const reviewDismissBtn = document.getElementById('reviewDismissBtn');

  const REVIEW_FIRST_DELAY_MS = 7 * 24 * 60 * 60 * 1000;
  const REVIEW_FIRST_MIN_OPENS = 5;
  const REVIEW_REPROMPT_DELAY_MS = 60 * 24 * 60 * 60 * 1000;
  const REVIEW_REPROMPT_MIN_OPENS = 10;
  const REVIEW_MAX_DISMISSALS = 2;
  const STALE_RESULT_MS = 180_000;

  function isDisplayStale(sessionStale, lastCheckedAt, now = Date.now()) {
    if (sessionStale === true) return true;
    return typeof lastCheckedAt === 'number' && lastCheckedAt > 0 && (now - lastCheckedAt > STALE_RESULT_MS);
  }

  let sessionReviewState = null;
  let lastConnectionHealthy = false;

  let currentAuditId = 0;
  let activeProbePC = null;
  let isTogglingShield = false;
  let hasRenderedOnce = false;
  let lastRenderedFingerprint = '';
  let lastAuditSignature = '';
  let lastAuditDetails = null;
  let lastAuditArgs = null;
  // Settings of the current render: screenshot mode and optional diagnostic rows.
  let maskIps = false;
  let pendingMaskIp = null;
  let showTimeZone = false;
  let showLanguageCheck = false;

  // Screenshot mode keeps the network part and hides the rest: 185.220.•••.•••, 2001:db8:•••.
  function shownIp(ip) {
    if (!maskIps || !ip) return ip;
    if (!ip.includes(':')) return ip.split('.').slice(0, 2).concat('•••', '•••').join('.');
    if (ip.startsWith('::')) return '::•••';
    const parts = ip.split(':');
    return `${parts.slice(0, 2).join(':')}:•••`;
  }

  const WEBRTC_STATES = {
    DISABLED: 'disabled',
    PROTECTED: 'protected',
    EXTERNAL_PROTECTED: 'external_protected',
    PROBING: 'probing',
    CLEAN: 'clean',
    DIFFERENT_ROUTE: 'different_route',
    LAN_VISIBLE: 'lan_visible',
    LEAK: 'leak',
    STUN_BLOCKED: 'stun_blocked',
    TIMED_OUT: 'timed_out',
    OFFLINE: 'offline',
    WAITING_IP: 'waiting_ip'
  };

  const SHIELD_STATES = {
    ON: 'on',
    OFF: 'off',
    ERROR: 'error',
    EXTERNAL: 'external'
  };

  const runtimeState = {
    shield: SHIELD_STATES.ON,
    webrtc: WEBRTC_STATES.PROBING
  };

  const STATUS_CONFIG = {
    webrtc: {
      disabled: { dotClass: '', statusClass: '', text: '', title: '', visible: false },
      protected: { dotClass: 'sec-dot green', statusClass: 'sec-status clean', text: 'Policy Active', title: 'Chromium confirms this extension controls the selected WebRTC IP handling policy.', visible: true },
      external_protected: { dotClass: 'sec-dot green', statusClass: 'sec-status clean', text: 'Protected (External)', title: 'Another extension enforces strict WebRTC leak protection (disable_non_proxied_udp).', visible: true },
      probing: { dotClass: 'sec-dot checking', statusClass: 'sec-status', text: 'Probing...', title: 'Probing network for direct WebRTC STUN leaks...', visible: true },
      clean: { dotClass: 'sec-dot green', statusClass: 'sec-status clean', text: 'No Leak Seen', title: 'No different public ICE candidate was observed in this limited popup check.', visible: true },
      different_route: { dotClass: 'sec-dot amber', statusClass: 'sec-status warn', text: 'Different Route', title: 'WebRTC used another exit IP on the same provider and country.', visible: true },
      lan_visible: { dotClass: 'sec-dot amber', statusClass: 'sec-status warn', text: 'LAN IP Visible', title: 'Local network (LAN) IP address was exposed to WebRTC. Enable Armor to hide it.', visible: true },
      leak: { dotClass: 'sec-dot red', statusClass: 'sec-status danger', text: 'Leak Detected', title: 'WebRTC Leak Detected! Real IP unmasked. Click Armor to enable protection.', visible: true },
      stun_blocked: { dotClass: 'sec-dot slate', statusClass: 'sec-status neutral', text: 'No Public IP (STUN Blocked)', title: 'STUN/UDP returned no public IP (likely blocked by VPN/proxy). Turn on Armor for full certainty.', visible: true },
      timed_out: { dotClass: 'sec-dot amber', statusClass: 'sec-status warn', text: 'Probe Timed Out', title: 'WebRTC STUN probe timed out. Click to retry immediately.', visible: true },
      offline: { dotClass: 'sec-dot slate', statusClass: 'sec-status neutral', text: 'Offline', title: 'WebRTC check unavailable while offline.', visible: true },
      waiting_ip: { dotClass: 'sec-dot slate', statusClass: 'sec-status neutral', text: 'Waiting for IP', title: 'Waiting for a verified public IP before running WebRTC check.', visible: true }
    },
    shield: {
      on: { btnOff: false, dotClass: 'sec-dot green', statusClass: 'sec-status clean', text: 'ON', btnTitle: 'WebRTC Armor is active. Click to disable.', pillTitle: 'WebRTC Armor is active. Click to disable.' },
      off: { btnOff: true, dotClass: 'sec-dot amber', statusClass: 'sec-status warn', text: 'OFF', btnTitle: 'Anti-Leak Armor: OFF (Protection Disabled). Click to activate.', pillTitle: 'Anti-Leak Armor is OFF. Click to activate protection.' },
      error: { btnOff: true, dotClass: 'sec-dot amber', statusClass: 'sec-status warn', text: 'UNAVAILABLE', btnTitle: 'WebRTC policy controlled by another extension or browser policy. Click to turn off Armor.', pillTitle: 'WebRTC policy controlled by another extension or browser policy. Click to turn off Armor.' },
      external: { btnOff: false, dotClass: 'sec-dot green', statusClass: 'sec-status clean', text: 'EXTERNAL', btnTitle: 'Strict WebRTC protection is actively enforced by another extension.', pillTitle: 'Strict WebRTC protection is actively enforced by another extension.' }
    }
  };

  function syncWebRtcInteractive() {
    if (!webrtcItem) return;
    const clickable = runtimeState.webrtc === WEBRTC_STATES.TIMED_OUT ||
      (runtimeState.shield !== SHIELD_STATES.ON && runtimeState.shield !== SHIELD_STATES.EXTERNAL) ||
      runtimeState.webrtc === WEBRTC_STATES.LEAK ||
      runtimeState.webrtc === WEBRTC_STATES.DIFFERENT_ROUTE ||
      runtimeState.webrtc === WEBRTC_STATES.LAN_VISIBLE;
    webrtcItem.classList.toggle('is-clickable', clickable);
    if (clickable) {
      webrtcItem.setAttribute('role', 'button');
      webrtcItem.setAttribute('tabindex', '0');
    } else {
      webrtcItem.removeAttribute('role');
      webrtcItem.removeAttribute('tabindex');
    }
  }

  function setShieldState(state) {
    runtimeState.shield = STATUS_CONFIG.shield[state] ? state : SHIELD_STATES.OFF;
    const cfg = STATUS_CONFIG.shield[runtimeState.shield];
    if (shieldToggleBtn) {
      if (cfg.btnOff) shieldToggleBtn.classList.add('off');
      else shieldToggleBtn.classList.remove('off');
      shieldToggleBtn.title = cfg.btnTitle;
      shieldToggleBtn.setAttribute('aria-pressed', String(!cfg.btnOff));
    }
    shieldStatusPill?.setAttribute('aria-pressed', String(!cfg.btnOff));
    if (shieldDot && shieldStatusText) {
      shieldDot.className = cfg.dotClass;
      shieldStatusText.className = cfg.statusClass;
      shieldStatusText.innerText = cfg.text;
      if (shieldStatusPill) shieldStatusPill.title = cfg.pillTitle;
    }
    syncWebRtcInteractive();
  }

  function setWebRTCState(state, extra = {}) {
    runtimeState.webrtc = STATUS_CONFIG.webrtc[state] ? state : WEBRTC_STATES.WAITING_IP;
    if (!webrtcDot || !webrtcStatus || !webrtcItem) return;

    syncWebRtcInteractive();

    const cfg = STATUS_CONFIG.webrtc[runtimeState.webrtc];
    const divider = document.querySelector('.sec-divider');
    if (divider) divider.style.display = cfg.visible ? '' : 'none';
    if (!cfg.visible) {
      webrtcItem.style.display = 'none';
      return;
    }
    webrtcItem.style.display = '';

    webrtcDot.className = cfg.dotClass;
    webrtcStatus.className = cfg.statusClass;
    webrtcStatus.innerText = cfg.text;

    if (runtimeState.webrtc === WEBRTC_STATES.LEAK) {
      const leakedIps = extra.leakedIPs?.join(', ') || '';
      const exitIp = extra.exitIp || 'N/A';
      const advice = extra.balanced
        ? 'Balanced mode lets WebRTC use your default network. Choose Strict in Settings.'
        : 'Click Armor to enable protection.';
      webrtcItem.title = `WebRTC Leak Detected!\nReal IP: ${leakedIps}\n(VPN Exit IP: ${exitIp})\n${advice}`;
    } else if (runtimeState.webrtc === WEBRTC_STATES.DIFFERENT_ROUTE) {
      const routeIps = extra.routeIPs?.join(', ') || '';
      const exitIp = extra.exitIp || 'N/A';
      webrtcItem.title = `WebRTC used a different exit on the same provider/country.\nWebRTC IP: ${routeIps}\n(Active Exit IP: ${exitIp})`;
    } else if (runtimeState.webrtc === WEBRTC_STATES.LAN_VISIBLE) {
      const lanIps = extra.lanIPs?.join(', ') || '';
      webrtcItem.title = `Local network IP exposed via WebRTC: ${lanIps}\nTurn on Armor to hide private LAN addresses.`;
    } else {
      webrtcItem.title = cfg.title;
    }
  }

  function toggleShield() {
    if (isTogglingShield) return;
    isTogglingShield = true;

    const targetOn = runtimeState.shield === SHIELD_STATES.OFF;
    setShieldState(targetOn ? 'on' : 'off');
    document.documentElement.dataset.leakhaloShield = targetOn ? 'enabled' : 'disabled';

    currentAuditId++;
    if (activeProbePC) {
      try { activeProbePC.close(); } catch (e) {}
      activeProbePC = null;
    }
    lastAuditSignature = '';
    // Turning protection off starts a check; turning it on waits for the browser's confirmation
    // instead of flashing a warning colour first.
    if (!targetOn) setWebRTCState('probing');

    chrome.runtime.sendMessage({ type: 'TOGGLE_SHIELD', explicitState: targetOn }, (res) => {
      void chrome.runtime.lastError;
      setTimeout(() => { isTogglingShield = false; }, 100);
      if (res && typeof res.shieldActive === 'boolean') {
        setShieldState(res.shieldActive ? (res.shieldEffective ? 'on' : 'error') : 'off');
        loadData(false);
      } else {
        loadData(true);
      }
    });
  }

  if (shieldToggleBtn) shieldToggleBtn.addEventListener('click', toggleShield);
  if (shieldStatusPill) shieldStatusPill.addEventListener('click', toggleShield);

  function openExtensionSettings() {
    if (chrome.runtime.openOptionsPage) {
      chrome.runtime.openOptionsPage();
    } else {
      chrome.tabs.create({ url: chrome.runtime.getURL('options/options.html') });
    }
  }

  if (webrtcItem) {
    const onWebRtcAction = () => {
      if (runtimeState.webrtc === WEBRTC_STATES.TIMED_OUT && lastAuditArgs) {
        const a = lastAuditArgs;
        runSecurityAudit(a.v4Info, a.v6Info, a.settings, a.shieldEffective, a.options, true);
        return;
      }
      if (runtimeState.shield === SHIELD_STATES.OFF) {
        toggleShield();
      } else if (runtimeState.shield === SHIELD_STATES.ERROR ||
        runtimeState.webrtc === WEBRTC_STATES.LEAK ||
        runtimeState.webrtc === WEBRTC_STATES.DIFFERENT_ROUTE ||
        runtimeState.webrtc === WEBRTC_STATES.LAN_VISIBLE) {
        chrome.runtime.openOptionsPage?.();
      }
    };
    webrtcItem.addEventListener('click', onWebRtcAction);
    webrtcItem.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        onWebRtcAction();
      }
    });
  }

  if (countryRuleSettingsBtn) {
    countryRuleSettingsBtn.addEventListener('click', (e) => {
      e.preventDefault();
      openExtensionSettings();
    });
  }

  if (clearHistoryBtn) {
    clearHistoryBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      chrome.runtime.sendMessage({ type: 'CLEAR_SESSION_HISTORY' }, () => {
        void chrome.runtime.lastError;
        loadData(true);
      });
    });
  }

  if (refreshBtn) {
    refreshBtn.addEventListener('click', () => {
      if (refreshBtn.disabled) return;
      refreshBtn.disabled = true;
      refreshBtn.classList.add('rotating');
      chrome.runtime.sendMessage({ type: 'REFRESH_NOW' }, () => {
        void chrome.runtime.lastError;
        setTimeout(() => {
          refreshBtn.classList.remove('rotating');
          refreshBtn.disabled = false;
        }, 650);
        loadData(true, true);
      });
    });
  }

  let maskToggleSeq = 0;
  if (maskToggleBtn) {
    maskToggleBtn.addEventListener('click', () => {
      const seq = ++maskToggleSeq;
      const next = pendingMaskIp !== null ? !pendingMaskIp : !maskIps;
      pendingMaskIp = next;
      maskIps = next;
      maskToggleBtn.setAttribute('aria-pressed', String(next));
      loadData(true);
      chrome.runtime.sendMessage({ type: 'UPDATE_SETTINGS', patch: { maskIp: next } }, () => {
        void chrome.runtime.lastError;
        if (seq === maskToggleSeq) pendingMaskIp = null;
        loadData(true);
      });
    });
  }

  if (settingsToggleBtn) {
    settingsToggleBtn.addEventListener('click', (e) => {
      e.preventDefault();
      openExtensionSettings();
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

  function formatIspAsn(rawIsp, rawAsn) {
    let isp = (rawIsp || '').trim();
    let asn = (rawAsn || '').trim();
    if (isp === 'N/A') isp = '';
    if (asn === 'N/A') asn = '';
    if (/^\d+$/.test(asn)) asn = `AS${asn}`;

    let detectedAsn = asn;
    const asMatch = isp.match(/\bAS(\d+)\b/i) || asn.match(/\bAS(\d+)\b/i);
    if (asMatch) {
      detectedAsn = `AS${asMatch[1]}`;
    }

    let cleanIsp = isp
      .replace(/^AS\d+\s*[-_:]*\s*/i, '')
      .replace(/\s*[-_:/|]*\s*\(?AS\d+\)?\s*$/i, '')
      .replace(/\s*\(?AS\d+\)?/gi, '')
      .trim();

    if (!cleanIsp && detectedAsn) return detectedAsn;
    if (cleanIsp && detectedAsn) return `${cleanIsp} (${detectedAsn})`;
    if (cleanIsp) return cleanIsp;
    return '';
  }

  // Copies the address the row was given (setCopyable), never text read back from the page.
  function setupClickToCopy(rowElement, statusElement, label) {
    if (!rowElement || !statusElement) return;
    let copyTimer = null;

    function triggerCopy() {
      const text = rowElement.dataset.ip;
      if (!text) return;
      const settle = (status, announcement, copied) => {
        clearTimeout(copyTimer);
        rowElement.classList.toggle('copied', copied);
        statusElement.innerText = status;
        if (copyAnnouncer) copyAnnouncer.textContent = announcement;
        copyTimer = setTimeout(() => {
          rowElement.classList.remove('copied');
          statusElement.innerText = maskIps ? 'Copy full IP' : 'Copy';
          if (copyAnnouncer) copyAnnouncer.textContent = '';
        }, 1300);
      };
      navigator.clipboard.writeText(text)
        .then(() => settle(maskIps ? 'Full IP copied ✓' : 'Copied ✓', `${label} address copied`, true))
        .catch(() => settle('Failed', 'Copy failed', false));
    }

    rowElement.addEventListener('click', triggerCopy);
    rowElement.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        triggerCopy();
      }
    });
  }

  setupClickToCopy(v4IpRow, v4CopyStatus, 'IPv4');
  setupClickToCopy(v6IpRow, v6CopyStatus, 'IPv6');

  // Pseudo codes (XX unknown, T1 Tor, EU region…) are never a country or a flag.
  const PSEUDO_COUNTRY_CODES = new Set(['XX', 'ZZ', 'T1', 'A1', 'A2', 'O1', 'EU', 'AP']);
  function realCountryCode(code) {
    const upper = typeof code === 'string' ? code.trim().toUpperCase() : '';
    return /^[A-Z]{2}$/.test(upper) && !PSEUDO_COUNTRY_CODES.has(upper) ? upper : '';
  }

  // "Tehran, Tehran" reads as a mistake: show a repeated name once.
  function placeText(city, region) {
    return [city, region].filter((part, i, all) => part && all.indexOf(part) === i).join(', ');
  }

  // An address row can be copied only while it shows an address.
  function setCopyable(row, ip, label) {
    row.dataset.ip = ip || '';
    row.classList.toggle('no-ip', !ip);
    row.tabIndex = ip ? 0 : -1;
    const statusEl = row === v4IpRow ? v4CopyStatus : v6CopyStatus;
    if (statusEl && !row.classList.contains('copied')) {
      statusEl.innerText = maskIps ? 'Copy full IP' : 'Copy';
    }
    if (ip) {
      row.setAttribute('role', 'button');
      row.setAttribute('aria-label', maskIps ? `${label} address (hidden). Copy` : `${label} ${ip}. Copy`);
      row.title = maskIps ? 'Click to copy full IP address' : 'Click to copy IP address';
    } else {
      row.removeAttribute('role');
      row.removeAttribute('aria-label');
      row.removeAttribute('title');
    }
  }

  // Popup flags are rectangular artwork (assets/flags-rect, 96x72) so they stay sharp in the
  // 36x26 frame; the square toolbar set is the fallback, then the app icon.
  function clearWatermark(watermark) {
    watermark.onerror = null;
    watermark.removeAttribute('src');
    watermark.hidden = true;
  }

  // The app icon in place of a flag (offline, pending or unknown country), with no watermark.
  function setNoFlag(img, watermark) {
    delete img.dataset.code;
    img.onerror = null;
    img.src = '/assets/icons/icon48.png';
    clearWatermark(watermark);
  }

  function setPopupFlag(img, watermark, code) {
    // Re-assigning the same flag every 3 seconds would only re-decode it.
    if (img.dataset.code === code) return;
    img.dataset.code = code;
    // Handlers left from an earlier flag must not fire for this one (they would bring it back).
    img.onerror = null;
    watermark.onerror = null;
    const rect = `/assets/flags-rect/flag-${code}.png`;
    const square = `/assets/flags/flag-${code}.png`;
    img.onerror = function() {
      this.onerror = function() {
        this.onerror = null;
        this.src = '/assets/icons/icon48.png';
      };
      this.src = square;
    };
    watermark.onerror = function() {
      this.onerror = function() { clearWatermark(this); };
      this.src = square;
    };
    watermark.hidden = false;
    img.src = rect;
    watermark.src = rect;
  }

  // UTC offset in minutes of an IANA time zone right now, or null if unknown.
  function zoneOffsetMinutes(timeZone) {
    try {
      const name = new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'longOffset' })
        .formatToParts(new Date()).find(part => part.type === 'timeZoneName')?.value || '';
      if (name === 'GMT' || name === 'UTC') return 0;
      const m = name.match(/^(?:GMT|UTC)([+\-\u2212])(\d{1,2})(?::?(\d{2}))?$/i);
      return m ? (m[1] === '+' ? 1 : -1) * (Number(m[2]) * 60 + Number(m[3] || 0)) : null;
    } catch (e) {
      return null;
    }
  }

  // Websites can compare the browser's clock with the IP's location; a different time zone can
  // reveal a VPN or proxy. Compared by current UTC offset, so neighbouring zones count as a match.
  const ipZoneOffset = zone => typeof zone === 'string' && zone && zone !== 'N/A' ? zoneOffsetMinutes(zone) : null;

  function renderTimeZone(ipZone, row, valueEl) {
    const browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
    const ipOffset = ipZoneOffset(ipZone);
    const browserOffset = browserZone ? zoneOffsetMinutes(browserZone) : null;
    if (ipOffset === null || browserOffset === null) {
      row.style.display = 'none';
      return;
    }
    const match = ipOffset === browserOffset;
    const readable = zone => zone.replace(/_/g, ' ');
    valueEl.innerText = match ? readable(ipZone) : `${readable(ipZone)} · your clock ${readable(browserZone)}`;
    valueEl.title = match
      ? 'Your browser clock matches the time zone of this IP.'
      : 'Your browser clock is in a different time zone than this IP. Websites can compare the two, which can reveal a VPN or proxy.';
    valueEl.classList.toggle('tz-match', match);
    valueEl.classList.toggle('tz-mismatch', !match);
    row.style.display = 'flex';
  }

  // Compact zero-dependency ISO country -> primary browser UI languages (Item 9).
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
    const raw = chrome.i18n?.getUILanguage?.() || navigator.language || '';
    return String(raw).split(/[-_]/)[0].trim().toLowerCase();
  }

  function renderLanguageCheck(countryCode, row, valueEl) {
    if (!row || !valueEl) return;
    const code = realCountryCode(countryCode);
    const expected = code ? COUNTRY_LANGUAGES[code] : null;
    const browserLang = getBrowserLangCode();
    if (!expected || !browserLang) {
      row.style.display = 'none';
      return;
    }
    const match = expected.includes(browserLang);
    valueEl.innerText = match ? `Match (${browserLang})` : `Mismatch (${browserLang} vs ${code}: ${expected.join('/')})`;
    valueEl.title = match
      ? 'Your browser UI language matches a primary language of this IP country.'
      : 'Your browser language differs from the primary language of this IP country. Websites can compare the two.';
    valueEl.classList.toggle('tz-match', match);
    valueEl.classList.toggle('tz-mismatch', !match);
    row.style.display = 'flex';
  }

  function renderCountryRuleAlert(v4, v6, settings, isOffline, probeError, isStale) {
    if (!countryRuleAlert || !countryRuleAlertBody || !countryRuleAlertTitle) return;
    const mode = settings?.countryRuleMode === 'allow' || settings?.countryRuleMode === 'block' ? settings.countryRuleMode : 'off';
    const rawList = Array.isArray(settings?.countryRuleList) ? settings.countryRuleList : [];
    const list = new Set(rawList.map(realCountryCode).filter(Boolean));
    if (mode === 'off' || !list.size || isOffline || probeError || isStale) {
      countryRuleAlert.style.display = 'none';
      return;
    }
    const offending = [];
    const seen = new Set();
    for (const info of [v4, v6]) {
      if (!info?.ip || info.pending === true) continue;
      const code = realCountryCode(info.countryCode);
      if (!code || seen.has(code)) continue;
      const bad = mode === 'allow' ? !list.has(code) : list.has(code);
      if (bad) {
        seen.add(code);
        offending.push({ code, name: getFullCountryName(code, info.country) });
      }
    }
    if (!offending.length) {
      countryRuleAlert.style.display = 'none';
      return;
    }
    const desc = offending.map(o => `${o.code} (${o.name})`).join(', ');
    countryRuleAlertTitle.textContent = mode === 'block' ? 'Blocked country detected' : 'Outside allowed countries';
    countryRuleAlertBody.textContent = mode === 'block'
      ? `Country rule triggered: ${desc} is on your blocklist.`
      : `Country rule triggered: ${desc} is not in your allowed countries.`;
    countryRuleAlert.style.display = 'flex';
  }

  function formatLocalTime(ts) {
    try {
      return new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(ts);
    } catch (e) {
      return new Date(ts).toISOString().slice(11, 19);
    }
  }

  function renderSessionHistory(history, settings) {
    if (!historyDrawer || !historyTitle || !historyList) return;
    if (settings?.enableSessionHistory === false) {
      historyDrawer.style.display = 'none';
      return;
    }
    historyDrawer.style.display = '';
    const list = Array.isArray(history) ? history : [];
    historyTitle.textContent = `Session history (${list.length})`;
    if (clearHistoryBtn) clearHistoryBtn.style.display = list.length ? '' : 'none';
    if (!list.length) {
      const empty = document.createElement('div');
      empty.className = 'history-empty';
      empty.textContent = 'No changes in this browser session yet.';
      historyList.replaceChildren(empty);
      return;
    }
    const rows = list.map((entry) => {
      const row = document.createElement('div');
      row.className = 'history-row';
      const code = document.createElement('span');
      code.className = 'history-code';
      code.textContent = realCountryCode(entry.countryCode) || '--';
      if (entry.country) code.title = entry.country;
      const ipEl = document.createElement('span');
      ipEl.className = 'history-ip';
      ipEl.textContent = shownIp(entry.ip || '');
      ipEl.title = shownIp(entry.ip || '');
      const fam = document.createElement('span');
      fam.className = entry.family === 'v6' ? 'history-family v6' : 'history-family';
      fam.textContent = entry.family === 'v6' ? 'IPv6' : 'IPv4';
      const time = document.createElement('span');
      time.className = 'history-time';
      time.textContent = typeof entry.ts === 'number' ? formatLocalTime(entry.ts) : '--:--:--';
      row.append(code, ipEl, fam, time);
      return row;
    });
    historyList.replaceChildren(...rows);
  }

  function renderLatencyPill(latencyMs, visible) {
    if (!latencyPill) return;
    if (!visible || typeof latencyMs !== 'number' || !Number.isFinite(latencyMs) || latencyMs <= 0) {
      latencyPill.style.display = 'none';
      return;
    }
    const ms = Math.round(latencyMs);
    const tier = ms < 120 ? 'fast' : (ms <= 350 ? 'medium' : 'slow');
    latencyPill.className = `subbar-pill latency-pill ${tier}`;
    latencyPill.textContent = `${ms} ms`;
    latencyPill.title = 'Measured round-trip time of the latest IP check (zero extra requests).';
    latencyPill.style.display = 'inline-block';
  }

  function formatStabilityDuration(sinceMs, now = Date.now()) {
    const mins = Math.floor(Math.max(0, now - sinceMs) / 60_000);
    if (mins < 1) return 'Stable <1m';
    if (mins < 60) return `Stable ${mins}m`;
    const hours = Math.floor(mins / 60);
    const rem = mins % 60;
    return rem ? `Stable ${hours}h ${rem}m` : `Stable ${hours}h`;
  }

  function renderStabilityPill(sinceMs, visible) {
    if (!stabilityPill) return;
    if (!visible || typeof sinceMs !== 'number' || !(sinceMs > 0)) {
      stabilityPill.style.display = 'none';
      return;
    }
    stabilityPill.textContent = formatStabilityDuration(sinceMs);
    stabilityPill.title = 'Time since your current IP and country last changed in this browser session.';
    stabilityPill.style.display = 'inline-block';
  }

  const MAP_TITLE = 'Open approximate location in OpenStreetMap';
  // A map link only for real coordinates (0,0 is what some services send for "unknown").
  function setMapLink(link, lat, lon) {
    const la = parseFloat(lat), lo = parseFloat(lon);
    const ok = Number.isFinite(la) && Number.isFinite(lo) && Math.abs(la) <= 90 && Math.abs(lo) <= 180 && !(la === 0 && lo === 0);
    if (ok) {
      link.href = `https://www.openstreetmap.org/?mlat=${encodeURIComponent(la)}&mlon=${encodeURIComponent(lo)}&zoom=11`;
      link.classList.remove('disabled');
    } else {
      link.removeAttribute('href');
      link.classList.add('disabled');
    }
    syncMapTitle(link);
  }
  function syncMapTitle(link) {
    if (link.classList.contains('disabled') || link.classList.contains('no-map')) link.removeAttribute('title');
    else link.title = MAP_TITLE;
  }

  function renderTypeTag(tag, data, probeError, pending, unverified = false) {
    if (!tag) return;
    if (probeError) {
      // The providers did not answer this time: what is shown is the last verified result.
      tag.className = 'type-tag offline';
      tag.innerText = 'Last known';
      tag.style.display = 'inline-flex';
    } else if (unverified) {
      tag.className = 'type-tag vpn';
      tag.innerText = 'Verifying';
      tag.style.display = 'inline-flex';
    } else if (!pending && data.connectionType && data.connectionType !== 'Unknown') {
      const rawType = data.connectionType.toLowerCase();
      const typeClass = rawType.includes('data') ? 'datacenter'
        : rawType.includes('vpn') ? 'vpn'
        : rawType.includes('mobi') ? 'mobile'
        : 'datacenter';
      tag.className = `type-tag ${typeClass}`;
      tag.innerText = data.connectionType;
      tag.style.display = 'inline-flex';
    } else {
      tag.style.display = 'none';
    }
  }

  // Country, place, flag, map link and ISP of one address family. `pending`: the location lookup
  // has not answered yet, so nothing is called unknown or unavailable.
  function renderPlace(els, data, probeError, unverified = false) {
    const code = realCountryCode(data.countryCode);
    // Cloudflare may already have given the country; city and network follow from the lookup.
    const pending = data.pending === true;
    const resolvedCountry = pending && !code ? 'Locating…' : getFullCountryName(code, code ? data.country : '');
    els.country.innerText = resolvedCountry;
    els.country.title = resolvedCountry;
    renderTypeTag(els.typeTag, data, probeError, pending, unverified);

    const locText = pending ? 'Looking up location…'
      : placeText(data.city, data.region) || (code ? resolvedCountry : 'Location unavailable');
    els.city.innerText = locText;
    els.city.title = locText;

    if (code) setPopupFlag(els.flag, els.watermark, code.toLowerCase());
    else setNoFlag(els.flag, els.watermark);
    setMapLink(els.map, data.lat, data.lon);

    const ispText = pending ? '' : formatIspAsn(data.isp, data.asn);
    els.isp.innerText = ispText;
    els.isp.title = ispText;
    els.ispRow.style.display = ispText ? 'flex' : 'none';
  }

  const v4Els = { country: v4Country, typeTag: v4TypeTag, city: v4CityRegion, flag: v4FlagImg, watermark: v4Watermark, map: v4MapBtn, isp: v4Isp, ispRow: v4IspRow };
  const v6Els = { country: v6Country, typeTag: v6TypeTag, city: v6CityRegion, flag: v6FlagImg, watermark: v6Watermark, map: v6MapBtn, isp: v6Isp, ispRow: v6IspRow };

  function renderIPv4(data, isOffline = false, probeError = false, hasResult = false, unverified = false) {
    // IPv6 works but there is no IPv4: a one-line note instead of a large failure card.
    const v6Only = !isOffline && !probeError && hasResult && !data?.ip;
    v4Card.style.display = v6Only ? 'none' : '';
    v4InactivePill.style.display = v6Only ? 'flex' : 'none';
    if (v6Only) return;
    if (isOffline || !data || !data.ip) {
      setCopyable(v4IpRow, '', 'IPv4');
      v4Country.innerText = isOffline ? 'Offline' : (probeError ? 'IPv4 unavailable' : 'Checking...');
      v4Ip.innerText = isOffline ? 'No Connection' : (probeError ? 'Unavailable' : 'Checking network');
      setNoFlag(v4FlagImg, v4Watermark);
      v4CityRegion.innerText = isOffline ? 'Network connection unavailable' : (probeError ? 'Unable to verify network' : 'Waiting for network check');
      v4CityRegion.title = v4CityRegion.innerText;
      v4IspRow.style.display = 'none';
      v4TzRow.style.display = 'none';
      if (v4LangRow) v4LangRow.style.display = 'none';
      setMapLink(v4MapBtn, null, null);
      if (v4TypeTag) {
        v4TypeTag.className = 'type-tag offline';
        v4TypeTag.innerText = isOffline ? 'Disconnected' : (probeError ? 'Error' : 'Pending');
        v4TypeTag.style.display = 'inline-flex';
      }
      return;
    }

    v4Ip.innerText = shownIp(data.ip);
    v4Ip.title = shownIp(data.ip);
    setCopyable(v4IpRow, data.ip, 'IPv4');
    renderPlace(v4Els, data, probeError, unverified);
    if (showTimeZone) renderTimeZone(data.timezone, v4TzRow, v4Tz);
    else v4TzRow.style.display = 'none';
    if (showLanguageCheck && !data.pending) renderLanguageCheck(data.countryCode, v4LangRow, v4Lang);
    else if (v4LangRow) v4LangRow.style.display = 'none';
  }

  function renderIPv6(data, isOffline = false, checking = false, probeError = false, v4 = null) {
    if (isOffline || !data || !data.ip) {
      v6ActiveCard.style.display = 'none';
      v6InactivePill.style.display = 'flex';
      v6PillMsg.innerText = isOffline ? 'Offline' : probeError ? 'Unavailable' : checking ? 'Checking…' : 'Not detected on current network';
      v6InactivePill.title = isOffline ? 'No network connection' : probeError ? 'Unable to verify IPv6' : checking ? 'Checking for IPv6' : 'No IPv6 address detected on this network';
      setCopyable(v6IpRow, '', 'IPv6');
      if (v6LangRow) v6LangRow.style.display = 'none';
      return;
    }

    v6InactivePill.style.display = 'none';
    v6ActiveCard.style.display = 'block';
    v6Ip.innerText = shownIp(data.ip);
    v6Ip.title = shownIp(data.ip); // long addresses are shortened with an ellipsis
    setCopyable(v6IpRow, data.ip, 'IPv6');
    renderPlace(v6Els, data, probeError);
    // The IPv6 time zone is worth a row only without an IPv4 card or when it differs from IPv4's.
    const v4Offset = v4?.ip ? ipZoneOffset(v4.timezone) : null;
    if (showTimeZone && (!v4?.ip || v4Offset === null || ipZoneOffset(data.timezone) !== v4Offset)) renderTimeZone(data.timezone, v6TzRow, v6Tz);
    else v6TzRow.style.display = 'none';
    const v4Code = realCountryCode(v4?.countryCode);
    const v6Code = realCountryCode(data.countryCode);
    if (showLanguageCheck && !data.pending && (!v4?.ip || !v4Code || v6Code !== v4Code)) renderLanguageCheck(data.countryCode, v6LangRow, v6Lang);
    else if (v6LangRow) v6LangRow.style.display = 'none';
  }

  // Two independent IP sources disagreeing (confirmed twice by the background) means some
  // destinations are routed differently. Built with DOM APIs: provider data is untrusted text.
  function renderRouteDivergence(divergence, v4) {
    if (!routeAlert || !routeAlertRows) return;
    if (!divergence || !v4 || v4.ip !== divergence.primaryIp || !Array.isArray(divergence.alts) || !divergence.alts.length) {
      routeAlert.style.display = 'none';
      routeAlertRows.replaceChildren();
      return;
    }
    const row = (source, ip, info) => {
      const el = document.createElement('div');
      el.className = 'route-alert-row';
      const src = document.createElement('span');
      src.className = 'src';
      src.textContent = source;
      const ipEl = document.createElement('span');
      ipEl.className = 'ip';
      ipEl.textContent = shownIp(ip);
      el.append(src, ipEl);
      const code = realCountryCode(info?.countryCode).toLowerCase();
      if (code) {
        const img = document.createElement('img');
        img.alt = '';
        img.onerror = function() { this.onerror = null; this.src = `/assets/flags/flag-${code}.png`; };
        img.src = `/assets/flags-rect/flag-${code}.png`;
        el.append(img);
      }
      const name = code ? getFullCountryName(code, info.country) : '';
      if (name) {
        const where = document.createElement('span');
        where.className = 'where';
        where.textContent = name;
        el.append(where);
      }
      return el;
    };
    routeAlertRows.replaceChildren(
      row(divergence.primarySource, divergence.primaryIp, v4),
      ...divergence.alts.map(alt => row(alt.source, alt.ip, alt.geo))
    );
    routeAlert.style.display = 'flex';
  }

  // Shown only for two settled locations: an unverified or still-locating IPv4 would compare an
  // old country with a new one.
  function checkSplitRouting(v4, v6, v4Unverified = false) {
    if (!splitBadge) return;
    const v4Code = realCountryCode(v4?.countryCode), v6Code = realCountryCode(v6?.countryCode);
    if (v4 && v6 && !v4Unverified && !v4.pending && !v6.pending && v4Code && v6Code && v4Code !== v6Code) {
      splitBadge.title = `Split Route Detected!\nIPv4: ${getFullCountryName(v4Code, v4.country)} (${v4Code})\nIPv6: ${getFullCountryName(v6Code, v6.country)} (${v6Code})`;
      splitBadge.style.display = 'inline-flex';
    } else {
      splitBadge.style.display = 'none';
    }
  }

  // Candidates that cannot be the public address websites see. Documentation ranges count as
  // public (the tests use them).
  function isPrivateOrBogonIP(ip) {
    const s = canonicalIp(ip);
    if (!s || s.endsWith('.local') || s.endsWith('.arpa')) return true;
    const v4Parts = s.split('.');
    if (v4Parts.length === 4) {
      if (!v4Parts.every(p => /^\d{1,3}$/.test(p) && Number(p) <= 255 && p === String(Number(p)))) return true;
      const [o0, o1, o2] = v4Parts.map(Number);
      return o0 === 0 || o0 === 10 || o0 === 127 || o0 >= 224 ||
        (o0 === 192 && o1 === 168) || (o0 === 172 && o1 >= 16 && o1 <= 31) || (o0 === 169 && o1 === 254) ||
        (o0 === 100 && o1 >= 64 && o1 <= 127) || (o0 === 198 && (o1 === 18 || o1 === 19)) || (o0 === 192 && o1 === 0 && o2 === 0);
    }
    if (s.includes(':') && /^[0-9a-f:]+$/.test(s)) {
      return s === '::' || s === '::1' || s.startsWith('100::') || /^fe[89abcdef][0-9a-f]:/.test(s) || /^f[cd][0-9a-f]{2}:/.test(s) ||
        /^ff[0-9a-f]{2}:/.test(s) || s.startsWith('64:ff9b:');
    }
    return true;
  }

  // Lower-case, compressed IPv6; an IPv4-mapped IPv6 address becomes the IPv4 address.
  function canonicalIp(ip) {
    const s = (ip || '').trim().toLowerCase();
    if (!s.includes(':')) return s;
    const mapped = s.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
    if (mapped) return mapped[1];
    let host;
    try { host = new URL(`http://[${s}]/`).hostname.slice(1, -1); } catch (e) { return s; }
    const hex = host.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (hex) {
      const a = parseInt(hex[1], 16), b = parseInt(hex[2], 16);
      return `${a >> 8}.${a & 255}.${b >> 8}.${b & 255}`;
    }
    return host;
  }

  function probeWebRTCLeaks(v4Data, v6Data) {
    return new Promise((resolve) => {
      const activeV4 = canonicalIp(v4Data?.ip);
      const activeV6 = canonicalIp(v6Data?.ip);

      if (!activeV4 && !activeV6) {
        return resolve({ leaked: false, verified: false, leakedIPs: [], allIPs: [], lanIPs: [], lanVisible: false, timedOut: false });
      }

      const isLanAddress = (ip) => {
        if (!ip || ip.endsWith('.local') || ip.endsWith('.arpa')) return false;
        const v4Parts = ip.split('.');
        if (v4Parts.length === 4) {
          if (!v4Parts.every(p => /^\d{1,3}$/.test(p) && Number(p) <= 255 && p === String(Number(p)))) return false;
          const [a, b] = v4Parts.map(Number);
          return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
        }
        if (ip.includes(':') && /^[0-9a-f:]+$/.test(ip)) {
          return /^f[cd][0-9a-f]{2}:/.test(ip);
        }
        return false;
      };

      const discoveredIPs = new Set();
      const discoveredLanIPs = new Set();
      let finished = false;
      let pc = null;
      let timer = null;

      function done(isTimedOut = false) {
        if (finished) return;
        finished = true;
        if (timer) clearTimeout(timer);
        if (pc) {
          if (activeProbePC === pc) activeProbePC = null;
          try { pc.close(); } catch (e) {}
        }
        const candidateList = Array.from(discoveredIPs);
        const lanList = Array.from(discoveredLanIPs);
        const hasVerifiedExit = Boolean(activeV4 || activeV6);
        const leaked = hasVerifiedExit ? candidateList.filter(ip => {
          if (ip.includes(':')) return !activeV6 || ip !== activeV6;
          return !activeV4 || ip !== activeV4;
        }) : [];
        resolve({
          leaked: leaked.length > 0,
          verified: candidateList.length > 0,
          leakedIPs: leaked,
          allIPs: candidateList,
          lanIPs: lanList,
          lanVisible: lanList.length > 0,
          timedOut: isTimedOut === true && candidateList.length === 0
        });
      }

      const addCandidate = (raw) => {
        const ip = canonicalIp(raw);
        if (!ip) return;
        if (!isPrivateOrBogonIP(ip)) discoveredIPs.add(ip);
        else if (isLanAddress(ip)) discoveredLanIPs.add(ip);
      };

      // 3800ms deadline for slow links; resolves immediately when ICE gathering completes early.
      timer = setTimeout(() => done(true), 3800);

      try {
        const RTCPC = window.RTCPeerConnection || window.webkitRTCPeerConnection;
        if (!RTCPC) return done(false);

        pc = new RTCPC({
          iceServers: [
            { urls: 'stun:stun.l.google.com:19302' },
            { urls: 'stun:stun.cloudflare.com:3478' }
          ]
        });
        activeProbePC = pc;

        pc.createDataChannel('leakProbe');
        pc.createOffer().then(offer => {
          if (!finished && pc) {
            pc.setLocalDescription(offer).catch(() => done(false));
          }
        }).catch(() => done(false));

        pc.onicecandidate = (event) => {
          if (finished) return;
          if (!event || !event.candidate) return done(false); // gathering finished
          const candidate = event.candidate;
          addCandidate(candidate.address || candidate.ip);
          const rawCandidate = (candidate.candidate || '').trim();
          const tokens = rawCandidate.split(/\s+/);
          if (tokens.length >= 5) addCandidate(tokens[4]);
          const raddrMatch = rawCandidate.match(/\braddr\s+([^\s]+)/i);
          if (raddrMatch) addCandidate(raddrMatch[1]);
        };
        pc.onicegatheringstatechange = () => {
          if (pc?.iceGatheringState === 'complete') done(false);
        };
      } catch (err) {
        done(false);
      }
    });
  }

  function normalizeAsnToken(rawAsn, rawIsp) {
    const a = String(rawAsn || '').trim().toUpperCase();
    if (/^AS\d+$/.test(a)) return a;
    if (/^\d+$/.test(a)) return `AS${a}`;
    const m = String(rawIsp || '').match(/\bAS(\d+)\b/i);
    return m ? `AS${m[1]}` : '';
  }

  function normalizeIspToken(rawIsp) {
    const s = String(rawIsp || '').trim();
    if (!s || /^n\/?a$/i.test(s)) return '';
    return s
      .replace(/\bAS\d+\b/gi, '')
      .replace(/[.,\-_/()]/g, ' ')
      .replace(/\b(inc|llc|ltd|gmbh|corp|corporation|limited|co|ag|sa|ab|bv|srl)\b/gi, '')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
  }

  function resolveCandidateGeo(ip) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage({ type: 'RESOLVE_IP_GEO', ip }, (res) => {
          void chrome.runtime.lastError;
          resolve(res?.status === 'ok' && res.geo ? res.geo : null);
        });
      } catch (e) {
        resolve(null);
      }
    });
  }

  async function classifyWebRtcCandidates(leakedIPs, v4Info, v6Info) {
    const geos = await Promise.all(leakedIPs.map(resolveCandidateGeo));
    const realLeaks = [];
    const differentRoutes = [];
    for (let i = 0; i < leakedIPs.length; i++) {
      const ip = leakedIPs[i];
      const geo = geos[i];
      const exitInfo = ip.includes(':') ? v6Info : v4Info;
      const candCountry = realCountryCode(geo?.countryCode);
      const exitCountry = realCountryCode(exitInfo?.countryCode);
      const candAsn = normalizeAsnToken(geo?.asn, geo?.isp);
      const exitAsn = normalizeAsnToken(exitInfo?.asn, exitInfo?.isp);
      const candIsp = normalizeIspToken(geo?.isp);
      const exitIsp = normalizeIspToken(exitInfo?.isp);
      const ispSubMatch = Math.min(candIsp.length, exitIsp.length) >= 4 &&
        (candIsp.includes(exitIsp) || exitIsp.includes(candIsp));
      const sameNet = (candAsn && exitAsn && candAsn === exitAsn) ||
        (candIsp && exitIsp && (candIsp === exitIsp || ispSubMatch));
      if (candCountry && exitCountry && candCountry === exitCountry && sameNet) {
        differentRoutes.push({ ip, geo });
      } else {
        // Conservative safety: failed/unmatched GeoIP is always flagged as a real leak.
        realLeaks.push({ ip, geo });
      }
    }
    return { realLeaks, differentRoutes };
  }

  function exitIpKey(v4Info, v6Info) {
    return [canonicalIp(v4Info?.ip), canonicalIp(v6Info?.ip)].filter(Boolean).join('|');
  }

  function exitGeoKey(v4Info, v6Info) {
    const part = (info) => info
      ? `${realCountryCode(info.countryCode)}|${normalizeAsnToken(info.asn, info.isp)}|${normalizeIspToken(info.isp)}`
      : '';
    return `${part(v4Info)}~${part(v6Info)}`;
  }

  function reportWebRtcAuditResult(exitIp, status, flags = {}) {
    try {
      chrome.runtime.sendMessage({
        type: 'WEBRTC_AUDIT_RESULT',
        exitIp,
        status,
        hasPublicLeak: flags.hasPublicLeak === true,
        hasLanVisible: flags.hasLanVisible === true,
        hasDifferentRoute: flags.hasDifferentRoute === true
      }, () => { void chrome.runtime.lastError; });
    } catch (e) {}
  }

  function renderCachedAuditTooltip(v4Info, v6Info, isArmorOn, balanced) {
    if (!lastAuditDetails) return;
    const exitStr = [v4Info?.ip, v6Info?.ip].filter(Boolean).map(shownIp).join(' / ');
    if (runtimeState.webrtc === WEBRTC_STATES.LEAK && lastAuditDetails.leakedIPs?.length) {
      setWebRTCState('leak', {
        leakedIPs: lastAuditDetails.leakedIPs.map(shownIp),
        exitIp: exitStr,
        balanced: isArmorOn && balanced
      });
    } else if (runtimeState.webrtc === WEBRTC_STATES.DIFFERENT_ROUTE && lastAuditDetails.routeIPs?.length) {
      setWebRTCState('different_route', {
        routeIPs: lastAuditDetails.routeIPs.map(shownIp),
        exitIp: exitStr
      });
    } else if (runtimeState.webrtc === WEBRTC_STATES.LAN_VISIBLE && lastAuditDetails.lanIPs?.length) {
      setWebRTCState('lan_visible', {
        lanIPs: lastAuditDetails.lanIPs.map(shownIp),
        exitIp: exitStr
      });
    }
  }

  function runSecurityAudit(v4Info, v6Info, settings, shieldEffective, options = {}, force = false) {
    if (!securityBar) return;
    const { isOffline = false, waitingIp = false, webRtcPolicyState = null } = options || {};
    lastAuditArgs = { v4Info, v6Info, settings, shieldEffective, options };

    const isArmorOn = !settings || settings.enableAntiLeakShield !== false;
    document.documentElement.dataset.leakhaloShield = isArmorOn ? 'enabled' : 'disabled';
    const enableWebRtc = !settings || settings.enableWebRtcScan !== false;
    const balanced = settings?.antiLeakPolicy === 'default_public_interface_only';
    const externalProtected = webRtcPolicyState?.levelOfControl === 'controlled_by_other_extensions' &&
      webRtcPolicyState?.value === 'disable_non_proxied_udp';
    const exitKey = exitIpKey(v4Info, v6Info);
    const hasExit = Boolean(exitKey);
    const geoKey = exitGeoKey(v4Info, v6Info);

    // Re-checked only when something that affects WebRTC changed (not for an appearance setting),
    // so a running check is not cut short.
    const signature = [exitKey, geoKey, enableWebRtc, isArmorOn, balanced, shieldEffective === true, externalProtected, isOffline, waitingIp].join('|');
    if (!force && signature === lastAuditSignature) {
      renderCachedAuditTooltip(v4Info, v6Info, isArmorOn, balanced);
      return;
    }
    lastAuditSignature = signature;
    lastAuditDetails = null;

    const auditId = ++currentAuditId;
    if (activeProbePC) {
      try { activeProbePC.close(); } catch (e) {}
      activeProbePC = null;
    }
    if (!enableWebRtc) {
      setWebRTCState('disabled');
      return;
    }
    if (isOffline) {
      setWebRTCState('offline');
      return;
    }
    if (waitingIp || !hasExit) {
      setWebRTCState('waiting_ip');
      return;
    }
    if (externalProtected) {
      setWebRTCState('external_protected');
      reportWebRtcAuditResult(exitKey, 'external_protected');
      return;
    }
    if (isArmorOn && !balanced && shieldEffective === true) {
      setWebRTCState('protected');
      reportWebRtcAuditResult(exitKey, 'protected');
      return;
    }
    setWebRTCState('probing');

    probeWebRTCLeaks(v4Info, v6Info).then(async (res) => {
      if (auditId !== currentAuditId) return;
      const exitStr = [v4Info?.ip, v6Info?.ip].filter(Boolean).map(shownIp).join(' / ');
      if (res.leaked && res.leakedIPs?.length) {
        const classified = await classifyWebRtcCandidates(res.leakedIPs, v4Info, v6Info);
        if (auditId !== currentAuditId) return;
        if (classified.realLeaks.length) {
          const leakedIps = classified.realLeaks.map(item => item.ip);
          lastAuditDetails = { leakedIPs: leakedIps };
          setWebRTCState('leak', { leakedIPs: leakedIps.map(shownIp), exitIp: exitStr, balanced: isArmorOn && balanced });
          reportWebRtcAuditResult(exitKey, 'leak', { hasPublicLeak: true, hasLanVisible: res.lanVisible });
          return;
        }
        const routeIps = classified.differentRoutes.map(item => item.ip);
        lastAuditDetails = { routeIPs: routeIps };
        setWebRTCState('different_route', { routeIPs: routeIps.map(shownIp), exitIp: exitStr });
        reportWebRtcAuditResult(exitKey, 'different_route', { hasDifferentRoute: true, hasLanVisible: res.lanVisible });
        return;
      }
      if (res.lanVisible && res.lanIPs?.length) {
        lastAuditDetails = { lanIPs: res.lanIPs };
        setWebRTCState('lan_visible', { lanIPs: res.lanIPs.map(shownIp), exitIp: exitStr });
        reportWebRtcAuditResult(exitKey, 'lan_visible', { hasLanVisible: true });
        return;
      }
      if (res.timedOut) {
        setWebRTCState('timed_out');
        reportWebRtcAuditResult(exitKey, 'timed_out');
        return;
      }
      if (isArmorOn && shieldEffective === true) {
        setWebRTCState('protected');
        reportWebRtcAuditResult(exitKey, 'protected');
      } else if (res.verified) {
        setWebRTCState('clean');
        reportWebRtcAuditResult(exitKey, 'clean');
      } else {
        setWebRTCState('stun_blocked');
        reportWebRtcAuditResult(exitKey, 'stun_blocked');
      }
    });
  }

  // Map links off: the place name stays; only the link and its pin go.
  function applySettings(settings) {
    if (!settings) return;
    const showMap = settings.showMap !== false;
    for (const link of [v4MapBtn, v6MapBtn]) {
      link.classList.toggle('no-map', !showMap);
      if (!showMap) link.removeAttribute('href');
      syncMapTitle(link);
    }
  }

  function normalizeVal(val) {
    if (val === null || val === undefined) return '';
    return String(val).trim();
  }

  // Everything that changes what the popup shows must be part of this fingerprint, or loadData()
  // skips the redraw (a finished lookup that found nothing differs from the "Locating..."
  // placeholder only by its country name and pending flag).
  function computeFingerprint(res) {
    const v4 = res.latestV4Info ? `${normalizeVal(res.latestV4Info.ip)}|${normalizeVal(res.latestV4Info.country)}|${res.latestV4Info.pending === true}|${normalizeVal(res.latestV4Info.countryCode).toUpperCase()}|${normalizeVal(res.latestV4Info.city)}|${normalizeVal(res.latestV4Info.region)}|${normalizeVal(res.latestV4Info.isp)}|${normalizeVal(res.latestV4Info.asn)}|${normalizeVal(res.latestV4Info.connectionType)}|${normalizeVal(res.latestV4Info.lat)}|${normalizeVal(res.latestV4Info.lon)}|${normalizeVal(res.latestV4Info.timezone)}` : 'none';
    const v6 = res.latestV6Info ? `${normalizeVal(res.latestV6Info.ip)}|${normalizeVal(res.latestV6Info.country)}|${res.latestV6Info.pending === true}|${normalizeVal(res.latestV6Info.countryCode).toUpperCase()}|${normalizeVal(res.latestV6Info.city)}|${normalizeVal(res.latestV6Info.region)}|${normalizeVal(res.latestV6Info.isp)}|${normalizeVal(res.latestV6Info.asn)}|${normalizeVal(res.latestV6Info.connectionType)}|${normalizeVal(res.latestV6Info.lat)}|${normalizeVal(res.latestV6Info.lon)}|${normalizeVal(res.latestV6Info.timezone)}` : 'none';
    const ruleListKey = Array.isArray(res.appSettings?.countryRuleList) ? res.appSettings.countryRuleList.join(',') : '';
    const settings = res.appSettings ? `${res.appSettings.enableAntiLeakShield !== false}_${res.appSettings.antiLeakPolicy || ''}_${res.appSettings.showMap !== false}_${res.appSettings.badgeMode || ''}_${res.appSettings.enableWebRtcScan !== false}_${res.appSettings.warnRouteDivergence === true}_${pendingMaskIp !== null ? pendingMaskIp : res.appSettings?.maskIp === true}_${res.appSettings.showTimeZone === true}_${res.appSettings.showLanguageCheck === true}_${res.appSettings.enableSessionHistory !== false}_${res.appSettings.showStabilityTimer === true}_${res.appSettings.countryRuleMode || 'off'}_${ruleListKey}_${res.appSettings.enableAutoRefresh !== false}` : 'defaults';
    const d = res.routeDivergence;
    const route = d && Array.isArray(d.alts)
      ? `${normalizeVal(d.primaryIp)}|${normalizeVal(d.primarySource)}|${d.alts.map(alt => `${normalizeVal(alt.source)}:${normalizeVal(alt.ip)}:${normalizeVal(alt.geo?.countryCode)}:${normalizeVal(alt.geo?.country)}`).join(',')}`
      : 'none';
    const policy = res.webRtcPolicyState ? `${normalizeVal(res.webRtcPolicyState.levelOfControl)}:${normalizeVal(res.webRtcPolicyState.value)}` : 'none';
    const hist = Array.isArray(res.sessionHistory)
      ? res.sessionHistory.map(e => `${normalizeVal(e.ip)}:${normalizeVal(e.countryCode)}:${normalizeVal(e.family)}:${normalizeVal(e.ts)}`).join(',')
      : 'none';
    return `${v4}__${v6}__${settings}__${res.isOffline === true}__${res.probeError === true}__${res.shieldEffective === true}__${policy}__${route}__${res.v4Unverified === true}__${res.isStale === true}__${normalizeVal(res.lastLatencyMs)}__${normalizeVal(res.connectionStableSince)}__${hist}`;
  }

  // Shows when the IP was last checked (every ~3 s while the popup is open), not when the
  // location was last refreshed, so a live popup never looks stale.
  function updateTimestamp(updatedAt) {
    if (!lastUpdatedTime) return;
    if (!updatedAt) {
      lastUpdatedTime.innerText = 'No result yet';
      return;
    }
    const secondsAgo = Math.max(0, Math.floor((Date.now() - updatedAt) / 1000));
    if (secondsAgo < 5) {
      lastUpdatedTime.innerText = 'Checked just now';
    } else if (secondsAgo < 60) {
      lastUpdatedTime.innerText = `Checked ${secondsAgo}s ago`;
    } else {
      const mins = Math.floor(secondsAgo / 60);
      lastUpdatedTime.innerText = `Checked ${mins}m ago`;
    }
  }

  function parseMajorMinor(version) {
    const m = String(version || '').match(/^(\d+)\.(\d+)/);
    return m ? [Number(m[1]), Number(m[2])] : [0, 0];
  }

  function isMinorUpgrade(currentVer, previousVer) {
    if (!previousVer) return false;
    const [cMaj, cMin] = parseMajorMinor(currentVer);
    const [pMaj, pMin] = parseMajorMinor(previousVer);
    return cMaj > pMaj || (cMaj === pMaj && cMin > pMin);
  }

  function isHealthyForReview(res) {
    if (!res || res.isOffline === true || res.probeError === true || res.v4Unverified === true || res.isStale === true) return false;
    const hasV4 = !!(res.latestV4Info?.ip && res.latestV4Info.pending !== true);
    const hasV6 = !!(res.latestV6Info?.ip && res.latestV6Info.pending !== true);
    return hasV4 || hasV6;
  }

  function shouldShowReviewNudge(state, healthy, now = Date.now()) {
    if (!state || !healthy || state.completed === true) return false;
    if (state.dismissCount >= REVIEW_MAX_DISMISSALS) return false;

    if (state.dismissCount === 0) {
      return (now - (state.installedAt || now) >= REVIEW_FIRST_DELAY_MS) &&
        (state.opensInMinor >= REVIEW_FIRST_MIN_OPENS);
    }

    const currentMinor = parseMajorMinor(chrome.runtime.getManifest?.()?.version).join('.');
    return isMinorUpgrade(currentMinor, state.dismissedMinor) &&
      (now - (state.dismissedAt || 0) >= REVIEW_REPROMPT_DELAY_MS) &&
      (state.opensInMinor >= REVIEW_REPROMPT_MIN_OPENS);
  }

  function renderReviewNudge() {
    if (!reviewNudge || !reviewActionBtn) return;
    if (!shouldShowReviewNudge(sessionReviewState, lastConnectionHealthy)) {
      reviewNudge.style.display = 'none';
      return;
    }
    const extId = chrome.runtime?.id;
    if (!extId) {
      reviewNudge.style.display = 'none';
      return;
    }
    reviewActionBtn.href = `https://chromewebstore.google.com/detail/${extId}/reviews`;
    reviewNudge.style.display = 'flex';
  }

  function initReviewSession() {
    if (!reviewNudge || !reviewActionBtn || !reviewDismissBtn) return;
    const currentMinor = parseMajorMinor(chrome.runtime.getManifest?.()?.version).join('.');

    chrome.storage.local.get('reviewPrompt', (data) => {
      if (chrome.runtime.lastError) return;
      const now = Date.now();
      const prev = data?.reviewPrompt && typeof data.reviewPrompt === 'object' ? data.reviewPrompt : {};
      const changedMinor = prev.trackedMinor && prev.trackedMinor !== currentMinor;
      const next = {
        installedAt: prev.installedAt || now,
        trackedMinor: currentMinor,
        opensInMinor: (changedMinor ? 0 : (prev.opensInMinor || 0)) + 1,
        dismissCount: prev.dismissCount || 0,
        dismissedAt: prev.dismissedAt || 0,
        dismissedMinor: prev.dismissedMinor || '',
        completed: prev.completed === true
      };
      sessionReviewState = next;
      if (!next.completed && next.dismissCount < REVIEW_MAX_DISMISSALS) {
        chrome.storage.local.set({ reviewPrompt: next });
      }
      renderReviewNudge();
    });

    reviewActionBtn.addEventListener('click', (e) => {
      if (!sessionReviewState) return;
      e?.preventDefault?.();
      const url = reviewActionBtn.href;
      sessionReviewState = { ...sessionReviewState, completed: true };
      reviewNudge.style.display = 'none';
      chrome.storage.local.set({ reviewPrompt: sessionReviewState }, () => {
        chrome.tabs?.create?.({ url });
      });
    });

    reviewActionBtn.addEventListener('auxclick', (e) => {
      if (e?.button !== 1 || !sessionReviewState) return;
      sessionReviewState = { ...sessionReviewState, completed: true };
      reviewNudge.style.display = 'none';
      chrome.storage.local.set({ reviewPrompt: sessionReviewState });
    });

    reviewDismissBtn.addEventListener('click', () => {
      if (!sessionReviewState) return;
      sessionReviewState = {
        ...sessionReviewState,
        dismissCount: (sessionReviewState.dismissCount || 0) + 1,
        dismissedAt: Date.now(),
        dismissedMinor: currentMinor,
        opensInMinor: 0
      };
      reviewNudge.style.display = 'none';
      chrome.storage.local.set({ reviewPrompt: sessionReviewState });
    });
  }

  function readPopupState(callback) {
    chrome.storage.local.get(['latestV4Info', 'latestV6Info', 'appSettings', 'isOffline', 'probeError', 'shieldEffective', 'webRtcPolicyState', 'routeDivergence', 'v4Unverified', 'lastCheckedAt'], (localRes) => {
      const base = (chrome.runtime.lastError || !localRes) ? {} : localRes;
      const done = (sessRes) => {
        const sess = sessRes && typeof sessRes === 'object' ? sessRes : {};
        const effectiveCheckedAt = typeof sess.lastCheckedAt === 'number' ? sess.lastCheckedAt : base.lastCheckedAt;
        const isOffline = base.isOffline === true;
        const isStale = !isOffline && base.probeError !== true && isDisplayStale(sess.sessionStale, effectiveCheckedAt);
        callback({
          ...base,
          lastCheckedAt: effectiveCheckedAt,
          sessionStale: sess.sessionStale === true,
          isStale,
          sessionHistory: Array.isArray(sess.sessionHistory) ? sess.sessionHistory : [],
          lastLatencyMs: typeof sess.lastLatencyMs === 'number' ? sess.lastLatencyMs : null,
          connectionStableSince: typeof sess.connectionStableSince === 'number' ? sess.connectionStableSince : null
        });
      };
      if (chrome.storage.session?.get) {
        Promise.resolve(chrome.storage.session.get(['lastCheckedAt', 'sessionStale', 'sessionHistory', 'lastLatencyMs', 'connectionStableSince'])).then(done).catch(() => done({}));
      } else {
        done({});
      }
    });
  }

  function loadData(forceRender = false, forceAudit = false) {
    if (!hasRenderedOnce) {
      loader.style.display = 'flex';
      content.style.display = 'none';
    }

    readPopupState((res) => {
      const currentFingerprint = computeFingerprint(res);
      const isOffline = res.isOffline === true;
      const isStale = res.isStale === true;
      const isPaused = res.appSettings?.enableAutoRefresh === false;
      const displayV4 = isStale ? null : (res.latestV4Info || null);
      const displayV6 = isStale ? null : (res.latestV6Info || null);
      const liveMetaVisible = !isOffline && res.probeError !== true && !isStale && !isPaused && Boolean(displayV4?.ip || displayV6?.ip);

      if (hasRenderedOnce && !forceRender && currentFingerprint === lastRenderedFingerprint) {
        lastConnectionHealthy = isHealthyForReview(res);
        renderReviewNudge();
        renderStabilityPill(res.connectionStableSince, liveMetaVisible && res.appSettings?.showStabilityTimer === true);
        if (res.isStale && lastUpdatedTime) lastUpdatedTime.innerText = 'Checking…';
        else updateTimestamp(res.lastCheckedAt || res.latestV4Info?.updatedAt || res.latestV6Info?.updatedAt);
        return;
      }

      lastRenderedFingerprint = currentFingerprint;
      hasRenderedOnce = true;

      maskIps = pendingMaskIp !== null ? pendingMaskIp : (res.appSettings?.maskIp === true);
      showTimeZone = res.appSettings?.showTimeZone === true;
      showLanguageCheck = res.appSettings?.showLanguageCheck === true;
      maskToggleBtn?.setAttribute('aria-pressed', String(maskIps));
      if (maskToggleBtn) maskToggleBtn.title = maskIps ? 'Show IP addresses' : 'Hide IP addresses (for screenshots)';
      maskToggleBtn?.setAttribute('aria-label', maskIps ? 'Show IP addresses' : 'Hide IP addresses');
      const pulseDot = document.querySelector('.pulse-dot');
      const subbarLabel = document.querySelector('.subbar-label');
      if (isOffline) {
        if (pulseDot) pulseDot.className = 'pulse-dot offline';
        if (subbarLabel) subbarLabel.innerText = 'Network Offline';
      } else if (res.probeError) {
        if (pulseDot) pulseDot.className = 'pulse-dot offline';
        if (subbarLabel) subbarLabel.innerText = 'Unable to verify network';
      } else if (isStale) {
        if (pulseDot) pulseDot.className = isPaused ? 'pulse-dot pending' : 'pulse-dot';
        if (subbarLabel) subbarLabel.innerText = isPaused ? 'Auto-check paused' : 'Checking network';
      } else if (res.v4Unverified && res.latestV4Info) {
        if (pulseDot) pulseDot.className = 'pulse-dot pending';
        if (subbarLabel) subbarLabel.innerText = 'Verifying IPv4…';
      } else if (!res.latestV4Info && !res.latestV6Info) {
        if (pulseDot) pulseDot.className = isPaused ? 'pulse-dot pending' : 'pulse-dot';
        if (subbarLabel) subbarLabel.innerText = isPaused ? 'Auto-check paused' : 'Checking network';
      } else if (isPaused) {
        if (pulseDot) pulseDot.className = 'pulse-dot pending';
        if (subbarLabel) subbarLabel.innerText = 'Background Paused';
      } else {
        if (pulseDot) pulseDot.className = 'pulse-dot';
        if (subbarLabel) subbarLabel.innerText = 'Live Monitor';
      }

      renderCountryRuleAlert(displayV4, displayV6, res.appSettings, isOffline, res.probeError === true, isStale);
      renderIPv4(displayV4, isOffline, res.probeError === true, !!displayV6, !isStale && res.v4Unverified === true);
      const checking = !isOffline && !res.probeError && (isStale || (!displayV4 && !displayV6));
      renderIPv6(displayV6, isOffline, checking, res.probeError === true, displayV4);
      applySettings(res.appSettings || {});
      checkSplitRouting(isOffline || res.probeError || isStale ? null : displayV4,
        isOffline || res.probeError || isStale ? null : displayV6, !isStale && res.v4Unverified === true);
      // The split-route card is opt-in (Settings); detection still keeps the main IP stable.
      const showRouteWarning = res.appSettings?.warnRouteDivergence === true;
      renderRouteDivergence(isOffline || res.probeError || isStale || !showRouteWarning ? null : res.routeDivergence, displayV4);

      const externalProtected = res.webRtcPolicyState?.levelOfControl === 'controlled_by_other_extensions' &&
        res.webRtcPolicyState?.value === 'disable_non_proxied_udp';
      if (!isTogglingShield) {
        const isShieldActive = res.appSettings ? res.appSettings.enableAntiLeakShield !== false : true;
        setShieldState(isShieldActive
          ? (res.shieldEffective ? SHIELD_STATES.ON : (externalProtected ? SHIELD_STATES.EXTERNAL : SHIELD_STATES.ERROR))
          : SHIELD_STATES.OFF);
      }

      // Without a fresh, verified, geo-resolved public IP a WebRTC candidate cannot be judged accurately.
      const exitPending = displayV4?.pending === true || displayV6?.pending === true;
      const waitingIp = res.probeError === true || isStale || res.v4Unverified === true || exitPending || (!displayV4?.ip && !displayV6?.ip);
      runSecurityAudit(displayV4, displayV6, res.appSettings, res.shieldEffective, {
        isOffline,
        waitingIp,
        webRtcPolicyState: res.webRtcPolicyState || null
      }, forceAudit);

      renderSessionHistory(res.sessionHistory, res.appSettings);
      renderLatencyPill(res.lastLatencyMs, liveMetaVisible);
      renderStabilityPill(res.connectionStableSince, liveMetaVisible && res.appSettings?.showStabilityTimer === true);

      if (isStale && lastUpdatedTime) lastUpdatedTime.innerText = 'Checking…';
      else updateTimestamp(res.lastCheckedAt || res.latestV4Info?.updatedAt || res.latestV6Info?.updatedAt);
      lastConnectionHealthy = isHealthyForReview(res);
      renderReviewNudge();

      loader.style.display = 'none';
      content.style.display = 'flex';
    });
  }

  const LIVE_CHECK_INTERVAL_MS = 3_000;
  let liveCheckInFlight = false;
  let forceAfterCurrentCheck = false;
  let lastForcedCheckAt = 0;
  let forceCheckTimer = null;

  function checkNetwork(force = false) {
    if (document.hidden) return;
    if (force) {
      const elapsed = Date.now() - lastForcedCheckAt;
      if (elapsed < 1_500) {
        clearTimeout(forceCheckTimer);
        forceCheckTimer = setTimeout(() => checkNetwork(true), 1_500 - elapsed);
        return;
      }
    }
    if (liveCheckInFlight) {
      if (force) forceAfterCurrentCheck = true;
      return;
    }
    if (force) lastForcedCheckAt = Date.now();
    liveCheckInFlight = true;
    chrome.runtime.sendMessage({ type: 'CHECK_NETWORK', force }, (res) => {
      void chrome.runtime.lastError; // the worker may restart between checks; the next one retries
      liveCheckInFlight = false;
      if (res?.data) loadData(false);
      if (forceAfterCurrentCheck) {
        forceAfterCurrentCheck = false;
        checkNetwork(true);
      }
    });
  }

  initReviewSession();
  loadData(true);
  checkNetwork();
  const liveCheckTimer = setInterval(() => checkNetwork(), LIVE_CHECK_INTERVAL_MS);
  const onConnectionChange = () => checkNetwork(true);
  window.addEventListener('online', onConnectionChange);
  window.addEventListener('offline', onConnectionChange);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) checkNetwork(true);
  });
  navigator.connection?.addEventListener?.('change', onConnectionChange);

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && (changes.latestV4Info || changes.latestV6Info || changes.appSettings || changes.isOffline || changes.probeError || changes.shieldEffective || changes.webRtcPolicyState || changes.routeDivergence || changes.v4Unverified || changes.lastCheckedAt)) {
      loadData(false);
    } else if (area === 'session' && (changes.lastCheckedAt || changes.sessionStale || changes.sessionHistory || changes.lastLatencyMs || changes.connectionStableSince)) {
      loadData(false);
    }
  });

  window.addEventListener('pagehide', () => {
    clearInterval(liveCheckTimer);
    clearTimeout(forceCheckTimer);
    currentAuditId++;
    if (activeProbePC) activeProbePC.close();
  });
});
