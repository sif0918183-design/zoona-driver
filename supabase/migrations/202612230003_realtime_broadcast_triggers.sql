-- Push important status changes to Realtime Broadcast.
--
-- postgres_changes does not work for these tables with the app's custom
-- session token: Realtime evaluates RLS with the anon role and the token is
-- sent as an HTTP header, not as a JWT. Broadcast messages are delivered to
-- public channels and do not depend on table RLS, so the passenger and driver
-- pages receive terminal/active state changes immediately.

CREATE OR REPLACE FUNCTION public.tracka_broadcast_change()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    rec jsonb;
    row_id text;
    topic_prefix text := TG_ARGV[0];
    topics text[];
    topic text;
    payload jsonb;
    limo_passenger_id uuid;
BEGIN
    rec := CASE WHEN TG_OP = 'DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END;

    IF TG_TABLE_NAME = 'limousine_acceptances' THEN
        row_id := rec ->> 'request_id';
    ELSE
        row_id := rec ->> 'id';
    END IF;

    IF row_id IS NULL THEN
        RETURN COALESCE(NEW, OLD);
    END IF;

    topics := ARRAY[topic_prefix || row_id];

    IF TG_TABLE_NAME = 'rides' THEN
        IF rec ->> 'passenger_id' IS NOT NULL THEN
            topics := topics || ('tracka:ride-user:' || (rec ->> 'passenger_id'));
        END IF;
        IF rec ->> 'driver_id' IS NOT NULL THEN
            topics := topics || ('tracka:ride-user:' || (rec ->> 'driver_id'));
        END IF;
    ELSIF TG_TABLE_NAME = 'travel_trips' THEN
        IF rec ->> 'passenger_id' IS NOT NULL THEN
            topics := topics || ('tracka:travel-user:' || (rec ->> 'passenger_id'));
        END IF;
        IF rec ->> 'driver_id' IS NOT NULL THEN
            topics := topics || ('tracka:travel-user:' || (rec ->> 'driver_id'));
        END IF;
    ELSIF TG_TABLE_NAME = 'ride_requests' THEN
        IF rec ->> 'customer_id' IS NOT NULL THEN
            topics := topics || ('tracka:travel-user:' || (rec ->> 'customer_id'));
        END IF;
        IF rec ->> 'driver_id' IS NOT NULL THEN
            topics := topics || ('tracka:travel-user:' || (rec ->> 'driver_id'));
        END IF;
    ELSIF TG_TABLE_NAME = 'limousine_requests' THEN
        IF rec ->> 'passenger_id' IS NOT NULL THEN
            topics := topics || ('tracka:limo-user:' || (rec ->> 'passenger_id'));
        END IF;
        IF rec ->> 'selected_driver_id' IS NOT NULL THEN
            topics := topics || ('tracka:limo-user:' || (rec ->> 'selected_driver_id'));
        END IF;
    ELSIF TG_TABLE_NAME = 'limousine_contracts' THEN
        IF rec ->> 'passenger_id' IS NOT NULL THEN
            topics := topics || ('tracka:limo-user:' || (rec ->> 'passenger_id'));
        END IF;
        IF rec ->> 'driver_id' IS NOT NULL THEN
            topics := topics || ('tracka:limo-user:' || (rec ->> 'driver_id'));
        END IF;
    ELSIF TG_TABLE_NAME = 'limousine_acceptances' THEN
        IF rec ->> 'driver_id' IS NOT NULL THEN
            topics := topics || ('tracka:limo-user:' || (rec ->> 'driver_id'));
        END IF;
        SELECT passenger_id INTO limo_passenger_id
        FROM public.limousine_requests
        WHERE id = (rec ->> 'request_id')::uuid;
        IF limo_passenger_id IS NOT NULL THEN
            topics := topics || ('tracka:limo-user:' || limo_passenger_id);
        END IF;
    END IF;

    payload := jsonb_build_object(
        'table', TG_TABLE_NAME,
        'operation', TG_OP,
        'id', row_id,
        'status', rec ->> 'status',
        'driver_id', rec ->> 'driver_id',
        'passenger_id', rec ->> 'passenger_id',
        'customer_id', rec ->> 'customer_id',
        'request_id', rec ->> 'request_id',
        'contract_id', rec ->> 'contract_id',
        'cancelled_by', rec ->> 'cancelled_by',
        'cancellation_reason', rec ->> 'cancellation_reason',
        'updated_at', rec ->> 'updated_at',
        'scheduled_end_at', rec ->> 'scheduled_end_at',
        'actual_ended_at', rec ->> 'actual_ended_at'
    );

    FOREACH topic IN ARRAY topics LOOP
        BEGIN
            PERFORM realtime.send(payload, 'change', topic, false);
        EXCEPTION WHEN OTHERS THEN
            -- A broadcast failure must never roll back the ride/trip update.
            RAISE WARNING 'tracka broadcast failed for %: %', topic, SQLERRM;
        END;
    END LOOP;

    RETURN COALESCE(NEW, OLD);
END;
$function$;

DROP TRIGGER IF EXISTS tracka_broadcast_rides ON public.rides;
CREATE TRIGGER tracka_broadcast_rides
AFTER INSERT OR UPDATE OR DELETE ON public.rides
FOR EACH ROW EXECUTE FUNCTION public.tracka_broadcast_change('tracka:ride:');

DROP TRIGGER IF EXISTS tracka_broadcast_travel_trips ON public.travel_trips;
CREATE TRIGGER tracka_broadcast_travel_trips
AFTER INSERT OR UPDATE OR DELETE ON public.travel_trips
FOR EACH ROW EXECUTE FUNCTION public.tracka_broadcast_change('tracka:travel-trip:');

DROP TRIGGER IF EXISTS tracka_broadcast_ride_requests ON public.ride_requests;
CREATE TRIGGER tracka_broadcast_ride_requests
AFTER INSERT OR UPDATE OR DELETE ON public.ride_requests
FOR EACH ROW EXECUTE FUNCTION public.tracka_broadcast_change('tracka:travel-request:');

DROP TRIGGER IF EXISTS tracka_broadcast_limo_requests ON public.limousine_requests;
CREATE TRIGGER tracka_broadcast_limo_requests
AFTER INSERT OR UPDATE OR DELETE ON public.limousine_requests
FOR EACH ROW EXECUTE FUNCTION public.tracka_broadcast_change('tracka:limo-request:');

DROP TRIGGER IF EXISTS tracka_broadcast_limo_acceptances ON public.limousine_acceptances;
CREATE TRIGGER tracka_broadcast_limo_acceptances
AFTER INSERT OR UPDATE OR DELETE ON public.limousine_acceptances
FOR EACH ROW EXECUTE FUNCTION public.tracka_broadcast_change('tracka:limo-request:');

DROP TRIGGER IF EXISTS tracka_broadcast_limo_contracts ON public.limousine_contracts;
CREATE TRIGGER tracka_broadcast_limo_contracts
AFTER INSERT OR UPDATE OR DELETE ON public.limousine_contracts
FOR EACH ROW EXECUTE FUNCTION public.tracka_broadcast_change('tracka:limo-contract:');

NOTIFY pgrst, 'reload schema';
