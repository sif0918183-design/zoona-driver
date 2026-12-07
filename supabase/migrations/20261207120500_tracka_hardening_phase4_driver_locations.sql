-- Phase 4: limit raw driver location rows to the owning driver and their active passenger.
ALTER TABLE public.driver_locations ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE p record;
BEGIN
  FOR p IN
    SELECT policyname FROM pg_policies
    WHERE schemaname='public' AND tablename='driver_locations'
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.driver_locations', p.policyname);
  END LOOP;
END
$$;

CREATE POLICY tracka_driver_location_read_own_or_active_passenger
ON public.driver_locations FOR SELECT TO anon, authenticated
USING (
  driver_id = public.get_custom_session_id()
  OR EXISTS (
    SELECT 1 FROM public.rides r
    WHERE r.driver_id = driver_locations.driver_id
      AND r.passenger_id = public.get_custom_session_id()
      AND r.status IN ('accepted','arrived','ongoing','in_progress','started')
  )
);

CREATE POLICY tracka_driver_location_insert_own
ON public.driver_locations FOR INSERT TO anon, authenticated
WITH CHECK (driver_id = public.get_custom_session_id());

CREATE POLICY tracka_driver_location_update_own
ON public.driver_locations FOR UPDATE TO anon, authenticated
USING (driver_id = public.get_custom_session_id())
WITH CHECK (driver_id = public.get_custom_session_id());

REVOKE DELETE, TRUNCATE, REFERENCES, TRIGGER
ON TABLE public.driver_locations FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE public.driver_locations TO anon, authenticated;
