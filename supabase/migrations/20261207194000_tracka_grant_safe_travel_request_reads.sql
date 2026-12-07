-- Restore only the non-contact request columns required by participant UI and Realtime.
GRANT SELECT (
  id, customer_id, from_city, to_city, vehicle_category, estimated_price,
  notes, status, driver_id, accepted_at, created_at, updated_at, final_price,
  travel_trip_id, departure_time, commission_status, commission_grace_until,
  contact_revealed
) ON TABLE public.ride_requests TO anon, authenticated;
