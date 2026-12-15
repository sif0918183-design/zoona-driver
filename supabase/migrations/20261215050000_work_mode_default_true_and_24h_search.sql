-- Work mode is the canonical driver switch and defaults to enabled.
-- Existing drivers are enabled now; new drivers inherit true unless they
-- explicitly change the switch themselves.
alter table public.drivers
  alter column work_mode set default true;

update public.drivers
   set work_mode = true,
       work_mode_updated_at = now()
 where work_mode is distinct from true;

-- Dispatch search: work_mode + no live internal ride + a location from the
-- last 24 hours. The window is intentionally wider while the active-driver
-- count is low and can be tightened again later.
create or replace function public.get_nearest_drivers_v2(
  lat double precision,
  lng double precision,
  v_type text,
  max_dist integer default 10000,
  max_drivers integer default 5
)
returns table(
  driver_id uuid,
  distance double precision,
  dist_meters double precision,
  vehicle_type text,
  car_type text,
  full_name text,
  rating numeric,
  total_rides integer,
  last_seen timestamp with time zone,
  is_working boolean
)
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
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
    where (coalesce(d.work_mode, false) is true or (coalesce(dl.is_online, false) is true and dl.last_seen >= now() - interval '24 hours'))
      and dl.lat is not null
      and dl.lng is not null
      and dl.last_seen >= now() - interval '24 hours'
      and coalesce(d.is_active, false) is true
      and coalesce(d.is_approved, true) is true
      and coalesce(d.is_banned, false) is false
      and (d.ban_until is null or d.ban_until < now())
      and d.fcm_token is not null
      and d.fcm_token <> ''
      and d.fcm_token <> 'false'
      and not public.driver_has_active_internal_ride(d.id)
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
$function$;

-- Keep the passenger map's legacy-online fallback aligned with dispatch.
create or replace function public.get_nearby_driver_map_locations_v2(
  p_lat double precision,
  p_lng double precision,
  p_radius_m integer default 30000,
  p_limit integer default 200,
  p_car_type text default null
)
returns table(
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
set search_path to 'public', 'extensions', 'pg_temp'
as $function$
  with origin as (
    select st_setsrid(st_makepoint(p_lng, p_lat), 4326)::geography as g
  ),
  saved_locations as (
    select
      dl.driver_id,
      dl.lat,
      dl.lng,
      coalesce(nullif(d.car_type, ''), d.vehicle_type, '') as car_type,
      (coalesce(d.work_mode, false) or (coalesce(dl.is_online, false) and dl.last_seen >= now() - interval '24 hours')) as is_working,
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
    s.is_working,
    s.distance_m
  from saved_locations s
  order by s.distance_m asc
  limit least(greatest(coalesce(p_limit, 200), 1), 200);
$function$;

grant execute on function public.get_nearest_drivers_v2(
  double precision,
  double precision,
  text,
  integer,
  integer
) to anon, authenticated;

grant execute on function public.get_nearby_driver_map_locations_v2(
  double precision,
  double precision,
  integer,
  integer,
  text
) to anon, authenticated;
