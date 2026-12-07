-- TRUNCATE bypasses row-level security, so client roles must not hold this privilege.
REVOKE TRUNCATE, REFERENCES, TRIGGER
ON TABLE public.rides, public.ride_chats, public.drivers,
          public.ride_requests, public.driver_locations
FROM anon, authenticated;
