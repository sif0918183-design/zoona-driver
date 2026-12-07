-- Match the production Realtime channels while publishing only non-contact columns.
-- Do not publish drivers: its production publication currently contains passwords,
-- phone numbers, balances, FCM tokens and identity documents.
ALTER PUBLICATION supabase_realtime ADD TABLE
  public.driver_locations (
    id, driver_id, lat, lng, accuracy, heading, speed, altitude,
    is_online, is_available, is_in_ride, car_type, car_model, car_color,
    plate_number, current_ride_id, work_session_started_at, created_at,
    updated_at, last_seen
  ),
  public.ride_requests (
    id, customer_id, from_city, to_city, vehicle_category, estimated_price,
    notes, status, driver_id, accepted_at, created_at, updated_at, final_price,
    travel_trip_id, departure_time, commission_status, commission_grace_until,
    contact_revealed
  ),
  public.travel_trips (
    id, ride_request_id, passenger_id, driver_id, from_city, to_city,
    vehicle_category, final_price, status, commission_deducted, commission_amount,
    driver_arrival_confirmed_at, trip_started_at, trip_completed_at,
    cancelled_by, cancelled_at, cancellation_reason, created_at, updated_at,
    departure_time, commission_status, commission_grace_until, contact_revealed,
    car_model, car_type
  ),
  public.user_message_reads (
    id, user_id, chat_id, last_read_message_id, updated_at, created_at
  );
