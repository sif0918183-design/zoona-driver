# Performance Audit & Optimization Report - Tirhal Zona PWA

## 1. Cache Bloat Analysis & Fixes
### Findings:
- The previous Service Worker implementation used a "Cache First" strategy without a limit, leading to excessive growth (up to 500MB) due to caching Google Maps tiles and external assets.
- Redundant data was being cached from `https://maps.googleapis.com` and `https://zsmlyiygjagmhnglrhoa.supabase.co`.

### Actions Taken:
- **SW Versioning:** Upgraded Service Workers to `v2` for both Driver and Passenger apps.
- **Cache Limit:** Implemented a `limitCacheSize` function that maintains a maximum of 50 items per cache, deleting the oldest entries automatically.
- **External Exclusion:** Modified `fetch` listeners to explicitly exclude Google Maps, Supabase API, and OneSignal domains from being cached.
- **Cache Cleanup:** Added an `activate` event listener that wipes old cache versions (e.g., `v1`) upon the new worker's activation.

## 2. Compatibility & WebView Synchronization
### Findings:
- Race conditions were detected where `localStorage` was accessed before the Flutter WebView had fully initialized the bridge.
- Inconsistent message formats were being sent to the Flutter wrapper.

### Actions Taken:
- **FlutterBridge Utility:** Standardized communication using a dedicated `FlutterBridge` object with `postMessage` and `callHandler` support.
- **Wait for Storage:** Implemented `waitForStorage`, an asynchronous retry mechanism that ensures `localStorage` is available before any auth checks or state restoration.
- **Data Standardization:** Aligned `ride_requests` and `driver_locations` payloads with Supabase's schema requirements (e.g., ensuring `driver_id` is passed as a valid UUID).

## 3. Notification & Realtime Readiness
### Findings:
- OneSignal logic was legacy and partially broken.
- The app lacked a way for the native Flutter wrapper to trigger internal PWA events upon receiving a system-level push notification.

### Actions Taken:
- **Supabase Realtime Integration:** Replaced OneSignal calls with `initRealtime()` using Supabase Channels to monitor table changes for rides.
- **Native Event Listener:** Added a global `rideRequest` event listener and `handleRideRequest` function to the `window` object, allowing the Flutter wrapper to inject ride data directly into the PWA UI.

## 4. Code Cleanup & Memory Leak Audit
### Findings:
- Several `setInterval` calls for location tracking and status heartbeats were not being cleared on logout, causing memory usage to climb over time.
- Unused `audio-utils.js` was being loaded but never utilized.
- Syntax errors (mismatched brackets) were found in `driver_app/index.html`.

### Actions Taken:
- **Interval Management:** Refactored all intervals (location, heartbeat, watchdog) into global variables that are explicitly cleared during the `logoutDriver` and `logout` flows.
- **Library Removal:** Deleted `shared/audio-utils.js` and removed its script tags.
- **Syntax Correction:** Fixed the JavaScript structure in `driver_app/index.html` to prevent runtime crashes.

## 5. Verification Results
- **PWA Validation:** Successfully passed Lighthouse-style checks for Service Worker registration and manifest validity.
- **WebView Simulation:** Verified that `FlutterBridge` correctly falls back to standard `postMessage` when the `inappwebview` handler is missing.
- **Manual Audit:** Console logs confirm that Google Maps tiles are no longer being stored in the PWA cache.

## 6. Vercel Hobby CPU Audit (Dec 2026)

### Root cause
Static hosting is not the problem. The pause was caused by serverless function CPU:
the apps polled `/api/*` continuously while a page was open.

| Source | Old interval | Approx. calls/day at 300 rides/day |
|---|---:|---:|
| Driver heartbeat | 20 s | 216,000 |
| Driver limousine contract | 30 s | 144,000 |
| Driver limousine funding | 30 s | 144,000 |
| Passenger limousine contract | 30 s | 240,000 |
| Driver active-ride status | 8 s | 33,750 |
| Passenger active-ride status | 3 s | 90,000 |
| Passenger driver-acceptance loop | 1 s | 36,000 |
| Passenger search watchdog | 5 s | 7,200 |
| Normal ride actions | per event | ~4,500 |
| **Total** | | **~915,000/day (~27M/month)** |

At 30-60 ms CPU per invocation this is roughly 230-580 CPU-hours/month. The
Hobby allowance is about 4 CPU-hours/month, so the pause is expected.

### Changes
- Driver heartbeat: 20 s -> 6 h. `driver_locations.online_until` keeps dispatch
  eligibility between beats.
- Limousine contract/funding: 30 s polling -> direct Supabase RPC, refreshed
  every 5-10 min and on focus/visibility.
- Ride status: Realtime is primary. The 60 s watchdog calls the direct
  `get_my_ride_status` RPC and only runs after 2 min without Realtime.
- Driver acceptance: 1 s polling loop -> `waitForRideDecision` (Realtime +
  direct RPC fallback).
- Driver balance: 20 s polling -> 5 min fallback with focus refresh.

### Expected result
| Metric | Before | After |
|---|---:|---:|
| Vercel function calls | ~27-35M/month | ~150-300k/month |
| Vercel Fluid Active CPU | ~230-580 h/month | ~1-4.5 h/month |
| Periodic `/api` calls | continuous | zero |

The remaining Vercel calls are real user actions: auth, create/accept/cancel
ride, push, travel platform, admin, and limousine actions.

### Next limits to watch (Supabase free)
- 500 MB database: rides and notifications grow fastest; archive old notification
  rows during the pilot.
- 5 GB egress: passenger driver-location reads are now 30 s polling for
  internal rides only (see section 7), so this path is small.
- 200 concurrent Realtime connections: 300 drivers plus passengers can exceed
  this at peak; monitor and upgrade to Pro if needed.

## 7. Passenger Driver-Location Read Policy

The passenger ride page previously read `driver_locations` every 3-4 s and also
subscribed to its Realtime changes. Both paths are replaced by one 30 s poll.

- Applies only when the row comes from `public.rides` and passes
  `isInternalRide()`.
- Travel (`ride_requests`) and limousine (`limousine_contracts`) never start
  driver-location tracking.
- Realtime channels are now reserved for ride status, not location updates.
- Polling stops while the tab is hidden and when the ride reaches `completed`
  or a cancelled state.
- No retry storm: a missing location is retried on the next 30 s tick.
- Driver writes are capped at one per 90 s in the online watch and one per 30 s
  on the active-ride page. Dispatch still accepts locations up to two minutes
  old, so the 90 s online cap keeps eligibility.

At 300 rides/day and a 15-minute ride, this is about 9,000 row reads/day
(~270k/month), well below the free-plan egress limit. Capping driver writes
also removes the previous one-write-per-geolocation-callback load. The online
watch drops from about 4.3M writes/month at 30 s to about 1.4M at 90 s
(assuming 300 drivers online four hours/day).
