import { createClient } from '@supabase/supabase-js';
import crypto from 'crypto';
import { verifyToken } from './_token-utils.js';

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

export let supabase = SUPABASE_URL && SUPABASE_SERVICE_ROLE_KEY ? createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY) : null;

export function setSupabaseClient(client) {
    supabase = client;
}

async function hasActiveLimousineContract(userId, role) {
    const column = role === 'driver' ? 'driver_id' : 'passenger_id';
    const { data, error } = await supabase.from('limousine_contracts').select('id')
        .eq(column, userId).in('status', ['booked', 'active', 'completion_requested', 'awaiting_settlement', 'disputed'])
        .gt('commission_held', 0)
        .gt('scheduled_end_at', new Date().toISOString()).limit(1);
    if (error) throw error;
    return !!(data && data.length);
}

export default async function handler(req, res) {
    // Enable CORS
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

    if (req.method === 'OPTIONS') {
        return res.status(200).end();
    }

    if (req.method !== 'POST') {
        return res.status(405).json({ success: false, error: 'Method not allowed' });
    }

    if (!supabase) {
        return res.status(503).json({ success: false, error: 'Supabase server configuration is unavailable' });
    }

    try {
        // التحقق من التوكن في كل الطلبات الواردة إلى Rides API
        let session;
        try {
            session = verifyToken(req);
        } catch (tokenErr) {
            return res.status(401).json({ success: false, error: tokenErr.message });
        }

        const { action } = req.body;

        if (!action) {
            return res.status(400).json({ success: false, error: 'Action is required' });
        }

        // --- PASSENGER SEARCH STATE: server-authorized writes only ---
        if (action === 'passenger_search_update') {
            if (!session || session.role !== 'passenger') {
                return res.status(403).json({ success: false, error: 'غير مصرح: هذه العملية متاحة للراكب صاحب الطلب فقط' });
            }
            const { rideId, operation, driverId, notificationId } = req.body;
            if (!rideId || !operation) return res.status(400).json({ success: false, error: 'rideId and operation are required' });

            const { data: ride, error: rideError } = await supabase
                .from('rides').select('id, passenger_id, status, driver_id').eq('id', rideId).maybeSingle();
            if (rideError) throw rideError;
            if (!ride || String(ride.passenger_id) !== String(session.id)) {
                return res.status(404).json({ success: false, error: 'الرحلة غير موجودة أو لا تخص حسابك' });
            }

            let update;
            let query;
            if (operation === 'assign_candidate') {
                if (!driverId || !['searching', 'awaiting_driver_acceptance'].includes(ride.status)) {
                    return res.status(409).json({ success: false, error: 'حالة الرحلة لا تسمح بتعيين هذا السائق' });
                }
                const { data: candidate, error: driverError } = await supabase
                    .from('drivers')
                    .select('id, full_name, phone, whatsapp_number, is_active, is_approved, is_online, is_available, is_banned')
                    .eq('id', driverId).maybeSingle();
                if (driverError) throw driverError;
                if (!candidate || candidate.is_active !== true || candidate.is_approved !== true ||
                    candidate.is_online !== true || candidate.is_available !== true || candidate.is_banned === true) {
                    return res.status(403).json({ success: false, error: 'السائق المختار غير متاح حالياً' });
                }
                update = {
                    driver_id: candidate.id,
                    driver_name: candidate.full_name,
                    driver_phone: candidate.phone || candidate.whatsapp_number,
                    status: 'awaiting_driver_acceptance',
                    notification_sent: true,
                    notification_id: notificationId || null,
                    previous_driver_id: ride.driver_id || null,
                    driver_rejected: false,
                    updated_at: new Date().toISOString()
                };
                query = supabase.from('rides').update(update)
                    .eq('id', rideId).eq('passenger_id', session.id)
                    .in('status', ['searching', 'awaiting_driver_acceptance']);
            } else if (operation === 'reset_candidate') {
                if (!driverId || ride.status !== 'awaiting_driver_acceptance' || String(ride.driver_id) !== String(driverId)) {
                    return res.status(409).json({ success: false, error: 'تغيرت حالة السائق المرشح؛ أعد تحميل حالة الرحلة' });
                }
                update = {
                    driver_id: null, driver_name: null, driver_phone: null,
                    status: 'searching', driver_rejected: false, updated_at: new Date().toISOString()
                };
                query = supabase.from('rides').update(update)
                    .eq('id', rideId).eq('passenger_id', session.id)
                    .eq('driver_id', driverId).eq('status', 'awaiting_driver_acceptance');
            } else if (operation === 'no_drivers_found') {
                if (!['searching', 'awaiting_driver_acceptance'].includes(ride.status)) {
                    return res.status(409).json({ success: false, error: 'لا يمكن إنهاء البحث في الحالة الحالية' });
                }
                update = {
                    status: 'no_drivers_found', search_ended_at: new Date().toISOString(),
                    updated_at: new Date().toISOString()
                };
                query = supabase.from('rides').update(update)
                    .eq('id', rideId).eq('passenger_id', session.id)
                    .in('status', ['searching', 'awaiting_driver_acceptance']);
            } else {
                return res.status(400).json({ success: false, error: 'عملية تحديث البحث غير معروفة' });
            }

            const { data: updatedRide, error: updateError } = await query.select().maybeSingle();
            if (updateError) throw updateError;
            if (!updatedRide) return res.status(409).json({ success: false, error: 'تعذر تحديث الرحلة بسبب تغير حالتها؛ أعد المحاولة' });
            return res.status(200).json({ success: true, ride: updatedRide });
        }

        // --- 1. CREATE RIDE ---
        if (action === 'create') {
            const {
                passengerId, requestId, fromCity, toCity, basePrice, finalPrice,
                pickupLat, pickupLng, pickupAddress,
                destinationLat, destinationLng, destinationAddress,
                amount, distanceKm, carType
            } = req.body;

            if (!passengerId || !pickupLat || !pickupLng || !amount) {
                return res.status(400).json({ success: false, error: 'بيانات غير كافية لإنشاء الرحلة' });
            }

            // التحقق من الصلاحيات: يجب أن يكون المستخدم راكباً ومطابقاً للـ passengerId
            if (!session || session.role !== 'passenger' || String(session.id).trim() !== String(passengerId).trim()) {
                return res.status(403).json({ success: false, error: 'غير مصرح: لا يمكنك إنشاء رحلة باسم مستخدم آخر' });
            }

            if (await hasActiveLimousineContract(passengerId, 'passenger')) {
                return res.status(403).json({ success: false, error: 'لديك عقد ليموزين سارٍ. لا يمكنك طلب رحلة داخلية حتى انتهاء العقد.' });
            }

            // Verify passenger exists and is verified
            const { data: passenger, error: pErr } = await supabase
                .from('customers')
                .select('id, is_verified, full_name, phone')
                .eq('id', passengerId)
                .single();

            if (pErr || !passenger) {
                return res.status(400).json({ success: false, error: 'الراكب غير مسجل في النظام' });
            }

            if (!passenger.is_verified) {
                return res.status(403).json({ success: false, error: 'الحساب غير مفعل' });
            }

            // Generate UUID for request_id if not provided
            let reqId = requestId;
            if (!reqId) {
                try {
                    reqId = crypto.randomUUID();
                } catch (e) {
                    reqId = 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function(c) {
                        var r = Math.random() * 16 | 0, v = c == 'x' ? r : (r & 0x3 | 0x8);
                        return v.toString(16);
                    });
                }
            }

            // Create ride using the exact schema column names
            const { data, error } = await supabase
                .from('rides')
                .insert([{
                    request_id: reqId,
                    passenger_id: passengerId,
                    passenger_name: passenger.full_name,
                    passenger_phone: passenger.phone,
                    from_city: fromCity || 'غير محدد',
                    to_city: toCity || 'غير محدد',
                    vehicle_category: carType,
                    base_price: basePrice || Math.round(amount),
                    final_price: finalPrice || Math.round(amount),
                    amount: amount,
                    pickup_lat: pickupLat,
                    pickup_lng: pickupLng,
                    pickup_address: pickupAddress,
                    destination_lat: destinationLat,
                    destination_lng: destinationLng,
                    destination_address: destinationAddress,
                    distance_km: distanceKm,
                    status: 'searching',
                    search_started_at: new Date().toISOString(),
                    driver_accepted: false,
                    driver_rejected: false,
                    created_at: new Date().toISOString(),
                    updated_at: new Date().toISOString()
                }])
                .select()
                .single();

            if (error) throw error;

            return res.status(200).json({ success: true, ride: data });
        }

        // --- 2. ACCEPT RIDE (RPC WRAPPER) ---
        if (action === 'accept') {
            const { rideId, driverId } = req.body;

            if (!rideId || !driverId) {
                return res.status(400).json({ success: false, error: 'rideId and driverId are required' });
            }

            // التحقق من الصلاحيات: يجب أن يكون المستخدم سائقاً ومطابقاً للـ driverId
            if (!session || session.role !== 'driver' || String(session.id).trim() !== String(driverId).trim()) {
                return res.status(403).json({ success: false, error: 'غير مصرح: لا يمكنك قبول رحلة باسم سائق آخر' });
            }

            if (await hasActiveLimousineContract(driverId, 'driver')) {
                return res.status(403).json({ success: false, error: 'لديك عقد ليموزين سارٍ. لا يمكنك قبول رحلات داخلية خلال مدة العقد.' });
            }

            // Check if driver is active
            const { data: driver } = await supabase
                .from('drivers')
                .select('is_active, balance')
                .eq('id', driverId)
                .single();

            if (!driver || !driver.is_active) {
                return res.status(403).json({ success: false, error: 'حساب السائق غير مفعل' });
            }

            // Check 3-Hour Driver Travel Lockout
            const serverTime = new Date();
            const { data: driverTravelTrips } = await supabase
                .from('travel_trips')
                .select('from_city, to_city, departure_time, status, commission_status')
                .eq('driver_id', driverId)
                .in('status', ['driver_selected', 'in_progress', 'commission_reserved', 'final_active']);

            if (driverTravelTrips && driverTravelTrips.length > 0) {
                for (const trip of driverTravelTrips) {
                    // Ignore trips where commission failed, cancelled, or driver was stripped
                    if (trip.status === 'cancelled' || trip.commission_status === 'failed') {
                        continue;
                    }

                    if (trip.status === 'in_progress') {
                        return res.status(403).json({ success: false, error: `عليك الاستعداد لرحلتك السفرية من (${trip.from_city || '—'}) إلى (${trip.to_city || '—'}). لا يمكنك استقبال رحلات داخلية أثناء وجود رحلة سفرية جارية.` });
                    }
                    if (trip.departure_time) {
                        const depTime = new Date(trip.departure_time).getTime();
                        const hoursUntilDep = (depTime - serverTime.getTime()) / (1000 * 60 * 60);

                        if (hoursUntilDep <= 3 && hoursUntilDep >= -12) {
                            return res.status(403).json({ success: false, error: `عليك الاستعداد لرحلتك السفرية من (${trip.from_city || '—'}) إلى (${trip.to_city || '—'}). يمنع استقبال أي طلب جديد خلال الـ 3 ساعات السابقة للرحلة.` });
                        }
                    }
                }
            }

            const { data, error } = await supabase.rpc('accept_immediate_ride', {
                p_ride_id: rideId,
                p_driver_id: driverId
            });

            if (error) {
                return res.status(400).json({ success: false, error: error.message });
            }

            if (data && data.success === false) {
                return res.status(400).json({ success: false, error: data.message || 'فشل قبول الرحلة' });
            }

            return res.status(200).json({ success: true, result: data });
        }

        // --- 3. UPDATE STATUS (FROM DRIVER) ---
        if (action === 'update_status') {
            const { rideId, driverId, status } = req.body;

            if (!rideId || !status) {
                return res.status(400).json({ success: false, error: 'rideId and status are required' });
            }

            // التحقق من الصلاحيات: السائق المعين للرحلة حصراً
            if (!session || session.role !== 'driver') {
                return res.status(403).json({ success: false, error: 'غير مصرح: السائقون فقط يمكنهم تحديث حالة الرحلة' });
            }

            const effectiveDriverId = driverId || session.id;
            if (String(session.id).trim() !== String(effectiveDriverId).trim()) {
                return res.status(403).json({ success: false, error: 'غير مصرح: لا يمكنك تحديث الحالة باسم سائق آخر' });
            }

            // لا يسمح هذا المسار إلا بانتقالات التشغيل غير المالية.
            // إكمال الرحلة يمر حصراً عبر action=complete لتسوية العمولة.
            if (!['arrived', 'ongoing'].includes(status)) {
                return res.status(400).json({ success: false, error: 'حالة الرحلة المطلوبة غير مسموح بها' });
            }

            const { data: ride, error: rideError } = await supabase
                .from('rides')
                .select('id, driver_id, status')
                .eq('id', rideId)
                .maybeSingle();

            if (rideError) throw rideError;
            if (!ride || String(ride.driver_id) !== String(session.id)) {
                return res.status(403).json({ success: false, error: 'غير مصرح بتحديث حالة هذه الرحلة' });
            }

            const allowedNextStatus = {
                accepted: 'arrived',
                arrived: 'ongoing'
            };
            if (allowedNextStatus[ride.status] !== status) {
                return res.status(409).json({ success: false, error: 'انتقال حالة الرحلة غير صالح أو تغيرت حالتها؛ أعد تحميل الرحلة' });
            }

            const updatePayload = {
                status,
                updated_at: new Date().toISOString()
            };
            if (status === 'ongoing') {
                updatePayload.started_at = new Date().toISOString();
            }

            // Compare-and-set يمنع سباق تحديث الحالة من أكثر من طلب متزامن.
            const { data, error } = await supabase
                .from('rides')
                .update(updatePayload)
                .eq('id', rideId)
                .eq('driver_id', session.id)
                .eq('status', ride.status)
                .select()
                .maybeSingle();

            if (error) throw error;
            if (!data) {
                return res.status(409).json({ success: false, error: 'تغيرت حالة الرحلة بالتزامن؛ أعد تحميل الصفحة' });
            }

            return res.status(200).json({ success: true, ride: data });
        }

        // --- 4. COMPLETE RIDE (RPC WRAPPER) ---
        if (action === 'complete') {
            const { rideId } = req.body;

            if (!rideId) {
                return res.status(400).json({ success: false, error: 'rideId is required' });
            }

            // التحقق من الصلاحيات: يجب أن يكون المستخدم سائقاً ومرتبطاً بهذه الرحلة
            if (!session || session.role !== 'driver') {
                return res.status(403).json({ success: false, error: 'غير مصرح: السائقون فقط يمكنهم إكمال الرحلة' });
            }

            const { data: rideData, error: rideErr } = await supabase
                .from('rides')
                .select('driver_id')
                .eq('id', rideId)
                .single();

            if (rideErr || !rideData || rideData.driver_id !== session.id) {
                return res.status(403).json({ success: false, error: 'غير مصرح: لا يمكنك إكمال رحلة غير منسوبة إليك' });
            }

            const { error } = await supabase.rpc('complete_ride', { p_ride_id: rideId });

            if (error) {
                return res.status(400).json({ success: false, error: error.message });
            }

            return res.status(200).json({ success: true });
        }

        // --- 5. CANCEL BY PASSENGER (WITH STRICT RPC INTEGRATION & ROLE VERIFICATION) ---
        if (action === 'cancel_by_passenger') {
            const { rideId, driverRequested } = req.body;

            if (!rideId) {
                return res.status(400).json({ success: false, error: 'rideId is required' });
            }

            // 1. التحقق الصارم أن دور المستخدم الموثق في التوكن هو passenger حصراً
            if (!session || session.role !== 'passenger') {
                return res.status(403).json({ success: false, error: 'غير مصرح: يجب أن تكون راكباً لإلغاء هذه الرحلة' });
            }

            // 2. التحقق من وجود الرحلة
            const { data: rideData, error: rErr } = await supabase
                .from('rides')
                .select('*')
                .eq('id', rideId)
                .single();

            if (rErr || !rideData) {
                return res.status(404).json({ success: false, error: 'الرحلة غير موجودة' });
            }

            // 3. رفض الرحلة التي لا تحتوي على passenger_id
            if (!rideData.passenger_id) {
                return res.status(403).json({ success: false, error: 'بيانات مالك الرحلة مفقودة وغير مصرح بإلغائها' });
            }

            // 4. التأكد الصارم أن session.id يطابق rideData.passenger_id تماماً
            if (String(session.id).trim() !== String(rideData.passenger_id).trim()) {
                return res.status(403).json({ success: false, error: 'غير مصرح لك بإلغاء رحلة راكب آخر' });
            }

            // 5. استدعاء الدالة الذرية المحمية cancel_ride عبر RPC فقط مع تحديد p_cancelled_by: 'customer' برمجياً من الخادم
            const { error: rpcError } = await supabase.rpc('cancel_ride', {
                p_ride_id: rideId,
                p_cancelled_by: 'customer'
            });

            if (rpcError) {
                return res.status(400).json({ success: false, error: rpcError.message });
            }

            let driverReportLogged = false;
            let driverTemporarilyBanned = false;
            if (driverRequested === true && rideData.driver_id) {
                const violationType = 'driver_requested_passenger_cancellation';
                const description = `بلاغ راكب: طلب السائق إلغاء الرحلة الداخلية ${rideId}`;

                const { count: previousReports, error: countError } = await supabase
                    .from('driver_violations')
                    .select('id', { count: 'exact', head: true })
                    .eq('driver_id', rideData.driver_id)
                    .eq('violation_type', violationType);
                if (!countError) {
                    const { data: duplicate } = await supabase
                        .from('driver_violations')
                        .select('id')
                        .eq('driver_id', rideData.driver_id)
                        .eq('violation_type', violationType)
                        .eq('description', description)
                        .limit(1)
                        .maybeSingle();

                    if (!duplicate) {
                        const { error: reportError } = await supabase
                            .from('driver_violations')
                            .insert({
                                driver_id: rideData.driver_id,
                                trip_id: null,
                                violation_type: violationType,
                                description,
                                penalty_amount: 0,
                                penalty_applied: false
                            });

                        if (!reportError) {
                            driverReportLogged = true;
                            if ((previousReports || 0) >= 1) {
                                const banUntil = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
                                const { error: banError } = await supabase
                                    .from('drivers')
                                    .update({
                                        is_banned: true,
                                        ban_reason: 'تكرار بلاغات طلب السائق من الراكب إلغاء الرحلة',
                                        ban_until: banUntil
                                    })
                                    .eq('id', rideData.driver_id);
                                driverTemporarilyBanned = !banError;
                            }
                        }
                    } else {
                        driverReportLogged = true;
                    }
                }
            }

            return res.status(200).json({
                success: true,
                finalStatus: 'cancelled_by_customer',
                cancellationReason: 'إلغاء الراكب',
                driverReportLogged,
                driverTemporarilyBanned
            });
        }

        // --- 6. CANCEL BY DRIVER ---
        if (action === 'cancel_by_driver') {
            const { rideId, driverId, amount } = req.body;

            if (!rideId || !driverId) {
                return res.status(400).json({ success: false, error: 'rideId and driverId are required' });
            }

            // التحقق من الصلاحيات: يجب أن يكون المستخدم سائقاً ومطابقاً للـ driverId
            if (!session || session.role !== 'driver' || String(session.id).trim() !== String(driverId).trim()) {
                return res.status(403).json({ success: false, error: 'غير مصرح: لا يمكنك إلغاء رحلة باسم سائق آخر' });
            }

            const { data: rideData, error: rideErr } = await supabase
                .from('rides')
                .select('driver_id')
                .eq('id', rideId)
                .single();

            if (rideErr || !rideData || rideData.driver_id !== session.id) {
                return res.status(403).json({ success: false, error: 'غير مصرح: هذه الرحلة غير منسوبة إليك' });
            }

            const { error } = await supabase.rpc('handle_cancellation_penalty', {
                p_ride_id: rideId,
                p_driver_id: driverId,
                p_amount: amount || 0
            });

            if (error) throw error;

            return res.status(200).json({ success: true });
        }

        // --- 7. BAN DRIVER (24 HOURS - ADMIN ONLY) ---
        if (action === 'ban_driver') {
            const { driverId, reason } = req.body;

            // التحقق الأمني الصارم: حظر السائق عملية إدارية محصورة في دور admin فقط
            if (!session || session.role !== 'admin') {
                return res.status(403).json({ success: false, error: 'غير مصرح: هذه العملية تتطلب صلاحيات إدارية' });
            }

            if (!driverId) {
                return res.status(400).json({ success: false, error: 'driverId is required' });
            }

            const banUntil = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();

            const { error } = await supabase
                .from('drivers')
                .update({
                    is_banned: true,
                    ban_reason: reason || 'مخالفة شروط الخدمة - طلب الإلغاء من الراكب',
                    ban_until: banUntil
                })
                .eq('id', driverId);

            if (error) throw error;

            return res.status(200).json({ success: true, banUntil });
        }

        // --- 8. REJECT BY DRIVER ---
        if (action === 'reject') {
            const { rideId, driverId } = req.body;

            if (!rideId || !driverId) {
                return res.status(400).json({ success: false, error: 'rideId and driverId are required' });
            }

            // التحقق من الصلاحيات: السائق المعين حصراً
            if (!session || session.role !== 'driver' || String(session.id).trim() !== String(driverId).trim()) {
                return res.status(403).json({ success: false, error: 'غير مصرح: لا يمكنك رفض رحلة باسم سائق آخر' });
            }

            // Verify if the current driver is indeed the one assigned
            const { data: ride, error: fetchError } = await supabase
                .from('rides')
                .select('driver_id')
                .eq('id', rideId)
                .maybeSingle();

            if (fetchError) {
                return res.status(500).json({ success: false, error: 'حدث خطأ أثناء جلب بيانات الرحلة' });
            }

            if (!ride) {
                return res.status(404).json({ success: false, error: 'الرحلة غير موجودة' });
            }

            if (ride.driver_id !== driverId) {
                return res.status(403).json({ success: false, error: 'غير مصرح برفض هذه الرحلة' });
            }

            // Update the ride status and driver_rejected
            const { data, error } = await supabase
                .from('rides')
                .update({
                    driver_id: null,
                    driver_name: null,
                    driver_phone: null,
                    status: 'searching',
                    driver_rejected: true, // Mark that driver has rejected, so sequential search continues immediately!
                    updated_at: new Date().toISOString()
                })
                .eq('id', rideId)
                .select()
                .single();

            if (error) throw error;

            return res.status(200).json({ success: true, ride: data });
        }

        // --- 9. SUBMIT COMPLAINT ---
        if (action === 'submit_complaint') {
            const { userId, userType, userName, accountType, whatsapp, phone, complaintType, message, rating } = req.body;

            if (!userId || !userType || !userName || !phone || !message) {
                return res.status(400).json({ success: false, error: 'الرجاء ملء كافة الحقول المطلوبة' });
            }

            // التحقق من الصلاحيات: مطابقة هوية التوكن ونوع الحساب مع مرسل الشكوى
            if (!session || String(session.id).trim() !== String(userId).trim() || session.role !== userType) {
                return res.status(403).json({ success: false, error: 'غير مصرح: لا يمكنك إرسال شكوى باسم مستخدم آخر' });
            }

            if (userType !== 'driver' && userType !== 'passenger') {
                return res.status(400).json({ success: false, error: 'نوع المستخدم غير صالح' });
            }

            const sanitizedUserName = userName.trim().substring(0, 100);
            const sanitizedPhone = phone.trim().substring(0, 30);
            const sanitizedWhatsapp = whatsapp ? whatsapp.trim().substring(0, 30) : null;
            const sanitizedMessage = message.trim().substring(0, 2000);
            const sanitizedComplaintType = complaintType ? complaintType.trim().substring(0, 100) : 'general';
            const sanitizedAccountType = accountType ? accountType.trim().substring(0, 50) : null;
            const validRating = rating ? Math.max(0, Math.min(5, parseInt(rating))) : 0;

            const { data, error } = await supabase
                .from('complaints')
                .insert([{
                    user_id: userId,
                    user_type: userType,
                    user_name: sanitizedUserName,
                    account_type: sanitizedAccountType,
                    whatsapp: sanitizedWhatsapp,
                    phone: sanitizedPhone,
                    complaint_type: sanitizedComplaintType,
                    message: sanitizedMessage,
                    rating: validRating,
                    status: 'new',
                    created_at: new Date().toISOString()
                }])
                .select()
                .single();

            if (error) throw error;

            return res.status(200).json({ success: true, complaint: data });
        }

        return res.status(400).json({ success: false, error: 'Unknown action' });

    } catch (error) {
        console.error('Error in secure rides handler:', error);
        return res.status(500).json({ success: false, error: 'حدث خطأ في تنفيذ عملية الرحلة: ' + error.message });
    }
}
