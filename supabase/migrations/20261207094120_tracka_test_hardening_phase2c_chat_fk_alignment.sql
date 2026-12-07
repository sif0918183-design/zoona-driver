-- ride_chats.ride_id references ride_requests.id in the current schema.
DROP POLICY IF EXISTS "tracka_participants_read_ride_chats" ON public.ride_chats;
DROP POLICY IF EXISTS "tracka_participants_insert_ride_chats" ON public.ride_chats;

CREATE POLICY "tracka_participants_read_ride_chats"
ON public.ride_chats FOR SELECT
USING (
  EXISTS (
    SELECT 1
    FROM public.ride_requests rr
    WHERE rr.id = ride_chats.ride_id
      AND (
        public.get_custom_session_id() = rr.customer_id
        OR public.get_custom_session_id() = rr.driver_id
      )
  )
);

CREATE POLICY "tracka_participants_insert_ride_chats"
ON public.ride_chats FOR INSERT
WITH CHECK (
  sender_id = public.get_custom_session_id()
  AND EXISTS (
    SELECT 1
    FROM public.ride_requests rr
    WHERE rr.id = ride_chats.ride_id
      AND (
        public.get_custom_session_id() = rr.customer_id
        OR public.get_custom_session_id() = rr.driver_id
      )
  )
);
