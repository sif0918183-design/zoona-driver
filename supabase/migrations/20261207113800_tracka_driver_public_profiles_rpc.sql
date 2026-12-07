-- Replace the SECURITY DEFINER view with a narrowly scoped RPC.
DROP VIEW IF EXISTS public.driver_public_profiles;

CREATE OR REPLACE FUNCTION public.get_public_driver_profiles(p_driver_ids uuid[])
RETURNS TABLE(
  id uuid,
  full_name text,
  car_type text,
  car_model text,
  car_color text,
  vehicle_type text,
  rating numeric,
  total_rides integer,
  profile_image_url text,
  is_online boolean,
  is_available boolean
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
BEGIN
  IF p_driver_ids IS NULL OR cardinality(p_driver_ids) = 0
     OR cardinality(p_driver_ids) > 100 THEN
    RETURN;
  END IF;

  RETURN QUERY
  SELECT d.id, d.full_name, d.car_type, d.car_model, d.car_color,
         d.vehicle_type, d.rating, d.total_rides, d.profile_image_url,
         d.is_online, d.is_available
  FROM public.drivers d
  WHERE d.id = ANY(p_driver_ids)
    AND d.is_active = true
    AND d.is_approved = true
    AND COALESCE(d.is_banned, false) = false;
END
$function$;

REVOKE ALL ON FUNCTION public.get_public_driver_profiles(uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_public_driver_profiles(uuid[]) TO anon, authenticated;
