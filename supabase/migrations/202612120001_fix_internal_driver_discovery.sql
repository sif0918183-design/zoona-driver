-- Repair internal-ride nearby-driver discovery without changing table data or RLS.
-- Uses the location row as the live online/availability source of truth.
CREATE OR REPLACE FUNCTION public.get_nearest_drivers_v2(
  lat double precision,
  lng double precision,
  v_type text,
  max_dist integer DEFAULT 10000,
  max_drivers integer DEFAULT 5
)
RETURNS TABLE (
  driver_id uuid,
  distance double precision,
  vehicle_type text
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $function$
DECLARE
  normalized_type text := lower(trim($3));
BEGIN
  IF $1 IS NULL OR $2 IS NULL
     OR $1 < -90 OR $1 > 90
     OR $2 < -180 OR $2 > 180
     OR normalized_type IS NULL OR normalized_type = ''
     OR $4 IS NULL OR $4 < 1 OR $4 > 100000
     OR $5 IS NULL OR $5 < 1 OR $5 > 50 THEN
    RETURN;
  END IF;

  RETURN QUERY
  SELECT
    dl.driver_id,
    ST_Distance(
      ST_SetSRID(ST_MakePoint(dl.lng, dl.lat), 4326)::geography,
      ST_SetSRID(ST_MakePoint($2, $1), 4326)::geography
    ) AS distance,
    COALESCE(
      NULLIF(lower(trim(dl.car_type)), ''),
      NULLIF(lower(trim(d.car_type)), ''),
      NULLIF(lower(trim(d.vehicle_type)), '')
    ) AS vehicle_type
  FROM public.driver_locations AS dl
  JOIN public.drivers AS d ON d.id = dl.driver_id
  WHERE dl.lat BETWEEN -90 AND 90
    AND dl.lng BETWEEN -180 AND 180
    AND dl.is_online IS TRUE
    AND dl.is_available IS TRUE
    AND d.is_active IS TRUE
    AND d.is_approved IS TRUE
    AND COALESCE(d.is_banned, false) IS FALSE
    AND dl.last_seen > now() - interval '60 minutes'
    AND COALESCE(
      NULLIF(lower(trim(dl.car_type)), ''),
      NULLIF(lower(trim(d.car_type)), ''),
      NULLIF(lower(trim(d.vehicle_type)), '')
    ) = normalized_type
    AND ST_DWithin(
      ST_SetSRID(ST_MakePoint(dl.lng, dl.lat), 4326)::geography,
      ST_SetSRID(ST_MakePoint($2, $1), 4326)::geography,
      $4
    )
  ORDER BY distance ASC
  LIMIT $5;
END;
$function$;

-- Existing EXECUTE grants are intentionally preserved by CREATE OR REPLACE.
