# Changelog

## 1.4.1 (2026-12-19)
- Replaced `ipv4.seeip.org` / `ipv6.seeip.org` (missing CORS headers and frequent TLS timeouts) with `https://ipv4.geojs.io/v1/ip` and `https://ipv6.geojs.io/v1/ip` (`CORS: *`).
- Multi-backbone IP & watcher resilience: added `ipv4.lafibre.info/ip.php` / `ipv6.lafibre.info/ip.php` (`Scaleway AS12876`) and `stat.ripe.net/data/whats-my-ip/data.json` (`RIPE NCC AS3333`) to IP discovery and `internetReachable()`; reordered `WATCHER_FALLBACK_URLS` to prioritize IPv4-only reserves (`lafibre.info` → `ident.me` → `geojs.io` → `stat.ripe.net`) with `RIPE_V6_ONLY` dual-stack handling.
- Added `https://api.ipquery.io/{ip}?format=json` (`OVH AS16276`) as the P4 GeoIP fallback with `Mobile` / `VPN / Relay` (including `is_tor`) / `Datacenter` classification and `429` cooldown support.
- Raised non-primary reserve and watcher fallback timeouts to `3000 ms` (`FALLBACK_FETCH_TIMEOUT_MS = 3000`; primary endpoints remain `2000 ms`), trimmed `parseWatcherTrace()` JSON candidates, and synced `manifest.json` CSP (`17` HTTPS `connect-src` origins, zero new permissions), `privacy.html`, and `PRIVACY.md` (dated `2026-12-18`).
- Verified: 50/50 static checks, runtime smoke tests, 56/56 runtime suites, 99.88% server V8 line coverage, live Globalping Russia eyeball-ISP audit, and 38/38 Windows Chromium E2E tests (36/36 mocked + 2/2 live including all 17 `connect-src` CORS checks).

## 1.4.0 (2026-12-18)
- LeakHalo Security Ring: high-contrast amber and red ring indicators around the toolbar country flag when active checks detect warnings or Country Rules violations, plus a `!` badge for rule alerts.
- Country Rules (Allowlist / Blocklist): optional country alerts (off by default) with a clear popup banner, toolbar ring/badge, and distinct notification.
- Smart WebRTC Audit: distinguishes a real leak from a same-provider different route (`Different Route`), detects exposed local LAN IPs (`LAN IP Visible`), recognizes protection enforced by another extension, and replaces `Unknown` with clear states.
- RAM-Only Session History: optional collapsible list of up to 10 recent IP/country transitions stored strictly in `chrome.storage.session` (RAM only, never written to disk, auto-cleared on browser close), with manual `Clear` and Screenshot Mask support.
- Latency, Stability & Language Check: shows live connection response time (`ms`) with zero extra requests, optional stability duration timer, and optional browser language vs IP country mismatch check.
- URL & Privacy Unification: updated `homepage_url`, `setUninstallURL`, `privacy.html`, and `PRIVACY.md` to `slmnlabs.github.io/leakhalo/` and documented all 1.4.0 behaviors.
- Verified: 50/50 static checks, runtime smoke tests, 99.88% server V8 line coverage, 37/37 fresh Windows Chromium live E2E tests, and manual Windows Chrome verification.

## 1.3.3 (2026-12-04)
- Watcher resilience: Cloudflare-first priority with session-persisted tiered cooldowns, IP validation before accepting HTTP 200 traces (preventing captive-portal false outages), single-request dual-stack `ipv4.icanhazip.com` switching, guarded `lastTraceKey` resets, startup probe deduplication, and watchdog `probeGeneration` increments.
- Non-blocking IPv4 & session sync: immediate IPv4 storage/toolbar update mid-probe while `activeProbePromise` completes IPv6 checks, IPv6-only outage guards, false Split-Route prevention on VPN switches, smart `v6MissCount` rest, exit-IP-scoped 429 cooldown clears, hedged IPv4/GeoIP discovery, and `chrome.storage.session` sync across popup and onboarding.
- Startup stale guard & UI fixes: hides stale cached flags at browser startup (`sessionStale` / >180 s check age) without deleting route history, defaults Settings theme to System, preserves locked `setFastDetection` toggle during onboarding, and supports middle-clicking (`auxclick`) the review link.
- Connection labels & privacy sync: removed speculative `Residential` tagging while keeping `AS13335` classified as `Datacenter` (`Cloudflare WARP` as `VPN / Relay`), updated `privacy.html` and `PRIVACY.md`, and verified 50/50 static checks, 48/48 runtime suites, 99.97% V8 line coverage, and 37/37 Windows Chromium E2E checks.

## 1.3.2 (2026-11-21)
- Geolocation accuracy fix: eliminated stale api.seeip.org provider from geolocation hedged waterfall to fix inaccurate country/ISP mapping on BGP sub-allocated IP blocks (such as Turkish Netlen blocks mapped to US Cogent).
- Cleaned extension CSP connect-src in manifest.json.
- Restructured Tier-3 waterfall racing logic with balanced pending counts and signal aborts.
- Background watcher switched to plain-text ipv4.seeip.org candidate.
- 100% test pass rate with 100.00% V8 code coverage.
## 1.3.1 (2026-11-18)
- Multi-cloud resilience: added ident.me and SeeIP as independent vantage points to bypass regional Cloudflare blocking (Russia, Iran, China).
- Hedged waterfall Geolocation: parallel delayed racing across ipwho.is, GeoJS, SeeIP, and ipinfo with instant signal cancellation.
- Sticky failover watcher: intelligent network cooldown management eliminating probe storms under censorship.
- CSP and privacy policy synchronization with full zero-telemetry transparency.
- 100% test pass rate with 99.67% V8 code coverage.


## 1.3.0 (2026-11-15)
- Zero-telemetry feedback nudge: respectful review prompt displayed only after verified healthy connection.
- Settings page feedback link directly to the Chrome Web Store.
- WebRTC Armor hardening: strict race condition elimination on policy actions.
- Responsive 2x2 metadata grid on the extension settings page.
- Comprehensive V8 test coverage (99.70%) across all runtime components.


## 1.2.1 (2026-11-11)
- What is my IP & VPN Country Flag positioning: updated extension title to "LeakHalo: What is my IP, Country & WebRTC".
- Complete 13-language localization with exact-match search terms.
- Enhanced store listing descriptions and updated branding assets for VPN & proxy users.

## 1.2.0 (2026-11-03)
- Instant change detection without a central server: lightweight Cloudflare trace checks while user is active.
- Grace period on VPN reconnects before reporting ERR.
- Direct client-side uninstall feedback form.

## 1.1.1 (2026-10-27)
- Flags for Kosovo and 9 additional territories (251 total in each set).
- Clear data option under Settings -> Privacy.
- Mask mode applied to WebRTC tooltip.

## 1.0.3 (2026-10-12)
- Optional Light / Dark / System theme on options page.
- Serialized settings updates to eliminate race conditions.
- Reliable dual-stack notification handling.

## 1.0.0 (2026-10-03)
- Initial public release on the Chrome Web Store.

