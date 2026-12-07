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
  IF lat IS NULL OR lng IS NULL
     OR lat < -90 OR lat > 90 OR lng < -180 OR lng > 180
     OR v_type IS NULL OR length(trim(v_type)) = 0
     OR max_dist IS NULL OR max_dist < 1 OR max_dist > 100000
     OR max_drivers IS NULL OR max_drivers < 1 OR max_drivers > 50 THEN
    RETURN;
  END IF;

  RETURN QUERY
  SELECT dl.driver_id,
         ST_Distance(dl.location, ST_SetSRID(ST_MakePoint(lng, lat), 4326)::geography) AS distance,
         d.vehicle_type
  FROM public.driver_locations dl
  JOIN public.drivers d ON d.id = dl.driver_id
  WHERE dl.is_online = true AND dl.is_available = true
    AND d.is_online = true AND d.is_available = true
    AND d.is_active = true AND d.is_approved = true
    AND COALESCE(d.is_banned, false) = false
    AND dl.last_seen > now() - interval '60 minutes'
    AND lower(d.vehicle_type) = lower(trim(v_type))
    AND ST_DWithin(
      dl.location,
      ST_SetSRID(ST_MakePoint(lng, lat), 4326)::geography,
      max_dist
    )
  ORDER BY distance ASC
  LIMIT max_drivers;
END
$function$;

REVOKE ALL ON FUNCTION public.get_nearest_drivers_v2(double precision,double precision,text,integer,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_nearest_drivers_v2(double precision,double precision,text,integer,integer) TO anon, authenticated, service_role;
