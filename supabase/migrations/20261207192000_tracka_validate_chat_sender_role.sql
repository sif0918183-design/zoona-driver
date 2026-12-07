DROP POLICY IF EXISTS tracka_participants_insert_ride_chats ON public.ride_chats;
CREATE POLICY tracka_participants_insert_ride_chats
ON public.ride_chats FOR INSERT TO anon, authenticated
WITH CHECK (
  sender_id = public.get_custom_session_id()
  AND (
    (sender_type = 'driver' AND EXISTS (
      SELECT 1 FROM public.drivers d WHERE d.id = public.get_custom_session_id()
    ))
    OR
    (sender_type = 'passenger' AND EXISTS (
      SELECT 1 FROM public.customers c WHERE c.id = public.get_custom_session_id()
    ))
  )
  AND (
    EXISTS (
      SELECT 1 FROM public.ride_requests rr
      WHERE rr.id = ride_chats.ride_id
        AND (rr.customer_id = public.get_custom_session_id() OR rr.driver_id = public.get_custom_session_id())
    )
    OR EXISTS (
      SELECT 1 FROM public.ride_driver_acceptances a
      WHERE a.ride_id = ride_chats.ride_id
        AND a.driver_id = public.get_custom_session_id()
        AND a.status = 'accepted'
    )
  )
);
