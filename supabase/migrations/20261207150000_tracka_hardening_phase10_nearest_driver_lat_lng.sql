-- Use the canonical lat/lng columns; the test copy's location_point default was intentionally omitted.
CREATE OR REPLACE FUNCTION public.get_nearest_drivers_v2(
  lat double precision,
  lng double precision,
  v_type text,
  max_dist integer DEFAULT 10000,
  max_drivers integer DEFAULT 5
)
RETURNS TABLE(driver_id uuid, distance double precision, vehicle_type text)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
BEGIN
  IF $1 IS NULL OR $2 IS NULL
     OR $1 < -90 OR $1 > 90 OR $2 < -180 OR $2 > 180
     OR $3 IS NULL OR length(trim($3)) = 0
     OR $4 IS NULL OR $4 < 1 OR $4 > 100000
     OR $5 IS NULL OR $5 < 1 OR $5 > 50 THEN
    RETURN;
  END IF;

  RETURN QUERY
  SELECT dl.driver_id,
         ST_Distance(
           ST_SetSRID(ST_MakePoint(dl.lng, dl.lat), 4326)::geography,
           ST_SetSRID(ST_MakePoint($2, $1), 4326)::geography
         ) AS distance,
         d.vehicle_type
  FROM public.driver_locations dl
  JOIN public.drivers d ON d.id = dl.driver_id
  WHERE dl.lat BETWEEN -90 AND 90
    AND dl.lng BETWEEN -180 AND 180
    AND dl.is_online = true AND dl.is_available = true
    AND d.is_online = true AND d.is_available = true
    AND d.is_active = true AND d.is_approved = true
    AND COALESCE(d.is_banned, false) = false
    AND dl.last_seen > now() - interval '60 minutes'
    AND lower(d.vehicle_type) = lower(trim($3))
    AND ST_DWithin(
      ST_SetSRID(ST_MakePoint(dl.lng, dl.lat), 4326)::geography,
      ST_SetSRID(ST_MakePoint($2, $1), 4326)::geography,
      $4
    )
  ORDER BY distance ASC
  LIMIT $5;
END
$function$;
