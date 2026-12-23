// travel-push.js - النسخة المحسنة بالكامل

import admin from 'firebase-admin';
import { createClient } from '@supabase/supabase-js';
import { verifyToken } from './_token-utils.js';
import { sendQuietPush } from './_travel-notify.js';

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

const db = createClient(SUPABASE_URL, SUPABASE_KEY);

if (!admin.apps.length) {
    try {
        if (process.env.FIREBASE_SERVICE_ACCOUNT) {
            admin.initializeApp({
                credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT))
            });
        }
    } catch (e) { 
        console.error('Firebase init error:', e.message); 
    }
}

/**
 * جلب معلومات السائق مع التحقق من الحظر
 */
async function getDriverFcm(driverId) {
    const { data } = await db.from('drivers')
        .select('fcm_token, full_name, is_banned, ban_until')
        .eq('id', driverId)
        .single();
    
    if (data) {
        const isBanned = data.is_banned && data.ban_until && new Date(data.ban_until) > new Date();
        if (isBanned) {
            console.log(`🚫 Driver ${driverId} is banned until ${data.ban_until}. Preventing travel push notification.`);
            return null;
        }
    }
    return data;
}

/**
 * جلب معلومات الراكب
 */
async function getPassengerFcm(customerId) {
    const { data } = await db.from('customers')
        .select('fcm_token, full_name')
        .eq('id', customerId)
        .single();
    return data;
}

/**
 * إرسال إشعار عبر FCM مع التحقق من صحة التوكن
 */
/**
 * Resolve the authenticated user's relationship to a travel ride.
 * Accepts either a ride_requests ID or a travel_trips ID.
 */
async function getRideContext(rideId) {
    if (!rideId) return null;

    let rideRequest = null;
    let trip = null;

    const { data: request } = await db.from('ride_requests')
        .select('id, customer_id, driver_id, from_city, to_city')
        .eq('id', rideId)
        .maybeSingle();
    rideRequest = request || null;

    if (rideRequest) {
        // Also load the selected trip: a driver-withdrawal action may already
        // clear ride_requests.driver_id while the cancelled trip retains its driver_id.
        const { data: linkedTrip } = await db.from('travel_trips')
            .select('id, passenger_id, driver_id, ride_request_id, from_city, to_city')
            .eq('ride_request_id', rideRequest.id)
            .order('created_at', { ascending: false })
            .limit(1)
            .maybeSingle();
        trip = linkedTrip || null;
    } else {
        const { data: tripData } = await db.from('travel_trips')
            .select('id, passenger_id, driver_id, ride_request_id, from_city, to_city')
            .eq('id', rideId)
            .maybeSingle();
        trip = tripData || null;

        if (trip?.ride_request_id) {
            const { data: linkedRequest } = await db.from('ride_requests')
                .select('id, customer_id, driver_id, from_city, to_city')
                .eq('id', trip.ride_request_id)
                .maybeSingle();
            rideRequest = linkedRequest || null;
        }
    }

    if (!rideRequest && !trip) return null;
    return {
        rideRequest,
        trip,
        passengerId: rideRequest?.customer_id || trip?.passenger_id || null,
        driverId: rideRequest?.driver_id || trip?.driver_id || null,
        fromCity: rideRequest?.from_city || trip?.from_city || '',
        toCity: rideRequest?.to_city || trip?.to_city || ''
    };
}

async function isRideDriver(session, context) {
    if (!session || session.role !== 'driver' || !context) return false;
    if (String(context.driverId || '') === session.id) return true;

    const rideRequestId = context.rideRequest?.id || context.trip?.ride_request_id;
    if (!rideRequestId) return false;

    const { data: acceptance } = await db.from('ride_driver_acceptances')
        .select('id')
        .eq('ride_id', rideRequestId)
        .eq('driver_id', session.id)
        .in('status', ['accepted', 'selected'])
        .limit(1)
        .maybeSingle();
    return !!acceptance;
}

