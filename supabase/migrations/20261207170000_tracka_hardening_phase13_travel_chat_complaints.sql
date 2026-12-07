-- Phase 13: harden travel workflow, chat metadata, complaints and server-owned logs.

ALTER TABLE public.travel_trips ENABLE ROW LEVEL SECURITY;
DO $$
DECLARE p record;
BEGIN
  FOR p IN SELECT policyname FROM pg_policies WHERE schemaname='public' AND tablename='travel_trips'
  LOOP EXECUTE format('DROP POLICY IF EXISTS %I ON public.travel_trips', p.policyname); END LOOP;
END
$$;
CREATE POLICY tracka_travel_trip_read_participants
ON public.travel_trips FOR SELECT TO anon, authenticated
USING (passenger_id = public.get_custom_session_id() OR driver_id = public.get_custom_session_id());
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER
ON TABLE public.travel_trips FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.travel_trips TO anon, authenticated;

ALTER TABLE public.ride_driver_acceptances ENABLE ROW LEVEL SECURITY;
DO $$
DECLARE p record;
BEGIN
  FOR p IN SELECT policyname FROM pg_policies WHERE schemaname='public' AND tablename='ride_driver_acceptances'
  LOOP EXECUTE format('DROP POLICY IF EXISTS %I ON public.ride_driver_acceptances', p.policyname); END LOOP;
END
$$;
CREATE POLICY tracka_acceptance_read_driver_or_passenger
ON public.ride_driver_acceptances FOR SELECT TO anon, authenticated
USING (
  driver_id = public.get_custom_session_id()
  OR EXISTS (
    SELECT 1 FROM public.ride_requests rr
    WHERE rr.id = ride_driver_acceptances.ride_id
      AND rr.customer_id = public.get_custom_session_id()
  )
);
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER
ON TABLE public.ride_driver_acceptances FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.ride_driver_acceptances TO anon, authenticated;

CREATE OR REPLACE FUNCTION public.get_ride_acceptance_summary(p_ride_id uuid)
RETURNS TABLE(accepted_count integer, my_status text)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO public, pg_temp
AS $function$
DECLARE v_driver_id uuid;
BEGIN
  v_driver_id := public.get_custom_session_id();
  IF v_driver_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.drivers d
    WHERE d.id = v_driver_id AND d.is_active = true
      AND d.is_approved = true AND COALESCE(d.is_banned, false) = false
  ) THEN
    RETURN;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.ride_requests rr
    WHERE rr.id = p_ride_id AND rr.status = 'pending'
  ) THEN
    RETURN;
  END IF;
  RETURN QUERY
  SELECT
    count(*) FILTER (WHERE a.status = 'accepted')::integer,
    (SELECT a2.status::text FROM public.ride_driver_acceptances a2
     WHERE a2.ride_id = p_ride_id AND a2.driver_id = v_driver_id
     ORDER BY a2.updated_at DESC NULLS LAST LIMIT 1)
  FROM public.ride_driver_acceptances a
  WHERE a.ride_id = p_ride_id;
