-- DEPRECATED: historical RLS draft. Do not run this file.
-- The authoritative, production-safe policies live in supabase/migrations/.
-- Running this file would re-open RLS holes and replace the signed-session verifier.

-- ==============================================================================
-- Tracka Strict RLS Policies - Custom Session Token Compatible
-- ==============================================================================

-- Enable RLS on all tables
ALTER TABLE IF EXISTS public.customers ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.drivers ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.ride_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.rides ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.trips ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.ride_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.ride_driver_accepts ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.driver_locations ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.driver_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.driver_notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.device_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.balance_transactions ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.complaints ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.travel_trips ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.ride_driver_acceptances ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.ride_chats ENABLE ROW LEVEL SECURITY;

-- Revoke all modifications from anon/authenticated
REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public FROM anon, authenticated;
GRANT ALL ON ALL TABLES IN SCHEMA public TO postgres, service_role;

-- Grant permissions to anon and authenticated
GRANT SELECT ON ALL TABLES IN SCHEMA public TO anon, authenticated;
GRANT INSERT ON public.complaints TO anon, authenticated;
GRANT INSERT, UPDATE ON public.driver_locations TO anon, authenticated;

-- Grant INSERT, UPDATE, DELETE permissions on travel-platform related tables
GRANT INSERT, UPDATE, DELETE ON public.ride_requests TO anon, authenticated;
GRANT INSERT, UPDATE, DELETE ON public.travel_trips TO anon, authenticated;
GRANT INSERT, UPDATE, DELETE ON public.ride_driver_acceptances TO anon, authenticated;
GRANT INSERT, UPDATE, DELETE ON public.ride_chats TO anon, authenticated;

-- ==============================================================================
-- HELPER FUNCTION TO EXTRACT CUSTOM SESSION ID FROM REQUEST HEADERS
-- ==============================================================================
CREATE OR REPLACE FUNCTION public.get_custom_session_id()
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
DECLARE
    headers_text text;
    headers_json jsonb;
    auth_header text;
    token_text text;
    payload_b64 text;
    signature_b64 text;
    payload_bytes bytea;
    payload_json jsonb;
    secret_value text;
    expected_signature bytea;
    provided_signature bytea;
    difference integer := 0;
    i integer;
    session_id uuid;
    session_role text;
    expires_at_ms numeric;