// ============================================
// دالة المعالج الرئيسية
// ============================================
export default async function handler(req, res) {
    // إعدادات CORS
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    
    if (req.method === 'OPTIONS') return res.status(200).end();
    if (req.method !== 'POST') return res.status(405).end();

    try {
        const { 
            type, 
            rideId, 
            driverId, 
            senderType, 
            senderName, 
            messagePreview, 
            fromCity, 
            toCity, 
            vehicleCategory 
        } = req.body;

        if (!type) {
            return res.status(400).json({ error: 'type is required' });
        }

        // Scheduled/system notifications must use the server-side CRON_SECRET.
        // All interactive notifications require a signed HMAC user session.
        const cronOnlyTypes = ['COMMISSION_WARNING', 'DRIVER_STRIPPED', '3H_REMINDER'];
        let session = null;
        if (cronOnlyTypes.includes(type)) {
            const cronSecret = process.env.CRON_SECRET;
            const authorization = req.headers.authorization || '';
            if (!cronSecret || authorization !== `Bearer ${cronSecret.trim()}`) {
                return res.status(401).json({ success: false, error: 'Unauthorized scheduled notification' });
            }
        } else {
            try {
                session = verifyToken(req);
            } catch (tokenError) {
                return res.status(401).json({ success: false, error: tokenError.message });
            }
        }

        if (!admin.apps.length) {
            return res.status(200).json({ 
                success: false, 
                reason: 'firebase_not_initialized' 
            });
        }

        // ============================================
        // 1. DRIVER_OFFER → سائق قبل الرحلة → إشعار للراكب
        // ============================================
        if (type === 'DRIVER_OFFER') {
            if (!rideId) {
                return res.status(400).json({ error: 'rideId required' });
            }

            const { data: ride } = await db.from('ride_requests')
                .select('id, customer_id, driver_id, from_city, to_city')
                .eq('id', rideId)
                .single();

            if (!ride?.customer_id) {
                return res.status(404).json({ error: 'ride or customer not found' });
            }
            const context = await getRideContext(rideId);
            if (!await isRideDriver(session, context)) {
                return res.status(403).json({ success: false, error: 'غير مصرح لك بإرسال إشعار قبول هذه الرحلة' });
            }

            const passenger = await getPassengerFcm(ride.customer_id);
            if (!passenger?.fcm_token) {
                return res.status(200).json({ 
                    success: false, 
                    reason: 'no_passenger_token' 
                });
            }

            const result = await sendQuietPush(
                passenger.fcm_token,
                '🚗 سائق قَبِل رحلتك - تراكا',
                `رحلة: ${ride.from_city || ''} → ${ride.to_city || ''}\nاضغط لمراجعة السائقين والقبول`,
                {
                    type: 'DRIVER_OFFER',
                    ride_id: String(rideId),
                    url: '/passenger_app/travel-platform.html#my-rides'
                }
            );
            
            return res.status(200).json({ success: true, ...result });
        }

        // ============================================
        // 2. DRIVER_SELECTED → راكب اختار سائق → إشعار للسائق
        // ============================================
        if (type === 'DRIVER_SELECTED') {
            if (!driverId || !rideId) {
                return res.status(400).json({ error: 'driverId and rideId required' });
            }
            if (session.role !== 'passenger') {
                return res.status(403).json({ success: false, error: 'هذه العملية متاحة للراكب فقط' });
            }
            const context = await getRideContext(rideId);
            if (!context || String(context.passengerId || '') !== session.id ||
                String(context.driverId || '') !== String(driverId)) {
                return res.status(403).json({ success: false, error: 'السائق أو الراكب غير مرتبط بهذه الرحلة' });
            }

            const driver = await getDriverFcm(driverId);
            if (!driver?.fcm_token) {
                return res.status(200).json({ 
                    success: false, 
                    reason: 'no_driver_token' 
                });
            }

            const routeText = (context.fromCity && context.toCity) ? `${context.fromCity} → ${context.toCity}` : 'الرحلة';
            const result = await sendQuietPush(
                driver.fcm_token,
                '✅ تم اختيارك للرحلة - تراكا',
                `الراكب اختارك لرحلة ${routeText}\nاضغط لفتح تفاصيل الرحلة`,
                {
                    type: 'DRIVER_SELECTED',
                    ride_id: String(rideId || ''),
                    url: '/driver_app/travel-platform.html'
                }
            );
            
            return res.status(200).json({ success: true, ...result });
        }

        // ============================================
        // 3. NEW_CHAT_MESSAGE → إشعار للطرف الآخر
        // ============================================
        if (type === 'NEW_CHAT_MESSAGE') {
            if (!rideId || !senderType) {
                return res.status(400).json({ 
                    error: 'rideId and senderType required' 
                });
            }

            if ((senderType === 'driver' && session.role !== 'driver') ||
                (senderType === 'passenger' && session.role !== 'passenger') ||
                !['driver', 'passenger'].includes(senderType)) {
                return res.status(403).json({ success: false, error: 'هوية مرسل الرسالة غير مطابقة للجلسة' });
            }
            const context = await getRideContext(rideId);
            if (!context) {
                return res.status(404).json({ success: false, error: 'الرحلة غير موجودة' });
            }
            if (senderType === 'passenger' && String(context.passengerId || '') !== session.id) {
                return res.status(403).json({ success: false, error: 'لا تملك صلاحية هذه المحادثة' });
            }
            if (senderType === 'driver' && !await isRideDriver(session, context)) {
                return res.status(403).json({ success: false, error: 'لا تملك صلاحية هذه المحادثة' });
            }

            const preview = messagePreview
                ? String(messagePreview).substring(0, 60)
                : 'رسالة جديدة';

            // 3.1 السائق أرسل رسالة → إشعار للراكب
            if (senderType === 'driver') {
                const { data: ride } = await db.from('ride_requests')
                    .select('customer_id')
                    .eq('id', rideId)
                    .single();

                if (!ride?.customer_id) {
                    return res.status(200).json({ 
                        success: false, 
                        reason: 'no_customer_id' 
                    });
                }

                const passenger = await getPassengerFcm(ride.customer_id);
                if (!passenger?.fcm_token) {
                    return res.status(200).json({ 
                        success: false, 
                        reason: 'no_passenger_token' 
                    });
                }

                const result = await sendQuietPush(
                    passenger.fcm_token,
                    `💬 رسالة من السائق - تراكا`,
                    preview,
                    {
                        type: 'NEW_CHAT_MESSAGE',
                        ride_id: String(rideId),
                        url: `/passenger_app/travel-platform.html#chat-${rideId}`
                    }
                );
                
                return res.status(200).json({ success: true, ...result });
            }

            // 3.2 راكب أرسل رسالة → إشعار للسائق
            if (senderType === 'passenger') {
                const { data: ride } = await db.from('ride_requests')
                    .select('driver_id')
                    .eq('id', rideId)
                    .single();

                let recipientDriverId = ride?.driver_id;

                // إذا لم يتم اختيار سائق بعد، جلب آخر سائق قبل الرحلة
                if (!recipientDriverId) {
                    const { data: acc } = await db.from('ride_driver_acceptances')
                        .select('driver_id')
                        .eq('ride_id', rideId)
                        .eq('status', 'accepted')
                        .order('accepted_at', { ascending: false })
                        .limit(1)
                        .single();
                    recipientDriverId = acc?.driver_id;
                }

                if (!recipientDriverId) {
                    return res.status(200).json({ 
                        success: false, 
                        reason: 'no_driver_id' 
                    });
                }

                const driver = await getDriverFcm(recipientDriverId);
                if (!driver?.fcm_token) {
                    return res.status(200).json({ 
                        success: false, 
                        reason: 'no_driver_token' 
                    });
                }

                const result = await sendQuietPush(
                    driver.fcm_token,
                    `💬 رسالة من الراكب - تراكا`,
                    preview,
                    {
                        type: 'NEW_CHAT_MESSAGE',
                        ride_id: String(rideId),
                        url: `/driver_app/travel-platform.html#chat-${rideId}`
                    }
                );
                
                return res.status(200).json({ success: true, ...result });
            }

            return res.status(400).json({ 
                error: `invalid senderType: ${senderType}` 
            });
        }

        // ============================================
        // 4. NEW_TRAVEL_REQUEST → يُرسل من الخادم عند إنشاء الطلب
        //    (create_ride_request في travel-platform) لضمان الوصول دائماً
        // ============================================
        if (type === 'NEW_TRAVEL_REQUEST') {
            return res.status(200).json({
                success: true,
                handled: 'server_side',
                message: 'يتم إرسال إشعار الرحلات السفرية تلقائياً من الخادم عند إنشاء الطلب.'
            });
        }

        // ============================================
        // 5. COMMISSION_WARNING → تحذير نقص الرصيد قبل 10 ساعات
        // ============================================
        if (type === 'COMMISSION_WARNING') {
            if (!driverId) return res.status(400).json({ error: 'driverId required' });
            const driver = await getDriverFcm(driverId);
            if (!driver?.fcm_token) return res.status(200).json({ success: false, reason: 'no_driver_token' });

            const result = await sendQuietPush(
                driver.fcm_token,
                '⚠️ تنبيه رصيد غير كافٍ - تراكا',
                `دخلت الرحلة في آخر 10 ساعات ورصيدك غير كافٍ لخصم العمولة. لديك 30 دقيقة لشحن الرصيد حتى لا تُسحب الرحلة.`,
                {
                    type: 'COMMISSION_WARNING',
                    ride_id: String(rideId || ''),
                    url: '/driver_app/travel-platform.html'
                }
            );
            return res.status(200).json({ success: true, ...result });
        }

        // ============================================
        // 6. DRIVER_STRIPPED → إشعار للراكب بسحب السائق واختيار بديل
        // ============================================
        if (type === 'DRIVER_STRIPPED') {
            const { passengerId } = req.body;
            if (!passengerId) return res.status(400).json({ error: 'passengerId required' });
            const passenger = await getPassengerFcm(passengerId);
            if (!passenger?.fcm_token) return res.status(200).json({ success: false, reason: 'no_passenger_token' });

            const result = await sendQuietPush(
                passenger.fcm_token,
                'ℹ️ السائق غير متاح حالياً - تراكا',
                'السائق الذي اخترته لرحلتك السفرية غير متاح حالياً. يرجى الدخول واختيار سائق بديل.',
                {
                    type: 'DRIVER_STRIPPED',
                    ride_id: String(rideId || ''),
                    url: '/passenger_app/travel-platform.html#my-rides'
                }
            );
            return res.status(200).json({ success: true, ...result });
        }

        // ============================================
        // 7. 3H_REMINDER → تذكير السائق بالاستعداد قبل 3 ساعات
        // ============================================
        if (type === '3H_REMINDER') {
            if (!driverId) return res.status(400).json({ error: 'driverId required' });
            const driver = await getDriverFcm(driverId);
            if (!driver?.fcm_token) return res.status(200).json({ success: false, reason: 'no_driver_token' });

            const routeText = (fromCity && toCity) ? `من ${fromCity} إلى ${toCity}` : 'السفرية';
            const result = await sendQuietPush(
                driver.fcm_token,
                '⏰ تذكير موعد الرحلة السفرية - تراكا',
                `تبقى 3 ساعات على موعد رحلتك السفرية ${routeText}. عليك الاستعداد والتواجد في مدينة الانطلاق.`,
                {
                    type: '3H_REMINDER',
                    ride_id: String(rideId || ''),
                    url: '/driver_app/travel-platform.html'
                }
            );
            return res.status(200).json({ success: true, ...result });
        }

        // ============================================
        // 8. TRIP_CANCELLED / RIDE_CANCELLED → إشعار إلغاء للراكب أو السائق
        // ============================================
        if (type === 'TRIP_CANCELLED' || type === 'RIDE_CANCELLED') {
            const { target } = req.body;
            if (!['passenger', 'driver'].includes(target) || !rideId) {
                return res.status(400).json({ success: false, error: 'target and rideId are required' });
            }
            const context = await getRideContext(rideId);
            if (!context) {
                return res.status(404).json({ success: false, error: 'الرحلة غير موجودة' });
            }
            const isTargetPassenger = target === 'passenger';
            if (isTargetPassenger) {
                if (session.role !== 'driver' || !await isRideDriver(session, context)) {
                    return res.status(403).json({ success: false, error: 'لا تملك صلاحية إرسال إشعار الإلغاء' });
                }
            } else if (session.role !== 'passenger' || String(context.passengerId || '') !== session.id) {
                return res.status(403).json({ success: false, error: 'لا تملك صلاحية إرسال إشعار الإلغاء' });
            }

            const fromStr = context.fromCity || fromCity || 'المدينة';
            const toStr = context.toCity || toCity || 'الجهة';

            if (isTargetPassenger) {
                // --- إشعار موجه للراكب عند إلغاء السائق للرحلة ---
                let targetPassengerId = context.passengerId;

                if (!targetPassengerId && rideId) {
                    const { data: ride } = await db.from('ride_requests')
                        .select('customer_id')
                        .eq('id', rideId)
                        .maybeSingle();
                    targetPassengerId = ride?.customer_id;

                    if (!targetPassengerId) {
                        const { data: trip } = await db.from('travel_trips')
                            .select('passenger_id')
                            .eq('id', rideId)
                            .maybeSingle();
                        targetPassengerId = trip?.passenger_id;
                    }
                }

                if (!targetPassengerId) {
                    return res.status(200).json({ success: false, reason: 'no_passenger_id' });
                }

                const passenger = await getPassengerFcm(targetPassengerId);
                if (!passenger?.fcm_token) {
                    return res.status(200).json({ success: false, reason: 'no_passenger_token' });
                }

                const bodyMessage = `قام السائق بإلغاء الرحلة من (${fromStr}) إلى (${toStr}). يمكنك اختيار سائق آخر أو طلب رحلة جديدة.`;

                const result = await sendQuietPush(
                    passenger.fcm_token,
                    '❌ تم إلغاء الرحلة بواسطة السائق',
                    bodyMessage,
                    {
                        type: 'TRIP_CANCELLED',
                        ride_id: String(rideId || ''),
                        url: '/passenger_app/travel-platform.html#my-rides'
                    }
                );

                return res.status(200).json({ success: true, ...result });

            } else {
                // --- إشعار موجه للسائق عند إلغاء الراكب للرحلة ---
                let targetDriverId = context.driverId;

                if (!targetDriverId && rideId) {
                    const { data: ride } = await db.from('ride_requests')
                        .select('driver_id')
                        .eq('id', rideId)
                        .maybeSingle();

                    targetDriverId = ride?.driver_id;

                    if (!targetDriverId) {
                        const { data: trip } = await db.from('travel_trips')
                            .select('driver_id')
                            .eq('id', rideId)
                            .maybeSingle();
                        targetDriverId = trip?.driver_id;
                    }

                    if (!targetDriverId) {
                        const { data: acc } = await db.from('ride_driver_acceptances')
                            .select('driver_id')
                            .eq('ride_id', rideId)
                            .eq('status', 'accepted')
                            .order('accepted_at', { ascending: false })
                            .limit(1)
                            .maybeSingle();
                        targetDriverId = acc?.driver_id;
                    }
                }

                if (!targetDriverId) {
                    return res.status(200).json({ success: false, reason: 'no_driver_id' });
                }

                const driver = await getDriverFcm(targetDriverId);
                if (!driver?.fcm_token) {
                    return res.status(200).json({ success: false, reason: 'no_driver_token' });
                }

                const bodyMessage = `قام الراكب بإلغاء الرحلة من (${fromStr}) إلى (${toStr})، وتم إرجاع العمولة المحجوزة إلى رصيدك.`;

                const result = await sendQuietPush(
                    driver.fcm_token,
                    '❌ تم إلغاء الرحلة بواسطة الراكب',
                    bodyMessage,
                    {
                        type: 'TRIP_CANCELLED',
                        ride_id: String(rideId || ''),
                        url: '/driver_app/travel-platform.html#accepted-rides'
                    }
                );

                return res.status(200).json({ success: true, ...result });
            }
        }

        // ============================================
        // نوع غير معروف
        // ============================================
        return res.status(400).json({ 
            error: `unknown type: ${type}` 
        });

    } catch (err) {
        console.error('travel-push error:', err);
        return res.status(500).json({ error: err.message });
    }
}