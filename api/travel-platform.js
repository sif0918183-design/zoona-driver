import { createClient } from '@supabase/supabase-js';
import { verifyToken } from './_token-utils.js';
import limousineHandler from './_limousine-handler.js';

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

export let supabase = SUPABASE_URL && SUPABASE_SERVICE_ROLE_KEY ? createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY) : null;

export function setSupabaseClient(client) {
    supabase = client;
}

const DEFAULT_SETTINGS = {
    max_advance_creation_days: 7,
    max_drivers_accepting: 10,
    commission_hold_hours: 10,
    driver_lock_hours: 3,
    high_impact_cancel_limit: 3,
    restriction_duration_days: 3,
    travel_commission_rate: 5
};

// Get current server time in Sudan Time (UTC+2)
function getSudanServerTime() {
    return new Date();
}

// Check if driver commission was already held/deducted for this ride
async function isCommissionAlreadyDeducted(driverId, rideId, tripId) {
    if (!driverId) return false;

    // 1. Check statuses in travel_trips and ride_requests
    if (tripId) {
        const { data: trip } = await supabase
            .from('travel_trips')
            .select('commission_status')
            .eq('id', tripId)
            .maybeSingle();
        if (trip?.commission_status === 'held' || trip?.commission_status === 'deducted') return true;
    }

    const targetRideId = rideId || tripId;
    if (targetRideId) {
        const { data: ride } = await supabase
            .from('ride_requests')
            .select('commission_status')
            .eq('id', targetRideId)
            .maybeSingle();
        if (ride?.commission_status === 'held' || ride?.commission_status === 'deducted') return true;

        const { data: tripByReq } = await supabase
            .from('travel_trips')
            .select('commission_status')
            .eq('ride_request_id', targetRideId)
            .maybeSingle();
        if (tripByReq?.commission_status === 'held' || tripByReq?.commission_status === 'deducted') return true;
    }

    // 2. Double-check balance_transactions history for this driver & ride
    if (targetRideId) {
        const { data: txs } = await supabase
            .from('balance_transactions')
            .select('id, type, amount')
            .eq('driver_id', driverId)
            .or(`description.ilike.%${targetRideId}%,description.ilike.%${tripId || 'N/A'}%`);

        if (txs && txs.length > 0) {
            const hasHoldOrDeduct = txs.some(t => (t.type === 'commission_hold' || t.type === 'commission') && t.amount < 0);
            const hasRefund = txs.some(t => t.type === 'commission_refund' && t.amount > 0);
            if (hasHoldOrDeduct && !hasRefund) {
                return true;
            }
        }
    }

    return false;
}

// Fetch travel configuration settings from system_settings
async function getTravelSettings() {
    try {
        const { data } = await supabase
            .from('system_settings')
            .select('key, value');

        const settings = { ...DEFAULT_SETTINGS };
        if (data && data.length > 0) {
            data.forEach(item => {
                if (item.key === 'max_advance_creation_days') settings.max_advance_creation_days = parseInt(item.value) || 7;
                if (item.key === 'max_drivers_accepting') settings.max_drivers_accepting = parseInt(item.value) || 10;
                if (item.key === 'commission_hold_hours') settings.commission_hold_hours = parseInt(item.value) || 10;
                if (item.key === 'driver_lock_hours') settings.driver_lock_hours = parseInt(item.value) || 3;
                if (item.key === 'high_impact_cancel_limit') settings.high_impact_cancel_limit = parseInt(item.value) || 3;
                if (item.key === 'restriction_duration_days') settings.restriction_duration_days = parseInt(item.value) || 3;
                if (item.key === 'travel_commission_rate') settings.travel_commission_rate = parseFloat(item.value) || 5;
            });
        }
        return settings;
    } catch (e) {
        return DEFAULT_SETTINGS;
    }
}

function parseCategoryRank(categoryName) {
    if (!categoryName) return 1;
    const n = String(categoryName).toLowerCase().trim();
    if (n.includes('tuktuk') || n.includes('ركشة')) return 0;
    if (n.includes('اقتصادي') || n.includes('economy')) return 1;
    if (n.includes('مريح') || n.includes('comfort')) return 2;
    if (n.includes('عالي') || n.includes('suv') || n.includes('vip')) return 3;
    return 1;
}


