-- Keep every vehicle category visible on the request map, even after the
-- passenger selects a category. The selected category now only decides which
-- working drivers turn green (the notification candidates); it no longer hides
-- the other categories.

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
      and s.last_seen is not null
      and s.last_seen >= now() - interval '2 minutes'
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
