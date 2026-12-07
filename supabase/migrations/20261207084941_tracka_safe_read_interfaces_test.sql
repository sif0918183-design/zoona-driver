-- Tracka security test: expose only non-sensitive driver profile fields.
CREATE OR REPLACE VIEW public.driver_public_profiles
WITH (security_invoker = true) AS
SELECT id, full_name, car_type, car_model, car_color, vehicle_type,
       rating, total_rides, profile_image_url, is_online, is_available, last_seen
FROM public.drivers
WHERE is_active = true
  AND is_approved = true
  AND COALESCE(is_banned, false) = false
  AND is_online = true
  AND is_available = true
  AND last_seen > now() - interval '60 minutes';

REVOKE ALL ON public.driver_public_profiles FROM PUBLIC;
GRANT SELECT ON public.driver_public_profiles TO anon, authenticated;

CREATE OR REPLACE FUNCTION public.get_nearby_drivers_public(
  p_lat double precision,
  p_lng double precision,
  p_radius_km double precision,
  p_vehicle_type text DEFAULT NULL,
  p_limit integer DEFAULT 50
)
RETURNS TABLE(
  driver_id uuid, full_name text, car_type text, car_model text,
  car_color text, vehicle_type text, rating numeric, total_rides integer,
  profile_image_url text, lat double precision, lng double precision,
  distance_km double precision
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
  SELECT d.id, d.full_name, d.car_type, d.car_model, d.car_color,
         d.vehicle_type, d.rating, d.total_rides, d.profile_image_url,
         l.lat, l.lng,
         ST_Distance(
           ST_SetSRID(ST_MakePoint(l.lng, l.lat), 4326)::geography,
           ST_SetSRID(ST_MakePoint(p_lng, p_lat), 4326)::geography
         ) / 1000.0
  FROM public.drivers d
  JOIN public.driver_locations l ON l.driver_id = d.id
  WHERE p_lat BETWEEN -90 AND 90
    AND p_lng BETWEEN -180 AND 180
    AND p_radius_km > 0 AND p_radius_km <= 100
    AND p_limit BETWEEN 1 AND 100
    AND d.is_active = true AND d.is_approved = true
    AND COALESCE(d.is_banned, false) = false
    AND d.is_online = true AND d.is_available = true
    AND l.is_online = true AND l.is_available = true
    AND l.last_seen > now() - interval '60 minutes'
    AND (p_vehicle_type IS NULL OR
         lower(COALESCE(d.car_type, d.vehicle_type, '')) = lower(p_vehicle_type))
    AND ST_DWithin(
      ST_SetSRID(ST_MakePoint(l.lng, l.lat), 4326)::geography,
      ST_SetSRID(ST_MakePoint(p_lng, p_lat), 4326)::geography,
      p_radius_km * 1000
    )
  ORDER BY ST_Distance(
    ST_SetSRID(ST_MakePoint(l.lng, l.lat), 4326)::geography,
    ST_SetSRID(ST_MakePoint(p_lng, p_lat), 4326)::geography
  )
  LIMIT p_limit
$function$;

CREATE OR REPLACE FUNCTION public.get_active_internal_ride_contacts(p_ride_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_user_id uuid;
  v_ride public.rides%rowtype;
  v_driver public.drivers%rowtype;
  v_passenger public.customers%rowtype;
BEGIN
  v_user_id := public.get_custom_session_id();
  IF v_user_id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'unauthorized');
  END IF;

  SELECT * INTO v_ride FROM public.rides WHERE id = p_ride_id;
  IF NOT FOUND OR v_ride.status NOT IN ('accepted','arrived','ongoing','in_progress','started') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'active_ride_not_found');
  END IF;

  IF v_user_id NOT IN (v_ride.passenger_id, v_ride.driver_id) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'not_ride_participant');
  END IF;

  SELECT * INTO v_driver FROM public.drivers WHERE id = v_ride.driver_id;
  SELECT * INTO v_passenger FROM public.customers WHERE id = v_ride.passenger_id;

  RETURN jsonb_build_object(
    'ok', true, 'ride_id', v_ride.id,
    'passenger', jsonb_build_object(
      'id', v_ride.passenger_id,
      'name', COALESCE(v_ride.passenger_name, v_passenger.full_name),
      'phone', COALESCE(v_ride.passenger_phone, v_passenger.phone),
      'phone2', v_passenger.phone2
    ),
    'driver', jsonb_build_object(
      'id', v_ride.driver_id,
      'name', COALESCE(v_ride.driver_name, v_driver.full_name),
      'phone', COALESCE(v_ride.driver_phone, v_driver.phone, v_driver.whatsapp_number),
      'whatsapp_number', v_driver.whatsapp_number,
      'car_model', v_driver.car_model,
      'car_color', v_driver.car_color,
      'car_type', v_driver.car_type,
      'vehicle_type', v_driver.vehicle_type
    )
  );
END
$function$;

CREATE OR REPLACE FUNCTION public.get_travel_trip_contact_details(p_trip_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_user_id uuid;
  v_trip public.travel_trips%rowtype;
  v_request public.ride_requests%rowtype;
  v_driver public.drivers%rowtype;
  v_passenger public.customers%rowtype;
BEGIN
  v_user_id := public.get_custom_session_id();
  IF v_user_id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'unauthorized');
  END IF;

  SELECT * INTO v_trip FROM public.travel_trips WHERE id = p_trip_id;
  IF NOT FOUND OR v_user_id NOT IN (v_trip.passenger_id, v_trip.driver_id) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'not_trip_participant');
  END IF;

  IF v_trip.ride_request_id IS NOT NULL THEN
    SELECT * INTO v_request FROM public.ride_requests WHERE id = v_trip.ride_request_id;
  END IF;

  IF NOT (
    COALESCE(v_trip.contact_revealed, false)
    OR v_trip.commission_status = 'held'
    OR COALESCE(v_request.contact_revealed, false)
    OR v_request.commission_status = 'held'
  ) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'contact_not_revealed');
  END IF;

  SELECT * INTO v_driver FROM public.drivers WHERE id = v_trip.driver_id;
  SELECT * INTO v_passenger FROM public.customers WHERE id = v_trip.passenger_id;

  RETURN jsonb_build_object(
    'ok', true, 'trip_id', v_trip.id,
    'passenger', jsonb_build_object(
      'id', v_trip.passenger_id, 'name', v_passenger.full_name,
      'phone', v_passenger.phone, 'phone2', v_passenger.phone2
    ),
    'driver', jsonb_build_object(
      'id', v_trip.driver_id, 'name', v_driver.full_name,
      'phone', COALESCE(v_driver.phone, v_driver.whatsapp_number),
      'whatsapp_number', v_driver.whatsapp_number,
      'car_model', v_driver.car_model, 'car_color', v_driver.car_color,
      'car_type', v_driver.car_type, 'vehicle_type', v_driver.vehicle_type
    )
  );
END
$function$;

REVOKE ALL ON FUNCTION public.get_nearby_drivers_public(double precision,double precision,double precision,text,integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.get_active_internal_ride_contacts(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.get_travel_trip_contact_details(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_nearby_drivers_public(double precision,double precision,double precision,text,integer) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_active_internal_ride_contacts(uuid) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_travel_trip_contact_details(uuid) TO anon, authenticated;