BEGIN
    headers_text := current_setting('request.headers', true);
    IF headers_text IS NULL OR headers_text = '' THEN
        RETURN NULL;
    END IF;

    BEGIN
        headers_json := headers_text::jsonb;
    EXCEPTION WHEN OTHERS THEN
        RETURN NULL;
    END;

    IF jsonb_typeof(headers_json) = 'object' THEN
        auth_header := COALESCE(headers_json ->> 'x-session-token', headers_json ->> 'X-Session-Token');
        IF auth_header IS NULL THEN
            auth_header := COALESCE(headers_json ->> 'authorization', headers_json ->> 'Authorization');
        END IF;
    ELSIF jsonb_typeof(headers_json) = 'array' THEN
        SELECT element ->> 'value' INTO auth_header
          FROM jsonb_array_elements(headers_json) AS element
         WHERE lower(element ->> 'key') = 'x-session-token' LIMIT 1;
        IF auth_header IS NULL THEN
            SELECT element ->> 'value' INTO auth_header
              FROM jsonb_array_elements(headers_json) AS element
             WHERE lower(element ->> 'key') = 'authorization' LIMIT 1;
        END IF;
    END IF;

    IF auth_header IS NULL OR auth_header = '' THEN RETURN NULL; END IF;
    IF auth_header ~* '^Bearer[[:space:]]+' THEN
        token_text := regexp_replace(auth_header, '^Bearer[[:space:]]+', '', 'i');
    ELSE
        token_text := auth_header;
    END IF;

    IF token_text IS NULL OR length(token_text) > 4096
       OR length(token_text) - length(replace(token_text, '.', '')) <> 1 THEN
        RETURN NULL;
    END IF;

    payload_b64 := split_part(token_text, '.', 1);
    signature_b64 := split_part(token_text, '.', 2);
    IF payload_b64 !~ '^[A-Za-z0-9_-]+$'
       OR signature_b64 !~ '^[A-Za-z0-9_-]+$'
       OR length(signature_b64) <> 43 THEN
        RETURN NULL;
    END IF;

    BEGIN
        payload_bytes := decode(
            translate(payload_b64, '-_', '+/') || repeat('=', (4 - length(payload_b64) % 4) % 4),
            'base64'
        );
        provided_signature := decode(translate(signature_b64, '-_', '+/') || '=', 'base64');
        payload_json := convert_from(payload_bytes, 'UTF8')::jsonb;
    EXCEPTION WHEN OTHERS THEN
        RETURN NULL;
    END;

    IF jsonb_typeof(payload_json) <> 'object' THEN RETURN NULL; END IF;
    IF COALESCE(payload_json ->> 'id', '') !~
       '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' THEN
        RETURN NULL;
    END IF;

    session_role := payload_json ->> 'role';
    IF session_role NOT IN ('passenger', 'driver', 'admin') THEN RETURN NULL; END IF;

    BEGIN
        expires_at_ms := (payload_json ->> 'exp')::numeric;
        session_id := (payload_json ->> 'id')::uuid;
    EXCEPTION WHEN OTHERS THEN
        RETURN NULL;
    END;

    IF expires_at_ms IS NULL
       OR expires_at_ms <= floor(extract(epoch FROM clock_timestamp()) * 1000) THEN
        RETURN NULL;
    END IF;

    SELECT decrypted_secret INTO secret_value
      FROM vault.decrypted_secrets
     WHERE name = 'TRACKA_SESSION_TOKEN_SECRET' LIMIT 1;
    IF secret_value IS NULL OR secret_value = '' THEN RETURN NULL; END IF;

    expected_signature := extensions.hmac(
        convert_to(payload_b64, 'UTF8'),
        convert_to(secret_value, 'UTF8'),
        'sha256'
    );
    IF octet_length(provided_signature) <> 32 THEN RETURN NULL; END IF;

    FOR i IN 0..31 LOOP
        difference := difference | (get_byte(provided_signature, i) # get_byte(expected_signature, i));
    END LOOP;
    IF difference <> 0 THEN RETURN NULL; END IF;

    RETURN session_id;
EXCEPTION WHEN OTHERS THEN
    RETURN NULL;
END;
$function$;

-- ==============================================================================
-- CUSTOMERS - الراكب يرى بياناته فقط
-- ==============================================================================
DROP POLICY IF EXISTS "Customers View Own Data" ON public.customers;
CREATE POLICY "Customers View Own Data" ON public.customers
    FOR SELECT TO anon, authenticated
    USING (id = public.get_custom_session_id());

-- ==============================================================================
-- DRIVERS - السائق يرى بياناته فقط
-- ==============================================================================
DROP POLICY IF EXISTS "Drivers View Own Data" ON public.drivers;
CREATE POLICY "Drivers View Own Data" ON public.drivers
    FOR SELECT TO anon, authenticated
    USING (id = public.get_custom_session_id());

-- ==============================================================================
-- RIDE_REQUESTS - الراكب ينشئ ويرى طلباته، السائق يرى المتاحة والخاصة به
-- ==============================================================================
DROP POLICY IF EXISTS "Passenger View Own Requests" ON public.ride_requests;
DROP POLICY IF EXISTS "Driver View Pending Requests" ON public.ride_requests;
DROP POLICY IF EXISTS "Passenger Insert Own Requests" ON public.ride_requests;
DROP POLICY IF EXISTS "Passenger/Driver Update Own Requests" ON public.ride_requests;

CREATE POLICY "Passenger View Own Requests" ON public.ride_requests
    FOR SELECT TO anon, authenticated
    USING (
        customer_id = public.get_custom_session_id() OR
        driver_id = public.get_custom_session_id() OR
        status = 'pending'
    );

CREATE POLICY "Passenger Insert Own Requests" ON public.ride_requests
    FOR INSERT TO anon, authenticated
    WITH CHECK (
        customer_id = public.get_custom_session_id()
    );

CREATE POLICY "Passenger/Driver Update Own Requests" ON public.ride_requests
    FOR UPDATE TO anon, authenticated
    USING (
        customer_id = public.get_custom_session_id() OR
        driver_id = public.get_custom_session_id() OR
        status = 'pending'
    )
    WITH CHECK (true);

-- ==============================================================================
-- RIDES - المشاركون فقط
-- ==============================================================================
DROP POLICY IF EXISTS "Participants View Own Rides" ON public.rides;
CREATE POLICY "Participants View Own Rides" ON public.rides
    FOR SELECT TO anon, authenticated
    USING (
        passenger_id = public.get_custom_session_id() OR
        driver_id = public.get_custom_session_id()
    );

-- ==============================================================================
-- DRIVER_LOCATIONS - السائق يكتب، الكل يقرأ
-- ==============================================================================
DROP POLICY IF EXISTS "Driver Insert Own Location" ON public.driver_locations;
DROP POLICY IF EXISTS "Driver Update Own Location" ON public.driver_locations;
DROP POLICY IF EXISTS "Anyone Read Driver Locations" ON public.driver_locations;

CREATE POLICY "Driver Insert Own Location" ON public.driver_locations
    FOR INSERT TO anon, authenticated
    WITH CHECK (driver_id = public.get_custom_session_id());

CREATE POLICY "Driver Update Own Location" ON public.driver_locations
    FOR UPDATE TO anon, authenticated
    USING (driver_id = public.get_custom_session_id())
    WITH CHECK (driver_id = public.get_custom_session_id());

CREATE POLICY "Anyone Read Driver Locations" ON public.driver_locations
    FOR SELECT TO anon, authenticated
    USING (true);

-- ==============================================================================
-- BALANCE_TRANSACTIONS - السائق يرى معاملاته فقط
-- ==============================================================================
DROP POLICY IF EXISTS "Driver View Own Transactions" ON public.balance_transactions;
CREATE POLICY "Driver View Own Transactions" ON public.balance_transactions
    FOR SELECT TO anon, authenticated
    USING (driver_id = public.get_custom_session_id());

-- ==============================================================================
-- COMPLAINTS - الكل يرسل، الإداري يقرأ
-- ==============================================================================
DROP POLICY IF EXISTS "Anyone Insert Complaints" ON public.complaints;
DROP POLICY IF EXISTS "Admins View Complaints" ON public.complaints;

CREATE POLICY "Anyone Insert Complaints" ON public.complaints
    FOR INSERT TO anon, authenticated
    WITH CHECK (true);

CREATE POLICY "Admins View Complaints" ON public.complaints
    FOR SELECT TO service_role
    USING (true);

-- ==============================================================================
-- TRAVEL_TRIPS - المشاركون فقط
-- ==============================================================================
DROP POLICY IF EXISTS "Participants View Own Travel Trips" ON public.travel_trips;
DROP POLICY IF EXISTS "Participants Insert Travel Trips" ON public.travel_trips;
DROP POLICY IF EXISTS "Participants Update Travel Trips" ON public.travel_trips;

CREATE POLICY "Participants View Own Travel Trips" ON public.travel_trips
    FOR SELECT TO anon, authenticated
    USING (
        passenger_id = public.get_custom_session_id() OR
        driver_id = public.get_custom_session_id()
    );

CREATE POLICY "Participants Insert Travel Trips" ON public.travel_trips
    FOR INSERT TO anon, authenticated
    WITH CHECK (
        passenger_id = public.get_custom_session_id() OR
        driver_id = public.get_custom_session_id()
    );

CREATE POLICY "Participants Update Travel Trips" ON public.travel_trips
    FOR UPDATE TO anon, authenticated
    USING (
        passenger_id = public.get_custom_session_id() OR
        driver_id = public.get_custom_session_id()
    )
    WITH CHECK (true);

-- ==============================================================================
-- RIDE_DRIVER_ACCEPTANCES - عروض السائقين
-- ==============================================================================
DROP POLICY IF EXISTS "Participants View Acceptances" ON public.ride_driver_acceptances;
DROP POLICY IF EXISTS "Driver Insert Acceptances" ON public.ride_driver_acceptances;
DROP POLICY IF EXISTS "Participants Update Acceptances" ON public.ride_driver_acceptances;

CREATE POLICY "Participants View Acceptances" ON public.ride_driver_acceptances
    FOR SELECT TO anon, authenticated
    USING (
        driver_id = public.get_custom_session_id() OR
        EXISTS (
            SELECT 1 FROM public.ride_requests
            WHERE id = ride_id AND (customer_id = public.get_custom_session_id() OR driver_id = public.get_custom_session_id())
        ) OR
        EXISTS (
            SELECT 1 FROM public.ride_driver_acceptances
            WHERE ride_id = ride_chats.ride_id AND driver_id = public.get_custom_session_id() AND status IN ('accepted', 'selected')
        )
    );

CREATE POLICY "Driver Insert Acceptances" ON public.ride_driver_acceptances
    FOR INSERT TO anon, authenticated
    WITH CHECK (
        driver_id = public.get_custom_session_id()
    );

CREATE POLICY "Participants Update Acceptances" ON public.ride_driver_acceptances
    FOR UPDATE TO anon, authenticated
    USING (
        driver_id = public.get_custom_session_id() OR
        EXISTS (
            SELECT 1 FROM public.ride_requests
            WHERE id = ride_id AND (customer_id = public.get_custom_session_id() OR driver_id = public.get_custom_session_id())
        )
    )
    WITH CHECK (true);

-- ==============================================================================
-- RIDE_CHATS - الرسائل والمحادثات
-- ==============================================================================
DROP POLICY IF EXISTS "Participants View Chat Messages" ON public.ride_chats;
DROP POLICY IF EXISTS "Participants Insert Chat Messages" ON public.ride_chats;

CREATE POLICY "Participants View Chat Messages" ON public.ride_chats
    FOR SELECT TO anon, authenticated
    USING (
        sender_id = public.get_custom_session_id() OR
        EXISTS (
            SELECT 1 FROM public.ride_requests
            WHERE id = ride_id AND (customer_id = public.get_custom_session_id() OR driver_id = public.get_custom_session_id())
        )
    );

CREATE POLICY "Participants Insert Chat Messages" ON public.ride_chats
    FOR INSERT TO anon, authenticated
    WITH CHECK (
        sender_id = public.get_custom_session_id()
    );
