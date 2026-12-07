-- Phase 3: protect driver records with session-bound RLS.
ALTER TABLE public.drivers ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE p record;
BEGIN
  FOR p IN
    SELECT policyname FROM pg_policies
    WHERE schemaname='public' AND tablename='drivers'
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.drivers', p.policyname);
  END LOOP;
END
$$;

CREATE POLICY tracka_driver_read_own_record
ON public.drivers FOR SELECT TO anon, authenticated
USING (id = public.get_custom_session_id());

CREATE POLICY tracka_driver_update_own_record
ON public.drivers FOR UPDATE TO anon, authenticated
USING (id = public.get_custom_session_id())
WITH CHECK (id = public.get_custom_session_id());

REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER
ON TABLE public.drivers FROM anon, authenticated;
GRANT SELECT ON TABLE public.drivers TO anon, authenticated;
GRANT UPDATE (
  phone, fcm_token, last_fcm_sync, push_subscription,
  travel_notifications_enabled
) ON TABLE public.drivers TO anon, authenticated;

-- Deliberately owner-executed: exposes only the view's approved public columns.
ALTER VIEW public.driver_public_profiles SET (security_invoker = false);
REVOKE ALL ON public.driver_public_profiles FROM PUBLIC;
GRANT SELECT ON public.driver_public_profiles TO anon, authenticated;
