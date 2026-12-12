-- Driver work-mode expiry.
-- A driver who explicitly activates work mode stays eligible for requests until
-- online_until, even if the app is closed and the heartbeat stops. The 2-minute
-- freshness rule still applies when online_until is null or expired.

alter table public.driver_locations
    add column if not exists online_until timestamptz;

grant select (online_until), insert (online_until), update (online_until)
    on public.driver_locations to anon, authenticated;

insert into public.system_settings (key, value, is_public, category)
values ('driver_work_mode_duration_hours', '8', true, 'driver')
on conflict (key) do nothing;

drop policy if exists "Public read safe settings" on public.system_settings;
create policy "Public read safe settings" on public.system_settings
    for select to anon, authenticated
    using (
        key not ilike '%passcode%'
        and key not ilike '%secret%'
        and (
            is_public = true
            or key = any (array[
                'instant_vehicle_prices',
                'travel_price_per_km',
                'platform_name',
                'service_fee_percentage',
                'max_wait_time_minutes',
                'enable_chat',
                'enable_whatsapp',
                'driver_work_mode_duration_hours'
            ])
        )
    );

create or replace function public.get_nearest_drivers_v2(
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
      dl.online_until,
      coalesce(nullif(d.car_type, ''), d.vehicle_type, '') as vehicle_type,
      st_distance(
        st_setsrid(st_makepoint(dl.lng, dl.lat), 4326)::geography,
        o.g
      ) as distance
    from public.driver_locations dl
    join public.drivers d on d.id = dl.driver_id
    cross join origin o
    where dl.is_online is true
      and coalesce(dl.is_available, false) is true
      and dl.lat is not null
      and dl.lng is not null
      and (
        dl.last_seen >= now() - interval '2 minutes'
        or dl.online_until > now()
      )
      and coalesce(d.is_active, false) is true
      and coalesce(d.is_approved, true) is true
      and coalesce(d.is_banned, false) is false
      and (d.ban_until is null or d.ban_until < now())
      and d.fcm_token is not null
      and d.fcm_token <> ''
      and d.fcm_token <> 'false'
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
    true as is_working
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

create or replace function public.get_nearby_driver_map_locations_v2(
  p_lat double precision,
  p_lng double precision,
  p_radius_m integer default 30000,
  p_limit integer default 200,
  p_car_type text default null
)
returns table (
  driver_id uuid,
  lat double precision,
  lng double precision,
  car_type text,
  is_working boolean,
  distance_m double precision
)
language sql
stable
security definer
set search_path = public, extensions, pg_temp
as $$
  with origin as (
    select st_setsrid(st_makepoint(p_lng, p_lat), 4326)::geography as g
  ),
  saved_locations as (
    select
      dl.driver_id,
      dl.lat,
      dl.lng,
      coalesce(nullif(d.car_type, ''), d.vehicle_type, '') as car_type,
      dl.is_online,
      coalesce(dl.is_available, false) as is_available,
      dl.last_seen,
      dl.online_until,
      coalesce(d.is_active, false) as is_active,
      coalesce(d.is_approved, true) as is_approved,
      coalesce(d.is_banned, false) as is_banned,
      d.ban_until,
      d.fcm_token,
      st_distance(
        st_setsrid(st_makepoint(dl.lng, dl.lat), 4326)::geography,
        o.g
      ) as distance_m
    from public.driver_locations dl
    join public.drivers d on d.id = dl.driver_id
    cross join origin o
    where exists (
        select 1
        from public.customers c
        where c.id = public.get_custom_session_id()
      )
      and p_lat between -90 and 90
      and p_lng between -180 and 180
      and p_radius_m between 1000 and 30000
      and dl.lat is not null
      and dl.lng is not null
      and st_dwithin(
        st_setsrid(st_makepoint(dl.lng, dl.lat), 4326)::geography,
        o.g,
        p_radius_m
      )
  )
  select
    s.driver_id,
    s.lat,
    s.lng,
    s.car_type,
    (
      s.is_online is true
      and s.is_available is true
      and (
        (s.last_seen is not null and s.last_seen >= now() - interval '2 minutes')
        or s.online_until > now()
      )
      and s.is_active is true
      and s.is_approved is true
      and s.is_banned is false
      and (s.ban_until is null or s.ban_until < now())
      and s.fcm_token is not null
      and s.fcm_token <> ''
      and s.fcm_token <> 'false'
      and (p_car_type is null or p_car_type = '' or lower(s.car_type) = lower(p_car_type))
    ) as is_working,
    s.distance_m
  from saved_locations s
  order by s.distance_m asc
  limit least(greatest(coalesce(p_limit, 200), 1), 200);
$$;

grant execute on function public.get_nearby_driver_map_locations_v2(
  double precision,
  double precision,
  integer,
  integer,
  text
) to anon, authenticated;

notify pgrst, 'reload schema';
