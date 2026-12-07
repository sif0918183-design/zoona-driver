-- Internal logs and financial history are server-only.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'activity_logs','api_debug_logs','notification_logs',
    'driver_availability_log','driver_transactions','driver_notifications'
  ] LOOP
    IF to_regclass('public.' || t) IS NOT NULL THEN
      EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
      EXECUTE format('REVOKE ALL PRIVILEGES ON TABLE public.%I FROM anon, authenticated', t);
      EXECUTE format('GRANT ALL PRIVILEGES ON TABLE public.%I TO service_role', t);
    END IF;
  END LOOP;
END
$$;

-- Administrative statistics views are not client-facing.
REVOKE ALL ON public.active_driver_trips FROM anon, authenticated;
REVOKE ALL ON public.active_passenger_trips FROM anon, authenticated;
REVOKE ALL ON public.driver_search_stats FROM anon, authenticated;
REVOKE ALL ON public.notification_stats FROM anon, authenticated;

-- Catalog data remains readable but cannot be modified by public clients.
ALTER TABLE public.cities ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.vehicle_categories ENABLE ROW LEVEL SECURITY;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER
  ON TABLE public.cities, public.vehicle_categories FROM anon, authenticated;
GRANT SELECT ON TABLE public.cities, public.vehicle_categories TO anon, authenticated;

-- Financial transaction history is read-only to clients; row visibility remains governed by RLS.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER
  ON TABLE public.balance_transactions FROM anon, authenticated;
GRANT SELECT ON TABLE public.balance_transactions TO anon, authenticated;
