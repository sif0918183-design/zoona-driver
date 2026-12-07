-- Restrict SECURITY DEFINER RPC execution to server-only unless explicitly needed by the custom-session client.
DO $$
DECLARE f record;
BEGIN
  FOR f IN
    SELECT p.oid::regprocedure AS signature
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.prosecdef = true
      AND NOT EXISTS (
        SELECT 1 FROM pg_depend d
        WHERE d.classid = 'pg_proc'::regclass
          AND d.objid = p.oid
          AND d.deptype = 'e'
      )
  LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, anon, authenticated', f.signature);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', f.signature);
  END LOOP;
END
$$;

GRANT EXECUTE ON FUNCTION public.get_custom_session_id() TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_nearest_drivers_v2(double precision,double precision,text,integer,integer) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_nearby_drivers_public(double precision,double precision,double precision,text,integer) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_public_driver_profiles(uuid[]) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_pending_travel_requests(integer) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_active_internal_ride_contacts(uuid) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_travel_trip_contact_details(uuid) TO anon, authenticated;
