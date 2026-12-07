-- Phase 12: client reads are participant-only; all ride mutations go through server APIs.
ALTER TABLE public.rides ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE p record;
BEGIN
  FOR p IN
    SELECT policyname FROM pg_policies
    WHERE schemaname='public' AND tablename='rides'
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.rides', p.policyname);
  END LOOP;
END
$$;

CREATE POLICY tracka_internal_ride_read_participants
ON public.rides FOR SELECT TO anon, authenticated
USING (
  passenger_id = public.get_custom_session_id()
  OR driver_id = public.get_custom_session_id()
);

REVOKE ALL PRIVILEGES ON TABLE public.rides FROM PUBLIC, anon, authenticated;
GRANT SELECT (
  id, request_id, passenger_id, driver_id, from_city, to_city,
  vehicle_category, base_price, final_price, notes, status, accepted_at,
  completed_at, created_at, updated_at, amount, pickup_lat, pickup_lng,
  pickup_address, destination_lat, destination_lng, destination_address,
  distance_km, search_started_at, search_ended_at, driver_accepted,
  driver_rejected, notification_sent, notification_id, notification_sent_at,
  driver_accepted_at, driver_rejected_at, estimated_duration_minutes,
  search_radius_used, drivers_found_count, ride_quality_metrics, started_at,
  cancelled_at, commission_amount, total_amount, commission_held,
  commission_held_at, cancellation_reason, alert_opened_by_driver_id
) ON TABLE public.rides TO anon, authenticated;
