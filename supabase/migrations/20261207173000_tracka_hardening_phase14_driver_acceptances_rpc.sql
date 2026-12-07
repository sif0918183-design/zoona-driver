CREATE OR REPLACE FUNCTION public.get_my_driver_acceptances()
RETURNS TABLE(
  acceptance_id uuid,
  ride_id uuid,
  driver_id uuid,
  acceptance_status text,
  accepted_at timestamptz,
  customer_id uuid,
  passenger_name text,
  from_city text,
  to_city text,
  estimated_price integer,
  notes text,
  request_status text,
  request_driver_id uuid,
  created_at timestamptz,
  commission_status text,
  contact_revealed boolean,
  departure_time timestamptz
)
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

  RETURN QUERY
  SELECT a.id, a.ride_id, a.driver_id, a.status::text, a.accepted_at,
    rr.customer_id,
    CASE WHEN COALESCE(rr.contact_revealed, false) OR rr.commission_status = 'held'
         THEN rr.passenger_name ELSE NULL END,
    rr.from_city, rr.to_city, rr.estimated_price, rr.notes, rr.status,
    rr.driver_id, rr.created_at, rr.commission_status,
    COALESCE(rr.contact_revealed, false), rr.departure_time
  FROM public.ride_driver_acceptances a
  JOIN public.ride_requests rr ON rr.id = a.ride_id
  WHERE a.driver_id = v_driver_id
  ORDER BY a.accepted_at DESC NULLS LAST;
END
$function$;

REVOKE ALL ON FUNCTION public.get_my_driver_acceptances() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_my_driver_acceptances() TO anon, authenticated, service_role;
