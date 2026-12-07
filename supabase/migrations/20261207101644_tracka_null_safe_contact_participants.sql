-- NULL-safe participant checks: NOT IN can evaluate to NULL when a participant ID is NULL.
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
  IF v_user_id IS DISTINCT FROM v_ride.passenger_id
     AND v_user_id IS DISTINCT FROM v_ride.driver_id THEN
    RETURN jsonb_build_object('ok', false, 'error', 'not_ride_participant');
  END IF;
  SELECT * INTO v_driver FROM public.drivers WHERE id = v_ride.driver_id;
  SELECT * INTO v_passenger FROM public.customers WHERE id = v_ride.passenger_id;
  RETURN jsonb_build_object(
    'ok', true, 'ride_id', v_ride.id,
    'passenger', jsonb_build_object('id', v_ride.passenger_id,
      'name', COALESCE(v_ride.passenger_name, v_passenger.full_name),
      'phone', COALESCE(v_ride.passenger_phone, v_passenger.phone), 'phone2', v_passenger.phone2),
    'driver', jsonb_build_object('id', v_ride.driver_id,
      'name', COALESCE(v_ride.driver_name, v_driver.full_name),
      'phone', COALESCE(v_ride.driver_phone, v_driver.phone, v_driver.whatsapp_number),
      'whatsapp_number', v_driver.whatsapp_number, 'car_model', v_driver.car_model,
      'car_color', v_driver.car_color, 'car_type', v_driver.car_type, 'vehicle_type', v_driver.vehicle_type)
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
  IF NOT FOUND OR
     (v_user_id IS DISTINCT FROM v_trip.passenger_id
      AND v_user_id IS DISTINCT FROM v_trip.driver_id) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'not_trip_participant');
  END IF;
  IF v_trip.ride_request_id IS NOT NULL THEN
    SELECT * INTO v_request FROM public.ride_requests WHERE id = v_trip.ride_request_id;
  END IF;
  IF NOT (COALESCE(v_trip.contact_revealed, false)
      OR v_trip.commission_status = 'held'
      OR COALESCE(v_request.contact_revealed, false)
      OR v_request.commission_status = 'held') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'contact_not_revealed');
  END IF;
  SELECT * INTO v_driver FROM public.drivers WHERE id = v_trip.driver_id;
  SELECT * INTO v_passenger FROM public.customers WHERE id = v_trip.passenger_id;
  RETURN jsonb_build_object(
    'ok', true, 'trip_id', v_trip.id,
    'passenger', jsonb_build_object('id', v_trip.passenger_id, 'name', v_passenger.full_name,
      'phone', v_passenger.phone, 'phone2', v_passenger.phone2),
    'driver', jsonb_build_object('id', v_trip.driver_id, 'name', v_driver.full_name,
      'phone', COALESCE(v_driver.phone, v_driver.whatsapp_number),
      'whatsapp_number', v_driver.whatsapp_number, 'car_model', v_driver.car_model,
      'car_color', v_driver.car_color, 'car_type', v_driver.car_type, 'vehicle_type', v_driver.vehicle_type)
  );
END
$function$;
