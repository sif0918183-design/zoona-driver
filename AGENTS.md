# AGENTS.md — تراكا (Tracka) driver + passenger app

## Layout
- `api/` — Vercel serverless functions. The plan is Hobby-tier: **max 12 function
  files**, so new server logic must live inside an existing file or a `_helper.js`
  module imported by one (files starting with `_` are not deployed as functions).
  - `api/travel-platform.js` — travel (سفرية) actions + `?module=limousine` routing.
  - `api/travel-push.js` — FCM pushes for travel/chat/commission events.
  - `api/_travel-notify.js` — driver matching + push for new travel requests.
  - `api/_limousine-handler.js` — limousine API (requests, acceptances, contracts).
  - `api/_token-utils.js` — HMAC session tokens (`SESSION_TOKEN_SECRET`, 1 year TTL).
  - `api/rides.js` — internal ride flow (requires work mode + fresh location).
- `supabase/migrations/` — ordered SQL migrations (apply in filename order).
- `driver_app/`, `passenger_app/`, `admin_panel/` — static HTML apps.

## Notification rules (current)
- New travel request: sent **by the server** inside `create_ride_request`
  (`_travel-notify.js`). Every active driver with the requested category **or
  higher** gets it — no city, work-mode, availability or location filtering.
  `travel-push` with `type=NEW_TRAVEL_REQUEST` is a deliberate no-op to avoid
  duplicates from stale clients.
- New limousine request: SQL trigger → `limousine_notifications` →
  `api/travel-platform?module=limousine` (`dispatch_notification`).
  Eligibility is `is_active`, `is_approved`, not banned, not `SUSPENDED`, and
  `instant_vehicle_category_rank(driver) >= instant_vehicle_category_rank(request)`.
  `drivers.is_available` is a legacy column that no current app writes — do not
  use it for eligibility.
- Category ladder (SQL + JS must stay identical): tuktuk 0, economy 1,
  comfort/family 2, minibus/suv/vip 3, pickup 4.

## Vercel Hobby traffic budget
- Every periodic timer must read Supabase directly (RPC/table), never `/api/*`.
  The Hobby account was paused for Fluid Active CPU after 20s heartbeats and
  3-30s polling of limousine/ride state.
- Driver heartbeat is 6h; `driver_locations.online_until` keeps dispatch
  eligibility between beats.
- Realtime is the primary ride-status path. The 60s watchdogs call
  `get_my_ride_status` and only act when Realtime has been silent for 2 min.
- Limousine contract/funding reads use `get_my_limousine_contract` and
  `get_my_limousine_funding` (security definer, session-scoped).
- Function CPU, not static hosting, is the binding Hobby limit (4h/month).
  Measure it in the Vercel dashboard after any change that adds API calls.
- Passenger driver-location reads are polled every 30s and only for internal
  `rides` rows. Travel (`ride_requests`) and limousine (`limousine_contracts`)
  never start this tracking. Location uses polling, not Realtime, so Realtime
  messages stay reserved for ride status. Keep the Supabase free-plan egress
  budget in mind before lowering the interval.
- Driver location writes are capped at one per 90s in the online watch
  (`driver_app/index.html`) and one per 30s on the active-ride page. Dispatch
  accepts a location up to two minutes old, so 90s still keeps the driver
  eligible while cutting the largest Supabase write load.

## Deployment checks
- Vault secrets needed by the limousine push trigger: `tracka_limo_cron_secret`,
  `tracka_limo_vercel_bypass_secret`; the trigger base URL must match the
  deployed domain.

## Testing without a Supabase project
- API modules can be exercised with an in-memory PostgREST stub placed in
  `node_modules/@supabase/supabase-js` plus a `firebase-admin` stub, importing
  the real modules and generating sessions with `generateToken`.
- SQL migrations can be validated in `postgres:16-alpine` after creating the
  `anon` / `authenticated` / `service_role` roles and minimal table stubs.

## Ride gatekeepers (passenger + driver)
A passenger/driver must never be able to get stuck on a white "loading ride" page.
Rules that keep the two gatekeepers in sync:

- `index.html` may redirect to the active-ride page **only** for
  `accepted` / `arrived` / `ongoing`. Pending states (`searching`,
  `awaiting_driver_acceptance`) are rendered by the app itself; redirecting them
  creates an infinite ping-pong with the ride page.
- Never trust `localStorage.active_ride_status`: the ride page and the app both
  re-verify the ride with `get_ride` before redirecting. Any API error
  (404 deleted ride, 401 expired session, network) must fall through to the app.
- The ride page exits via `exitToApp()` on every failure path, which clears the
  local ride state and sets `sessionStorage.tracka_ride_guard_return`; `index.html`
  skips one redirect when that flag is fresh, which breaks the loop.
- Ride data must load independently of Google Maps: maps are frequently blocked
  in Sudan, and the loading overlay must not depend on `initMap` running.
- A watchdog timer on the ride page releases the user if data never arrives.

## Broadcast notifications (admin panel)
Delivery is per-token FCM, so "it reached some drivers only" is almost always one of:

- `android.priority` must be `high`; `normal` defers delivery while the device is in
  Doze or the OEM battery saver froze the app.
- `android.notification.channelId` must be one the app created
  (`travel_notifications`); without it Android 8+ falls back to a channel that may
  be disabled.
- A thrown FCM error fails the whole 500-token batch, so batches are retried on
  transient codes; a permanent error is reported per batch.
- Recipients are only users with a real `fcm_token` (`'false'`, `'null'`, empty and
  duplicates are dropped). `broadcast_audience_counts` reports `withoutToken` so the
  panel can show how many accounts are unreachable instead of silently skipping them.
- Eligibility flags are compared with `flagIsTrue`/`flagIsFalse` because CSV imports
  store `'true'`/`'false'` as strings.
- The handler stops starting new batches after 45s (function maxDuration is 60s) and
  reports `skippedByDeadline` instead of being killed mid-send.

## Financial functions and a 0% service fee
`system_settings.service_fee_percentage` is allowed to be `'0'` during the pilot.

- A `balance_transactions` row of `type='commission_held'` with `amount = 0` is
  valid when the fee is 0%; only `amount > 0` means the sign is corrupted.
- `accept_immediate_ride` must not insert a zero-value `commission_held` row when
  the commission is 0.
- `complete_ride` and `handle_cancellation_penalty` must read
  `service_fee_percentage`; do not fall back to a hard-coded 5%.
- Regression fix:
  `supabase/migrations/202612230002_fix_zero_fee_financial_functions.sql`.

## Realtime status delivery
`postgres_changes` is not reliable for tables guarded by the custom session
token: Realtime evaluates RLS as `anon` and does not receive the app's
`x-session-token` header. Important state changes are therefore pushed through
public Realtime Broadcast topics by database triggers
(`supabase/migrations/202612230003_realtime_broadcast_triggers.sql`).

- Ride: `tracka:ride:<ride_id>`, plus `tracka:ride-user:<user_id>`.
- Travel: `tracka:travel-trip:<trip_id>`,
  `tracka:travel-request:<request_id>`, plus `tracka:travel-user:<user_id>`.
- Limousine: `tracka:limo-contract:<contract_id>`,
  `tracka:limo-request:<request_id>`, plus `tracka:limo-user:<user_id>`.
- Clients listen with
  `.on('broadcast', { event: 'change' }, ({ payload }) => ...)`.
- Keep the existing polling/watchdog fallback; Broadcast is the fast path, not
  the only path.
