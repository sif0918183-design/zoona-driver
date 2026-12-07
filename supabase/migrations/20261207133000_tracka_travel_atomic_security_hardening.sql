-- Atomic travel lifecycle hardening for Tracka.
-- Functions are SECURITY DEFINER and callable only by service_role.

CREATE OR REPLACE FUNCTION public.process_travel_financial_transaction(p_action text, p_ride_id uuid, p_driver_id uuid, p_trip_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    v_ride_req public.ride_requests%ROWTYPE;
    v_trip public.travel_trips%ROWTYPE;
    v_driver public.drivers%ROWTYPE;
    v_comm_rate numeric := 5.0;
    v_setting_val text;
    v_amount numeric := 0;
    v_existing_hold uuid;
    v_existing_refund uuid;
    v_existing_penalty uuid;
    v_grace_until timestamptz;
BEGIN
    IF p_ride_id IS NULL OR p_driver_id IS NULL THEN
        RETURN jsonb_build_object('success', false, 'error', 'معرف الرحلة والسائق مطلوبان');
    END IF;

    SELECT * INTO v_ride_req
      FROM public.ride_requests
     WHERE id = p_ride_id
     FOR UPDATE;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('success', false, 'error', 'طلب الرحلة غير موجود');
    END IF;

    IF p_trip_id IS NOT NULL THEN
        SELECT * INTO v_trip FROM public.travel_trips
         WHERE id = p_trip_id AND ride_request_id = p_ride_id
         FOR UPDATE;
        IF NOT FOUND THEN
            RETURN jsonb_build_object('success', false, 'error', 'سجل الرحلة غير مطابق لطلب السفر');
        END IF;
    ELSE
        SELECT * INTO v_trip FROM public.travel_trips
         WHERE ride_request_id = p_ride_id
         FOR UPDATE;
    END IF;

    SELECT * INTO v_driver FROM public.drivers
     WHERE id = p_driver_id
     FOR UPDATE;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('success', false, 'error', 'السائق غير موجود');
    END IF;

    SELECT value INTO v_setting_val FROM public.system_settings
     WHERE key = 'travel_commission_rate';
    IF NULLIF(v_setting_val, '') IS NOT NULL THEN
        v_comm_rate := v_setting_val::numeric;
    END IF;
    IF v_comm_rate < 0 OR v_comm_rate > 100 THEN
        RETURN jsonb_build_object('success', false, 'error', 'نسبة عمولة السفر غير صالحة');
    END IF;

    SELECT id INTO v_existing_hold FROM public.balance_transactions
     WHERE driver_id = p_driver_id AND ride_id = p_ride_id AND type = 'commission_hold';
    SELECT id INTO v_existing_refund FROM public.balance_transactions
     WHERE driver_id = p_driver_id AND ride_id = p_ride_id AND type = 'commission_refund';
    SELECT id INTO v_existing_penalty FROM public.balance_transactions
     WHERE driver_id = p_driver_id AND ride_id = p_ride_id AND type = 'cancellation_penalty';

    IF p_action = 'HOLD_COMMISSION' THEN
        IF v_ride_req.driver_id IS DISTINCT FROM p_driver_id
           OR (v_trip.id IS NOT NULL AND v_trip.driver_id IS DISTINCT FROM p_driver_id) THEN
            RETURN jsonb_build_object('success', false, 'error', 'السائق غير مرتبط بهذه الرحلة');
        END IF;
        IF v_ride_req.status IN ('cancelled', 'completed')
           OR v_ride_req.commission_status = 'refunded'
           OR v_existing_refund IS NOT NULL THEN
            RETURN jsonb_build_object('success', false, 'error', 'لا يمكن حجز عمولة رحلة ملغاة أو مستردة');
        END IF;
        IF v_ride_req.commission_status = 'held'
           OR (v_trip.id IS NOT NULL AND v_trip.commission_status = 'held') THEN
            RETURN jsonb_build_object('success', true, 'idempotent', true,
                'result', 'commission_held', 'contactsRevealed', true);
        END IF;
        v_amount := round(coalesce(v_ride_req.estimated_price, 0) * v_comm_rate / 100.0);
        IF v_amount <= 0 THEN
            RETURN jsonb_build_object('success', false, 'error', 'قيمة العمولة غير صالحة');
        END IF;
        IF v_existing_hold IS NOT NULL THEN
            UPDATE public.ride_requests
               SET commission_status = 'held', contact_revealed = true,
                   commission_grace_until = NULL
             WHERE id = p_ride_id;
            IF v_trip.id IS NOT NULL THEN
                UPDATE public.travel_trips
                   SET commission_status = 'held', contact_revealed = true,
                       commission_grace_until = NULL, commission_amount = v_amount
                 WHERE id = v_trip.id;
            END IF;
            RETURN jsonb_build_object('success', true, 'idempotent', true,
                'result', 'commission_held', 'contactsRevealed', true, 'amount', v_amount);
        END IF;
        IF v_driver.balance >= v_amount THEN
            UPDATE public.drivers SET balance = balance - v_amount WHERE id = p_driver_id;
            INSERT INTO public.balance_transactions
                (driver_id, ride_id, amount, type, description, created_at)
            VALUES
                (p_driver_id, p_ride_id, -v_amount, 'commission_hold',
                 'حجز عمولة منصة السفر للرحلة رقم ' || p_ride_id::text, now());
            UPDATE public.ride_requests
               SET commission_status = 'held', contact_revealed = true,
                   commission_grace_until = NULL
             WHERE id = p_ride_id;
            IF v_trip.id IS NOT NULL THEN
                UPDATE public.travel_trips
                   SET commission_status = 'held', contact_revealed = true,
                       commission_grace_until = NULL, commission_amount = v_amount,
                       commission_deducted = true
                 WHERE id = v_trip.id;
            END IF;
            RETURN jsonb_build_object('success', true, 'result', 'commission_held',
                'contactsRevealed', true, 'amount', v_amount);
        END IF;

        IF v_ride_req.driver_id = p_driver_id
           AND v_ride_req.commission_status = 'grace_period'
           AND v_ride_req.commission_grace_until IS NOT NULL THEN
            v_grace_until := v_ride_req.commission_grace_until;
        ELSE
            v_grace_until := now() + interval '30 minutes';
        END IF;
        UPDATE public.ride_requests
           SET commission_status = 'grace_period', commission_grace_until = v_grace_until,
               contact_revealed = false
         WHERE id = p_ride_id;
        IF v_trip.id IS NOT NULL THEN
            UPDATE public.travel_trips
               SET commission_status = 'grace_period', commission_grace_until = v_grace_until,
                   contact_revealed = false
             WHERE id = v_trip.id;
        END IF;
        RETURN jsonb_build_object('success', true, 'result', 'grace_period_started',
            'graceUntil', v_grace_until, 'contactsRevealed', false);

    ELSIF p_action = 'REFUND_COMMISSION' THEN
        IF (v_ride_req.driver_id IS NOT NULL AND v_ride_req.driver_id IS DISTINCT FROM p_driver_id) OR (v_trip.id IS NOT NULL AND v_trip.driver_id IS DISTINCT FROM p_driver_id) OR (v_ride_req.driver_id IS DISTINCT FROM p_driver_id AND v_trip.id IS NULL) THEN
            RETURN jsonb_build_object('success', false, 'error', 'السائق غير مرتبط بهذه الرحلة');
        END IF;
        IF v_existing_refund IS NOT NULL OR v_ride_req.commission_status = 'refunded' THEN
            RETURN jsonb_build_object('success', true, 'idempotent', true, 'result', 'already_refunded');
        END IF;
        IF v_ride_req.commission_status = 'held'
           OR (v_trip.id IS NOT NULL AND v_trip.commission_status = 'held')
           OR v_existing_hold IS NOT NULL THEN
            SELECT CASE WHEN v_trip.id IS NOT NULL AND v_trip.commission_amount > 0
                        THEN v_trip.commission_amount
                        ELSE round(coalesce(v_ride_req.estimated_price, 0) * v_comm_rate / 100.0)
                   END INTO v_amount;
            IF v_amount <= 0 THEN
                RETURN jsonb_build_object('success', false, 'error', 'قيمة العمولة المستردة غير صالحة');
            END IF;
            UPDATE public.drivers SET balance = balance + v_amount WHERE id = p_driver_id;
            INSERT INTO public.balance_transactions
                (driver_id, ride_id, amount, type, description, created_at)
            VALUES
                (p_driver_id, p_ride_id, v_amount, 'commission_refund',
                 'إرجاع عمولة منصة السفر بسبب إلغاء الراكب للرحلة رقم ' || p_ride_id::text, now());
            UPDATE public.ride_requests SET commission_status = 'refunded' WHERE id = p_ride_id;
            IF v_trip.id IS NOT NULL THEN
                UPDATE public.travel_trips SET commission_status = 'refunded' WHERE id = v_trip.id;
            END IF;
            RETURN jsonb_build_object('success', true, 'result', 'commission_refunded', 'amount', v_amount);
        END IF;
        RETURN jsonb_build_object('success', true, 'result', 'no_hold_to_refund');

    ELSIF p_action = 'CHARGE_PENALTY' THEN
        IF v_ride_req.driver_id IS DISTINCT FROM p_driver_id
           OR (v_trip.id IS NOT NULL AND v_trip.driver_id IS DISTINCT FROM p_driver_id) THEN
            RETURN jsonb_build_object('success', false, 'error', 'السائق غير مرتبط بهذه الرحلة');
        END IF;
        IF v_existing_penalty IS NOT NULL THEN
            RETURN jsonb_build_object('success', true, 'idempotent', true, 'result', 'already_penalized');
        END IF;
        IF v_ride_req.commission_status = 'refunded' OR v_existing_refund IS NOT NULL THEN
            RETURN jsonb_build_object('success', false, 'error', 'لا يمكن فرض غرامة على عمولة سبق استردادها');
        END IF;
        IF v_trip.id IS NOT NULL AND v_trip.commission_amount > 0 THEN
            v_amount := v_trip.commission_amount;
        ELSE
            v_amount := round(coalesce(v_ride_req.estimated_price, 0) * v_comm_rate / 100.0);
        END IF;
        IF v_amount < 0 THEN
            RETURN jsonb_build_object('success', false, 'error', 'قيمة الغرامة غير صالحة');
        END IF;
        IF v_ride_req.commission_status = 'held'
           OR (v_trip.id IS NOT NULL AND v_trip.commission_status = 'held')
           OR v_existing_hold IS NOT NULL THEN
            UPDATE public.ride_requests SET commission_status = 'forfeited' WHERE id = p_ride_id;
            IF v_trip.id IS NOT NULL THEN
                UPDATE public.travel_trips SET commission_status = 'forfeited' WHERE id = v_trip.id;
            END IF;
            RETURN jsonb_build_object('success', true, 'result', 'commission_forfeited', 'amount', v_amount);
        END IF;
        UPDATE public.drivers SET balance = balance - v_amount WHERE id = p_driver_id;
        INSERT INTO public.balance_transactions
            (driver_id, ride_id, amount, type, description, created_at)
        VALUES
            (p_driver_id, p_ride_id, -v_amount, 'cancellation_penalty',
             'خصم غرامة إلغاء رحلة سفر رقم ' || p_ride_id::text, now());
        UPDATE public.ride_requests SET commission_status = 'forfeited' WHERE id = p_ride_id;
        IF v_trip.id IS NOT NULL THEN
            UPDATE public.travel_trips SET commission_status = 'forfeited' WHERE id = v_trip.id;
        END IF;
        RETURN jsonb_build_object('success', true, 'result', 'penalty_charged', 'amount', v_amount);
    END IF;

    RETURN jsonb_build_object('success', false, 'error', 'عملية غير معروفة');
END;
$function$


CREATE OR REPLACE FUNCTION public.tracka_select_travel_driver_atomic(p_ride_id uuid, p_driver_id uuid, p_passenger_id uuid, p_commission_hold_hours integer DEFAULT 10)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    v_req public.ride_requests%ROWTYPE;
    v_driver public.drivers%ROWTYPE;
    v_trip public.travel_trips%ROWTYPE;
    v_acceptance_id uuid;
    v_departure timestamptz;
    v_hours numeric;
    v_commission_result jsonb;
    v_commission_status text := 'pending';
    v_grace_until timestamptz;
    v_contacts boolean := false;
    v_phone text;
    v_rate numeric := 5;
    v_setting text;
    v_rows integer;
BEGIN
    IF p_ride_id IS NULL OR p_driver_id IS NULL OR p_passenger_id IS NULL THEN
        RETURN jsonb_build_object('success', false, 'error', 'معرفات الطلب والسائق والراكب مطلوبة');
    END IF;
    SELECT * INTO v_req FROM public.ride_requests WHERE id = p_ride_id FOR UPDATE;
    IF NOT FOUND THEN RETURN jsonb_build_object('success', false, 'error', 'طلب الرحلة غير موجود'); END IF;
    IF v_req.customer_id IS DISTINCT FROM p_passenger_id THEN
        RETURN jsonb_build_object('success', false, 'error', 'الطلب لا يخص هذا الراكب');
    END IF;
    IF v_req.status = 'driver_selected' AND v_req.driver_id = p_driver_id THEN
        SELECT * INTO v_trip FROM public.travel_trips WHERE ride_request_id = p_ride_id;
        IF NOT FOUND THEN
            RETURN jsonb_build_object('success', false, 'error', 'الطلب محدد لهذا السائق لكن سجل الرحلة غير موجود؛ يلزم تدخل إداري');
        END IF;
        RETURN jsonb_build_object('success', true, 'idempotent', true, 'trip', to_jsonb(v_trip),
            'commissionStatus', v_req.commission_status, 'graceUntil', v_req.commission_grace_until,
            'contactsRevealed', coalesce(v_req.contact_revealed, false));
    END IF;
    IF v_req.status <> 'pending' OR v_req.driver_id IS NOT NULL THEN
        RETURN jsonb_build_object('success', false, 'error', 'لم يعد طلب الرحلة متاحاً للاختيار');
    END IF;

    SELECT * INTO v_driver FROM public.drivers WHERE id = p_driver_id FOR UPDATE;
    IF NOT FOUND THEN RETURN jsonb_build_object('success', false, 'error', 'السائق المطلوب غير موجود'); END IF;
    IF coalesce(v_driver.is_active, false) IS NOT TRUE
       OR coalesce(v_driver.is_approved, false) IS NOT TRUE
       OR (coalesce(v_driver.is_banned, false) AND (v_driver.ban_until IS NULL OR v_driver.ban_until > now())) THEN
        RETURN jsonb_build_object('success', false, 'error', 'السائق لم يعد مؤهلاً لاستلام الرحلة');
    END IF;
    IF EXISTS (
        SELECT 1 FROM public.limousine_contracts lc
         WHERE lc.driver_id = p_driver_id
           AND lc.status IN ('booked', 'active', 'completion_requested', 'awaiting_settlement', 'disputed')
           AND lc.commission_held > 0 AND lc.scheduled_end_at > now()
    ) THEN
        RETURN jsonb_build_object('success', false, 'error', 'السائق مرتبط حالياً بعقد ليموزين ولا يمكن اختياره لرحلة سفرية');
    END IF;

    SELECT id INTO v_acceptance_id FROM public.ride_driver_acceptances
     WHERE ride_id = p_ride_id AND driver_id = p_driver_id AND status = 'accepted'
     FOR UPDATE;
    IF v_acceptance_id IS NULL THEN
        RETURN jsonb_build_object('success', false, 'error', 'هذا السائق لم يقبل الرحلة أو لم يعد متاحاً للاختيار');
    END IF;

    UPDATE public.ride_requests
       SET status = 'driver_selected', driver_id = p_driver_id,
           driver_name = v_driver.full_name, driver_phone = NULL, updated_at = now()
     WHERE id = p_ride_id AND customer_id = p_passenger_id
       AND status = 'pending' AND driver_id IS NULL;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows <> 1 THEN RETURN jsonb_build_object('success', false, 'error', 'تغيرت حالة الطلب أثناء الاختيار'); END IF;

    UPDATE public.ride_driver_acceptances
       SET status = 'rejected', updated_at = now()
     WHERE ride_id = p_ride_id AND driver_id <> p_driver_id AND status = 'accepted';
    UPDATE public.ride_driver_acceptances
       SET status = 'selected', selected_at = now(), updated_at = now()
     WHERE id = v_acceptance_id AND status = 'accepted';
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows <> 1 THEN RAISE EXCEPTION 'تعذر تثبيت قبول السائق المختار'; END IF;

    v_departure := coalesce(v_req.departure_time, now() + interval '24 hours');
    v_hours := extract(epoch FROM (v_departure - now())) / 3600.0;
    SELECT value INTO v_setting FROM public.system_settings WHERE key = 'travel_commission_rate';
    IF NULLIF(v_setting, '') IS NOT NULL THEN v_rate := v_setting::numeric; END IF;

    INSERT INTO public.travel_trips (
        ride_request_id, driver_id, passenger_id, from_city, to_city, vehicle_category,
        final_price, status, car_type, car_model, departure_time, commission_status,
        commission_amount, commission_grace_until, contact_revealed, updated_at
    ) VALUES (
        p_ride_id, p_driver_id, p_passenger_id, v_req.from_city, v_req.to_city,
        v_req.vehicle_category, v_req.estimated_price, 'driver_selected',
        v_driver.car_type, v_driver.car_model, v_departure, 'pending',
        round(coalesce(v_req.estimated_price, 0) * v_rate / 100.0), NULL, false, now()
    )
    ON CONFLICT (ride_request_id) DO UPDATE SET
        driver_id = EXCLUDED.driver_id, passenger_id = EXCLUDED.passenger_id,
        from_city = EXCLUDED.from_city, to_city = EXCLUDED.to_city,
        vehicle_category = EXCLUDED.vehicle_category, final_price = EXCLUDED.final_price,
        status = 'driver_selected', car_type = EXCLUDED.car_type, car_model = EXCLUDED.car_model,
        departure_time = EXCLUDED.departure_time, commission_status = 'pending',
        commission_grace_until = NULL, contact_revealed = false, updated_at = now()
    RETURNING * INTO v_trip;

    IF v_hours <= coalesce(p_commission_hold_hours, 10) THEN
        v_commission_result := public.process_travel_financial_transaction(
            'HOLD_COMMISSION', p_ride_id, p_driver_id, v_trip.id
        );
        IF coalesce((v_commission_result->>'success')::boolean, false) IS NOT TRUE THEN
            RAISE EXCEPTION 'فشل حجز عمولة السفر: %', coalesce(v_commission_result->>'error', 'unknown');
        END IF;
        IF v_commission_result->>'result' = 'commission_held' THEN v_commission_status := 'held'; ELSE v_commission_status := coalesce(v_commission_result->>'result', 'pending'); END IF;
        v_grace_until := nullif(v_commission_result->>'graceUntil', '')::timestamptz;
        v_contacts := coalesce((v_commission_result->>'contactsRevealed')::boolean, false);
    END IF;

    SELECT phone INTO v_phone FROM public.drivers WHERE id = p_driver_id;
    UPDATE public.ride_requests
       SET commission_status = v_commission_status, commission_grace_until = v_grace_until,
           contact_revealed = v_contacts, driver_phone = CASE WHEN v_contacts THEN v_phone ELSE NULL END
     WHERE id = p_ride_id;
    SELECT * INTO v_trip FROM public.travel_trips WHERE id = v_trip.id;
    RETURN jsonb_build_object('success', true, 'trip', to_jsonb(v_trip),
        'commissionStatus', v_commission_status, 'graceUntil', v_grace_until,
        'contactsRevealed', v_contacts);
END;
$function$


CREATE OR REPLACE FUNCTION public.tracka_driver_arrived_atomic(p_trip_id uuid, p_driver_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    v_trip public.travel_trips%ROWTYPE;
    v_req public.ride_requests%ROWTYPE;
    v_started timestamptz := now();
    v_rows integer;
BEGIN
    SELECT * INTO v_trip FROM public.travel_trips WHERE id = p_trip_id;
    IF NOT FOUND OR v_trip.driver_id IS DISTINCT FROM p_driver_id THEN
        RETURN jsonb_build_object('success', false, 'error', 'الرحلة غير موجودة أو لا تخص حسابك');
    END IF;
    IF v_trip.ride_request_id IS NULL THEN
        RETURN jsonb_build_object('success', false, 'error', 'طلب السفر المرتبط بالرحلة غير موجود');
    END IF;
    SELECT * INTO v_req FROM public.ride_requests WHERE id = v_trip.ride_request_id FOR UPDATE;
    IF NOT FOUND OR v_req.driver_id IS DISTINCT FROM p_driver_id THEN
        RETURN jsonb_build_object('success', false, 'error', 'طلب السفر غير مرتبط بالسائق');
    END IF;
    SELECT * INTO v_trip FROM public.travel_trips WHERE id = p_trip_id FOR UPDATE;
    IF v_trip.status = 'in_progress' AND v_req.status = 'in_progress' THEN
        RETURN jsonb_build_object('success', true, 'alreadyStarted', true,
            'trip', jsonb_build_object('id', v_trip.id, 'status', v_trip.status, 'ride_request_id', v_trip.ride_request_id));
    END IF;
    IF v_trip.status NOT IN ('driver_selected', 'confirmed')
       OR v_req.status NOT IN ('driver_selected', 'confirmed') THEN
        RETURN jsonb_build_object('success', false, 'error', 'حالة الرحلة أو الطلب لا تسمح بتأكيد الوصول');
    END IF;
    UPDATE public.travel_trips
       SET status = 'in_progress', trip_started_at = v_started,
           driver_arrival_confirmed_at = v_started, updated_at = v_started
     WHERE id = p_trip_id AND driver_id = p_driver_id AND status IN ('driver_selected', 'confirmed');
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows <> 1 THEN RAISE EXCEPTION 'تغيرت حالة سجل الرحلة أثناء تأكيد الوصول'; END IF;
    UPDATE public.ride_requests
       SET status = 'in_progress', updated_at = v_started
     WHERE id = v_req.id AND driver_id = p_driver_id AND status IN ('driver_selected', 'confirmed');
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows <> 1 THEN RAISE EXCEPTION 'تغيرت حالة طلب السفر أثناء تأكيد الوصول'; END IF;
    RETURN jsonb_build_object('success', true,
        'trip', jsonb_build_object('id', p_trip_id, 'status', 'in_progress', 'ride_request_id', v_req.id));
END;
$function$


CREATE OR REPLACE FUNCTION public.tracka_driver_cancel_trip_atomic(p_trip_id uuid, p_driver_id uuid, p_reason text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    v_trip public.travel_trips%ROWTYPE;
    v_req public.ride_requests%ROWTYPE;
    v_finance jsonb;
    v_amount numeric := 0;
    v_rows integer;
BEGIN
    SELECT * INTO v_trip FROM public.travel_trips WHERE id = p_trip_id;
    IF NOT FOUND OR v_trip.driver_id IS DISTINCT FROM p_driver_id OR v_trip.ride_request_id IS NULL THEN
        RETURN jsonb_build_object('success', false, 'error', 'الرحلة غير مرتبطة بحسابك');
    END IF;
    SELECT * INTO v_req FROM public.ride_requests WHERE id = v_trip.ride_request_id FOR UPDATE;
    IF NOT FOUND OR v_req.driver_id IS DISTINCT FROM p_driver_id THEN
        RETURN jsonb_build_object('success', false, 'error', 'طلب السفر غير مرتبط بالسائق');
    END IF;
    SELECT * INTO v_trip FROM public.travel_trips WHERE id = p_trip_id FOR UPDATE;
    IF v_trip.status = 'cancelled' AND v_req.status = 'cancelled' THEN
        RETURN jsonb_build_object('success', true, 'alreadyCancelled', true,
            'passengerId', v_trip.passenger_id, 'rideReqId', v_trip.ride_request_id,
            'fromCity', v_trip.from_city, 'toCity', v_trip.to_city, 'penalty', 0);
    END IF;
    IF v_trip.status NOT IN ('driver_selected', 'in_progress')
       OR v_req.status NOT IN ('driver_selected', 'in_progress') THEN
        RETURN jsonb_build_object('success', false, 'error', 'لا يمكن إلغاء الرحلة في حالتها الحالية');
    END IF;
    v_finance := public.process_travel_financial_transaction(
        'CHARGE_PENALTY', v_req.id, p_driver_id, p_trip_id
    );
    IF coalesce((v_finance->>'success')::boolean, false) IS NOT TRUE THEN
        RETURN jsonb_build_object('success', false, 'error', coalesce(v_finance->>'error', 'تعذر تطبيق الغرامة'));
    END IF;
    v_amount := coalesce(nullif(v_finance->>'amount', '')::numeric, 0);

    UPDATE public.travel_trips
       SET status = 'cancelled', cancelled_by = 'driver', cancelled_at = now(),
           cancellation_reason = coalesce(nullif(p_reason, ''), 'إلغاء من السائق'),
           commission_status = 'forfeited', commission_deducted = true,
           commission_amount = CASE WHEN v_amount > 0 THEN v_amount ELSE commission_amount END,
           updated_at = now()
     WHERE id = p_trip_id AND driver_id = p_driver_id
       AND status IN ('driver_selected', 'in_progress');
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows <> 1 THEN RAISE EXCEPTION 'تعذر تحديث حالة الرحلة بعد تطبيق الغرامة'; END IF;
    UPDATE public.ride_requests
       SET status = 'cancelled', commission_status = 'forfeited', updated_at = now()
     WHERE id = v_req.id AND driver_id = p_driver_id
       AND status IN ('driver_selected', 'in_progress');
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows <> 1 THEN RAISE EXCEPTION 'تعذر تحديث طلب السفر بعد تطبيق الغرامة'; END IF;

    INSERT INTO public.driver_violations
        (driver_id, trip_id, violation_type, description, penalty_amount, penalty_applied)
    SELECT p_driver_id, p_trip_id, 'driver_cancelled_after_contact',
           'إلغاء رحلة السفر رقم ' || p_trip_id::text || ' بعد الموافقة عليها',
           v_amount, v_amount > 0
     WHERE NOT EXISTS (
        SELECT 1 FROM public.driver_violations
         WHERE driver_id = p_driver_id AND trip_id = p_trip_id
           AND violation_type = 'driver_cancelled_after_contact'
     );

    RETURN jsonb_build_object('success', true, 'penalty', v_amount,
        'passengerId', v_trip.passenger_id, 'rideReqId', v_req.id,
        'fromCity', v_trip.from_city, 'toCity', v_trip.to_city);
END;
$function$


CREATE OR REPLACE FUNCTION public.tracka_complete_travel_trip_atomic(p_trip_id uuid, p_ride_id uuid, p_driver_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    v_trip public.travel_trips%ROWTYPE;
    v_req public.ride_requests%ROWTYPE;
    v_finance jsonb;
    v_amount numeric := 0;
    v_rows integer;
BEGIN
    IF p_trip_id IS NULL AND p_ride_id IS NULL THEN
        RETURN jsonb_build_object('success', false, 'error', 'معرف الرحلة أو الطلب مطلوب');
    END IF;
    IF p_trip_id IS NOT NULL THEN
        SELECT * INTO v_trip FROM public.travel_trips WHERE id = p_trip_id;
    ELSE
        SELECT * INTO v_trip FROM public.travel_trips WHERE ride_request_id = p_ride_id;
    END IF;
    IF NOT FOUND OR v_trip.ride_request_id IS NULL
       OR (p_ride_id IS NOT NULL AND v_trip.ride_request_id IS DISTINCT FROM p_ride_id)
       OR v_trip.driver_id IS DISTINCT FROM p_driver_id THEN
        RETURN jsonb_build_object('success', false, 'error', 'الرحلة غير مرتبطة بحسابك أو بياناتها غير متطابقة');
    END IF;
    SELECT * INTO v_req FROM public.ride_requests WHERE id = v_trip.ride_request_id FOR UPDATE;
    IF NOT FOUND OR v_req.driver_id IS DISTINCT FROM p_driver_id THEN
        RETURN jsonb_build_object('success', false, 'error', 'طلب السفر غير مرتبط بالسائق');
    END IF;
    SELECT * INTO v_trip FROM public.travel_trips WHERE id = v_trip.id FOR UPDATE;
    IF v_trip.status <> 'in_progress' OR v_req.status <> 'in_progress' THEN
        IF v_trip.status = 'completed' AND v_req.status = 'completed' THEN
            RETURN jsonb_build_object('success', true, 'idempotent', true, 'commission', v_trip.commission_amount);
        END IF;
        RETURN jsonb_build_object('success', false, 'error', 'لا يمكن إكمال الرحلة قبل تسجيل بدء الرحلة');
    END IF;
    v_finance := public.process_travel_financial_transaction(
        'HOLD_COMMISSION', v_req.id, p_driver_id, v_trip.id
    );
    IF coalesce((v_finance->>'success')::boolean, false) IS NOT TRUE THEN
        RETURN jsonb_build_object('success', false, 'error', coalesce(v_finance->>'error', 'تعذرت تسوية العمولة'));
    END IF;
    IF v_finance->>'result' <> 'commission_held' THEN
        RETURN jsonb_build_object('success', false, 'error', 'رصيد السائق غير كافٍ لحجز العمولة؛ الرحلة لم تُكمل');
    END IF;
    v_amount := coalesce(nullif(v_finance->>'amount', '')::numeric, v_trip.commission_amount, 0);

    UPDATE public.travel_trips
       SET status = 'completed', commission_status = 'held',
           commission_deducted = true, trip_completed_at = now(), updated_at = now()
     WHERE id = v_trip.id AND driver_id = p_driver_id AND status = 'in_progress';
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows <> 1 THEN RAISE EXCEPTION 'تعذر تحديث حالة الرحلة بعد تسوية العمولة'; END IF;
    UPDATE public.ride_requests
       SET status = 'completed', commission_status = 'held', updated_at = now()
     WHERE id = v_req.id AND driver_id = p_driver_id AND status = 'in_progress';
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows <> 1 THEN RAISE EXCEPTION 'تعذر تحديث طلب السفر بعد تسوية العمولة'; END IF;
    RETURN jsonb_build_object('success', true, 'commission', v_amount);
END;
$function$



REVOKE ALL ON FUNCTION public.process_travel_financial_transaction(text, uuid, uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.process_travel_financial_transaction(text, uuid, uuid, uuid) TO service_role;
REVOKE ALL ON FUNCTION public.tracka_select_travel_driver_atomic(uuid, uuid, uuid, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.tracka_select_travel_driver_atomic(uuid, uuid, uuid, integer) TO service_role;
REVOKE ALL ON FUNCTION public.tracka_driver_arrived_atomic(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.tracka_driver_arrived_atomic(uuid, uuid) TO service_role;
REVOKE ALL ON FUNCTION public.tracka_driver_cancel_trip_atomic(uuid, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.tracka_driver_cancel_trip_atomic(uuid, uuid, text) TO service_role;
REVOKE ALL ON FUNCTION public.tracka_complete_travel_trip_atomic(uuid, uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.tracka_complete_travel_trip_atomic(uuid, uuid, uuid) TO service_role;
