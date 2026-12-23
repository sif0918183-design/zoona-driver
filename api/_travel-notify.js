import admin from 'firebase-admin';
import { createClient } from '@supabase/supabase-js';

// Shared driver notification logic for travel (سفرية) requests. It is used by
// api/travel-platform.js when the passenger creates the request, so the push is
// sent by the server even if the client closes the page right away.

let cachedDb = null;
function defaultDb() {
    if (cachedDb) return cachedDb;
    if (process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY) {
        cachedDb = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
    }
    return cachedDb;
}

if (!admin.apps.length && process.env.FIREBASE_SERVICE_ACCOUNT) {
    try {
        admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
    } catch (error) {
        console.error('[TravelNotify] Firebase initialization failed:', error.message);
    }
}

const PUSH_CONCURRENCY = 20;

export function getCategoryRank(categoryName) {
    if (!categoryName) return 1;
    const n = String(categoryName).toLowerCase().trim();
    if (n.includes('tuktuk') || n.includes('ركشة')) return 0;
    if (n.includes('اقتصادي') || n.includes('إقتصادي') || n.includes('economy')) return 1;
    if (n.includes('مريح') || n.includes('comfort') || n.includes('عائلي') || n.includes('family')) return 2;
    if (n.includes('minibus') || n.includes('شريحة')) return 3;
    if (n.includes('عالي') || n.includes('suv') || n.includes('vip')) return 3;
    if (n.includes('pickup') || n.includes('بوكس')) return 4;
    return 1;
}

export async function sendQuietPush(token, title, body, data = {}) {
    if (!token) return { skipped: true, reason: 'no_token' };
    if (token === 'false' || token === 'null' || token === 'undefined' || token === '') {
        return { skipped: true, reason: 'invalid_token' };
    }

    const message = {
        token,
        notification: { title, body },
        data: { ...data, click_action: 'FLUTTER_NOTIFICATION_CLICK' },
        android: {
            priority: 'high',
            notification: {
                sound: 'default',
                channelId: 'travel_notifications',
                clickAction: 'FLUTTER_NOTIFICATION_CLICK'
            }
        },
        apns: {
            payload: {
                aps: { sound: 'default', badge: 1 }
            }
        }
    };

    try {
        await admin.messaging().send(message);
        return { sent: true };
    } catch (error) {
        console.error('Error sending push:', error);
        return { sent: false, error: error.message };
    }
}

/**
 * Notifies every eligible driver (same vehicle category or higher) about a new
 * travel request. Drivers are not filtered by city, work mode, availability or
 * last location, so an offline driver is still reached.
 */
export async function notifyDriversForTravelRequest({ rideId, fromCity, toCity, vehicleCategory, db = defaultDb() } = {}) {
    if (!db) throw new Error('supabase_client_missing');

    const { data: drivers, error } = await db
        .from('drivers')
        .select('*')
        .not('fcm_token', 'is', null)
        .neq('fcm_token', 'false')
        .neq('fcm_token', '');

    if (error) throw error;

    const requestRank = getCategoryRank(vehicleCategory);
    const matchedDrivers = [];
    const exclusionStats = { banned: 0, notificationsDisabled: 0, invalidToken: 0, lowerCategory: 0 };

    for (const driver of drivers || []) {
        const driverCategory = driver.car_type || driver.vehicle_type || '';
        if (getCategoryRank(driverCategory) < requestRank) {
            exclusionStats.lowerCategory++;
            continue;
        }

        const isBanned = driver.is_banned && driver.ban_until && new Date(driver.ban_until) > new Date();
        if (isBanned) {
            exclusionStats.banned++;
            continue;
        }

        if (driver.travel_notifications_enabled === false) {
            exclusionStats.notificationsDisabled++;
            continue;
        }

        if (!driver.fcm_token || ['false', 'null', 'undefined', ''].includes(String(driver.fcm_token))) {
            exclusionStats.invalidToken++;
            continue;
        }

        matchedDrivers.push({ id: driver.id, fcm_token: driver.fcm_token });
    }

    let sentCount = 0;
    let failedCount = 0;
    const errorTypeCounts = {};

    for (let i = 0; i < matchedDrivers.length; i += PUSH_CONCURRENCY) {
        const batch = matchedDrivers.slice(i, i + PUSH_CONCURRENCY);
        await Promise.all(batch.map(async (driver) => {
            const result = await sendQuietPush(
                driver.fcm_token,
                '🚗 رحلة سفرية جديدة - تراكا',
                `طلب رحلة سفرية جديدة من ${fromCity} إلى ${toCity || ''}`,
                {
                    type: 'NEW_TRAVEL_REQUEST',
                    ride_id: String(rideId || ''),
                    from_city: fromCity || '',
                    to_city: toCity || '',
                    url: '/driver_app/travel-platform.html'
                }
            );
            if (result.sent) {
                sentCount++;
            } else {
                failedCount++;
                const reason = result.error || result.reason || 'Unknown error';
                errorTypeCounts[reason] = (errorTypeCounts[reason] || 0) + 1;
            }
        }));
    }

    console.log(`📊 [TravelNotify] Ride ${rideId}: drivers=${(drivers || []).length} matched=${matchedDrivers.length} sent=${sentCount} failed=${failedCount} exclusions=${JSON.stringify(exclusionStats)}`);

    return {
        totalDrivers: (drivers || []).length,
        matchedCount: matchedDrivers.length,
        sentCount,
        failedCount,
        exclusionStats,
        errorTypeCounts,
        matchedDriverIds: matchedDrivers.map((driver) => driver.id)
    };
}
