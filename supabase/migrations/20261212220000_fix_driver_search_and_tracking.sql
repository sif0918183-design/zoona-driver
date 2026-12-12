-- Fix instant-ride driver search, driver self-updates, and driver location tracking.
-- The production driver_locations table stores lat/lng directly; the previous
-- get_nearest_drivers_v2 implementation referenced a non-existent location column.

drop function if exists public.get_nearest_drivers_v2(
  double precision,
  double precision,
  text,
  integer,
  integer
);

create function public.get_nearest_drivers_v2(
  lat double precision,
  lng double precision,
  v_type text,
  max_dist integer default 10000,
  max_drivers integer default 5
)
returns table (
  driver_id uuid,
  distance double precision,
  dist_meters double precision,
  vehicle_type text,
  car_type text,
  full_name text,
  rating numeric,
  total_rides integer,
  last_seen timestamptz,
  is_working boolean
)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  with origin as (
    select st_setsrid(st_makepoint(lng, lat), 4326)::geography as g
  ),
  candidates as (
    select
      dl.driver_id,
      d.full_name,
      d.rating,
      d.total_rides,
      dl.last_seen,
      coalesce(nullif(d.car_type, ''), d.vehicle_type, '') as vehicle_type,
      st_distance(
        st_setsrid(st_makepoint(dl.lng, dl.lat), 4326)::geography,
        o.g
      ) as distance
    from public.driver_locations dl
    join public.drivers d on d.id = dl.driver_id
    cross join origin o
    where dl.is_online is true
      and coalesce(dl.is_available, true) is true
      and dl.lat is not null
      and dl.lng is not null
      and dl.last_seen > now() - interval '72 hours'
      and coalesce(d.is_active, false) is true
      and coalesce(d.is_approved, true) is true
      and coalesce(d.is_banned, false) is false
      and (d.ban_until is null or d.ban_until < now())
      and lower(coalesce(nullif(d.car_type, ''), d.vehicle_type, '')) = lower(v_type)
      and st_dwithin(
        st_setsrid(st_makepoint(dl.lng, dl.lat), 4326)::geography,
        o.g,
        max_dist
      )
  )
  select
    c.driver_id,
    c.distance,
    c.distance as dist_meters,
    c.vehicle_type,
    c.vehicle_type as car_type,
    c.full_name,
    c.rating,
    c.total_rides,
    c.last_seen,
    (c.last_seen > now() - interval '2 minutes') as is_working
  from candidates c
  order by c.distance asc, c.last_seen desc
  limit max_drivers;
$$;

grant execute on function public.get_nearest_drivers_v2(
  double precision,
  double precision,
  text,
  integer,
  integer
) to anon, authenticated;

-- Keep the legacy last_updated column used by the deployed PWA while the code
-- is migrated to updated_at. The trigger keeps it fresh for every write.
alter table public.driver_locations
  add column if not exists last_updated timestamptz;

update public.driver_locations
set last_updated = coalesce(updated_at, last_seen, now())
where last_updated is null;

create or replace function public.tracka_set_driver_location_last_updated()
returns trigger
language plpgsql
as $$
begin
  new.last_updated := now();
  return new;
end;
$$;

drop trigger if exists trg_driver_locations_last_updated on public.driver_locations;
create trigger trg_driver_locations_last_updated
before insert or update on public.driver_locations
for each row execute function public.tracka_set_driver_location_last_updated();

-- The RLS policy for drivers already limits updates to the authenticated driver,
-- but the anon/authenticated roles only had SELECT. Grant only the columns the
-- browser needs so drivers cannot self-approve or change their balance.
grant update (fcm_token, last_fcm_sync, phone, travel_notifications_enabled)
  on public.drivers to anon, authenticated;

-- Passengers update phone2 from the settings screen. The old policy used
-- auth.uid(), which is always null for the app's custom session tokens.
drop policy if exists "Customers update own profile" on public.customers;
create policy "Customers update own profile" on public.customers
  for update to anon, authenticated
  using (id = public.get_custom_session_id())
  with check (id = public.get_custom_session_id());

revoke insert, update, delete, truncate, references, trigger
  on public.customers from anon, authenticated;
grant select on public.customers to anon, authenticated;
grant update (phone2, full_name, profile_image_url, preferred_vehicle_type, fcm_token, last_fcm_sync)
  on public.customers to anon, authenticated;

-- Travel-platform pages write requests directly. The policies are already
-- participant-scoped; only the table privileges were missing.
grant insert, update on public.ride_requests to anon, authenticated;
