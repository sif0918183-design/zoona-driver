-- Fix financial functions for a 0% service fee.
--
-- accept_immediate_ride used to insert commission_held = 0 when the configured
-- service fee was 0%. complete_ride then treated any commission_held row with
-- amount >= 0 as corrupted, so drivers could not finish a ride:
--   "تم اكتشاف معاملات مالية ذات إشارات تالفة..."
-- It also fell back to a hard-coded 5% commission, which would charge drivers
-- even when the admin had configured 0%.
--
-- This migration:
--   1. Stops accept_immediate_ride from writing zero-value transactions.
--   2. Ignores zero rows and uses service_fee_percentage when completing.
--   3. Applies the same zero-safe rule to passenger and driver cancellations.

ALTER TABLE public.rides ADD COLUMN IF NOT EXISTS commission_held DECIMAL(10,2) DEFAULT 0;
ALTER TABLE public.rides ADD COLUMN IF NOT EXISTS commission_held_at TIMESTAMPTZ;
ALTER TABLE public.rides ADD COLUMN IF NOT EXISTS commission_amount DECIMAL(10,2) DEFAULT 0;

CREATE OR REPLACE FUNCTION public.complete_ride(p_ride_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    v_ride RECORD;
    v_driver RECORD;
    v_commission DECIMAL(10,2) := 0;
    v_fee_percentage DECIMAL(5,2) := 0;
    v_setting_text TEXT;
    v_current_role TEXT := COALESCE(current_setting('request.jwt.claim.role', true), current_setting('role', true));
    v_caller_id UUID := auth.uid();
    v_held_count INT := 0;
    v_held_sum DECIMAL(10,2) := 0;
    v_driver_corrupt_count INT := 0;
    v_orphan_held_count INT := 0;
    v_zero_held_count INT := 0;
    v_ride_comm_held DECIMAL(10,2) := 0;
BEGIN
    IF v_current_role IS NULL OR v_current_role NOT IN ('authenticated', 'service_role') THEN
        RAISE EXCEPTION 'غير مصرح: يجب استدعاء الدالة بواسطة دور موثق (authenticated) أو خدمة خلفية (service_role)';
    END IF;

    SELECT * INTO v_ride
    FROM public.rides
    WHERE id = p_ride_id
    FOR UPDATE;

    IF v_ride IS NULL THEN
        RAISE EXCEPTION 'الرحلة غير موجودة برقم: %', p_ride_id;
    END IF;

    IF v_ride.status IN ('completed', 'cancelled_by_driver', 'cancelled_by_customer', 'cancelled') THEN
        RAISE NOTICE 'الرحلة غير قابلة للإكمال لأن حالتها الحالية هي: %', v_ride.status;
        RETURN;
    END IF;

    IF v_ride.status NOT IN ('accepted', 'arrived', 'ongoing') THEN
        RAISE EXCEPTION 'لا يمكن إكمال رحلة بحالة غير نشطة: %', v_ride.status;
    END IF;

    IF v_ride.driver_id IS NULL THEN
        RAISE EXCEPTION 'الرحلة تفتقر لبيانات السائق المعين ولا يمكن إكمالها';
    END IF;

    IF v_current_role = 'authenticated' THEN
        IF v_caller_id IS NULL THEN
            RAISE EXCEPTION 'غير مصرح: يتعذر الحصول على هوية المستدعي الموثق';
        END IF;
        IF v_ride.driver_id <> v_caller_id THEN
            RAISE EXCEPTION 'غير مصرح لك بإكمال رحلة سائق آخر';
        END IF;
    END IF;

    SELECT * INTO v_driver
    FROM public.drivers
    WHERE id = v_ride.driver_id
    FOR UPDATE;

    IF v_driver IS NULL THEN
        RAISE EXCEPTION 'السائق المعين غير موجود برقم: %', v_ride.driver_id;
    END IF;

    -- Zero amounts are valid when the configured service fee is 0%; only
    -- positive held/deducted rows indicate a corrupted sign.
    SELECT COUNT(*) INTO v_driver_corrupt_count
    FROM public.balance_transactions
    WHERE ride_id = p_ride_id
      AND driver_id = v_ride.driver_id
      AND (
          (type = 'commission_held' AND amount > 0)
          OR (type = 'commission_deduction' AND amount > 0)
      );

    IF v_driver_corrupt_count > 0 THEN
        RAISE EXCEPTION 'تم اكتشاف معاملات مالية ذات إشارات تالفة للسائق % في الرحلة %', v_ride.driver_id, p_ride_id;
    END IF;

    SELECT COUNT(*) INTO v_orphan_held_count
    FROM public.balance_transactions
    WHERE ride_id = p_ride_id
      AND type = 'commission_held'
      AND (driver_id IS NULL OR driver_id <> v_ride.driver_id);

    IF v_orphan_held_count > 0 THEN
        RAISE EXCEPTION 'تم اكتشاف سجلات حجز عمولة غير متطابقة أو يتيمة منسوبة لغير السائق المعين للرحلة %', p_ride_id;
    END IF;

    SELECT COUNT(*) INTO v_zero_held_count
    FROM public.balance_transactions
    WHERE ride_id = p_ride_id
      AND driver_id = v_ride.driver_id
      AND type = 'commission_held'
      AND amount = 0;

    SELECT COUNT(*), COALESCE(SUM(-amount), 0)
    INTO v_held_count, v_held_sum
    FROM public.balance_transactions
    WHERE ride_id = p_ride_id
      AND driver_id = v_ride.driver_id
      AND type = 'commission_held'
      AND amount < 0;

    v_ride_comm_held := COALESCE(v_ride.commission_held, 0);

    IF v_ride_comm_held < 0 THEN
        RAISE EXCEPTION 'قيمة العمولة المحجوزة سالبة: %', v_ride_comm_held;
    END IF;

    IF v_held_count > 0 THEN
        IF v_held_sum <> v_ride_comm_held THEN
            RAISE EXCEPTION 'عدم تطابق مجموع سجلات الحجز (%) مع العمولة المحجوزة بالرحلة (%) للرحلة %', v_held_sum, v_ride_comm_held, p_ride_id;
        END IF;
        v_commission := v_held_sum;
    ELSIF v_ride_comm_held > 0 THEN
        RAISE EXCEPTION 'عدم تطابق العمولة المحجوزة بالرحلة (%) مع سجلات الحجز للرحلة %', v_ride_comm_held, p_ride_id;
    ELSIF v_ride.commission_held_at IS NOT NULL OR v_zero_held_count > 0 THEN
        -- Acceptance recorded a zero hold, so the fee at acceptance was 0%.
        v_commission := 0;
    ELSE
        SELECT value INTO v_setting_text
        FROM public.system_settings
        WHERE key = 'service_fee_percentage'
        LIMIT 1;

        IF v_setting_text IS NULL
           OR pg_catalog.btrim(v_setting_text) = ''
           OR pg_catalog.btrim(v_setting_text) !~ '^[0-9]+(\.[0-9]+)?$' THEN
            RAISE EXCEPTION 'فشل في تحديد نسبة العمولة، يرجى المحاولة لاحقاً أو مراجعة الإدارة';
        END IF;

        v_fee_percentage := v_setting_text::DECIMAL;

        IF v_fee_percentage < 0 OR v_fee_percentage > 50 THEN
            RAISE EXCEPTION 'نسبة العمولة غير صالحة: %', v_fee_percentage;
        END IF;

        v_commission := pg_catalog.floor(COALESCE(v_ride.amount, 0) * (v_fee_percentage / 100.0));
    END IF;

    UPDATE public.rides
    SET status = 'completed',
        completed_at = NOW(),
        commission_amount = v_commission,
        updated_at = NOW()
    WHERE id = p_ride_id;

    IF v_held_count = 0 THEN
        IF v_commission > 0 THEN
            UPDATE public.drivers
            SET balance = COALESCE(balance, 0) - v_commission
            WHERE id = v_ride.driver_id;

            INSERT INTO public.balance_transactions (
                driver_id, ride_id, amount, type, description, created_at
            ) VALUES (
                v_ride.driver_id, p_ride_id, -v_commission, 'commission_deduction', 'خصم عمولة الرحلة المكتملة', NOW()
            );
        END IF;
    ELSE
        UPDATE public.balance_transactions
        SET type = 'commission_deduction',
            description = 'خصم عمولة الرحلة (محولة من عمولة مجمدة)'
        WHERE ride_id = p_ride_id
          AND driver_id = v_ride.driver_id
          AND type = 'commission_held'
          AND amount < 0;
    END IF;
END;
$function$;

CREATE OR REPLACE FUNCTION public.accept_immediate_ride(p_ride_id uuid, p_driver_id uuid)
 RETURNS json
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
    v_ride RECORD;
    v_driver RECORD;
    v_commission DECIMAL;
    v_fee_percentage DECIMAL;
    v_setting_text TEXT;
BEGIN
    -- 1. التحقق من المدخلات الأساسية
    IF p_ride_id IS NULL OR p_driver_id IS NULL THEN
        RETURN json_build_object('success', false, 'message', 'بيانات الرحلة أو السائق غير مكتملة');
    END IF;

    -- 2. قراءة نسبة العمولة المركزية ديناميكياً مع الرفض الصارم (Strict Fail-Safe)
    -- تتم هذه الخطوة قبل حجز أي أقفال لتجنب حجز الموارد عند وجود خلل في الإعدادات
    BEGIN
        SELECT value INTO v_setting_text
        FROM public.system_settings
        WHERE key = 'service_fee_percentage'
        LIMIT 1;

        IF v_setting_text IS NULL OR pg_catalog.btrim(v_setting_text) = '' THEN
            RETURN json_build_object('success', false, 'message', 'فشل في تحديد عمولة النظام، يرجى المحاولة لاحقاً أو مراجعة الإدارة');
        END IF;

        IF pg_catalog.btrim(v_setting_text) !~ '^[0-9]+(\.[0-9]+)?$' THEN
            RETURN json_build_object('success', false, 'message', 'فشل في تحديد عمولة النظام، يرجى المحاولة لاحقاً أو مراجعة الإدارة');
        END IF;

        v_fee_percentage := v_setting_text::DECIMAL;

        -- التحقق من مطابقة النسبة للحدود المعتمدة في لوحة الإدارة (0% إلى 50%)
        IF v_fee_percentage < 0 OR v_fee_percentage > 50 THEN
            RETURN json_build_object('success', false, 'message', 'فشل في تحديد عمولة النظام، يرجى المحاولة لاحقاً أو مراجعة الإدارة');
        END IF;

    EXCEPTION WHEN OTHERS THEN
        RETURN json_build_object('success', false, 'message', 'فشل في تحديد عمولة النظام، يرجى المحاولة لاحقاً أو مراجعة الإدارة');
    END;

    -- 3. قفل صف الرحلة فوراً لتسلسل الطلبات المتزامنة ومنع قبول نفس الرحلة من عدة سائقين
    SELECT * INTO v_ride
    FROM public.rides
    WHERE id = p_ride_id
    FOR UPDATE;

    IF v_ride IS NULL THEN
        RETURN json_build_object('success', false, 'message', 'الرحلة غير موجودة');
    END IF;

    -- 4. فحص حالة الرحلة بعد حيازة القفل الحصري (Mutex Lock)
    IF v_ride.status NOT IN ('searching', 'pending', 'awaiting_driver_acceptance') THEN
        RETURN json_build_object('success', false, 'message', 'عذراً، تم قبول هذه الرحلة بالفعل من قبل سائق آخر');
    END IF;

    -- 5. التحقق الصارم من سلامة مبلغ الرحلة (amount > 0)
    IF v_ride.amount IS NULL OR v_ride.amount <= 0 THEN
        RETURN json_build_object('success', false, 'message', 'مبلغ الرحلة غير صالح');
    END IF;

    -- 6. قفل صف السائق بـ FOR UPDATE لتسلسل عمليات قبول الرحلات المختلفة لنفس السائق وحماية الرصيد
    SELECT * INTO v_driver
    FROM public.drivers
    WHERE id = p_driver_id
    FOR UPDATE;

    IF v_driver IS NULL THEN
        RETURN json_build_object('success', false, 'message', 'بيانات السائق غير موجودة');
    END IF;

    -- التحقق الصارم من حالة تفعيل السائق بعد حيازة القفل الحصري (منع السائق المعطل)
    IF NOT COALESCE(v_driver.is_active, false) THEN
        RETURN json_build_object('success', false, 'message', 'حساب السائق غير مفعل');
    END IF;

    -- 7. حساب العمولة وفق النسبة المقروءة والمعتمدة من الإعدادات ديناميكياً (تقريب لأسفل)
    v_commission := pg_catalog.floor(COALESCE(v_ride.amount, 0) * (v_fee_percentage / 100.0));

    -- 8. التحقق من كفاية رصيد السائق المقفول
    IF COALESCE(v_driver.balance, 0) < v_commission THEN
        RETURN json_build_object('success', false, 'message', 'رصيدك غير كافٍ لخصم عمولة الرحلة');
    END IF;

    -- 9. التحديثات الذرية (تحدث فقط بعد اجتياز كافة الفحوصات والتحققات بنجاح)
    -- أ. تحديث حالة الرحلة وتسجيل العمولة المحجوزة
    UPDATE public.rides
    SET status = 'accepted',
        driver_id = p_driver_id,
        driver_accepted = true,
        accepted_at = pg_catalog.now(),
        commission_held = v_commission,
        commission_held_at = pg_catalog.now(),
        updated_at = pg_catalog.now()
    WHERE id = p_ride_id;

    -- ب. خصم العمولة من رصيد السائق (تجميد وحجز ذري دقيق)
    -- عند نسبة عمولة 0% لا نكتب صفًا ماليًا صفريًا ولا نلمس الرصيد.
    IF v_commission > 0 THEN
        UPDATE public.drivers
        SET balance = COALESCE(balance, 0) - v_commission
        WHERE id = p_driver_id;

        INSERT INTO public.balance_transactions (driver_id, ride_id, amount, type, description, created_at)
        VALUES (p_driver_id, p_ride_id, -v_commission, 'commission_held', 'تجميد عمولة الرحلة (سيتم خصمها نهائياً عند الإكمال)', pg_catalog.now());
    END IF;

    -- 10. إرجاع النتيجة بنجاح مع الرصيد الجديد والنسبة المطبقة
    RETURN json_build_object(
        'success', true,
        'message', 'تم قبول الرحلة بنجاح وخصم العمولة',
        'commission_deducted', v_commission,
        'commission_rate_applied', v_fee_percentage,
        'new_balance', COALESCE(v_driver.balance, 0) - v_commission
    );
END;
$function$;


CREATE OR REPLACE FUNCTION public.cancel_ride(p_ride_id uuid, p_cancelled_by text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    v_ride RECORD;
    v_driver RECORD;

    v_total_held DECIMAL(10,2) := 0;
    v_total_refunded DECIMAL(10,2) := 0;
    v_net_unrefunded DECIMAL(10,2) := 0;

    v_settled_count INT := 0;
    v_corrupt_count INT := 0;
    v_held_count INT := 0;
    v_orphan_tx_count INT := 0;
    v_foreign_tx_count INT := 0;

    v_refund_amount DECIMAL(10,2) := 0;
    v_cancelled_by_clean TEXT;

    v_current_role TEXT := COALESCE(
        current_setting('request.jwt.claim.role', true),
        current_setting('role', true)
    );

    v_caller_id UUID := auth.uid();
    v_ride_comm_held DECIMAL(10,2) := 0;

BEGIN
    -- 1. التحقق من الدور المصرح به
    IF v_current_role IS NULL
       OR v_current_role NOT IN ('authenticated', 'service_role') THEN
        RAISE EXCEPTION 'غير مصرح باستدعاء الدالة';
    END IF;

    -- 2. حصر الدالة في إلغاء الراكب
    IF p_cancelled_by IS NULL OR TRIM(p_cancelled_by) = '' THEN
        RAISE EXCEPTION 'جهة الإلغاء مطلوبة';
    END IF;

    v_cancelled_by_clean := LOWER(TRIM(p_cancelled_by));

    IF v_cancelled_by_clean = 'driver' THEN
        RAISE EXCEPTION
        'إلغاء السائق محصور في handle_cancellation_penalty';
    ELSIF v_cancelled_by_clean NOT IN ('customer', 'passenger') THEN
        RAISE EXCEPTION 'جهة الإلغاء غير صالحة';
    END IF;

    -- 3. قفل الرحلة FOR UPDATE لمنع التضارب
    SELECT *
    INTO v_ride
    FROM public.rides
    WHERE id = p_ride_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'الرحلة غير موجودة: %', p_ride_id;
    END IF;

    -- 4. التحقق الأمني المسبق من ملكية الرحلة للمستخدم الموثق (قبل أي خروج)
    IF v_current_role = 'authenticated' THEN

        IF v_caller_id IS NULL THEN
            RAISE EXCEPTION 'هوية المستدعي غير صالحة';
        END IF;

        IF v_ride.passenger_id IS NULL THEN
            RAISE EXCEPTION 'بيانات مالك الرحلة مفقودة';
        END IF;

        IF v_ride.passenger_id <> v_caller_id THEN
            RAISE EXCEPTION 'لا يمكنك إلغاء رحلة راكب آخر';
        END IF;

    END IF;

    -- 5. منع إعادة معالجة الرحلات النهائية (Idempotency آمن بعد إثبات الملكية)
    IF v_ride.status IN (
        'completed',
        'cancelled_by_driver',
        'cancelled_by_customer',
        'cancelled'
    ) THEN
        RETURN;
    END IF;

    -- 6. حصر الحالات القابلة للإلغاء ورفض NULL وأي حالة أخرى باستثناء صريح يمنع النجاح الزائف
    IF v_ride.status IS NULL OR v_ride.status NOT IN (
        'accepted',
        'arrived',
        'ongoing',
        'searching',
        'pending',
        'awaiting_driver_acceptance'
    ) THEN
        RAISE EXCEPTION 'لا يمكن إلغاء رحلة بحالتها الحالية: %', COALESCE(v_ride.status, 'فارغة (NULL)');
    END IF;

    v_ride_comm_held := COALESCE(v_ride.commission_held, 0);

    -- 6. رفض العمولة السالبة
    IF v_ride_comm_held < 0 THEN
        RAISE EXCEPTION
        'قيمة العمولة المحجوزة سالبة: %',
        v_ride_comm_held;
    END IF;

    -- 7. كشف المعاملات المالية اليتيمة
    SELECT COUNT(*)
    INTO v_orphan_tx_count
    FROM public.balance_transactions
    WHERE ride_id = p_ride_id
      AND type IN (
          'commission_held',
          'cancellation_refund',
          'commission_deduction',
          'cancellation_penalty'
      );

    IF v_orphan_tx_count > 0 AND v_ride.driver_id IS NULL THEN
        RAISE EXCEPTION
        'توجد معاملات مالية دون سائق مرتبط بالرحلة';
    END IF;

    IF v_ride_comm_held > 0 AND v_ride.driver_id IS NULL THEN
        RAISE EXCEPTION
        'توجد عمولة محجوزة دون سائق مرتبط بالرحلة';
    END IF;

    -- 8. التدقيق المحاسبي الصارم عند وجود سائق مرتبط
    IF v_ride.driver_id IS NOT NULL THEN

        SELECT COUNT(*)
        INTO v_foreign_tx_count
        FROM public.balance_transactions
        WHERE ride_id = p_ride_id
          AND type IN (
              'commission_held',
              'cancellation_refund',
              'commission_deduction',
              'cancellation_penalty'
          )
          AND (
              driver_id IS NULL
              OR driver_id <> v_ride.driver_id
          );

        IF v_foreign_tx_count > 0 THEN
            RAISE EXCEPTION
            'توجد معاملات مالية منسوبة لسائق آخر أو دون معرف سائق';
        END IF;

        -- منع الاسترداد بعد التسوية النهائية
        SELECT COUNT(*)
        INTO v_settled_count
        FROM public.balance_transactions
        WHERE driver_id = v_ride.driver_id
          AND ride_id = p_ride_id
          AND type IN (
              'commission_deduction',
              'cancellation_penalty'
          );

        IF v_settled_count > 0 THEN
            RAISE EXCEPTION
            'الرحلة مسواة مالياً ولا يمكن استرداد عمولتها';
        END IF;

        -- إجمالي الحجز الفعلي المثبت
        SELECT
            COUNT(*),
            COALESCE(SUM(-amount), 0)
        INTO
            v_held_count,
            v_total_held
        FROM public.balance_transactions
        WHERE driver_id = v_ride.driver_id
          AND ride_id = p_ride_id
          AND type = 'commission_held'
          AND amount < 0;

        -- كشف الإشارات المالية غير الصحيحة
        SELECT COUNT(*)
        INTO v_corrupt_count
        FROM public.balance_transactions
        WHERE driver_id = v_ride.driver_id
          AND ride_id = p_ride_id
          AND (
              (type = 'commission_held' AND amount > 0)
              OR
              (type = 'cancellation_refund' AND amount <= 0)
          );

        IF v_corrupt_count > 0 THEN
            RAISE EXCEPTION
            'تم اكتشاف معاملات مالية ذات إشارات غير صحيحة';
        END IF;

        -- مطابقة مبلغ الحجز مع دفتر الأستاذ
        IF v_ride_comm_held > 0 OR v_total_held > 0 THEN

            IF v_ride_comm_held <> v_total_held THEN
                RAISE EXCEPTION
                'عدم تطابق العمولة المسجلة بالرحلة مع الحجز الفعلي: الرحلة %, الدفتر %',
                v_ride_comm_held,
                v_total_held;
            END IF;

        END IF;

        -- إجمالي الاستردادات السابقة
        SELECT COALESCE(SUM(amount), 0)
        INTO v_total_refunded
        FROM public.balance_transactions
        WHERE driver_id = v_ride.driver_id
          AND ride_id = p_ride_id
          AND type = 'cancellation_refund'
          AND amount > 0;

        IF v_total_refunded > v_total_held THEN
            RAISE EXCEPTION
            'الاستردادات السابقة تتجاوز قيمة الحجز الفعلي';
        END IF;

        -- صافي المبلغ المتبقي للاسترداد
        v_net_unrefunded := v_total_held - v_total_refunded;

        IF v_total_held > 0 AND v_net_unrefunded > 0 THEN

            v_refund_amount := v_net_unrefunded;

            -- قفل صف السائق FOR UPDATE
            SELECT *
            INTO v_driver
            FROM public.drivers
            WHERE id = v_ride.driver_id
            FOR UPDATE;

            IF NOT FOUND THEN
                RAISE EXCEPTION
                'السائق المرتبط بالرحلة غير موجود';
            END IF;

            -- استرداد المبلغ المثبت خصمه فقط دون أي زيادة
            UPDATE public.drivers
            SET balance = COALESCE(balance, 0) + v_refund_amount
            WHERE id = v_ride.driver_id;

            -- تسجيل الاسترداد في دفتر الأستاذ
            INSERT INTO public.balance_transactions (
                driver_id,
                ride_id,
                amount,
                type,
                description,
                created_at
            )
            VALUES (
                v_ride.driver_id,
                p_ride_id,
                v_refund_amount,
                'cancellation_refund',
                'استرجاع عمولة الرحلة - إلغاء الراكب',
                NOW()
            );

        END IF;

    END IF;

    -- 9. تحديث حالة الرحلة بعد نجاح المعالجة المالية
    UPDATE public.rides
    SET
        status = 'cancelled_by_customer',
        cancelled_at = NOW(),
        cancellation_reason = 'إلغاء الراكب',
        commission_held = 0,
        updated_at = NOW()
    WHERE id = p_ride_id;

END;
$function$;


CREATE OR REPLACE FUNCTION public.handle_cancellation_penalty(p_ride_id uuid, p_driver_id uuid, p_amount numeric)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    v_ride RECORD;
    v_driver RECORD;
    v_expected_penalty DECIMAL(10,2) := 0;
    v_current_role TEXT := COALESCE(current_setting('request.jwt.claim.role', true), current_setting('role', true));
    v_caller_id UUID := auth.uid();
    v_held_count INT := 0;
    v_held_sum DECIMAL(10,2) := 0;
    v_corrupt_count INT := 0;
    v_ride_comm_held DECIMAL(10,2) := 0;
    v_prior_penalty_count INT := 0;
    v_prior_penalty_sum DECIMAL(10,2) := 0;
    v_prior_penalty_corrupt INT := 0;
    v_zero_held_count INT := 0;
    v_fee_percentage DECIMAL(5,2) := 0;
    v_setting_text TEXT;
BEGIN
    -- التحقق من الدور المصرح به
    IF v_current_role IS NULL OR v_current_role NOT IN ('authenticated', 'service_role') THEN
        RAISE EXCEPTION 'غير مصرح: يجب استدعاء الدالة بواسطة دور موثق (authenticated) أو خدمة خلفية (service_role)';
    END IF;

    IF p_driver_id IS NULL THEN
        RAISE EXCEPTION 'معرف السائق (p_driver_id) مطلوب ولا يمكن أن يكون NULL';
    END IF;

    -- قفل صف الرحلة فوراً بـ FOR UPDATE
    SELECT * INTO v_ride
    FROM public.rides
    WHERE id = p_ride_id
    FOR UPDATE;

    IF v_ride IS NULL THEN
        RAISE EXCEPTION 'الرحلة غير موجودة برقم: %', p_ride_id;
    END IF;

    -- التحقق من تطابق p_amount مع مبلغ الرحلة الحقيقي المسجل عند تمريره
    IF p_amount IS NOT NULL AND p_amount > 0 AND COALESCE(v_ride.amount, 0) > 0 THEN
        IF p_amount <> v_ride.amount THEN
            RAISE EXCEPTION 'المبلغ المرسل (%) لا يطابق مبلغ الرحلة الفعلي المسجل (%)', p_amount, v_ride.amount;
        END IF;
    END IF;

    -- حظر تطبيق الغرامة على الرحلات المكتملة أو الملغاة بواسطة الراكب أو المسواة
    IF v_ride.status = 'completed' THEN
        RAISE NOTICE 'لا يمكن تطبيق غرامة إلغاء على رحلة مكتملة مسبقاً';
        RETURN;
    END IF;

    IF v_ride.status IN ('cancelled_by_customer', 'cancelled') THEN
        RAISE EXCEPTION 'لا يمكن تطبيق غرامة إلغاء سائق على رحلة ملغاة مسبقاً بواسطة الراكب أو منصة الخدمة';
    END IF;

    -- التحقق من حظر الاستدعاء بـ driver_id مفقود على الرحلة أو عدم المطابقة
    IF v_ride.driver_id IS NULL THEN
        RAISE EXCEPTION 'لا يوجد سائق عين لهذه الرحلة لتطبيق الغرامة عليه';
    END IF;

    IF v_ride.driver_id <> p_driver_id THEN
        RAISE EXCEPTION 'السائق المرسل (%) لا يطابق السائق المعين للرحلة (%)', p_driver_id, v_ride.driver_id;
    END IF;

    -- التحقق الأمني من الملكية لصلاحية authenticated
    IF v_current_role = 'authenticated' THEN
        IF v_caller_id IS NULL THEN
            RAISE EXCEPTION 'غير مصرح: يتعذر الحصول على هوية المستدعي الموثق';
        END IF;
        IF p_driver_id <> v_caller_id THEN
            RAISE EXCEPTION 'غير مصرح لك بتطبيق غرامة على رحلة سائق آخر';
        END IF;
    END IF;

    -- 1. حساب الغرامة المستحقة وفق المنطق المالي الحالي من بيانات الرحلة وسجلات الحجز (دون الاعتماد على p_amount)
    SELECT COUNT(*), COALESCE(SUM(-amount), 0)
    INTO v_held_count, v_held_sum
    FROM public.balance_transactions
    WHERE ride_id = p_ride_id
      AND driver_id = p_driver_id
      AND type = 'commission_held'
      AND amount < 0;

    SELECT COUNT(*) INTO v_corrupt_count
    FROM public.balance_transactions
    WHERE ride_id = p_ride_id
      AND ((type = 'commission_held' AND amount > 0) OR (type = 'cancellation_penalty' AND amount > 0));

    IF v_corrupt_count > 0 THEN
        RAISE EXCEPTION 'تم اكتشاف معاملات مالية ذات إشارات تالفة للرحلة %', p_ride_id;
    END IF;

    SELECT COUNT(*) INTO v_zero_held_count
    FROM public.balance_transactions
    WHERE ride_id = p_ride_id
      AND driver_id = p_driver_id
      AND type = 'commission_held'
      AND amount = 0;

    v_ride_comm_held := COALESCE(v_ride.commission_held, 0);

    IF v_held_count > 0 OR v_ride_comm_held > 0 THEN
        IF v_held_sum <> v_ride_comm_held THEN
            RAISE EXCEPTION 'عدم تطابق مجموع سجلات الحجز (%) مع العمولة المحجوزة بالرحلة (%) قبل تطبيق الغرامة للرحلة %', v_held_sum, v_ride_comm_held, p_ride_id;
        END IF;
        v_expected_penalty := v_held_sum;
    ELSIF v_ride.commission_held_at IS NOT NULL OR v_zero_held_count > 0 THEN
        -- Acceptance recorded a zero hold, so the fee at acceptance was 0%.
        v_expected_penalty := 0;
    ELSE
        SELECT value INTO v_setting_text
        FROM public.system_settings
        WHERE key = 'service_fee_percentage'
        LIMIT 1;

        IF v_setting_text IS NULL
           OR pg_catalog.btrim(v_setting_text) = ''
           OR pg_catalog.btrim(v_setting_text) !~ '^[0-9]+(\.[0-9]+)?$' THEN
            RAISE EXCEPTION 'فشل في تحديد نسبة العمولة، يرجى المحاولة لاحقاً أو مراجعة الإدارة';
        END IF;

        v_fee_percentage := v_setting_text::DECIMAL;

        IF v_fee_percentage < 0 OR v_fee_percentage > 50 THEN
            RAISE EXCEPTION 'نسبة العمولة غير صالحة: %', v_fee_percentage;
        END IF;

        v_expected_penalty := pg_catalog.floor(COALESCE(v_ride.amount, 0) * (v_fee_percentage / 100.0));
    END IF;

    -- 2. التحقق من أي غرامة سابقة ومطابقة مجموعها للمبلغ المستحق الفعلي بدقة
    IF v_ride.status = 'cancelled_by_driver' THEN
        SELECT COUNT(*), COALESCE(SUM(-amount), 0)
        INTO v_prior_penalty_count, v_prior_penalty_sum
        FROM public.balance_transactions
        WHERE ride_id = p_ride_id AND driver_id = p_driver_id AND type = 'cancellation_penalty' AND amount < 0;

        IF v_prior_penalty_count > 0 THEN
            -- إذا كان هناك سجلات مكررة متعارضة أو المجموع لا يطابق المستحق تماماً -> إيقاف العملية بـ EXCEPTION
            IF v_prior_penalty_count > 1 OR v_prior_penalty_sum <> v_expected_penalty THEN
                RAISE EXCEPTION 'تعارض مالي: مجموع الغرامة السابقة (%) أو عدد سجلاتها (%) لا يطابق الغرامة المستحقة (%) للرحلة %', v_prior_penalty_sum, v_prior_penalty_count, v_expected_penalty, p_ride_id;
            END IF;

            -- إذا كان المبلغ مطابقاً تماماً وسجلاً واحداً صحيحاً -> اعتباره منفذاً ولا يخصم مجدداً
            RAISE NOTICE 'الغرامة مطبقة مسبقاً لهذه الرحلة ومطابقة تماماً للمستحق';
            RETURN;
        END IF;
    END IF;

    -- قفل صف السائق بـ FOR UPDATE
    SELECT * INTO v_driver
    FROM public.drivers
    WHERE id = p_driver_id
    FOR UPDATE;

    IF v_driver IS NULL THEN
        RAISE EXCEPTION 'السائق غير موجود';
    END IF;

    -- تحديث حالة الرحلة
    UPDATE public.rides
    SET status = 'cancelled_by_driver',
        cancelled_at = NOW(),
        cancellation_reason = 'إلغاء السائق وتطبيق الغرامة',
        updated_at = NOW()
    WHERE id = p_ride_id;

    -- تطبيق الخصم أو التحويل الحسابي بمبلغ الغرامة المستحقة المحسوبة
    IF v_held_count = 0 THEN
        IF v_expected_penalty > 0 THEN
            UPDATE public.drivers
            SET balance = COALESCE(balance, 0) - v_expected_penalty
            WHERE id = p_driver_id;

            INSERT INTO public.balance_transactions (
                driver_id, ride_id, amount, type, description, created_at
            ) VALUES (
                p_driver_id, p_ride_id, -v_expected_penalty, 'cancellation_penalty', 'خصم رسوم إلغاء الرحلة', NOW()
            );
        END IF;
    ELSE
        UPDATE public.balance_transactions
        SET type = 'cancellation_penalty',
            description = 'خصم رسوم إلغاء الرحلة (محولة من عمولة مجمدة)'
        WHERE ride_id = p_ride_id
          AND driver_id = p_driver_id
          AND type = 'commission_held';
    END IF;
END;
$function$;



-- Financial functions are called by the server with the service role only.
REVOKE EXECUTE ON FUNCTION public.complete_ride(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.complete_ride(uuid) TO service_role;
REVOKE EXECUTE ON FUNCTION public.cancel_ride(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cancel_ride(uuid, text) TO service_role;
REVOKE EXECUTE ON FUNCTION public.accept_immediate_ride(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.accept_immediate_ride(uuid, uuid) TO service_role;

NOTIFY pgrst, 'reload schema';
