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

const DEFAULT_WORK_MODE_HOURS = 8;
const DRIVER_LOCATION_FRESHNESS_MS = 24 * 60 * 60 * 1000;

async function getWorkModeDurationHours() {
    const { data } = await supabase.from('system_settings')
        .select('value')
        .eq('key', 'driver_work_mode_duration_hours')
        .maybeSingle();
    const hours = Number(data && data.value);
    return Number.isFinite(hours) && hours > 0 ? hours : DEFAULT_WORK_MODE_HOURS;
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

        // --- SECURE CLIENT READ/SEARCH ACTIONS ---
        if (action === 'get_ride') {
            const { rideId } = req.body;
            if (!rideId) return res.status(400).json({ success: false, error: 'rideId is required' });
            if (!['passenger', 'driver'].includes(session.role)) {
                return res.status(403).json({ success: false, error: 'غير مصرح بعرض الرحلة' });
            }

            const rideSelect = session.role === 'driver'
                ? '*, passenger:passenger_id (id, full_name, phone, phone2)'
                : '*';
            const { data: ride, error } = await supabase.from('rides')
                .select(rideSelect).eq('id', rideId).maybeSingle();
            if (error) throw error;
            if (!ride) return res.status(404).json({ success: false, error: 'الرحلة غير موجودة' });

            // rides.driver_id has no PostgREST relationship, so attach the driver explicitly.
            if (session.role === 'passenger' && ride.driver_id) {
                const { data: driver, error: driverError } = await supabase.from('drivers')
                    .select('id, full_name, phone, whatsapp_number, car_model, car_color, car_plate')
                    .eq('id', ride.driver_id).maybeSingle();
                if (driverError) throw driverError;
                ride.driver = driver || null;
            }

            const participantId = session.role === 'passenger' ? ride.passenger_id : ride.driver_id;
            if (String(participantId || '') !== String(session.id)) {
                return res.status(403).json({ success: false, error: 'غير مصرح بعرض رحلة لا تخص حسابك' });
            }
            return res.status(200).json({ success: true, ride });
        }

        if (action === 'get_ride_status') {
            const { rideId } = req.body;
            if (!rideId) return res.status(400).json({ success: false, error: 'rideId is required' });
            if (!['passenger', 'driver'].includes(session.role)) {
                return res.status(403).json({ success: false, error: 'غير مصرح بعرض حالة الرحلة' });
            }
            const { data: ride, error } = await supabase.from('rides')
                .select('id, passenger_id, driver_id, status, driver_rejected, cancellation_reason')
                .eq('id', rideId).maybeSingle();
            if (error) throw error;
            if (!ride) return res.status(404).json({ success: false, error: 'الرحلة غير موجودة' });
            const participantId = session.role === 'passenger' ? ride.passenger_id : ride.driver_id;
            if (String(participantId || '') !== String(session.id)) {
                return res.status(403).json({ success: false, error: 'غير مصرح بعرض حالة رحلة لا تخص حسابك' });
            }
            return res.status(200).json({ success: true, ride });
        }

        if (action === 'get_active_ride') {
            if (!['passenger', 'driver'].includes(session.role)) {
                return res.status(403).json({ success: false, error: 'غير مصرح بعرض الرحلات النشطة' });
            }
            const ownerColumn = session.role === 'passenger' ? 'passenger_id' : 'driver_id';
            const activeStatuses = session.role === 'passenger'
                ? ['searching', 'awaiting_driver_acceptance', 'accepted', 'arrived', 'ongoing']
                : ['accepted', 'arrived', 'ongoing'];
            const { data: ride, error } = await supabase.from('rides')
                .select('id, status, driver_id, driver_name, vehicle_category, created_at')
                .eq(ownerColumn, session.id).in('status', activeStatuses)
                .order('created_at', { ascending: false }).limit(1).maybeSingle();
            if (error) throw error;
            return res.status(200).json({ success: true, ride: ride || null });
        }

        if (action === 'get_completed_ride_count') {
            if (session.role !== 'driver') {
                return res.status(403).json({ success: false, error: 'هذه الإحصائية متاحة للسائق فقط' });
            }
            const { count, error } = await supabase.from('rides')
                .select('id', { count: 'exact', head: true })
                .eq('driver_id', session.id).eq('status', 'completed');
            if (error) throw error;
            return res.status(200).json({ success: true, count: count || 0 });
        }

        // --- PERSISTENT DRIVER WORK MODE ---
        if (action === 'driver_work_mode') {
            if (session.role !== 'driver') {
                return res.status(403).json({ success: false, error: 'هذه العملية متاحة للسائق فقط' });
            }

            const enabled = req.body.enabled === true;
            const { data: driver, error: driverError } = await supabase
                .from('drivers')
                .select('id, is_active, is_approved, is_banned, ban_until')
                .eq('id', session.id)
                .maybeSingle();
            if (driverError) throw driverError;
            if (!driver) return res.status(404).json({ success: false, error: 'السائق غير موجود' });
            if (!driver.is_active) return res.status(403).json({ success: false, error: 'حساب السائق غير مفعل' });
            if (driver.is_approved === false) return res.status(403).json({ success: false, error: 'حساب السائق غير معتمد' });

            const isBanned = driver.is_banned && driver.ban_until && new Date(driver.ban_until) > new Date();
            if (enabled && isBanned) {
                return res.status(403).json({ success: false, error: 'حساب السائق معلق ومحظور حالياً' });
            }

            if (enabled && await hasActiveLimousineContract(session.id, 'driver')) {
                return res.status(403).json({ success: false, error: 'لا يمكنك تفعيل وضع العمل أثناء سريان عقد الليموزين' });
            }

            const now = new Date().toISOString();
            const { error: updateError } = await supabase.from('drivers')
                .update({ work_mode: enabled, work_mode_updated_at: now })
                .eq('id', session.id);
            if (updateError) throw updateError;

            const { data: activeRide, error: activeRideError } = await supabase
                .rpc('driver_has_active_internal_ride', { p_driver_id: session.id });
            if (activeRideError) throw activeRideError;

            // Keep the legacy location flags in sync for limousine/old clients.
            await supabase.from('driver_locations')
                .update({
                    is_online: enabled,
                    is_available: enabled && !activeRide,
                    online_until: null,
                    last_seen: now,
                    updated_at: now
                })
                .eq('driver_id', session.id);

            return res.status(200).json({ success: true, work_mode: enabled });
        }

        if (action === 'driver_work_mode_status') {
            if (session.role !== 'driver') {
                return res.status(403).json({ success: false, error: 'هذه العملية متاحة للسائق فقط' });
            }
            const { data, error } = await supabase
                .from('drivers')
                .select('work_mode')
                .eq('id', session.id)
                .maybeSingle();
            if (error) throw error;
            return res.status(200).json({ success: true, work_mode: data?.work_mode === true });
        }

        if (action === 'driver_active_ride') {
            if (session.role !== 'driver') {
                return res.status(403).json({ success: false, error: 'هذه العملية متاحة للسائق فقط' });
            }
            const { data, error } = await supabase
                .rpc('driver_has_active_internal_ride', { p_driver_id: session.id });
            if (error) throw error;
            return res.status(200).json({ success: true, active_ride: data === true });
        }

        if (action === 'driver_location_update') {
            if (session.role !== 'driver') {
                return res.status(403).json({ success: false, error: 'هذه العملية متاحة للسائق فقط' });
            }
            const lat = Number(req.body.lat);
            const lng = Number(req.body.lng);
            if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
                return res.status(400).json({ success: false, error: 'إحداثيات الموقع غير صالحة' });
            }
            const now = new Date().toISOString();
            const { data: existing, error: existingError } = await supabase
                .from('driver_locations')
                .select('driver_id')
                .eq('driver_id', session.id)
                .maybeSingle();
            if (existingError) throw existingError;

            if (existing) {
                const { error } = await supabase.from('driver_locations')
                    .update({ lat, lng, last_seen: now, updated_at: now })
                    .eq('driver_id', session.id);
                if (error) throw error;
            } else {
                const { error } = await supabase.from('driver_locations')
                    .insert({
                        driver_id: session.id,
                        lat,
                        lng,
                        last_seen: now,
                        updated_at: now,
                        is_online: false,
                        is_available: false
                    });
                if (error) throw error;
            }
            return res.status(200).json({ success: true });
        }

        // --- DRIVER WORK-MODE LOCATION (SERVICE-ROLE FALLBACK) ---
        // The driver app writes driver_locations directly when RLS permits it.
        // These actions are the reliable fallback when a policy blocks that write.
        if (['driver_location_online', 'driver_location_heartbeat', 'driver_location_offline'].includes(action)) {
            if (session.role !== 'driver') {
                return res.status(403).json({ success: false, error: 'هذه العملية متاحة للسائق فقط' });
            }

            const now = new Date().toISOString();

            if (action === 'driver_location_offline') {
                const { error } = await supabase.from('driver_locations')
                    .update({
                        is_online: false,
                        is_available: false,
                        last_seen: now,
                        online_until: null,
                        updated_at: now
                    })
                    .eq('driver_id', session.id);
                if (error) throw error;
                await supabase.from('drivers')
                    .update({ work_mode: false, work_mode_updated_at: now })
                    .eq('id', session.id);
                return res.status(200).json({ success: true });
            }

            const { data: driver, error: driverError } = await supabase
                .from('drivers')
                .select('id, car_type, vehicle_type, is_active, is_approved, is_banned, ban_until')
                .eq('id', session.id)
                .maybeSingle();
            if (driverError) throw driverError;
            if (!driver) return res.status(404).json({ success: false, error: 'السائق غير موجود' });
            if (!driver.is_active) return res.status(403).json({ success: false, error: 'حساب السائق غير مفعل' });
            if (driver.is_banned && driver.ban_until && new Date(driver.ban_until) > new Date()) {
                return res.status(403).json({ success: false, error: 'حساب السائق معلق ومحظور حالياً' });
            }

            const lat = Number(req.body.lat);
            const lng = Number(req.body.lng);
            const hasPosition = Number.isFinite(lat) && Number.isFinite(lng)
                && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180;

            if (action === 'driver_location_online' && !hasPosition) {
                return res.status(400).json({ success: false, error: 'إحداثيات الموقع مطلوبة لتفعيل وضع العمل' });
            }
            if (action === 'driver_location_online' && await hasActiveLimousineContract(session.id, 'driver')) {
                return res.status(403).json({ success: false, error: 'لا يمكنك تفعيل وضع العمل أثناء سريان عقد الليموزين' });
            }

            const hours = await getWorkModeDurationHours();
            const onlineUntil = new Date(Date.now() + hours * 60 * 60 * 1000).toISOString();
            const carType = driver.car_type || driver.vehicle_type || null;

            const payload = {
                driver_id: session.id,
                is_online: true,
                last_seen: now,
                online_until: onlineUntil,
                updated_at: now
            };
            if (action === 'driver_location_online') {
                payload.is_available = true;
            }
            if (hasPosition) {
                payload.lat = lat;
                payload.lng = lng;
            }
            if (carType) payload.car_type = carType;

            const { error: upsertError } = await supabase.from('driver_locations')
                .upsert(payload, { onConflict: 'driver_id' });
            if (upsertError) {
                const { data: updated, error: updateError } = await supabase.from('driver_locations')
                    .update(payload)
                    .eq('driver_id', session.id)
                    .select('driver_id')
                    .maybeSingle();
                if (updateError) throw updateError;
                if (!updated) {
                    const { error: insertError } = await supabase.from('driver_locations').insert(payload);
                    if (insertError) throw insertError;
                }
            }

            if (action === 'driver_location_online') {
                await supabase.from('drivers')
                    .update({ work_mode: true, work_mode_updated_at: now })
                    .eq('id', session.id);
            }

            return res.status(200).json({ success: true, online_until: onlineUntil, car_type: carType });
        }

        // --- SECURE PASSENGER-OWNED SEARCH MUTATIONS ---
        if (action === 'assign_candidate') {
            const { rideId, driverId } = req.body;
            if (!rideId || !driverId) return res.status(400).json({ success: false, error: 'rideId and driverId are required' });
            if (session.role !== 'passenger') {
                return res.status(403).json({ success: false, error: 'تعيين سائق متاح للراكب فقط' });
            }

            const { data: ride, error: rideError } = await supabase.from('rides')
                .select('id, passenger_id, driver_id, status, pickup_lat, pickup_lng, vehicle_category')
                .eq('id', rideId).maybeSingle();
            if (rideError) throw rideError;
            if (!ride || String(ride.passenger_id) !== String(session.id)) {
                return res.status(403).json({ success: false, error: 'الرحلة لا تخص حسابك' });
            }
            if (ride.status !== 'searching' || ride.driver_id) {
                return res.status(409).json({ success: false, error: 'لم تعد الرحلة متاحة لتعيين سائق جديد' });
            }

            const radiusKm = Number(req.body.radiusKm);
            if (![3, 5, 6, 8, 10, 12].includes(radiusKm)) {
                return res.status(400).json({ success: false, error: 'نطاق البحث غير صالح' });
            }
            const { data: nearbyDrivers, error: nearbyError } = await supabase.rpc('get_nearest_drivers_v2', {
                lat: Number(ride.pickup_lat),
                lng: Number(ride.pickup_lng),
                v_type: String(ride.vehicle_category || '').toLowerCase(),
                max_dist: radiusKm * 1000,
                max_drivers: 100
            });
            if (nearbyError) throw nearbyError;
            const isVerifiedCandidate = Array.isArray(nearbyDrivers) && nearbyDrivers.some(
                candidate => String(candidate.driver_id) === String(driverId)
            );
            if (!isVerifiedCandidate) {
                return res.status(403).json({ success: false, error: 'السائق المحدد ليس ضمن السائقين المتاحين في نطاق البحث' });
            }

            const { data: driver, error: driverError } = await supabase.from('drivers')
                .select('id, full_name, phone, is_active, is_banned, ban_until')
                .eq('id', driverId).maybeSingle();
            if (driverError) throw driverError;
            if (!driver || driver.is_active !== true) {
                return res.status(409).json({ success: false, error: 'السائق لم يعد متاحاً لاستقبال الرحلات' });
            }
            const currentlyBanned = driver.is_banned === true &&
                (!driver.ban_until || new Date(driver.ban_until).getTime() > Date.now());
            if (currentlyBanned) {
                return res.status(409).json({ success: false, error: 'حساب السائق معلق حالياً' });
            }

            const { data: updatedRide, error: updateError } = await supabase.from('rides')
                .update({
                    driver_id: driver.id,
                    driver_name: driver.full_name,
                    driver_phone: driver.phone,
                    status: 'awaiting_driver_acceptance',
                    notification_sent: true,
                    driver_rejected: false,
                    updated_at: new Date().toISOString()
                })
                .eq('id', rideId).eq('passenger_id', session.id)
                .eq('status', 'searching').is('driver_id', null)
                .select('id, driver_id, status, driver_name, driver_phone')
                .maybeSingle();
            if (updateError) throw updateError;
            if (!updatedRide) return res.status(409).json({ success: false, error: 'تغيرت حالة الرحلة؛ أعد المحاولة' });
            return res.status(200).json({ success: true, ride: updatedRide });
        }

        if (action === 'reset_candidate') {
            const { rideId, driverId } = req.body;
            if (!rideId) return res.status(400).json({ success: false, error: 'rideId is required' });
            if (session.role !== 'passenger') {
                return res.status(403).json({ success: false, error: 'إعادة البحث متاحة للراكب فقط' });
            }
            const { data: ride, error: rideError } = await supabase.from('rides')
                .select('id, passenger_id, driver_id, status')
                .eq('id', rideId).maybeSingle();
            if (rideError) throw rideError;
            if (!ride || String(ride.passenger_id) !== String(session.id)) {
                return res.status(403).json({ success: false, error: 'الرحلة لا تخص حسابك' });
            }
            if (!['searching', 'awaiting_driver_acceptance', 'cancelled_by_driver'].includes(ride.status)) {
                return res.status(409).json({ success: false, error: 'لا يمكن إعادة تعيين سائق لهذه الرحلة في حالتها الحالية' });
            }
            if (ride.driver_id && driverId && String(ride.driver_id) !== String(driverId)) {
                return res.status(409).json({ success: false, error: 'تغير السائق المعين للرحلة' });
            }
            let resetQuery = supabase.from('rides').update({
                driver_id: null,
                driver_name: null,
                driver_phone: null,
                status: 'searching',
                driver_rejected: false,
                updated_at: new Date().toISOString()
            }).eq('id', rideId).eq('passenger_id', session.id)
              .in('status', ['searching', 'awaiting_driver_acceptance', 'cancelled_by_driver']);
            resetQuery = ride.driver_id ? resetQuery.eq('driver_id', ride.driver_id) : resetQuery.is('driver_id', null);
            const { data: resetRide, error: resetError } = await resetQuery
                .select('id, status, driver_id').maybeSingle();
            if (resetError) throw resetError;
            if (!resetRide) return res.status(409).json({ success: false, error: 'تغيرت حالة الرحلة؛ تعذر إعادة البحث' });
            return res.status(200).json({ success: true, ride: resetRide });
        }

        if (action === 'mark_no_drivers') {
            const { rideId } = req.body;
            if (!rideId) return res.status(400).json({ success: false, error: 'rideId is required' });
            if (session.role !== 'passenger') {
                return res.status(403).json({ success: false, error: 'هذه العملية متاحة للراكب فقط' });
            }
            const { data: ride, error: rideError } = await supabase.from('rides')
                .select('id, passenger_id, status')
                .eq('id', rideId).maybeSingle();
            if (rideError) throw rideError;
            if (!ride || String(ride.passenger_id) !== String(session.id)) {
                return res.status(403).json({ success: false, error: 'الرحلة لا تخص حسابك' });
            }
            if (['accepted', 'arrived', 'ongoing'].includes(ride.status)) {
                return res.status(200).json({ success: true, updated: false, status: ride.status });
            }
            if (!['searching', 'awaiting_driver_acceptance'].includes(ride.status)) {
                return res.status(409).json({ success: false, error: 'لا يمكن إنهاء البحث في حالة الرحلة الحالية' });
            }
            const now = new Date().toISOString();
            const { data: updatedRide, error: updateError } = await supabase.from('rides')
                .update({ status: 'no_drivers_found', search_ended_at: now, updated_at: now })
                .eq('id', rideId).eq('passenger_id', session.id)
                .in('status', ['searching', 'awaiting_driver_acceptance'])
                .select('id, status').maybeSingle();
            if (updateError) throw updateError;
            if (!updatedRide) return res.status(409).json({ success: false, error: 'تغيرت حالة الرحلة قبل إنهاء البحث' });
            return res.status(200).json({ success: true, updated: true, ride: updatedRide });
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

            // Check if driver is active, approved, and has persistent work mode enabled.
            const { data: driver } = await supabase
                .from('drivers')
                .select('is_active, is_approved, is_banned, ban_until, balance, work_mode')
                .eq('id', driverId)
                .single();

            if (!driver || !driver.is_active) {
                return res.status(403).json({ success: false, error: 'حساب السائق غير مفعل' });
            }
            if (driver.is_approved === false) {
                return res.status(403).json({ success: false, error: 'حساب السائق غير معتمد' });
            }
            const acceptBanned = driver.is_banned && driver.ban_until && new Date(driver.ban_until) > new Date();
            if (acceptBanned) {
                return res.status(403).json({ success: false, error: 'حساب السائق معلق حالياً' });
            }
            if (driver.work_mode !== true) {
                return res.status(403).json({ success: false, error: 'وضع العمل غير مفعل. فعّل وضع العمل أولاً.' });
            }

            const { data: acceptActiveRide, error: acceptActiveRideError } = await supabase
                .rpc('driver_has_other_active_internal_ride', { p_driver_id: driverId, p_ride_id: rideId });
            if (acceptActiveRideError) throw acceptActiveRideError;
            if (acceptActiveRide === true) {
                return res.status(403).json({ success: false, error: 'لديك رحلة داخلية سارية. لا يمكنك قبول رحلة أخرى حتى إنهاء الحالية.' });
            }

            const { data: acceptLocation } = await supabase
                .from('driver_locations')
                .select('last_seen, car_type')
                .eq('driver_id', driverId)
                .maybeSingle();

            const acceptLastSeen = acceptLocation?.last_seen ? new Date(acceptLocation.last_seen).getTime() : 0;
            if (!acceptLocation || acceptLastSeen < Date.now() - DRIVER_LOCATION_FRESHNESS_MS) {
                return res.status(403).json({ success: false, error: 'موقعك غير محدّث. افتح التطبيق وحدّث الموقع ثم حاول مرة أخرى.' });
            }

            const { data: acceptRide } = await supabase
                .from('rides')
                .select('vehicle_category')
                .eq('id', rideId)
                .maybeSingle();

            if (acceptRide?.vehicle_category && acceptLocation.car_type &&
                String(acceptLocation.car_type).toLowerCase() !== String(acceptRide.vehicle_category).toLowerCase()) {
                return res.status(403).json({ success: false, error: 'فئة المركبة لا تطابق فئة الرحلة المطلوبة.' });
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

            // التحقق من أن السائق هو المعين للرحلة فعلياً
            const { data: ride } = await supabase
                .from('rides')
                .select('driver_id')
                .eq('id', rideId)
                .single();

            if (!ride || ride.driver_id !== session.id) {
                return res.status(403).json({ success: false, error: 'غير مصرح بتحديث حالة هذه الرحلة' });
            }

            const updatePayload = {
                status,
                updated_at: new Date().toISOString()
            };

            if (status === 'ongoing') {
                updatePayload.started_at = new Date().toISOString();
            } else if (status === 'completed') {
                updatePayload.completed_at = new Date().toISOString();
            }

            const { data, error } = await supabase
                .from('rides')
                .update(updatePayload)
                .eq('id', rideId)
                .select()
                .single();

            if (error) throw error;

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
            const { rideId } = req.body;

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

            return res.status(200).json({
                success: true,
                finalStatus: 'cancelled_by_customer',
                cancellationReason: 'إلغاء الراكب'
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

        // --- 6b. REPORT DRIVER CANCELLATION REQUEST (PASSENGER) ---
        if (action === 'report_driver_cancellation') {
            const { rideId, driverId, reason } = req.body;

            if (!rideId || !driverId) {
                return res.status(400).json({ success: false, error: 'rideId and driverId are required' });
            }

            if (!session || session.role !== 'passenger' || !session.id) {
                return res.status(403).json({ success: false, error: 'غير مصرح: يجب أن تكون راكباً لتسجيل البلاغ' });
            }

            const { data: ride, error: rideError } = await supabase
                .from('rides')
                .select('id, passenger_id, driver_id, status, created_at')
                .eq('id', rideId)
                .maybeSingle();

            if (rideError) throw rideError;
            if (!ride) {
                return res.status(404).json({ success: false, error: 'الرحلة غير موجودة' });
            }
            if (String(ride.passenger_id).trim() !== String(session.id).trim()) {
                return res.status(403).json({ success: false, error: 'غير مصرح لك بتسجيل بلاغ على رحلة راكب آخر' });
            }
            if (String(ride.driver_id).trim() !== String(driverId).trim()) {
                return res.status(403).json({ success: false, error: 'السائق لا يطابق سائق الرحلة' });
            }

            const rideAgeMs = Date.now() - new Date(ride.created_at).getTime();
            if (!Number.isFinite(rideAgeMs) || rideAgeMs > 2 * 60 * 60 * 1000) {
                return res.status(409).json({ success: false, error: 'لا يمكن تسجيل بلاغ على رحلة قديمة' });
            }

            const { data: driver, error: driverError } = await supabase
                .from('drivers')
                .select('id, cancel_report_count')
                .eq('id', driverId)
                .maybeSingle();

            if (driverError) throw driverError;
            if (!driver) {
                return res.status(404).json({ success: false, error: 'السائق غير موجود' });
            }

            const nextCount = Number(driver.cancel_report_count || 0) + 1;
            const update = { cancel_report_count: nextCount };
            let banUntil = null;

            if (nextCount >= 2) {
                banUntil = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
                update.is_banned = true;
                update.ban_until = banUntil;
                update.ban_reason = reason || 'طلب من الراكب إلغاء الرحلة أكثر من مرة';
            }

            const { error: updateError } = await supabase
                .from('drivers')
                .update(update)
                .eq('id', driverId);

            if (updateError) throw updateError;

            return res.status(200).json({
                success: true,
                count: nextCount,
                banned: nextCount >= 2,
                banUntil
            });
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
