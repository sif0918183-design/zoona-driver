-- Hide both party names from direct ride_requests table reads.
REVOKE SELECT (passenger_name, driver_name)
ON TABLE public.ride_requests FROM PUBLIC, anon, authenticated;

-- Pending driver offers must not reveal passenger identity before commission.
CREATE OR REPLACE FUNCTION public.get_pending_travel_requests(p_limit integer DEFAULT 100)
RETURNS TABLE(
  id uuid, customer_id uuid, passenger_name text, from_city text, to_city text,
  vehicle_category text, estimated_price integer, notes text, status text,
  driver_id uuid, driver_name text, accepted_at timestamptz, created_at timestamptz,
  updated_at timestamptz, final_price numeric, travel_trip_id uuid,
  departure_time timestamptz, commission_status text,
  commission_grace_until timestamptz, contact_revealed boolean
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO public, pg_temp
AS $function$
DECLARE v_driver_id uuid;
BEGIN
  v_driver_id := public.get_custom_session_id();
  IF v_driver_id IS NULL OR p_limit IS NULL OR p_limit < 1 OR p_limit > 100 THEN RETURN; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.drivers d
    WHERE d.id = v_driver_id AND d.is_active = true
      AND d.is_approved = true AND COALESCE(d.is_banned, false) = false
  ) THEN RETURN; END IF;
  RETURN QUERY
  SELECT rr.id, rr.customer_id, NULL::text, rr.from_city, rr.to_city,
         rr.vehicle_category, rr.estimated_price, rr.notes, rr.status,
         rr.driver_id, NULL::text, rr.accepted_at, rr.created_at,
         rr.updated_at, rr.final_price, rr.travel_trip_id, rr.departure_time,
         rr.commission_status, rr.commission_grace_until, rr.contact_revealed
  FROM public.ride_requests rr
  WHERE rr.status = 'pending'
  ORDER BY rr.created_at DESC
  LIMIT p_limit;
END
$function$;
REVOKE ALL ON FUNCTION public.get_pending_travel_requests(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_pending_travel_requests(integer) TO anon, authenticated, service_role;