END
$function$;
REVOKE ALL ON FUNCTION public.get_ride_acceptance_summary(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_ride_acceptance_summary(uuid) TO anon, authenticated, service_role;

ALTER TABLE public.ride_chats ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tracka_participants_read_ride_chats ON public.ride_chats;
DROP POLICY IF EXISTS tracka_participants_insert_ride_chats ON public.ride_chats;
CREATE POLICY tracka_participants_read_ride_chats
ON public.ride_chats FOR SELECT TO anon, authenticated
USING (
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
);
CREATE POLICY tracka_participants_insert_ride_chats
ON public.ride_chats FOR INSERT TO anon, authenticated
WITH CHECK (
  sender_id = public.get_custom_session_id()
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
REVOKE UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER
ON TABLE public.ride_chats FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT ON TABLE public.ride_chats TO anon, authenticated;

ALTER TABLE public.user_message_reads ENABLE ROW LEVEL SECURITY;
DO $$
DECLARE p record;
BEGIN
  FOR p IN SELECT policyname FROM pg_policies WHERE schemaname='public' AND tablename='user_message_reads'
  LOOP EXECUTE format('DROP POLICY IF EXISTS %I ON public.user_message_reads', p.policyname); END LOOP;
END
$$;
CREATE POLICY tracka_user_message_reads_select_own
ON public.user_message_reads FOR SELECT TO anon, authenticated
USING (
  user_id = public.get_custom_session_id()
  AND (
    EXISTS (
      SELECT 1 FROM public.ride_requests rr
      WHERE rr.id = user_message_reads.chat_id
        AND (rr.customer_id = public.get_custom_session_id() OR rr.driver_id = public.get_custom_session_id())
    )
    OR EXISTS (
      SELECT 1 FROM public.ride_driver_acceptances a
      WHERE a.ride_id = user_message_reads.chat_id
        AND a.driver_id = public.get_custom_session_id()
        AND a.status = 'accepted'
    )
  )
);
CREATE POLICY tracka_user_message_reads_insert_own
ON public.user_message_reads FOR INSERT TO anon, authenticated
WITH CHECK (
  user_id = public.get_custom_session_id()
  AND (
    EXISTS (
      SELECT 1 FROM public.ride_requests rr
      WHERE rr.id = user_message_reads.chat_id
        AND (rr.customer_id = public.get_custom_session_id() OR rr.driver_id = public.get_custom_session_id())
    )
    OR EXISTS (
      SELECT 1 FROM public.ride_driver_acceptances a
      WHERE a.ride_id = user_message_reads.chat_id
        AND a.driver_id = public.get_custom_session_id()
        AND a.status = 'accepted'
    )
  )
);
CREATE POLICY tracka_user_message_reads_update_own
ON public.user_message_reads FOR UPDATE TO anon, authenticated
USING (user_id = public.get_custom_session_id())
WITH CHECK (
  user_id = public.get_custom_session_id()
  AND (
    EXISTS (
      SELECT 1 FROM public.ride_requests rr
      WHERE rr.id = user_message_reads.chat_id
        AND (rr.customer_id = public.get_custom_session_id() OR rr.driver_id = public.get_custom_session_id())
    )
    OR EXISTS (
      SELECT 1 FROM public.ride_driver_acceptances a
      WHERE a.ride_id = user_message_reads.chat_id
        AND a.driver_id = public.get_custom_session_id()
        AND a.status = 'accepted'
    )
  )
);
REVOKE DELETE, TRUNCATE, REFERENCES, TRIGGER
ON TABLE public.user_message_reads FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE public.user_message_reads TO anon, authenticated;

ALTER TABLE public.complaints ENABLE ROW LEVEL SECURITY;
DO $$
DECLARE p record;
BEGIN
  FOR p IN SELECT policyname FROM pg_policies WHERE schemaname='public' AND tablename='complaints'
  LOOP EXECUTE format('DROP POLICY IF EXISTS %I ON public.complaints', p.policyname); END LOOP;
END
$$;
CREATE POLICY tracka_complaints_insert_own
ON public.complaints FOR INSERT TO anon, authenticated
WITH CHECK (
  user_id = public.get_custom_session_id()::text
  AND (
    (user_type = 'passenger' AND EXISTS (
      SELECT 1 FROM public.customers c WHERE c.id = public.get_custom_session_id()
    ))
    OR
    (user_type = 'driver' AND EXISTS (
      SELECT 1 FROM public.drivers d WHERE d.id = public.get_custom_session_id()
    ))
  )
);
REVOKE ALL PRIVILEGES ON TABLE public.complaints FROM PUBLIC, anon, authenticated;
GRANT INSERT (
  name, user_id, user_name, user_type, account_type, whatsapp, phone,
  complaint_type, message, rating, status, created_at
) ON TABLE public.complaints TO anon, authenticated;

DO $$
DECLARE t text; p record;
BEGIN
  FOREACH t IN ARRAY ARRAY['driver_violations','rider_reliability_logs','trips'] LOOP
    IF to_regclass('public.'||t) IS NOT NULL THEN
      EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY',t);
      EXECUTE format('REVOKE ALL PRIVILEGES ON TABLE public.%I FROM PUBLIC, anon, authenticated',t);
      EXECUTE format('GRANT ALL PRIVILEGES ON TABLE public.%I TO service_role',t);
      FOR p IN SELECT policyname FROM pg_policies WHERE schemaname='public' AND tablename=t
      LOOP EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I',p.policyname,t); END LOOP;
    END IF;
  END LOOP;
END
$$;

DROP POLICY IF EXISTS "Allow all operations" ON public.driver_notifications;
DROP POLICY IF EXISTS "Allow service role to insert transactions" ON public.balance_transactions;
DROP POLICY IF EXISTS "Authenticated users can insert own transactions" ON public.balance_transactions;
DROP POLICY IF EXISTS "Drivers can view own transactions" ON public.balance_transactions;
