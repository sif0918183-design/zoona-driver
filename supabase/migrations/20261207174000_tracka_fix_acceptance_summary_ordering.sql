-- Use columns that exist in ride_driver_acceptances when ordering a driver's latest status.
CREATE OR REPLACE FUNCTION public.get_ride_acceptance_summary(p_ride_id uuid)
RETURNS TABLE(accepted_count integer, my_status text)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO public, pg_temp
AS $function$
DECLARE v_driver_id uuid;
BEGIN
  v_driver_id := public.get_custom_session_id();
  IF v_driver_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.drivers d
    WHERE d.id = v_driver_id AND d.is_active = true
      AND d.is_approved = true AND COALESCE(d.is_banned, false) = false
  ) THEN
    RETURN;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.ride_requests rr
    WHERE rr.id = p_ride_id AND rr.status = 'pending'
  ) THEN
    RETURN;
  END IF;
  RETURN QUERY
  SELECT
    count(*) FILTER (WHERE a.status = 'accepted')::integer,
    (SELECT a2.status::text FROM public.ride_driver_acceptances a2
     WHERE a2.ride_id = p_ride_id AND a2.driver_id = v_driver_id
     ORDER BY a2.accepted_at DESC NULLS LAST, a2.created_at DESC NULLS LAST LIMIT 1)
  FROM public.ride_driver_acceptances a
  WHERE a.ride_id = p_ride_id;
END
$function$;