// Helper: Evaluate 10h Commission logic atomically via RPC
async function evaluateTrip10hCommission(tripId, rideId, settings, serverTime) {
    let trip = null;
    if (tripId) {
        const { data: tData } = await supabase
            .from('travel_trips')
            .select('*')
            .eq('id', tripId)
            .maybeSingle();
        trip = tData;
    }

    const targetRideId = rideId || trip?.ride_request_id;
    let rideReq = null;
    if (targetRideId) {
        const { data: rData } = await supabase
            .from('ride_requests')
            .select('*')
            .eq('id', targetRideId)
            .maybeSingle();
        rideReq = rData;
    }

    if (!trip && !rideReq) return { success: false, error: 'الرحلة غير موجودة' };

    const driverId = trip?.driver_id || rideReq?.driver_id;
    if (!driverId) return { success: true, message: 'لم يتم اختيار سائق بعد' };

    if ((trip?.status === 'completed' || trip?.status === 'cancelled') ||
        (rideReq?.status === 'completed' || rideReq?.status === 'cancelled')) {
        return { success: true, trip, rideReq };
    }

    let departureTime = null;
    if (trip?.departure_time) departureTime = new Date(trip.departure_time);
    else if (rideReq?.departure_time) departureTime = new Date(rideReq.departure_time);
    if (!departureTime) departureTime = new Date(serverTime.getTime() + 24 * 3600000);

    const hoursUntilDeparture = (departureTime.getTime() - serverTime.getTime()) / (1000 * 60 * 60);

    const commStatus = trip?.commission_status || rideReq?.commission_status || 'pending';
    const commGraceUntil = trip?.commission_grace_until || rideReq?.commission_grace_until;

    // Grace Period Evaluation: Attempt HOLD_COMMISSION via RPC unconditionally to check if driver has topped up balance
    if (commStatus === 'grace_period') {
        const graceUntil = commGraceUntil ? new Date(commGraceUntil) : serverTime;

        // Try RPC hold transaction first (succeeds immediately if driver has now funded balance)
        const { data: rpcRes, error: rpcErr } = await supabase.rpc('process_travel_financial_transaction', {
            p_action: 'HOLD_COMMISSION',
            p_ride_id: targetRideId,
            p_driver_id: driverId,
            p_trip_id: trip?.id || null
        });

        if (!rpcErr && rpcRes && rpcRes.result === 'commission_held') {
            return { success: true, result: 'commission_held', contactsRevealed: true };
        }

        // If balance is still insufficient and grace timer expired -> strip driver
        if (serverTime >= graceUntil) {
            // Verify driver assignment hasn't changed before stripping
            const { data: freshReq } = await supabase
                .from('ride_requests')
                .select('driver_id')
                .eq('id', targetRideId)
                .maybeSingle();

            if (freshReq && freshReq.driver_id !== driverId) {
                return { success: true, result: 'already_replaced' };
            }

            const currentPassengerId = trip?.passenger_id || rideReq?.customer_id;

            if (trip) {
                await supabase.from('travel_trips').update({
                    status: 'cancelled',
                    cancelled_by: 'system',
                    cancellation_reason: 'انتهاء مهلة الشحن دون توفر رصيد العمولة',
                    commission_status: 'failed',
                    updated_at: serverTime.toISOString()
                }).eq('id', trip.id);
            }

            if (targetRideId) {
                await supabase.from('ride_requests').update({
                    status: 'pending',
                    driver_id: null,
                    driver_name: null,
                    driver_phone: null,
                    commission_status: 'failed',
                    contact_revealed: false
                }).eq('id', targetRideId);

                // Strictly set driver acceptance status to 'withdrawn' to decouple driver completely
                await supabase.from('ride_driver_acceptances').update({
                    status: 'withdrawn',
                    updated_at: serverTime.toISOString()
                }).eq('ride_id', targetRideId).eq('driver_id', driverId);
            }

            if (currentPassengerId) {
                try {
                    const { data: pCustomer } = await supabase
                        .from('customers')
                        .select('fcm_token')
                        .eq('id', currentPassengerId)
                        .single();

                    if (pCustomer?.fcm_token && pCustomer.fcm_token !== 'false') {
                        const adminModule = await import('firebase-admin');
                        const adminObj = adminModule.default || adminModule;
                        if (adminObj.apps.length) {
                            await adminObj.messaging().send({
                                token: pCustomer.fcm_token,
                                notification: {
                                    title: 'ℹ️ السائق غير متاح حالياً - تراكا',
                                    body: 'السائق الذي اخترته لرحلتك السفرية غير متاح حالياً. يرجى الدخول واختيار سائق بديل.'
                                },
                                data: {
                                    type: 'DRIVER_STRIPPED',
                                    ride_id: String(targetRideId || ''),
                                    click_action: 'FLUTTER_NOTIFICATION_CLICK',
                                    url: '/passenger_app/travel-platform.html#my-rides'
                                }
                            });
                        }
                    }
                } catch (pushErr) {
                    console.error('Failed to dispatch DRIVER_STRIPPED push directly:', pushErr);
                }
            }

            return { success: true, result: 'driver_stripped', message: 'تم سحب الرحلة من السائق لعدم توفر الرصيد بعد انتهاء المهلة.' };
        } else {
            const remainingSeconds = Math.max(0, Math.round((graceUntil.getTime() - serverTime.getTime()) / 1000));
            return { success: true, result: 'in_grace_period', remainingSeconds, contactsRevealed: false };
        }
    }

    // Entering 10h Window
    if (hoursUntilDeparture <= settings.commission_hold_hours && commStatus === 'pending') {
        const { data: rpcRes, error: rpcErr } = await supabase.rpc('process_travel_financial_transaction', {
            p_action: 'HOLD_COMMISSION',
            p_ride_id: targetRideId,
            p_driver_id: driverId,
            p_trip_id: trip?.id || null
        });

        if (!rpcErr && rpcRes) {
            return { success: true, ...rpcRes };
        }
    }

    return { success: true, result: commStatus === 'held' ? 'commission_held' : 'waiting_for_10h_window', hoursUntilDeparture: Math.round(hoursUntilDeparture * 10) / 10, contactsRevealed: (trip?.contact_revealed || rideReq?.contact_revealed) || false };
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

// Check passenger eligibility and behavioral constraints before creating a ride
async function checkPassengerRestrictions(passengerId, departureTimeISO, fromCity, toCity, settings) {
    const serverTime = getSudanServerTime();

    if (await hasActiveLimousineContract(passengerId, 'passenger')) {
        throw new Error('لديك عقد ليموزين سارٍ. لا يمكنك إنشاء رحلة سفرية حتى انتهاء العقد.');
    }

    // 1. Check customer account restrictions
    const { data: customer, error: cErr } = await supabase
        .from('customers')
        .select('id, is_verified, travel_restriction_type, travel_restriction_until, travel_restriction_reason')
        .eq('id', passengerId)
        .single();

    if (cErr || !customer) {
        throw new Error('الراكب غير مسجل في النظام');
    }

    if (customer.travel_restriction_type === 'travel_banned') {
        throw new Error('تم تعليق إمكانية إنشاء الرحلات السفرية لحسابك بسبب تكرار الإلغاءات المسببة لضرر السائقين.');
    }

    if (customer.travel_restriction_type === 'restricted_3days' && customer.travel_restriction_until) {
        const untilDate = new Date(customer.travel_restriction_until);
        if (untilDate > serverTime) {
            const formattedTime = untilDate.toLocaleString('ar-EG', {
                year: 'numeric', month: 'long', day: 'numeric',
                hour: '2-digit', minute: '2-digit'
            });
            throw new Error(`حسابك مقيد مؤقتاً من إنشاء رحلات سفرية جديدة حتى ${formattedTime}. السبب: ${customer.travel_restriction_reason || 'تكرار الإلغاءات الأخيرة'}`);
        }
    }

    // 2. Validate Departure Time
    const departureTime = new Date(departureTimeISO);
    if (isNaN(departureTime.getTime())) {
        throw new Error('موعد انطلاق الرحلة غير صالح');
    }

    if (departureTime <= serverTime) {
        throw new Error('موعد الرحلة يجب أن يكون في المستقبل');
    }

    const maxAdvanceTime = new Date(serverTime.getTime() + settings.max_advance_creation_days * 24 * 60 * 60 * 1000);
    if (departureTime > maxAdvanceTime) {
        throw new Error(`لا يمكنك إنشاء رحلة سفرية قبل أكثر من ${settings.max_advance_creation_days} أيام من موعد انطلاقها.`);
    }

    // 3. Max Active Travel Rides Check (Max 3)
    const activeStatuses = ['pending', 'accepted', 'driver_selected', 'waiting_for_commission', 'commission_reserved', 'final_active', 'in_progress'];

    const { data: activeRequests } = await supabase
        .from('ride_requests')
        .select('id, from_city, to_city, departure_time, created_at')
        .eq('customer_id', passengerId)
        .in('status', activeStatuses);

    const { data: activeTrips } = await supabase
        .from('travel_trips')
        .select('id, ride_request_id, from_city, to_city, departure_time')
        .eq('passenger_id', passengerId)
        .in('status', ['driver_selected', 'in_progress', 'waiting_for_commission', 'commission_reserved', 'final_active']);

    const activeRideIds = new Set();
    (activeRequests || []).forEach(r => activeRideIds.add(String(r.id)));
    (activeTrips || []).forEach(t => t.ride_request_id && activeRideIds.add(String(t.ride_request_id)));

    if (activeRideIds.size >= 3) {
        throw new Error('وصلت إلى الحد الأقصى المسموح به حالياً (3 رحلات نشطة). يرجى إنهاء أو إلغاء إحدى رحلاتك النشطة قبل إنشاء رحلة جديدة.');
    }

    // 4. Duplicate Ride Check
    const allActiveRides = activeRequests || [];
    for (const ride of allActiveRides) {
        const normFromExisting = String(ride.from_city || '').trim().toLowerCase();
        const normToExisting = String(ride.to_city || '').trim().toLowerCase();
        const normFromNew = String(fromCity || '').trim().toLowerCase();
        const normToNew = String(toCity || '').trim().toLowerCase();

        if (normFromExisting === normFromNew && normToExisting === normToNew && ride.departure_time) {
            const existingDepTime = new Date(ride.departure_time).getTime();
            const newDepTime = departureTime.getTime();            const diffHours = Math.abs(existingDepTime - newDepTime) / (1000 * 60 * 60);

            if (diffHours < 2) {
                throw new Error('لديك بالفعل طلب رحلة مماثل لهذا الموعد. يمكنك تعديل الطلب الحالي أو إلغاؤه قبل إنشاء طلب جديد.');
            }
        }
    }

    // 5. Conflicting Ride Check
    for (const ride of allActiveRides) {
        if (ride.departure_time) {
            const existingDepTime = new Date(ride.departure_time).getTime();
            const newDepTime = departureTime.getTime();
            const diffHours = Math.abs(existingDepTime - newDepTime) / (1000 * 60 * 60);

            // Inter-city travel safety buffer window (e.g., 4 hours between different rides)
            if (diffHours < 4) {
                throw new Error('لديك رحلة سفرية أخرى تتداخل زمنيًا مع موعد هذه الرحلة.');
            }
        }
    }

    return true;
}

export default async function handler(req, res) {
    if (req.query?.module === 'limousine') return limousineHandler(req, res);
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
        const action = req.body?.action || req.query?.action;
        if (!action) {
            return res.status(400).json({ success: false, error: 'Action is required' });
        }

        let session = null;
        if (action === 'cron_process_10h') {
            const authHeader = req.headers['authorization'];
            const cronSecret = process.env.CRON_SECRET;

            // التحقق الأمني الصارم: منع الاعتماد على x-vercel-cron القابل للتزوير
            // واشتراط تطابق Authorization: Bearer ${CRON_SECRET} حصراً مع وجود المتغير في البيئة
            const isAuthorizedSecret = !!(cronSecret && cronSecret.trim() !== '' && authHeader === `Bearer ${cronSecret.trim()}`);

            if (!isAuthorizedSecret) {
                return res.status(401).json({ success: false, error: 'غير مصرح للتشغيل التلقائي: رمز الجدولة مفقود أو غير صحيح' });
            }
        } else {
            try {
                session = verifyToken(req);
            } catch (tokenErr) {
                return res.status(401).json({ success: false, error: tokenErr.message });
            }
        }

        // Passenger-owned FCM token registration: verify the signed session and
        // persist the token server-side without exposing a service-role key to the client.
        if (action === 'sync_passenger_fcm_token') {
            if (!session || session.role !== 'passenger' || !session.id) {
                return res.status(403).json({ success: false, error: 'غير مصرح: تسجيل رمز الإشعارات متاح لحساب الراكب فقط' });
            }

            const token = typeof req.body?.token === 'string' ? req.body.token.trim() : '';
            if (token.length < 40 || token.length > 4096 || token === 'false') {
                return res.status(400).json({ success: false, error: 'رمز الإشعارات غير صالح' });
            }

            const { data: customer, error: tokenSyncError } = await supabase
                .from('customers')
                .update({ fcm_token: token, last_fcm_sync: new Date().toISOString() })
                .eq('id', session.id)
                .select('id, last_fcm_sync')
                .maybeSingle();

            if (tokenSyncError) {
                console.error('[PASSENGER_FCM] Token registration failed:', tokenSyncError.message);
                return res.status(500).json({ success: false, error: 'تعذر حفظ رمز إشعارات الراكب' });
            }
            if (!customer) {
                return res.status(404).json({ success: false, error: 'حساب الراكب غير موجود' });
            }

            return res.status(200).json({ success: true, syncedAt: customer.last_fcm_sync });
        }

        const settings = await getTravelSettings();
        const serverTime = getSudanServerTime();

        // --- 1. CHECK PASSENGER ELIGIBILITY ---
        if (action === 'check_eligibility') {
            const { passengerId, departureTime, fromCity, toCity } = req.body;
            if (!session || session.role !== 'passenger' || String(session.id).trim() !== String(passengerId).trim()) {
                return res.status(403).json({ success: false, allowed: false, error: 'غير مصرح: لا يمكنك فحص الأهلية لمستخدم آخر' });
            }
            try {
                await checkPassengerRestrictions(passengerId, departureTime, fromCity, toCity, settings);
                return res.status(200).json({ success: true, allowed: true });
            } catch (err) {
                return res.status(400).json({ success: false, allowed: false, error: err.message });
            }
        }

        // --- 2. CREATE TRAVEL REQUEST ---
        if (action === 'create_ride_request') {
            const { passengerId, fromCity, toCity, vehicleCategory, estimatedPrice, notes, departureTime } = req.body;

            if (!passengerId || !fromCity || !toCity || !departureTime || !estimatedPrice) {
                return res.status(400).json({ success: false, error: 'بيانات غير كافية لإنشاء طلب الرحلة السفرية' });
            }

            // التحقق من الصلاحيات: راكب ومطابق للـ passengerId
            if (!session || session.role !== 'passenger' || String(session.id).trim() !== String(passengerId).trim()) {
                return res.status(403).json({ success: false, error: 'غير مصرح: لا يمكنك إنشاء طلب رحلة باسم راكب آخر' });
            }

            // Check restrictions
            await checkPassengerRestrictions(passengerId, departureTime, fromCity, toCity, settings);

            // Fetch customer name/phone
            const { data: customer } = await supabase
                .from('customers')
                .select('full_name, phone')
                .eq('id', passengerId)
                .single();

            const { data: ride, error } = await supabase
                .from('ride_requests')
                .insert([{
                    customer_id: passengerId,
                    passenger_name: customer?.full_name || 'راكب',
                    passenger_phone: customer?.phone || '',
                    from_city: fromCity,
                    to_city: toCity,
                    vehicle_category: vehicleCategory,
                    estimated_price: Math.round(estimatedPrice),
                    notes: typeof notes === 'object' ? JSON.stringify(notes) : notes,
                    departure_time: new Date(departureTime).toISOString(),
                    status: 'pending',
                    commission_status: 'pending',
                    contact_revealed: false,
                    created_at: serverTime.toISOString()
                }])
                .select()
                .single();

            if (error) throw error;

            return res.status(200).json({ success: true, ride });
        }

        // --- 3. DRIVER INITIAL ACCEPTANCE (THREAD-SAFE & CATEGORY CHECK) ---
        if (action === 'driver_accept') {
            const { rideId, driverId } = req.body;

            if (!rideId || !driverId) {
                return res.status(400).json({ success: false, error: 'rideId and driverId are required' });
            }

            // التحقق من الصلاحيات: سائق ومطابق للـ driverId
            if (!session || session.role !== 'driver' || String(session.id).trim() !== String(driverId).trim()) {
                return res.status(403).json({ success: false, error: 'غير مصرح: لا يمكنك قبول رحلة باسم سائق آخر' });
            }

            if (await hasActiveLimousineContract(driverId, 'driver')) {
                return res.status(403).json({ success: false, error: 'لديك عقد ليموزين سارٍ. لا يمكنك قبول رحلات سفرية خلال مدة العقد.' });
            }

            // Fetch driver details
            const { data: driver, error: dErr } = await supabase
                .from('drivers')
                .select('id, is_active, is_approved, is_banned, ban_until, balance, car_type')
                .eq('id', driverId)
                .single();

            if (dErr || !driver) {
                return res.status(400).json({ success: false, error: 'السائق غير مسجل في النظام' });
            }

            if (!driver.is_active || !driver.is_approved ||
                (driver.is_banned && (!driver.ban_until || new Date(driver.ban_until) > serverTime))) {
                return res.status(403).json({ success: false, error: 'حسابك غير معتمد أو معلق أو محظور حالياً من استقبال الرحلات' });
            }

            // Fetch ride details
            const { data: ride, error: rErr } = await supabase
                .from('ride_requests')
                .select('*')
                .eq('id', rideId)
                .single();

            if (rErr || !ride) {
                return res.status(400).json({ success: false, error: 'الرحلة غير موجودة' });
            }

            if (ride.status !== 'pending') {
                return res.status(400).json({ success: false, error: 'هذه الرحلة لم تعد متاحة للقبول' });
            }

            // Vehicle Category Rank Compatibility Check
            const driverRank = parseCategoryRank(driver.car_type);
            const rideRank = parseCategoryRank(ride.vehicle_category);

            if (driverRank < rideRank) {
                return res.status(403).json({ success: false, error: `فئة سيارتك (${driver.car_type || 'اقتصادي'}) لا تسمح بقبول هذه الرحلة المخصصة لفئة (${ride.vehicle_category}).` });
            }

            // Check 3-Hour Driver Lockout
            const { data: driverActiveTrips } = await supabase
                .from('travel_trips')
                .select('departure_time, status')
                .eq('driver_id', driverId)
                .in('status', ['driver_selected', 'in_progress', 'commission_reserved', 'final_active']);

            for (const activeTrip of (driverActiveTrips || [])) {
                if (activeTrip.departure_time) {
                    const activeDep = new Date(activeTrip.departure_time).getTime();
                    const hoursUntilDep = (activeDep - serverTime.getTime()) / (1000 * 60 * 60);

                    if (hoursUntilDep <= settings.driver_lock_hours && hoursUntilDep >= -12) {
                        return res.status(403).json({ success: false, error: 'أنت ملتزم برحلة سفرية قادمة خلال الأربع ساعات القادمة، لا يمكنك قبول طلب جديد.' });
                    }
                }
            }

            // Atomic Check: Get existing acceptances
            const { data: acceptances, error: accErr } = await supabase
                .from('ride_driver_acceptances')
                .select('id, driver_id')
                .eq('ride_id', rideId)
                .eq('status', 'accepted');

            const already = (acceptances || []).find(a => a.driver_id === driverId);
            if (already) {
                return res.status(200).json({ success: true, message: 'تم قبول الرحلة مسبقاً' });
            }

            if ((acceptances || []).length >= settings.max_drivers_accepting) {
                return res.status(400).json({ success: false, error: `وصل الطلب للحد الأقصى المسموح به من السائقين (${settings.max_drivers_accepting} سائقين).` });
            }

            // Insert acceptance
            const { data: newAcceptance, error: insErr } = await supabase
                .from('ride_driver_acceptances')
                .insert([{
                    ride_id: rideId,
                    driver_id: driverId,
                    status: 'accepted',
                    accepted_at: serverTime.toISOString()
                }])
                .select()
                .single();

            if (insErr) {
                if (insErr.code === '23505') { // Unique constraint violation
                    return res.status(200).json({ success: true, message: 'تم قبول الرحلة مسبقاً' });
                }
                throw insErr;
            }

            return res.status(200).json({ success: true, acceptance: newAcceptance, currentAcceptedCount: (acceptances || []).length + 1 });
        }

        // --- 4. DRIVER WITHDRAW ACCEPTANCE ---
        if (action === 'driver_withdraw') {
            const { rideId, driverId } = req.body;

            if (!rideId || !driverId) {
                return res.status(400).json({ success: false, error: 'rideId and driverId are required' });
            }

            // التحقق من الصلاحيات: سائق ومطابق للـ driverId
            if (!session || session.role !== 'driver' || String(session.id).trim() !== String(driverId).trim()) {
                return res.status(403).json({ success: false, error: 'غير مصرح: لا يمكنك الانسحاب باسم سائق آخر' });
            }

            // Get ride request details
            const { data: rideReq } = await supabase
                .from('ride_requests')
                .select('*')
                .eq('id', rideId)
                .single();

            // Check if commission is already held or trip in progress
            if (rideReq?.commission_status === 'held' || rideReq?.status === 'in_progress' || rideReq?.status === 'confirmed') {
                return res.status(400).json({ success: false, error: 'لا يمكنك الانسحاب بعد دخول مرحلة الـ 10 ساعات وحجز العمولة' });
            }

            await supabase
                .from('ride_driver_acceptances')
                .update({ status: 'withdrawn', updated_at: serverTime.toISOString() })
                .eq('ride_id', rideId)
                .eq('driver_id', driverId);

            const wasSelected = rideReq?.driver_id === driverId || rideReq?.status === 'driver_selected';
            if (wasSelected) {
                await supabase
                    .from('ride_requests')
                    .update({
                        status: 'pending',
                        driver_id: null,
                        driver_name: null,
                        driver_phone: null,
                        updated_at: serverTime.toISOString()
                    })
                    .eq('id', rideId);

                await supabase
                    .from('travel_trips')
                    .update({ status: 'cancelled', cancellation_reason: 'انسحاب السائق قبل الـ 10 ساعات' })
                    .eq('ride_request_id', rideId)
                    .eq('driver_id', driverId)
                    .eq('status', 'driver_selected');
            }

            return res.status(200).json({
                success: true,
                wasSelected,
                passengerId: rideReq?.customer_id,
                fromCity: rideReq?.from_city,
                toCity: rideReq?.to_city
            });
        }

        // --- 5. PASSENGER SELECTS FINAL DRIVER ---
        if (action === 'select_driver') {
            const { rideId, driverId, passengerId } = req.body;

            if (!rideId || !driverId || !passengerId) {
                return res.status(400).json({ success: false, error: 'rideId, driverId, and passengerId are required' });
            }

            // التحقق من الصلاحيات: راكب ومطابق للـ passengerId
            if (!session || session.role !== 'passenger' || String(session.id).trim() !== String(passengerId).trim()) {
                return res.status(403).json({ success: false, error: 'غير مصرح: لا يمكنك اختيار سائق باسم راكب آخر' });
            }

            // Get driver details
            const { data: driver, error: driverLookupError } = await supabase
                .from('drivers')
                .select('full_name, phone, car_type, car_model, balance, is_active, is_approved, is_banned, ban_until')
                .eq('id', driverId)
                .single();

            if (driverLookupError || !driver) {
                return res.status(400).json({ success: false, error: 'السائق المطلوب غير موجود' });
            }
            if (!driver.is_active || !driver.is_approved ||
                (driver.is_banned && (!driver.ban_until || new Date(driver.ban_until) > serverTime))) {
                return res.status(409).json({ success: false, error: 'السائق لم يعد مؤهلاً لاستلام الرحلة' });
            }
            if (await hasActiveLimousineContract(driverId, 'driver')) {
                return res.status(409).json({ success: false, error: 'السائق مرتبط حالياً بعقد ليموزين ولا يمكن اختياره لرحلة سفرية' });
            }

            // Get ride request details
            const { data: ride } = await supabase
                .from('ride_requests')
                .select('*')
                .eq('id', rideId)
                .single();

            if (!ride) {
                return res.status(400).json({ success: false, error: 'طلب الرحلة غير موجود' });
            }

            // التحقق من ملكية طلب الرحلة للراكب
            if (ride.customer_id !== session.id) {
                return res.status(403).json({ success: false, error: 'غير مصرح: لا يمكنك إدارة رحلة راكب آخر' });
            }

            // لا يجوز اختيار سائق لم يقبل الطلب فعلياً.
            const { data: acceptedCandidate, error: acceptanceLookupError } = await supabase
                .from('ride_driver_acceptances')
                .select('id')
                .eq('ride_id', rideId)
                .eq('driver_id', driverId)
                .eq('status', 'accepted')
                .maybeSingle();
            if (acceptanceLookupError) throw acceptanceLookupError;
            if (!acceptedCandidate && !(ride.status === 'driver_selected' && String(ride.driver_id) === String(driverId))) {
                return res.status(409).json({ success: false, error: 'هذا السائق لم يقبل الرحلة أو لم يعد متاحاً للاختيار' });
            }

            // Idempotency / State Guard: Check if a driver is already selected
            if (ride.status === 'driver_selected' && ride.driver_id) {
                if (ride.driver_id !== driverId) {
                    return res.status(400).json({ success: false, error: 'تم اختيار سائق آخر لهذه الرحلة بالفعل.' });
                }
                // Already selected the same driver -> return existing trip
                const { data: existingTrip } = await supabase
                    .from('travel_trips')                    .select('*')
                    .eq('ride_request_id', rideId)
                    .maybeSingle();

                return res.status(200).json({
                    success: true,
                    trip: existingTrip,
                    commissionStatus: ride.commission_status || 'pending',
                    graceUntil: ride.commission_grace_until || null,
                    contactsRevealed: ride.contact_revealed || false
                });
            }

            // Compare-and-set: لا تسمح باختيارين متزامنين للطلب نفسه.
            if (ride.status !== 'pending' || ride.driver_id) {
                return res.status(409).json({ success: false, error: 'لم يعد طلب الرحلة متاحاً للاختيار؛ يرجى تحديث القائمة' });
            }
            const { data: selectedRequest, error: selectRequestError } = await supabase
                .from('ride_requests')
                .update({
                    status: 'driver_selected',
                    driver_id: driverId,
                    driver_name: driver.full_name,
                    driver_phone: null,
                    updated_at: serverTime.toISOString()
                })
                .eq('id', rideId)
                .eq('customer_id', session.id)
                .eq('status', 'pending')
                .is('driver_id', null)
                .select('id')
                .maybeSingle();
            if (selectRequestError) throw selectRequestError;
            if (!selectedRequest) {
                return res.status(409).json({ success: false, error: 'اختير سائق آخر أو تغيرت حالة الطلب؛ يرجى تحديث القائمة' });
            }

            // 2. Close acceptances for other candidates and mark the selected one.
            const { error: rejectOthersError } = await supabase
                .from('ride_driver_acceptances')
                .update({ status: 'rejected', updated_at: serverTime.toISOString() })
                .eq('ride_id', rideId)
                .neq('driver_id', driverId)
                .eq('status', 'accepted');
            if (rejectOthersError) throw rejectOthersError;

            const { data: selectedAcceptance, error: selectedAcceptanceError } = await supabase
                .from('ride_driver_acceptances')
                .update({ status: 'selected', selected_at: serverTime.toISOString(), updated_at: serverTime.toISOString() })
                .eq('ride_id', rideId)
                .eq('driver_id', driverId)
                .eq('status', 'accepted')
                .select('id')
                .maybeSingle();
            if (selectedAcceptanceError) throw selectedAcceptanceError;
            if (!selectedAcceptance) {
                return res.status(409).json({ success: false, error: 'تعذر تثبيت قبول السائق؛ يرجى تحديث الطلب' });
            }

            // 3. Create or update travel_trips record
            const departureTime = ride.departure_time ? new Date(ride.departure_time) : new Date(serverTime.getTime() + 24 * 3600000);
            const hoursUntilDeparture = (departureTime.getTime() - serverTime.getTime()) / (1000 * 60 * 60);

            let initialCommStatus = 'pending';
            let graceUntil = null;
            let contactsRevealed = false;

            const commissionAmount = Math.round((ride.estimated_price || 0) * settings.travel_commission_rate / 100);

            // Check if already inside last 10 hours -> Execute HOLD_COMMISSION via RPC
            if (hoursUntilDeparture <= settings.commission_hold_hours) {
                const { data: rpcRes, error: rpcErr } = await supabase.rpc('process_travel_financial_transaction', {
                    p_action: 'HOLD_COMMISSION',
                    p_ride_id: rideId,
                    p_driver_id: driverId,
                    p_trip_id: null
                });

                if (!rpcErr && rpcRes) {
                    if (rpcRes.result === 'commission_held') {
                        initialCommStatus = 'held';
                        contactsRevealed = true;
                    } else if (rpcRes.result === 'grace_period_started') {
                        initialCommStatus = 'grace_period';
                        graceUntil = rpcRes.graceUntil;
                        contactsRevealed = false;
                    }
                }
            }

            // Upsert travel_trips with unique constraint fallback
            let trip = null;
            const tripPayload = {
                ride_request_id: rideId,
                driver_id: driverId,
                passenger_id: passengerId,
                from_city: ride.from_city,
                to_city: ride.to_city,
                final_price: ride.estimated_price,
                status: 'driver_selected',
                car_type: driver.car_type,
                car_model: driver.car_model,
                departure_time: departureTime.toISOString(),
                commission_status: initialCommStatus,
                commission_amount: commissionAmount,
                commission_grace_until: graceUntil,
                contact_revealed: contactsRevealed,
                updated_at: serverTime.toISOString()
            };

            const { data: upsertedTrip, error: upsertErr } = await supabase
                .from('travel_trips')
                .upsert([tripPayload], { onConflict: 'ride_request_id' })
                .select()
                .maybeSingle();

            if (!upsertErr && upsertedTrip) {
                trip = upsertedTrip;
            } else {
                // Fallback to update if unique constraint conflict or existing record
                const { data: updatedTrip, error: uErr } = await supabase
                    .from('travel_trips')
                    .update(tripPayload)
                    .eq('ride_request_id', rideId)
                    .select()
                    .maybeSingle();

                if (uErr) throw uErr;
                trip = updatedTrip;
            }

            // Update contact_revealed on ride_requests
            await supabase
                .from('ride_requests')
                .update({
                    commission_status: initialCommStatus,
                    commission_grace_until: graceUntil,
                    contact_revealed: contactsRevealed,
                    driver_phone: contactsRevealed ? driver.phone : null
                })
                .eq('id', rideId);

            return res.status(200).json({
                success: true,
                trip,
                commissionStatus: initialCommStatus,
                graceUntil,
                contactsRevealed
            });
        }

        // --- DRIVER ARRIVAL: server-authorized trip state transition ---
        if (action === 'driver_arrived') {
            const { tripId } = req.body;
            if (!session || session.role !== 'driver' || !session.id) {
                return res.status(403).json({ success: false, error: 'غير مصرح: تأكيد الوصول متاح للسائق فقط' });
            }
            if (!tripId) return res.status(400).json({ success: false, error: 'tripId is required' });

            const { data: trip, error: tripError } = await supabase
                .from('travel_trips')
                .select('id, driver_id, ride_request_id, status')
                .eq('id', tripId)
                .maybeSingle();
            if (tripError) throw tripError;
            if (!trip || String(trip.driver_id) !== String(session.id)) {
                return res.status(404).json({ success: false, error: 'الرحلة غير موجودة أو لا تخص حسابك' });
            }
            if (['completed', 'cancelled'].includes(trip.status)) {
                return res.status(409).json({ success: false, error: 'لا يمكن بدء رحلة منتهية أو ملغاة' });
            }
            if (trip.status === 'in_progress') {
                return res.status(200).json({ success: true, alreadyStarted: true });
            }
            if (!['driver_selected', 'confirmed'].includes(trip.status)) {
                return res.status(409).json({ success: false, error: 'حالة الرحلة لا تسمح بتأكيد الوصول' });
            }

            const arrivalTime = serverTime.toISOString();
            const { data: updatedTrip, error: updateTripError } = await supabase
                .from('travel_trips')
                .update({
                    status: 'in_progress',
                    trip_started_at: arrivalTime,
                    driver_arrival_confirmed_at: arrivalTime,
                    updated_at: arrivalTime
                })
                .eq('id', tripId)
                .eq('driver_id', session.id)
                .in('status', ['driver_selected', 'confirmed'])
                .select('id, status, ride_request_id')
                .maybeSingle();
            if (updateTripError) throw updateTripError;
            if (!updatedTrip) return res.status(409).json({ success: false, error: 'تغيرت حالة الرحلة؛ يرجى تحديث الصفحة' });

            if (trip.ride_request_id) {
                const { data: updatedRequest, error: requestError } = await supabase
                    .from('ride_requests')
                    .update({ status: 'in_progress', updated_at: arrivalTime })
                    .eq('id', trip.ride_request_id)
                    .eq('driver_id', session.id)
                    .in('status', ['driver_selected', 'confirmed'])
                    .select('id')
                    .maybeSingle();
                if (requestError) throw requestError;
                if (!updatedRequest) {
                    return res.status(409).json({ success: false, error: 'تغيرت حالة طلب الرحلة؛ يرجى تحديث الصفحة' });
                }
            }
            return res.status(200).json({ success: true, trip: updatedTrip });
        }

        // --- CRON BATCH AUTOMATED 10-HOUR PROCESSING ---
        if (action === 'cron_process_10h') {
            const tenHoursPlusMargin = new Date(serverTime.getTime() + (settings.commission_hold_hours + 1) * 3600000).toISOString();

            const { data: eligibleTrips } = await supabase
                .from('travel_trips')
                .select('id, ride_request_id, driver_id, status, commission_status')
                .in('status', ['driver_selected', 'confirmed'])
                .lte('departure_time', tenHoursPlusMargin);

            let processedCount = 0;
            for (const tItem of (eligibleTrips || [])) {
                if (tItem.commission_status === 'held') continue;
                try {
                    // Process inline evaluation safely
                    await evaluateTrip10hCommission(tItem.id, tItem.ride_request_id, settings, serverTime);
                    processedCount++;
                } catch (err) {
                    console.error(`Cron processing error for trip ${tItem.id}:`, err);
                }
            }
            return res.status(200).json({ success: true, processedCount });
        }

        // --- 6. PROCESS 10-HOUR COMMISSION & GRACE TIMER EVALUATION ---
        if (action === 'process_10h_commission') {
            const { tripId, rideId } = req.body;
            if (!tripId && !rideId) {
                return res.status(400).json({ success: false, error: 'tripId or rideId is required' });
            }

            // التحقق الأمني الصارم من الصلاحيات وتطابق المعرفات:
            let tripRecord = null;
            if (tripId) {
                const { data: t } = await supabase
                    .from('travel_trips')
                    .select('passenger_id, driver_id, ride_request_id')
                    .eq('id', tripId)
                    .maybeSingle();
                tripRecord = t;

                if (!tripRecord) {
                    return res.status(404).json({ success: false, error: 'رحلة السفر المحددة (tripId) غير موجودة' });
                }
            }

            // إذا كان tripRecord موجوداً ولكن ride_request_id فارغ أو null: رفض الطلب فوراً قبل أي معالجة مالية
            if (tripRecord && (!tripRecord.ride_request_id || String(tripRecord.ride_request_id).trim() === '')) {
                return res.status(400).json({
                    success: false,
                    error: 'بيانات الرحلة السفرية غير مكتملة: ride_request_id مفقود ولا يمكن معالجة العمولة'
                });
            }

            // إذا أُرسل tripId و rideId معاً: التحقق الحاسم من تطابقهما التام
            if (tripRecord && rideId) {
                if (String(tripRecord.ride_request_id).trim() !== String(rideId).trim()) {
                    return res.status(400).json({
                        success: false,
                        error: 'معرف الرحلة rideId لا يطابق طلب السفر المرتبط بـ tripId'
                    });
                }
            }

            // تحديد المعرف الموثوق: إذا أرسل tripId يتم استخدام ride_request_id المرتبط به حكماً
            const trustedReqId = tripRecord ? tripRecord.ride_request_id : rideId;

            let reqRecord = null;
            if (trustedReqId) {
                const { data: r } = await supabase
                    .from('ride_requests')
                    .select('customer_id, driver_id')
                    .eq('id', trustedReqId)
                    .maybeSingle();
                reqRecord = r;

                if (!tripRecord && !reqRecord) {
                    return res.status(404).json({ success: false, error: 'طلب الرحلة المحدد (rideId) غير موجود' });
                }
            }

            const tripPassengerId = tripRecord?.passenger_id || reqRecord?.customer_id;
            const tripDriverId = tripRecord?.driver_id || reqRecord?.driver_id;

            const isAuthorizedCaller = (
                session?.role === 'admin' ||
                (session?.role === 'passenger' && tripPassengerId && session.id === tripPassengerId) ||
                (session?.role === 'driver' && tripDriverId && session.id === tripDriverId)
            );

            if (!isAuthorizedCaller) {
                return res.status(403).json({ success: false, error: 'غير مصرح: لا يمكنك معالجة عمولة رحلة لا تخصك' });
            }

            // تمرير المعرف الموثوق حصراً لمنع استبداله بمعرف خارجي
            const evalResult = await evaluateTrip10hCommission(tripId || null, trustedReqId, settings, serverTime);
            if (!evalResult.success && evalResult.error) {
                return res.status(400).json(evalResult);
            }
            return res.status(200).json(evalResult);
        }

        // --- 7. PASSENGER CANCEL TRIP WITH RELIABILITY LOGGING ---
        if (action === 'passenger_cancel') {
            const { tripId, reason } = req.body;

            if (!tripId) {
                return res.status(400).json({ success: false, error: 'tripId is required' });
            }

            // التحقق من الصلاحيات: راكب حصراً
            if (!session || session.role !== 'passenger') {
                return res.status(403).json({ success: false, error: 'غير مصرح: يجب أن تكون راكباً لإلغاء هذه الرحلة' });
            }

            // 1. Thorough trip lookup across travel_trips and ride_requests
            let trip = null;
            const { data: tripById } = await supabase
                .from('travel_trips')
                .select('*')
                .eq('id', tripId)
                .maybeSingle();

            if (tripById) {
                trip = tripById;
            } else {
                const { data: tripByRideId } = await supabase
                    .from('travel_trips')
                    .select('*')
                    .eq('ride_request_id', tripId)
                    .maybeSingle();
                if (tripByRideId) trip = tripByRideId;
            }

            const rideReqId = trip?.ride_request_id || tripId;

            const { data: reqData } = await supabase
                .from('ride_requests')
                .select('*')
                .eq('id', rideReqId)
                .maybeSingle();

            const passengerId = trip?.passenger_id || reqData?.customer_id;
            if (!passengerId || passengerId !== session.id) {
                return res.status(403).json({ success: false, error: 'غير مصرح: لا يمكنك إلغاء رحلة راكب آخر' });
            }

            const targetDriverId = trip?.driver_id || reqData?.driver_id;
            const departureTime = trip?.departure_time
                ? new Date(trip.departure_time)
                : (reqData?.departure_time ? new Date(reqData.departure_time) : null);

            const isDriverSelected = !!targetDriverId;
            const isContactRevealed = !!(trip?.contact_revealed || reqData?.contact_revealed);
            const isCommissionHeld = trip?.commission_status === 'held' || reqData?.commission_status === 'held';

            const hoursBeforeDeparture = departureTime
                ? (departureTime.getTime() - serverTime.getTime()) / (1000 * 60 * 60)
                : 24;

            // Classify Impact Level
            let impactLevel = 'low';
            if (isDriverSelected && hoursBeforeDeparture >= 10) {
                impactLevel = 'medium';
            } else if (isDriverSelected && hoursBeforeDeparture < 10 && (isContactRevealed || isCommissionHeld)) {
                impactLevel = 'high';
            }

            // 2. Refund commission to driver if it was held/deducted
            let commissionRefunded = false;
            let refundAmount = 0;

            if (isCommissionHeld && targetDriverId) {
                const { data: rpcRes, error: rpcErr } = await supabase.rpc('process_travel_financial_transaction', {
                    p_action: 'REFUND_COMMISSION',
                    p_ride_id: rideReqId,
                    p_driver_id: targetDriverId,
                    p_trip_id: trip?.id || null
                });

                if (rpcErr) throw rpcErr;
                if (!rpcRes || rpcRes.success !== true ||
                    !['commission_refunded', 'already_refunded'].includes(rpcRes.result)) {
                    return res.status(409).json({
                        success: false,
                        error: rpcRes?.error || 'تعذر تأكيد إعادة العمولة؛ لم يتم إلغاء الرحلة'
                    });
                }
                commissionRefunded = true;
            }

            // 3. Update trip & ride request statuses in DB
            if (trip) {
                await supabase
                    .from('travel_trips')
                    .update({
                        status: 'cancelled',
                        cancelled_by: 'passenger',
                        cancelled_at: serverTime.toISOString(),
                        cancellation_reason: reason || 'إلغاء من الراكب',
                        commission_status: commissionRefunded ? 'refunded' : trip.commission_status,
                        updated_at: serverTime.toISOString()
                    })
                    .eq('id', trip.id);
            }

            await supabase
                .from('ride_requests')
                .update({
                    status: 'cancelled',
                    commission_status: commissionRefunded ? 'refunded' : (reqData?.commission_status || 'pending'),
                    updated_at: serverTime.toISOString()
                })
                .eq('id', rideReqId);

            // 2. Record Rider Reliability Log
            if (passengerId) {
                await supabase.from('rider_reliability_logs').insert([{
                    passenger_id: passengerId,
                    ride_id: String(tripId),
                    cancelled_at: serverTime.toISOString(),
                    departure_time: departureTime ? departureTime.toISOString() : null,
                    hours_before_departure: Math.round(hoursBeforeDeparture * 10) / 10,
                    status_at_cancellation: trip?.status || 'pending',
                    driver_selected: isDriverSelected,
                    contact_revealed: isContactRevealed,
                    commission_held: isCommissionHeld,                    cancellation_reason: reason || 'إلغاء من الراكب',
                    cancelled_by: 'passenger',
                    impact_level: impactLevel,
                    created_at: serverTime.toISOString()
                }]);

                // 3. Evaluate High-Impact Cancellation Penalties
                if (impactLevel === 'high') {
                    const thirtyDaysAgo = new Date(serverTime.getTime() - 30 * 24 * 60 * 60 * 1000).toISOString();

                    const { count: highImpactCount } = await supabase
                        .from('rider_reliability_logs')
                        .select('id', { count: 'exact', head: true })
                        .eq('passenger_id', passengerId)
                        .eq('impact_level', 'high')
                        .gte('cancelled_at', thirtyDaysAgo);

                    if (highImpactCount >= settings.high_impact_cancel_limit + 1) { // 4 or more
                        const { data: customer } = await supabase
                            .from('customers')
                            .select('travel_restriction_type')
                            .eq('id', passengerId)
                            .single();

                        if (customer?.travel_restriction_type === 'restricted_2days' || customer?.travel_restriction_type === 'restricted_3days') {
                            // Escalation to permanent travel ban upon recurrence
                            await supabase.from('customers').update({
                                travel_restriction_type: 'travel_banned',
                                travel_restriction_reason: 'حظر نهائي لتكرار إلغاء الرحلات السفرية بعد دخول مرحلة العشرة ساعات'
                            }).eq('id', passengerId);
                        } else {
                            // Apply 2-day restriction
                            const restrictUntil = new Date(serverTime.getTime() + 2 * 24 * 60 * 60 * 1000).toISOString();
                            await supabase.from('customers').update({
                                travel_restriction_type: 'restricted_2days',
                                travel_restriction_until: restrictUntil,
                                travel_restriction_reason: 'تعليق حساب لمدة يومين بسبب الإلغاء في أوقات متأخرة 4 مرات خلال الشهر'
                            }).eq('id', passengerId);
                        }
                    }
                }
            }

            return res.status(200).json({
                success: true,
                impactLevel,
                driverId: targetDriverId,
                rideReqId: rideReqId,
                fromCity: trip?.from_city || reqData?.from_city,
                toCity: trip?.to_city || reqData?.to_city,
                commissionRefunded
            });
        }

        // --- 8. DRIVER CANCEL TRIP WITH PENALTY ---
        if (action === 'driver_cancel') {
            const { tripId, driverId, finalPrice, reason } = req.body;

            if (!tripId || !driverId || !finalPrice) {
                return res.status(400).json({ success: false, error: 'tripId, driverId, and finalPrice are required' });
            }

            // التحقق من الصلاحيات: سائق ومطابق للـ driverId
            if (!session || session.role !== 'driver' || String(session.id).trim() !== String(driverId).trim()) {
                return res.status(403).json({ success: false, error: 'غير مصرح: لا يمكنك إلغاء رحلة باسم سائق آخر' });
            }

            // Idempotency check: Don't charge penalty twice
            const { data: existingTrip } = await supabase
                .from('travel_trips')
                .select('id, driver_id, status, commission_deducted, commission_status, ride_request_id, passenger_id, from_city, to_city')
                .eq('id', tripId)
                .maybeSingle();

            // لا نعالج الإلغاء إلا لرحلة سفر فعلية مرتبطة بالسائق في قاعدة البيانات.
            // يمنع ذلك تمرير معرف طلب راكب مباشرةً كـ tripId لإلغاء طلبه.
            if (!existingTrip || String(existingTrip.driver_id || '') !== String(session.id)) {
                return res.status(403).json({ success: false, error: 'غير مصرح: هذه الرحلة غير مرتبطة بحسابك' });
            }

            if (existingTrip.status === 'cancelled') {
                return res.status(200).json({ success: true, message: 'الرحلة ملغاة بالفعل' });
            }
            if (!['driver_selected', 'in_progress'].includes(existingTrip.status)) {
                return res.status(409).json({ success: false, error: 'لا يمكن إلغاء الرحلة في حالتها الحالية' });
            }

            const targetRideReqId = existingTrip.ride_request_id;
            let penaltyCharged = 0;

            const { data: rpcRes, error: rpcErr } = await supabase.rpc('process_travel_financial_transaction', {
                p_action: 'CHARGE_PENALTY',
                p_ride_id: targetRideReqId,
                p_driver_id: driverId,
                p_trip_id: tripId || null
            });

            if (rpcErr) throw rpcErr;
            if (!rpcRes || rpcRes.success !== true) {
                return res.status(409).json({ success: false, error: rpcRes?.error || 'تعذر تطبيق الغرامة؛ لم يتم إلغاء الرحلة' });
            }
            penaltyCharged = rpcRes.amount || 0;

            // لا نغير حالة الرحلة إلا بعد نجاح المعاملة المالية، وبمعرف السائق الموثق.
            const { data: trip, error: tripErr } = await supabase
                .from('travel_trips')
                .update({
                    status: 'cancelled',
                    cancelled_by: 'driver',
                    cancelled_at: serverTime.toISOString(),
                    cancellation_reason: reason || 'إلغاء من السائق',
                    commission_status: 'forfeited',
                    commission_deducted: true,
                    commission_amount: penaltyCharged,
                    updated_at: serverTime.toISOString()
                })
                .eq('id', tripId)
                .eq('driver_id', session.id)
                .in('status', ['driver_selected', 'in_progress'])
                .select()
                .maybeSingle();

            if (tripErr) throw tripErr;
            if (!trip) return res.status(409).json({ success: false, error: 'تغيرت حالة الرحلة؛ أعد تحميلها' });

            const { error: requestUpdateError } = await supabase
                .from('ride_requests')
                .update({
                    status: 'cancelled',
                    commission_status: 'forfeited',
                    updated_at: serverTime.toISOString()
                })
                .eq('id', targetRideReqId)
                .eq('driver_id', session.id);
            if (requestUpdateError) throw requestUpdateError;

            // Log driver violation
            await supabase
                .from('driver_violations')
                .insert([{
                    driver_id: driverId,
                    trip_id: tripId,
                    violation_type: 'driver_cancelled_after_contact',
                    description: `إلغاء رحلة السفر رقم ${tripId} بعد الموافقة عليها`,
                    penalty_amount: penaltyCharged,
                    penalty_applied: penaltyCharged > 0
                }]);

            return res.status(200).json({
                success: true,
                penalty: penaltyCharged,
                passengerId: trip?.passenger_id || existingTrip?.passenger_id,
                rideReqId: targetRideReqId,
                fromCity: trip?.from_city || existingTrip?.from_city,
                toCity: trip?.to_city || existingTrip?.to_city
            });
        }

        // --- 9. COMPLETE TRIP ---
        if (action === 'complete_trip') {
            const { tripId, rideId, driverId, finalPrice } = req.body;

            // التحقق من الصلاحيات: سائق حصراً
            if (!session || session.role !== 'driver') {
                return res.status(403).json({ success: false, error: 'غير مصرح: السائقون فقط يمكنهم إكمال الرحلة' });
            }

            if (!tripId && !rideId) {
                return res.status(400).json({ success: false, error: 'tripId or rideId is required' });
            }

            let trip = null;
            if (tripId) {
                const { data: tData } = await supabase
                    .from('travel_trips')
                    .select('*')
                    .eq('id', tripId)
                    .maybeSingle();
                trip = tData;
            }

            const targetRideId = rideId || trip?.ride_request_id;
            if (!trip && targetRideId) {
                const { data: tData } = await supabase
                    .from('travel_trips')
                    .select('*')
                    .eq('ride_request_id', targetRideId)
                    .maybeSingle();
                trip = tData;
            }

            let rideReq = null;
            if (targetRideId) {
                const { data: rData } = await supabase
                    .from('ride_requests')
                    .select('*')
                    .eq('id', targetRideId)
                    .maybeSingle();
                rideReq = rData;
            }

            if (!trip && !rideReq) {
                return res.status(400).json({ success: false, error: 'الرحلة غير موجودة' });
            }

            // مصدر هوية السائق هو سجل الرحلة/الطلب فقط؛ لا نثق بالمعرف القادم من العميل.
            const persistedDriverId = trip?.driver_id || rideReq?.driver_id;
            if (!persistedDriverId || String(persistedDriverId) !== String(session.id)) {
                return res.status(403).json({ success: false, error: 'غير مصرح: لا يمكنك إكمال رحلة غير مرتبطة بحسابك' });
            }
            if (driverId && String(driverId) !== String(session.id)) {
                return res.status(403).json({ success: false, error: 'معرف السائق المرسل لا يطابق الجلسة الحالية' });
            }
            if (trip && rideReq && String(trip.ride_request_id) !== String(rideReq.id)) {
                return res.status(409).json({ success: false, error: 'بيانات الرحلة وطلب السفر غير متطابقة' });
            }
            if (trip && !['in_progress'].includes(trip.status)) {
                return res.status(409).json({ success: false, error: 'لا يمكن إكمال الرحلة قبل تسجيل بدء الرحلة' });
            }
            const activeDriverId = persistedDriverId;
            if (trip?.driver_id && rideReq?.driver_id && String(trip.driver_id) !== String(rideReq.driver_id)) {
                return res.status(409).json({ success: false, error: 'تعارض في بيانات السائق المرتبط بالرحلة' });
            }
            if (trip?.ride_request_id && rideId && String(trip.ride_request_id) !== String(rideId)) {
                return res.status(400).json({ success: false, error: 'معرف طلب السفر لا يطابق الرحلة المحددة' });
            }
            if (!targetRideId) {
                return res.status(400).json({ success: false, error: 'طلب السفر المرتبط بالرحلة غير موجود' });
            }

            const price = Number(finalPrice ?? trip?.final_price ?? rideReq?.estimated_price ?? 0);
            if (!Number.isFinite(price) || price <= 0) {
                return res.status(400).json({ success: false, error: 'قيمة الرحلة غير صالحة لإتمام التسوية' });
            }
            const commission = Math.round(price * settings.travel_commission_rate / 100);

            // لا نعلن اكتمال الرحلة قبل التأكد من نجاح التسوية المالية.
            const alreadyDeducted = await isCommissionAlreadyDeducted(activeDriverId, targetRideId, trip?.id);
            let deductedAmount = 0;
            if (!alreadyDeducted) {
                const { data: rpcRes, error: rpcErr } = await supabase.rpc('process_travel_financial_transaction', {
                    p_action: 'HOLD_COMMISSION',
                    p_ride_id: targetRideId,
                    p_driver_id: activeDriverId,
                    p_trip_id: trip?.id || null
                });
                if (rpcErr) throw rpcErr;
                if (!rpcRes || rpcRes.success !== true) {
                    return res.status(409).json({ success: false, error: rpcRes?.error || 'تعذرت تسوية العمولة؛ لم يتم إكمال الرحلة' });
                }
                if (rpcRes.result === 'commission_held') deductedAmount = rpcRes.amount || commission;
            }

            // بعد نجاح التسوية فقط، حدّث سجلات الرحلة المحددة دون لمس رحلات أخرى للسائق.
            if (trip?.id) {
                const { error: tripUpdateError } = await supabase.from('travel_trips')
                    .update({ status: 'completed', commission_status: 'held', updated_at: serverTime.toISOString() })
                    .eq('id', trip.id).eq('driver_id', activeDriverId);
                if (tripUpdateError) throw tripUpdateError;
            }
            const { error: requestUpdateError } = await supabase.from('ride_requests')
                .update({ status: 'completed', commission_status: 'held', updated_at: serverTime.toISOString() })
                .eq('id', targetRideId).eq('driver_id', activeDriverId);
            if (requestUpdateError) throw requestUpdateError;

            return res.status(200).json({ success: true, commission: deductedAmount });
        }

        // --- 10. GET TRIP PASSENGER DETAILS (RESTRICTED CONTACT REVEAL) ---
        if (action === 'get_trip_passenger_details') {
            const { tripId } = req.body;

            if (!tripId) {
                return res.status(400).json({ success: false, error: 'tripId is required' });
            }

            // التحقق من الصلاحيات: سائق حصراً
            if (!session || session.role !== 'driver') {
                return res.status(403).json({ success: false, error: 'غير مصرح: السائقون المختارون فقط يمكنهم الاطلاع على بيانات الراكب' });
            }

            const { data: trip, error: tErr } = await supabase
                .from('travel_trips')
                .select('passenger_id, driver_id, contact_revealed, commission_status')
                .eq('id', tripId)
                .single();

            if (tErr || !trip) {
                return res.status(400).json({ success: false, error: 'الرحلة غير موجودة' });
            }

            // التأكد من أن السائق المستعلم هو السائق المختار للرحلة
            if (trip.driver_id !== session.id) {
                return res.status(403).json({ success: false, error: 'غير مصرح: لا يمكنك الاطلاع على بيانات راكب لرحلة ليست لك' });
            }

            if (!trip.contact_revealed && trip.commission_status !== 'held') {
                return res.status(403).json({ success: false, error: 'بيانات التواصل محجوبة حتى خصم/حجز العمولة قبل 10 ساعات من موعد الرحلة.' });
            }

            let passengerInfo = null;
            if (trip.passenger_id) {
                const { data: pData } = await supabase
                    .from('customers')
                    .select('full_name, phone, phone2')
                    .eq('id', trip.passenger_id)
                    .single();
                passengerInfo = pData;
            }

            return res.status(200).json({ success: true, passengerInfo });
        }

        return res.status(400).json({ success: false, error: 'Unknown action' });

    } catch (error) {
        console.error('Error in secure travel-platform handler:', error);
        return res.status(500).json({ success: false, error: 'حدث خطأ في تنفيذ عملية السفر: ' + error.message });
    }
}