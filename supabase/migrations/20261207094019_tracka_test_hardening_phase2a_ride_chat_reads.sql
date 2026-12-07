ALTER TABLE public.rides ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ride_chats ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Enable read access for all users" ON public.rides;
DROP POLICY IF EXISTS "tracka_participants_read_internal_rides" ON public.rides;
CREATE POLICY "tracka_participants_read_internal_rides"
ON public.rides FOR SELECT
USING (
  passenger_id = public.get_custom_session_id()
  OR driver_id = public.get_custom_session_id()
);

DROP POLICY IF EXISTS "tracka_participants_read_ride_chats" ON public.ride_chats;
DROP POLICY IF EXISTS "tracka_participants_insert_ride_chats" ON public.ride_chats;
