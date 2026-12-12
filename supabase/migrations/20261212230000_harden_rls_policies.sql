-- Remove permissive RLS policies that exposed secrets and user data after the
-- custom session-token RLS rollout. Admin/server code uses the service role and
-- bypasses RLS; browser code only gets the minimum read/write surface it needs.

-- system_settings: never expose staff_passcode or other private keys.
drop policy if exists "Public Read Settings" on public.system_settings;
drop policy if exists "Allow read for all authenticated" on public.system_settings;

drop policy if exists "Public read safe settings" on public.system_settings;
create policy "Public read safe settings" on public.system_settings
  for select to anon, authenticated
  using (
    key not ilike '%passcode%'
    and key not ilike '%secret%'
    and (
      is_public = true
      or key in (
        'instant_vehicle_prices',
        'travel_price_per_km',
        'platform_name',
        'service_fee_percentage',
        'max_wait_time_minutes',
        'enable_chat',
        'enable_whatsapp'
      )
    )
  );

revoke insert, update, delete, truncate, references, trigger
  on public.system_settings from anon, authenticated;
grant select on public.system_settings to anon, authenticated;

-- complaints: keep public submission, remove public reading of every complaint.
drop policy if exists "Allow read access to all users" on public.complaints;
drop policy if exists "Allow update access to all users" on public.complaints;
drop policy if exists "Allow delete access to all users" on public.complaints;
drop policy if exists "Anyone can view complaints" on public.complaints;
drop policy if exists "Anyone can update complaints" on public.complaints;
drop policy if exists "Anyone can delete complaints" on public.complaints;

drop policy if exists "Read own complaints" on public.complaints;
create policy "Read own complaints" on public.complaints
  for select to anon, authenticated
  using (user_id = public.get_custom_session_id()::text);

revoke update, delete, truncate, references, trigger
  on public.complaints from anon, authenticated;
grant select, insert on public.complaints to anon, authenticated;

-- travel_trips: the participant policies are sufficient; the blanket policies
-- let any authenticated request read or rewrite every trip.
drop policy if exists "Allow read for authenticated users" on public.travel_trips;
drop policy if exists "Allow insert for authenticated users" on public.travel_trips;
drop policy if exists "Allow update for authenticated users" on public.travel_trips;

drop policy if exists "Participants Update Travel Trips" on public.travel_trips;
create policy "Participants Update Travel Trips" on public.travel_trips
  for update to anon, authenticated
  using (
    passenger_id = public.get_custom_session_id()
    or driver_id = public.get_custom_session_id()
  )
  with check (
    passenger_id = public.get_custom_session_id()
    or driver_id = public.get_custom_session_id()
  );

revoke delete, truncate, references, trigger
  on public.travel_trips from anon, authenticated;
grant select, insert, update on public.travel_trips to anon, authenticated;

-- balance_transactions: only server-side writes are allowed.
drop policy if exists "Allow service role to insert transactions" on public.balance_transactions;
drop policy if exists "Authenticated users can insert own transactions" on public.balance_transactions;
drop policy if exists "Drivers can view own transactions" on public.balance_transactions;

revoke insert, update, delete, truncate, references, trigger
  on public.balance_transactions from anon, authenticated;
grant select on public.balance_transactions to anon, authenticated;

-- driver_notifications: unused by browser clients.
drop policy if exists "Allow all operations" on public.driver_notifications;
revoke all on public.driver_notifications from anon, authenticated;

-- driver_violations: drivers may log and read their own violations only.
drop policy if exists "Allow all for driver_violations" on public.driver_violations;

drop policy if exists "Drivers insert own violations" on public.driver_violations;
create policy "Drivers insert own violations" on public.driver_violations
  for insert to anon, authenticated
  with check (driver_id = public.get_custom_session_id());

drop policy if exists "Drivers read own violations" on public.driver_violations;
create policy "Drivers read own violations" on public.driver_violations
  for select to anon, authenticated
  using (driver_id = public.get_custom_session_id());

revoke update, delete, truncate, references, trigger
  on public.driver_violations from anon, authenticated;
grant select, insert on public.driver_violations to anon, authenticated;

-- user_message_reads: each user may manage only their own read markers.
drop policy if exists "Allow all for user_message_reads" on public.user_message_reads;

drop policy if exists "Users manage own message reads" on public.user_message_reads;
create policy "Users manage own message reads" on public.user_message_reads
  for all to anon, authenticated
  using (user_id = public.get_custom_session_id())
  with check (user_id = public.get_custom_session_id());

-- rider_reliability_logs: server-only data; expose only the passenger's rows.
drop policy if exists "Public Read Reliability Logs" on public.rider_reliability_logs;

drop policy if exists "Passengers read own reliability logs" on public.rider_reliability_logs;
create policy "Passengers read own reliability logs" on public.rider_reliability_logs
  for select to anon, authenticated
  using (passenger_id = public.get_custom_session_id());

revoke insert, update, delete, truncate, references, trigger
  on public.rider_reliability_logs from anon, authenticated;
grant select on public.rider_reliability_logs to anon, authenticated;

-- trips: legacy table, no current client usage.
drop policy if exists "Trips accessibility" on public.trips;
revoke all on public.trips from anon, authenticated;

-- Reference data: public read, server-only writes.
alter table public.cities enable row level security;
alter table public.vehicle_categories enable row level security;

revoke insert, update, delete, truncate, references, trigger
  on public.cities from anon, authenticated;
revoke insert, update, delete, truncate, references, trigger
  on public.vehicle_categories from anon, authenticated;
grant select on public.cities to anon, authenticated;
grant select on public.vehicle_categories to anon, authenticated;

-- Operational/log tables have no browser clients. Keep them server-only.
alter table public.activity_logs enable row level security;
alter table public.api_debug_logs enable row level security;
alter table public.driver_availability_log enable row level security;
alter table public.driver_transactions enable row level security;
alter table public.notification_logs enable row level security;
alter table public.app_builds enable row level security;
alter table public.driver_sessions enable row level security;

revoke all on public.activity_logs from anon, authenticated;
revoke all on public.api_debug_logs from anon, authenticated;
revoke all on public.driver_availability_log from anon, authenticated;
revoke all on public.driver_transactions from anon, authenticated;
revoke all on public.notification_logs from anon, authenticated;
revoke all on public.app_builds from anon, authenticated;
revoke all on public.driver_sessions from anon, authenticated;
