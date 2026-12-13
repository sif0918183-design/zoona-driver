-- The driver app talks to PostgREST with the anon key plus the custom
-- x-session-token header. The table had INSERT/UPDATE grants but no SELECT
-- grant, and no scoped SELECT policy for the driver's own row. As a result the
-- driver app's select-before-upsert could not see an existing location row, and
-- work-mode activation failed for drivers that already had a row.
--
-- Scope reads to the driver owner. Passenger tracking is already covered by
-- the existing tracka_driver_location_read_own_or_active_passenger policy,
-- which uses the SECURITY DEFINER helper tracka_passenger_can_read_driver_location.
-- The passenger search/map RPCs are SECURITY DEFINER and keep reading all rows.

alter table public.driver_locations enable row level security;

grant select, insert, update on public.driver_locations to anon, authenticated;

-- The policies below call this SECURITY DEFINER helper. It must be executable
-- by the PostgREST roles, otherwise every policy evaluation fails.
grant execute on function public.get_custom_session_id() to anon, authenticated;

-- The passenger-tracking policy reads rides through a subquery.
grant select on public.rides to anon, authenticated;

drop policy if exists "Driver Read Own Location" on public.driver_locations;
create policy "Driver Read Own Location" on public.driver_locations
    for select to anon, authenticated
    using (driver_id = public.get_custom_session_id());

drop policy if exists "Driver Insert Own Location" on public.driver_locations;
create policy "Driver Insert Own Location" on public.driver_locations
    for insert to anon, authenticated
    with check (driver_id = public.get_custom_session_id());

drop policy if exists "Driver Update Own Location" on public.driver_locations;
create policy "Driver Update Own Location" on public.driver_locations
    for update to anon, authenticated
    using (driver_id = public.get_custom_session_id())
    with check (driver_id = public.get_custom_session_id());

-- This policy used a direct subquery on public.rides. Anon/authenticated have
-- no table privilege on rides, so every driver_locations read failed with
-- "permission denied for table rides". The existing tracka policy above uses a
-- SECURITY DEFINER helper instead. Drop the redundant policy if an earlier run
-- of this migration created it.
drop policy if exists "Passenger Read Driver Location For Active Ride" on public.driver_locations;
