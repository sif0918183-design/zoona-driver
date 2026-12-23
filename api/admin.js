import { createClient } from '@supabase/supabase-js';
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import { generateToken, verifyToken } from './_token-utils.js';

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const supabase = SUPABASE_URL && SUPABASE_SERVICE_ROLE_KEY
    ? createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY)
    : null;

// Admin sessions are signed and expire after 7 days. Legacy unsigned tokens are rejected.
const ADMIN_ACCOUNT_ID = 'tracka-admin';
const ADMIN_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
// The panel renews an admin session only during its final day, so an admin who keeps working
// is never kicked out, while a leaked token cannot stay valid forever.
const ADMIN_SESSION_RENEW_WINDOW_MS = 24 * 60 * 60 * 1000;
const ADMIN_LOGIN_MAX_FAILURES = 5;
const ADMIN_LOGIN_WINDOW_MS = 15 * 60 * 1000;

/**
 * يعيد جلسة الأدمن إن كان التوكن صالحاً وإلا null.
 * التوكن يُقرأ من ترويسة Authorization فقط (وليس من جسم الطلب) حتى لا يُسجَّل في أي مكان.
 */
async function checkAdminAuth(req) {
    if (!supabase) return null;
    const authHeader = req.headers && req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
    const token = authHeader.substring(7).trim();
    if (!token) return null;

    try {
        const session = verifyToken(token);
        if (session.role !== 'admin' || session.id !== ADMIN_ACCOUNT_ID) return null;
        return session;
    } catch (error) {
        return null;
    }
}

// بصمة مُهشَّرة لعنوان IP بدل تخزينه صريحاً، لحماية محاولات تسجيل الدخول.
function getClientFingerprint(req) {
    const forwarded = (req.headers && (req.headers['x-forwarded-for'] || req.headers['x-real-ip'])) || '';
    const ip = String(forwarded).split(',')[0].trim()
        || (req.socket && req.socket.remoteAddress)
        || 'unknown';
    const salt = process.env.SESSION_TOKEN_SECRET || 'tracka-admin-throttle';
    return crypto.createHash('sha256').update(ip + '|' + salt).digest('hex').slice(0, 40);
}

// إن لم يكن جدول المحاولات موجوداً نكمل بدون حجب (fail-open) حتى لا يتعطل تسجيل الدخول.
async function countRecentLoginFailures(fingerprint) {
    try {
        const since = new Date(Date.now() - ADMIN_LOGIN_WINDOW_MS).toISOString();
        const { count, error } = await supabase
            .from('admin_login_attempts')
            .select('id', { count: 'exact', head: true })
            .eq('ip_hash', fingerprint)
            .eq('success', false)
            .gte('created_at', since);
        if (error) {
            console.warn('admin_login_attempts unavailable:', error.message);
            return 0;
        }
        return count || 0;
    } catch (error) {
        return 0;
    }
}

async function recordLoginAttempt(fingerprint, success) {
    try {
        await supabase.from('admin_login_attempts').insert({ ip_hash: fingerprint, success });
    } catch (error) {
        console.warn('Failed to record admin login attempt:', error && error.message);
    }
}

async function clearLoginFailures(fingerprint) {
    try {
        await supabase.from('admin_login_attempts').delete().eq('ip_hash', fingerprint).eq('success', false);
    } catch (error) {
        /* لا نعطل تسجيل الدخول بسبب التنظيف */
    }
}

// ============================================
// الإشعارات العامة (البث من لوحة الإدارة)
// ============================================
const BROADCAST_TABLES = { drivers: 'drivers', passengers: 'customers' };
const BROADCAST_BATCH_SIZE = 500;          // حد FCM لكل نداء إرسال
const BROADCAST_PRUNE_BATCH = 100;
const BROADCAST_MAX_TITLE = 120;
const BROADCAST_MAX_BODY = 500;
const BROADCAST_MIN_INTERVAL_MS = 20 * 1000;
const BROADCAST_PAGE_SIZE = 1000;
// ميزانية زمنية أقل من maxDuration للدالة (60 ثانية) حتى لا يُقتل الطلب
// في منتصف الإرسال وتصل الإشعارات لبعض السائقين فقط.
const BROADCAST_DEADLINE_MS = 45 * 1000;
const BROADCAST_MAX_ATTEMPTS = 3;

// أخطاء FCM العابرة: تستحق إعادة المحاولة بدل إسقاط دفعة كاملة من المستلمين.
const BROADCAST_RETRYABLE_CODES = new Set([
    'messaging/internal-error',
    'messaging/server-unavailable',
    'messaging/unavailable',
    'messaging/quota-exceeded',
    'messaging/device-message-rate-exceeded',
    'messaging/unknown-error',
    'messaging/message-rate-exceeded'
]);

const BROADCAST_DEAD_TOKEN_CODES = new Set([
    'messaging/registration-token-not-registered',
    'messaging/invalid-registration-token',
    'messaging/invalid-argument'
]);

// قيم منطقية قد تصل من CSV أو واجهات قديمة كسلاسل نصية؛ نتعامل معها كما في تسجيل الدخول.
function flagIsTrue(value) {
    return value === true || value === 1 || value === '1'
        || (typeof value === 'string' && value.trim().toLowerCase() === 'true');
}

function flagIsFalse(value) {
    return value === false || value === 0 || value === '0'
        || (typeof value === 'string' && value.trim().toLowerCase() === 'false');
}

// توكنات «ميتة» محفوظة كنصوص من تطبيقات قديمة؛ لا تُرسل ولا تُحسب مستلماً.
function normalizeBroadcastToken(rawToken) {
    if (typeof rawToken !== 'string') return '';
    const token = rawToken.trim();
    if (!token) return '';
    const lowered = token.toLowerCase();
    if (lowered === 'false' || lowered === 'null' || lowered === 'undefined' || lowered === 'nan') return '';
    return token;
}

let messagingPromise = null;

async function getMessagingClient() {
    if (!messagingPromise) {
        messagingPromise = (async () => {
            if (!process.env.FIREBASE_SERVICE_ACCOUNT) return null;
            const adminModule = await import('firebase-admin');
            const adminObj = adminModule.default || adminModule;
            if (!adminObj.apps || !adminObj.apps.length) {
                adminObj.initializeApp({
                    credential: adminObj.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT))
                });
            }
            return adminObj.messaging();
        })().catch((error) => {
            console.error('Firebase admin initialization failed:', error);
            messagingPromise = null;
            return null;
        });
    }
    return messagingPromise;
}

/**
 * يجمع توكنات الإشعارات للجمهور المطلوب مع نفس شروط الأهلية المستخدمة في تسجيل الدخول،
 * ويستبعد التوكنات المكررة والسائقين المحظورين حالياً.
 */
async function collectBroadcastRecipients(audience) {
    const table = BROADCAST_TABLES[audience];
    if (!table) throw new Error('جمهور غير معروف');

    const columns = audience === 'drivers'
        ? 'id, fcm_token, is_active, is_approved, is_banned, ban_until'
        : 'id, fcm_token, is_verified';

    const recipients = [];
    const seenTokens = new Set();
    const now = Date.now();
    let eligible = 0;
    let withoutToken = 0;
    let duplicateToken = 0;

    // ملاحظة: نقرأ كل الصفوف (وليس فقط التي لديها توكن) حتى نستطيع إبلاغ
    // الإدارة بعدد من لا يمكن الوصول إليه أصلاً لعدم تسجيله توكن إشعارات.
    for (let from = 0; from < 200000; from += BROADCAST_PAGE_SIZE) {
        const { data, error } = await supabase
            .from(table)
            .select(columns)
            .order('id', { ascending: true })
            .range(from, from + BROADCAST_PAGE_SIZE - 1);
        if (error) throw error;
        if (!data || !data.length) break;

        for (const row of data) {
            if (audience === 'drivers') {
                if (!flagIsTrue(row.is_active)) continue;
                if (flagIsFalse(row.is_approved)) continue;
                const banUntil = row.ban_until ? new Date(row.ban_until).getTime() : 0;
                if (flagIsTrue(row.is_banned) && banUntil > now) continue;
            } else if (flagIsFalse(row.is_verified)) {
                continue;
            }

            eligible += 1;

            const token = normalizeBroadcastToken(row.fcm_token);
            if (!token) {
                withoutToken += 1;
                continue;
            }
            if (seenTokens.has(token)) {
                duplicateToken += 1;
                continue;
            }

            seenTokens.add(token);
            recipients.push({ id: row.id, token });
        }

        if (data.length < BROADCAST_PAGE_SIZE) break;
    }

    return { recipients, eligible, withoutToken, duplicateToken };
}

/**
 * إشعار عام هادئ: بلا نافذة منبثقة وبلا اهتزاز (notification.priority = default)،
 * لكن بأولوية نقل «high» لأن أولوية normal تؤجّل التسليم ساعات على أجهزة Doze
 * وأجهزة أندرويد التي تقتل التطبيقات في الخلفية — وهو سبب وصول الإشعار لبعض
 * السائقين دون غيرهم.
 * channelId مطلوب على أندرويد 8+ وإلا سقط الإشعار في قناة النظام الاحتياطية التي
 * قد تكون معطّلة؛ نستخدم نفس قناة إشعارات التطبيق المعتمدة في بقية الإرسالات.
 * النوع GENERAL_NOTICE جديد ومحايد: تطبيق الجوال لا يملك أي معالج له، فيعرضه النظام
 * كإشعار عادي بلا فتح شاشة رحلة أو محادثة. لا نستخدم RIDE_REQUEST أو NEW_CHAT_MESSAGE
 * لأن كليهما يوقظ شاشة خاصة في التطبيق (رحلة/محادثة) وهو غير مرغوب للإعلانات العامة.
 */
function buildBroadcastMessage(tokens, { title, body, broadcastId }) {
    return {
        tokens,
        notification: { title, body },
        data: {
            type: 'GENERAL_NOTICE',
            broadcast: 'true',
            broadcast_id: String(broadcastId),
            title: String(title),
            body: String(body),
            sent_at: String(Date.now()),
            click_action: 'FLUTTER_NOTIFICATION_CLICK'
        },
        android: {
            priority: 'high',
            ttl: 24 * 60 * 60 * 1000,
            notification: {
                channelId: 'travel_notifications',
                priority: 'default',
                defaultSound: true,
                defaultVibrateTimings: false,
                visibility: 'public',
                clickAction: 'FLUTTER_NOTIFICATION_CLICK'
            }
        },
        apns: {
            headers: { 'apns-priority': '5' },
            payload: {
                aps: {
                    alert: { title, body },
                    sound: 'default',
                    'interruption-level': 'active'
                }
            }
        }
    };
}

function isRetryableFcmError(error) {
    if (!error) return false;
    const code = typeof error.code === 'string' ? error.code : '';
    if (BROADCAST_RETRYABLE_CODES.has(code)) return true;
    const message = typeof error.message === 'string' ? error.message : '';
    return /ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|network/i.test(message);
}

/**
 * نداء إرسال واحد لكل دفعة؛ يُعاد المحاولة عند الأخطاء العابرة حتى لا تُفقد
 * دفعة كاملة (حتى 500 مستلم) بسبب خطأ شبكة أو خطأ مؤقت من FCM.
 */
async function sendBroadcastBatchWithRetry(messaging, message) {
    let lastError = null;
    for (let attempt = 1; attempt <= BROADCAST_MAX_ATTEMPTS; attempt += 1) {
        try {
            return { response: await messaging.sendEachForMulticast(message), attempts: attempt };
        } catch (error) {
            lastError = error;
            if (!isRetryableFcmError(error) || attempt === BROADCAST_MAX_ATTEMPTS) break;
            console.warn(`Broadcast batch failed (attempt ${attempt}/${BROADCAST_MAX_ATTEMPTS}), retrying:`, error.message);
            await new Promise((resolve) => setTimeout(resolve, 400 * attempt));
        }
    }
    throw lastError;
}

async function runWithConcurrency(items, limit, worker) {
    const results = new Array(items.length);
    let cursor = 0;
    const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (cursor < items.length) {
            const index = cursor++;
            results[index] = await worker(items[index], index);
        }
    });
    await Promise.all(runners);
    return results;
}

function passcodeMatches(storedValue, suppliedValue) {
    if (typeof storedValue !== 'string' || typeof suppliedValue !== 'string') return false;
    if (/^\$2[aby]\$/.test(storedValue)) return bcrypt.compare(suppliedValue, storedValue);
    const stored = Buffer.from(storedValue, 'utf8');
    const supplied = Buffer.from(suppliedValue, 'utf8');
    return stored.length === supplied.length && crypto.timingSafeEqual(stored, supplied);
}

// Driver car_type values must be the canonical IDs configured for instant rides.
// Fail closed when the setting is missing or malformed; never fall back to legacy VIP/SUV options.
async function getConfiguredDriverVehicleTypes() {
    const { data, error } = await supabase
        .from('system_settings')
        .select('value')
        .eq('key', 'instant_vehicle_prices')
        .maybeSingle();

    if (error) throw error;
    if (!data || data.value == null) throw new Error('فئات الرحلات الفورية غير متاحة حالياً');

    let configured;
    try {
        configured = typeof data.value === 'string' ? JSON.parse(data.value) : data.value;
    } catch {
        throw new Error('إعداد فئات الرحلات الفورية غير صالح');
    }

    if (!Array.isArray(configured)) throw new Error('إعداد فئات الرحلات الفورية غير صالح');

    const unique = new Map();
    configured.forEach((vehicle) => {
        const id = typeof vehicle?.id === 'string' ? vehicle.id.trim().toLowerCase() : '';
        const name = typeof vehicle?.name === 'string' ? vehicle.name.trim()
            : (typeof vehicle?.name_ar === 'string' ? vehicle.name_ar.trim() : '');
        if (/^[a-z][a-z0-9_-]{0,49}$/.test(id) && name && !unique.has(id)) {
            unique.set(id, { id, name });
        }
    });

    if (!unique.size) throw new Error('لا توجد فئات سيارات معتمدة للرحلات الفورية');
    return Array.from(unique.values());
}

async function normalizeConfiguredDriverVehicleType(value) {
    const id = typeof value === 'string' ? value.trim().toLowerCase() : '';
    if (!id) return null;
    const vehicles = await getConfiguredDriverVehicleTypes();
    return vehicles.some((vehicle) => vehicle.id === id) ? id : null;
}

// Validate and normalize a popup message payload coming from the admin panel.
// Rejects unsafe button URLs and invalid enum values before touching the database.
function buildPopupPayload(raw) {
    const input = raw || {};

    const title = typeof input.title === 'string' ? input.title.trim() : '';
    const body = typeof input.body === 'string' ? input.body.trim() : '';
    if (!title) return { error: 'عنوان الرسالة مطلوب' };
    if (!body) return { error: 'نص الرسالة مطلوب' };

    const targetApp = input.target_app;
    if (targetApp !== 'driver' && targetApp !== 'passenger') {
        return { error: 'مكان الظهور مطلوب (واجهة السائق أو واجهة الراكب)' };
    }

    const allowedRepeat = ['once', 'session', 'every_visit', 'interval'];
    const repeatPolicy = allowedRepeat.includes(input.repeat_policy) ? input.repeat_policy : 'once';

    // Only allow safe http(s) links, or empty. Blocks javascript:, data:, etc.
    const sanitizeUrl = (value) => {
        if (value === undefined || value === null) return null;
        const url = String(value).trim();
        if (!url) return null;
        if (!/^https?:\/\//i.test(url)) return undefined; // invalid marker
        return url;
    };

    const primaryUrl = sanitizeUrl(input.primary_button_url);
    const secondaryUrl = sanitizeUrl(input.secondary_button_url);
    if (primaryUrl === undefined || secondaryUrl === undefined) {
        return { error: 'روابط الأزرار يجب أن تبدأ بـ http:// أو https://' };
    }

    const imageUrl = sanitizeUrl(input.image_url);
    if (imageUrl === undefined) {
        return { error: 'رابط الصورة غير صالح' };
    }

    const toInt = (value, fallback) => {
        const n = parseInt(value, 10);
        return Number.isFinite(n) ? n : fallback;
    };

    const delaySeconds = Math.max(0, toInt(input.delay_seconds, 0));
    const priority = toInt(input.priority, 0);

    let repeatIntervalMinutes = null;
    if (repeatPolicy === 'interval') {
        repeatIntervalMinutes = Math.max(1, toInt(input.repeat_interval_minutes, 60));
    }

    const parseDate = (value) => {
        if (value === undefined || value === null || value === '') return null;
        const d = new Date(value);
        return isNaN(d.getTime()) ? null : d.toISOString();
    };

    return {
        record: {
            title,
            body,
            image_url: imageUrl,
            primary_button_text: input.primary_button_text ? String(input.primary_button_text).trim() || null : null,
            primary_button_url: primaryUrl,
            secondary_button_text: input.secondary_button_text ? String(input.secondary_button_text).trim() || null : null,
            secondary_button_url: secondaryUrl,
            delay_seconds: delaySeconds,
            priority,
            target_app: targetApp,
            repeat_policy: repeatPolicy,
            repeat_interval_minutes: repeatIntervalMinutes,
            start_at: parseDate(input.start_at),
            end_at: parseDate(input.end_at),
            is_active: input.is_active === undefined ? true : !!input.is_active
        }
    };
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
        return res.status(503).json({ success: false, error: 'إعدادات قاعدة البيانات غير مكتملة على الخادم' });
    }

    try {
        const { action } = req.body;

        if (!action) {
            return res.status(400).json({ success: false, error: 'Action is required' });
        }

        // --- PUBLIC: ADMIN LOGIN ---
        if (action === 'login') {
            const { password } = req.body;
            if (typeof password !== 'string' || !password) {
                return res.status(400).json({ success: false, error: 'الرجاء إدخال كلمة المرور' });
            }
            if (password.length > 200) {
                return res.status(400).json({ success: false, error: 'كلمة المرور غير صالحة' });
            }

            // حماية من التخمين: 5 محاولات فاشلة لكل بصمة IP خلال 15 دقيقة
            const fingerprint = getClientFingerprint(req);
            const recentFailures = await countRecentLoginFailures(fingerprint);
            if (recentFailures >= ADMIN_LOGIN_MAX_FAILURES) {
                return res.status(429).json({
                    success: false,
                    code: 'too_many_attempts',
                    error: 'محاولات دخول فاشلة كثيرة. يرجى الانتظار 15 دقيقة ثم المحاولة مرة أخرى.'
                });
            }

            const { data, error } = await supabase
                .from('system_settings')
                .select('value')
                .eq('key', 'staff_passcode')
                .single();

            if (error || !data) {
                return res.status(500).json({ success: false, error: 'خطأ في التحقق من كلمة المرور' });
            }

            if (await passcodeMatches(data.value, password)) {
                // Upgrade legacy plaintext passcodes to bcrypt after a successful login.
                if (!/^\$2[aby]\$/.test(data.value)) {
                    const hashedPasscode = await bcrypt.hash(password, 12);
                    const { error: upgradeError } = await supabase
                        .from('system_settings')
                        .update({ value: hashedPasscode })
                        .eq('key', 'staff_passcode');
                    if (upgradeError) {
                        console.error('Failed to upgrade admin passcode hash:', upgradeError);
                        return res.status(503).json({ success: false, error: 'تعذر تحديث حماية كلمة المرور. حاول مرة أخرى.' });
                    }
                }

                await clearLoginFailures(fingerprint);

                const token = generateToken({ id: ADMIN_ACCOUNT_ID, role: 'admin' }, ADMIN_SESSION_TTL_MS);
                return res.status(200).json({
                    success: true,
                    token,
                    expiresAt: Date.now() + ADMIN_SESSION_TTL_MS
                });
            }

            await recordLoginAttempt(fingerprint, false);
            return res.status(401).json({ success: false, error: 'كلمة المرور غير صحيحة' });
        }

        // --- SECURE AREA: MUST BE AUTHENTICATED ---
        const authSession = await checkAdminAuth(req);
        if (!authSession) {
            return res.status(401).json({
                success: false,
                code: 'session_expired',
                error: 'انتهت جلسة الإدارة، يرجى تسجيل الدخول من جديد'
            });
        }

        // --- ADMIN SESSION CHECK + SLIDING RENEWAL (آخر 24 ساعة فقط) ---
        if (action === 'admin_session') {
            const expiresAt = Number(authSession.exp || 0);
            const remainingMs = expiresAt - Date.now();
            const shouldRenew = remainingMs > 0 && remainingMs <= ADMIN_SESSION_RENEW_WINDOW_MS;
            const renewedToken = shouldRenew
                ? generateToken({ id: ADMIN_ACCOUNT_ID, role: 'admin' }, ADMIN_SESSION_TTL_MS)
                : null;

            return res.status(200).json({
                success: true,
                expiresAt: renewedToken ? Date.now() + ADMIN_SESSION_TTL_MS : expiresAt,
                token: renewedToken
            });
        }

        // --- BROADCAST: عدد المستلمين المتوقع لكل جمهور ---
        if (action === 'broadcast_audience_counts') {
            const counts = {};
            const details = {};
            for (const audience of Object.keys(BROADCAST_TABLES)) {
                const collected = await collectBroadcastRecipients(audience);
                counts[audience] = collected.recipients.length;
                details[audience] = {
                    eligible: collected.eligible,
                    withoutToken: collected.withoutToken,
                    duplicateToken: collected.duplicateToken
                };
            }

            let lastSent = null;
            const { data: lastRows, error: lastError } = await supabase
                .from('admin_broadcasts')
                .select('title, audience, sent_count, created_at')
                .order('created_at', { ascending: false })
                .limit(1);
            if (lastError) {
                console.warn('admin_broadcasts unavailable:', lastError.message);
            } else if (lastRows && lastRows.length) {
                lastSent = lastRows[0];
            }

            return res.status(200).json({ success: true, counts, details, lastSent });
        }

        // --- BROADCAST: إرسال إشعار عام لكل السائقين أو كل الركاب ---
        if (action === 'broadcast_send') {
            const audience = typeof req.body.audience === 'string' ? req.body.audience.trim() : '';
            const title = typeof req.body.title === 'string' ? req.body.title.trim() : '';
            const body = typeof req.body.body === 'string' ? req.body.body.trim() : '';

            if (!BROADCAST_TABLES[audience]) {
                return res.status(400).json({ success: false, error: 'الجمهور المحدد غير صالح' });
            }
            if (title.length < 3 || title.length > BROADCAST_MAX_TITLE) {
                return res.status(400).json({ success: false, error: `العنوان يجب أن يكون بين 3 و${BROADCAST_MAX_TITLE} حرفاً` });
            }
            if (body.length < 3 || body.length > BROADCAST_MAX_BODY) {
                return res.status(400).json({ success: false, error: `نص الإشعار يجب أن يكون بين 3 و${BROADCAST_MAX_BODY} حرفاً` });
            }

            // منع الإرسال المكرر بالخطأ لنفس الجمهور خلال ثوانٍ
            const { data: lastRows } = await supabase
                .from('admin_broadcasts')
                .select('created_at')
                .order('created_at', { ascending: false })
                .limit(1);
            const lastAt = lastRows && lastRows.length ? new Date(lastRows[0].created_at).getTime() : 0;
            if (lastAt && Date.now() - lastAt < BROADCAST_MIN_INTERVAL_MS) {
                return res.status(429).json({
                    success: false,
                    code: 'too_soon',
                    error: 'تم إرسال إشعار قبل لحظات. انتظر قليلاً قبل إرسال إشعار جديد.'
                });
            }

            const messaging = await getMessagingClient();
            if (!messaging) {
                return res.status(503).json({
                    success: false,
                    error: 'خدمة الإشعارات غير مهيأة على الخادم (FIREBASE_SERVICE_ACCOUNT)'
                });
            }

            const collected = await collectBroadcastRecipients(audience);
            const recipients = collected.recipients;
            if (!recipients.length) {
                return res.status(200).json({
                    success: true,
                    audience,
                    targeted: 0,
                    sent: 0,
                    failed: 0,
                    pruned: 0,
                    eligible: collected.eligible,
                    withoutToken: collected.withoutToken,
                    message: collected.eligible
                        ? `لا يمكن الوصول لأي مستلم: ${collected.withoutToken} حساباً بلا توكن إشعارات مسجَّل (لم يفتح التطبيق بعد أو رفض صلاحية الإشعارات)`
                        : 'لا يوجد مستلمون مؤهلون لهذا الجمهور'
                });
            }

            const broadcastId = crypto.randomUUID();
            const startedAt = Date.now();
            const batches = [];
            for (let i = 0; i < recipients.length; i += BROADCAST_BATCH_SIZE) {
                batches.push(recipients.slice(i, i + BROADCAST_BATCH_SIZE));
            }

            let sent = 0;
            let failed = 0;
            let skippedByDeadline = 0;
            let retriedBatches = 0;
            const deadRecipientIds = [];

            await runWithConcurrency(batches, 3, async (batch) => {
                // حماية من قتل الدالة (maxDuration) في منتصف الإرسال
                if (Date.now() - startedAt > BROADCAST_DEADLINE_MS) {
                    skippedByDeadline += batch.length;
                    console.warn('Broadcast deadline reached, skipping batch of', batch.length);
                    return;
                }

                try {
                    const { response, attempts } = await sendBroadcastBatchWithRetry(
                        messaging,
                        buildBroadcastMessage(batch.map((r) => r.token), { title, body, broadcastId })
                    );
                    if (attempts > 1) retriedBatches += 1;
                    sent += response.successCount;
                    failed += response.failureCount;

                    (response.responses || []).forEach((result, index) => {
                        if (result && result.success) return;
                        const code = (result && result.error && result.error.code) || '';
                        // نُفرّغ فقط التوكنات التي رفضها FCM لسبب يخص التوكن نفسه
                        if (BROADCAST_DEAD_TOKEN_CODES.has(code)) {
                            deadRecipientIds.push(batch[index].id);
                        }
                    });
                } catch (batchError) {
                    console.error('Broadcast batch failed after retries:', batchError);
                    failed += batch.length;
                }
            });

            // حذف التوكنات الميتة حتى لا تتضخم القوائم بتوكنات غير صالحة
            for (let i = 0; i < deadRecipientIds.length; i += BROADCAST_PRUNE_BATCH) {
                const slice = deadRecipientIds.slice(i, i + BROADCAST_PRUNE_BATCH);
                try {
                    await supabase.from(BROADCAST_TABLES[audience]).update({ fcm_token: null }).in('id', slice);
                } catch (pruneError) {
                    console.warn('Failed to prune dead FCM tokens:', pruneError);
                }
            }

            let logged = true;
            try {
                const { error: logError } = await supabase.from('admin_broadcasts').insert({
                    broadcast_id: broadcastId,
                    title,
                    body,
                    audience,
                    targeted: recipients.length,
                    sent_count: sent,
                    failed_count: failed,
                    pruned_count: deadRecipientIds.length,
                    sent_by: ADMIN_ACCOUNT_ID
                });
                if (logError) {
                    logged = false;
                    console.warn('Failed to log broadcast:', logError.message);
                }
            } catch (logCatchError) {
                logged = false;
                console.warn('Failed to log broadcast:', logCatchError);
            }

            return res.status(200).json({
                success: true,
                broadcastId,
                audience,
                targeted: recipients.length,
                sent,
                failed,
                pruned: deadRecipientIds.length,
                eligible: collected.eligible,
                withoutToken: collected.withoutToken,
                duplicateToken: collected.duplicateToken,
                skippedByDeadline,
                retriedBatches,
                durationMs: Date.now() - startedAt,
                logged
            });
        }

        // --- BROADCAST: سجل آخر الإشعارات المرسلة ---
        if (action === 'broadcast_history') {
            const { data, error } = await supabase
                .from('admin_broadcasts')
                .select('id, title, body, audience, targeted, sent_count, failed_count, pruned_count, created_at')
                .order('created_at', { ascending: false })
                .limit(20);
            if (error) throw error;
            return res.status(200).json({ success: true, broadcasts: data || [] });
        }

        // --- INTERNAL RIDES: ADMIN-ONLY READS ---
        if (action === 'list_internal_rides') {
            const { data, error } = await supabase.from('rides')
                .select('*')
                .order('created_at', { ascending: false });
            if (error) throw error;
            return res.status(200).json({ success: true, rides: data || [] });
        }

        if (action === 'list_commission_reports') {
            const { data, error } = await supabase.from('rides')
                .select('id, driver_id, driver_name, final_price, commission_amount, created_at')
                .not('commission_amount', 'is', null)
                .order('created_at', { ascending: false })
                .limit(100);
            if (error) throw error;
            return res.status(200).json({ success: true, rides: data || [] });
        }

        // --- GET DASHBOARD STATS ---
        if (action === 'get_stats') {
            const { count: customerCount } = await supabase
                .from('customers')
                .select('*', { count: 'exact', head: true });

            const { count: driverCount } = await supabase
                .from('drivers')
                .select('*', { count: 'exact', head: true });

            async function fetchAllRows(table, select, orderColumn = 'id') {
                const rows = [];
                let offset = 0;
                const pageSize = 1000;
                while (true) {
                    const { data, error } = await supabase
                        .from(table)
                        .select(select)
                        .order(orderColumn, { ascending: true })
                        .range(offset, offset + pageSize - 1);
                    if (error) throw error;
                    const page = data || [];
                    rows.push(...page);
                    if (page.length < pageSize) break;
                    offset += pageSize;
                }
                return rows;
            }

            function addCityCount(counts, city) {
                if (!city) return;
                const key = city.toLocaleLowerCase();
                const current = counts.get(key) || { city, count: 0 };
                current.count += 1;
                counts.set(key, current);
            }

            function cityCountsToArray(counts) {
                return Array.from(counts.values()).sort((x, y) => y.count - x.count || x.city.localeCompare(y.city, 'ar'));
            }

            async function countRegistrationsByCity(table) {
                const counts = new Map();
                let offset = 0;
                const pageSize = 1000;
                while (true) {
                    const { data, error } = await supabase
                        .from(table)
                        .select('id, residence_city')
                        .not('residence_city', 'is', null)
                        .order('id', { ascending: true })
                        .range(offset, offset + pageSize - 1);
                    if (error) throw error;
                    const rows = data || [];
                    for (const row of rows) {
                        addCityCount(counts, String(row.residence_city || '').trim());
                    }
                    if (rows.length < pageSize) break;
                    offset += pageSize;
                }
                return cityCountsToArray(counts);
            }

            const [customerCityStats, driverRows, locationRows] = await Promise.all([
                countRegistrationsByCity('customers'),
                fetchAllRows('drivers', 'id, residence_city, work_mode'),
                fetchAllRows('driver_locations', 'id, driver_id, last_seen')
            ]);

            const driverCityCounts = new Map();
            const workModeOnCities = new Map();
            const workModeOffCities = new Map();
            const fresh24hCities = new Map();
            const latestLocationByDriver = new Map();
            const freshCutoff = Date.now() - 24 * 60 * 60 * 1000;
            let workModeOn = 0;
            let workModeOff = 0;
            let fresh24h = 0;

            for (const location of locationRows) {
                const lastSeen = location.last_seen ? new Date(location.last_seen).getTime() : 0;
                if (lastSeen > (latestLocationByDriver.get(location.driver_id) || 0)) {
                    latestLocationByDriver.set(location.driver_id, lastSeen);
                }
            }

            for (const driver of driverRows) {
                const city = String(driver.residence_city || '').trim();
                if (city) addCityCount(driverCityCounts, city);
                const cityLabel = city || 'غير محدد';

                if (driver.work_mode === true) {
                    workModeOn += 1;
                    addCityCount(workModeOnCities, cityLabel);
                } else {
                    workModeOff += 1;
                    addCityCount(workModeOffCities, cityLabel);
                }

                if ((latestLocationByDriver.get(driver.id) || 0) >= freshCutoff) {
                    fresh24h += 1;
                    addCityCount(fresh24hCities, cityLabel);
                }
            }

            const driverCityStats = cityCountsToArray(driverCityCounts);
            const driverWorkModeStats = {
                workModeOn,
                workModeOff,
                fresh24h,
                cities: {
                    workModeOn: cityCountsToArray(workModeOnCities),
                    workModeOff: cityCountsToArray(workModeOffCities),
                    fresh24h: cityCountsToArray(fresh24hCities)
                }
            };

            const { count: activeRidesCount } = await supabase
                .from('rides')
                .select('*', { count: 'exact', head: true })
                .eq('status', 'driver_accepted');

            const { data: allRides } = await supabase
                .from('rides')
                .select('amount')
                .eq('status', 'completed');

            const totalEarnings = allRides ? allRides.reduce((sum, ride) => sum + (ride.amount || 0), 0) : 0;

            const { data: adminWhatsappData } = await supabase
                .from('system_settings')
                .select('value')
                .eq('key', 'admin_whatsapp')
                .maybeSingle();

            return res.status(200).json({
                success: true,
                stats: {
                    customers: customerCount || 0,
                    drivers: driverCount || 0,
                    activeRides: activeRidesCount || 0,
                    earnings: totalEarnings
                },
                cityStats: { customers: customerCityStats, drivers: driverCityStats },
                driverWorkModeStats,
                adminWhatsapp: adminWhatsappData ? adminWhatsappData.value : '249100979529'
            });
        }

        // --- LIST CUSTOMERS ---
        if (action === 'list_customers') {
            const { data, error } = await supabase
                .from('customers')
                .select('id, full_name, phone, phone2, residence_city, is_verified, travel_restriction_type, travel_restriction_until, travel_restriction_reason, reliability_score, created_at')
                .order('created_at', { ascending: false });

            if (error) throw error;
            return res.status(200).json({ success: true, customers: data });
        }

        // --- LIST RIDER RELIABILITY LOGS ---
        if (action === 'list_rider_reliability_logs') {
            const { data, error } = await supabase
                .from('rider_reliability_logs')
                .select(`
                    id,
                    passenger_id,
                    ride_id,
                    cancelled_at,
                    departure_time,
                    hours_before_departure,
                    status_at_cancellation,
                    driver_selected,
                    contact_revealed,
                    commission_held,
                    cancellation_reason,
                    cancelled_by,
                    impact_level,
                    customers (
                        full_name,
                        phone
                    )
                `)
                .order('cancelled_at', { ascending: false })
                .limit(100);

            if (error) throw error;
            return res.status(200).json({ success: true, logs: data || [] });
        }

        // --- UPDATE PASSENGER RESTRICTION ---
        if (action === 'update_passenger_restriction') {
            const { passengerId, customerId, restrictionType, restrictionDays, restrictionUntil: reqUntil, reason } = req.body;
            const targetId = passengerId || customerId;

            if (!targetId) {
                return res.status(400).json({ success: false, error: 'passengerId or customerId is required' });
            }

            let restrictionUntil = reqUntil || null;
            if (!restrictionUntil && restrictionType === 'restricted_3days') {
                const days = parseInt(restrictionDays) || 3;
                restrictionUntil = new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();
            }

            const { error } = await supabase
                .from('customers')
                .update({
                    travel_restriction_type: restrictionType || 'none',
                    travel_restriction_until: restrictionUntil,
                    travel_restriction_reason: reason || null
                })
                .eq('id', targetId);

            if (error) throw error;
            return res.status(200).json({ success: true });
        }

        // --- GET TRAVEL SETTINGS ---
        if (action === 'get_travel_settings') {
            const allowedTravelSettings = [
                'max_advance_creation_days',
                'max_drivers_accepting',
                'commission_hold_hours',
                'driver_lock_hours',
                'high_impact_cancel_limit',
                'restriction_duration_days',
                'travel_commission_rate'
            ];
            const { data, error } = await supabase
                .from('system_settings')
                .select('key, value')
                .in('key', allowedTravelSettings);

            if (error) throw error;

            const settingsMap = {
                max_advance_creation_days: '7',
                max_drivers_accepting: '10',
                commission_hold_hours: '10',
                driver_lock_hours: '3',
                high_impact_cancel_limit: '3',
                restriction_duration_days: '3',
                travel_commission_rate: '5'
            };

            (data || []).forEach(item => {
                if (allowedTravelSettings.includes(item.key)) settingsMap[item.key] = item.value;
            });

            return res.status(200).json({ success: true, settings: settingsMap });
        }

        // --- LIST DRIVERS ---
        if (action === 'list_drivers') {
            const { data, error } = await supabase
                .from('drivers')
                .select('id, full_name, whatsapp_number, phone, residence_city, car_model, car_type, car_plate, plate_number, car_color, balance, is_active, is_approved, is_banned, ban_until, ban_reason, created_at, license_image_url, vehicle_registration_url, car_photo_url, plate_photo_url')
                .order('created_at', { ascending: false });

            if (error) throw error;
            return res.status(200).json({ success: true, drivers: data });
        }

        // --- LIST PENDING DRIVERS ---
        if (action === 'list_pending_drivers') {
            const { data, error } = await supabase
                .from('drivers')
                .select('id, full_name, whatsapp_number, phone, residence_city, car_model, car_type, car_plate, plate_number, car_color, balance, is_active, is_approved, created_at, license_image_url, vehicle_registration_url, car_photo_url, plate_photo_url')
                .eq('is_approved', false)
                .order('created_at', { ascending: false });

            if (error) throw error;
            return res.status(200).json({ success: true, drivers: data });
        }

        // --- APPROVE DRIVER ---
        if (action === 'approve_driver') {
            const { id, car_type, balance } = req.body;
            if (!id || !car_type) {
                return res.status(400).json({ success: false, error: 'بيانات غير مكتملة للموافقة' });
            }

            const normalizedCarType = await normalizeConfiguredDriverVehicleType(car_type);
            if (!normalizedCarType) {
                return res.status(400).json({ success: false, error: 'فئة السيارة المختارة غير موجودة ضمن فئات الرحلات الفورية المعتمدة' });
            }

            const initialBalance = parseInt(balance) || 10000;

            const { data: driver, error: fErr } = await supabase
                .from('drivers')
                .select('*')
                .eq('id', id)
                .single();

            if (fErr) throw fErr;

            const { error: uErr } = await supabase
                .from('drivers')
                .update({
                    car_type: normalizedCarType,
                    balance: initialBalance,
                    is_approved: true,
                    is_active: true
                })
                .eq('id', id);

            if (uErr) throw uErr;

            // Log balance transaction if balance is set
            if (initialBalance > 0) {
                await supabase
                    .from('balance_transactions')
                    .insert([{
                        driver_id: id,
                        amount: initialBalance,
                        type: 'admin_add',
                        description: `تفعيل الحساب ورصيد ابتدائي بقيمة ${initialBalance} جنيه`
                    }]);
            }

            return res.status(200).json({ success: true });
        }

        // --- UPDATE DRIVER DETAILS ---
        if (action === 'update_driver_details') {
            const {
                id,
                full_name,
                whatsapp_number,
                phone,
                car_model,
                plate_number,
                car_color,
                license_image_url,
                vehicle_registration_url,
                car_photo_url,
                plate_photo_url,
                car_type,
                balance,
                is_approved,
                is_active
            } = req.body;

            if (!id) {
                return res.status(400).json({ success: false, error: 'id is required' });
            }

            let normalizedCarType;
            if (car_type !== undefined) {
                normalizedCarType = await normalizeConfiguredDriverVehicleType(car_type);
                // Keep the already-existing legacy VIP value editable for compatibility only.
                if (!normalizedCarType) {
                    if (String(car_type).trim().toLowerCase() !== 'vip') {
                        return res.status(400).json({ success: false, error: 'فئة السيارة المختارة غير موجودة ضمن فئات الرحلات الفورية المعتمدة' });
                    }
                    normalizedCarType = 'vip';
                }
            }

            const updates = {
                full_name: full_name,
                whatsapp_number: whatsapp_number,
                phone: phone,
                car_model: car_model,
                plate_number: plate_number,
                car_plate: plate_number, // Sync both fields
                car_color: car_color,
                license_image_url: license_image_url,
                vehicle_registration_url: vehicle_registration_url,
                car_photo_url: car_photo_url,
                plate_photo_url: plate_photo_url,
                car_type: normalizedCarType !== undefined ? normalizedCarType : car_type,
                balance: balance !== undefined ? parseInt(balance) : undefined,
                is_approved: is_approved,
                is_active: is_active
            };

            // Clean any undefined properties
            Object.keys(updates).forEach(key => updates[key] === undefined && delete updates[key]);

            const { error } = await supabase
                .from('drivers')
                .update(updates)
                .eq('id', id);

            if (error) throw error;
            return res.status(200).json({ success: true });
        }

        // --- GET CUSTOMER DETAILS ---
        if (action === 'get_customer') {
            const { id } = req.body;
            const { data, error } = await supabase
                .from('customers')
                .select('id, full_name, phone, phone2, is_verified, created_at')
                .eq('id', id)
                .single();

            if (error) throw error;
            return res.status(200).json({ success: true, customer: data });
        }

        // --- GET DRIVER DETAILS & RECENT RIDES ---
        if (action === 'get_driver') {
            const { id } = req.body;
            const { data: driver, error: dErr } = await supabase
                .from('drivers')
                .select('id, full_name, whatsapp_number, car_model, car_type, car_plate, car_color, balance, is_active, created_at')
                .eq('id', id)
                .single();

            if (dErr) throw dErr;

            const { data: rides } = await supabase
                .from('rides')
                .select('*')
                .eq('driver_id', id)
                .order('created_at', { ascending: false })
                .limit(5);

            return res.status(200).json({ success: true, driver, rides });
        }

        // --- TOGGLE CUSTOMER STATUS / VERIFY ---
        if (action === 'toggle_customer') {
            const { id, is_verified } = req.body;
            const { error } = await supabase
                .from('customers')
                .update({ is_verified })
                .eq('id', id);

            if (error) throw error;
            return res.status(200).json({ success: true });
        }

        // --- UNBAN DRIVER ---
        if (action === 'unban_driver') {
            const { driverId } = req.body;
            if (!driverId) {
                return res.status(400).json({ success: false, error: 'driverId is required' });
            }

            const { error } = await supabase
                .from('drivers')
                .update({
                    is_banned: false,
                    ban_until: null,
                    ban_reason: null
                })
                .eq('id', driverId);

            if (error) throw error;
            return res.status(200).json({ success: true });
        }

        // --- BAN DRIVER ADMIN ---
        if (action === 'ban_driver') {
            const { driverId, reason, hours } = req.body;
            if (!driverId) {
                return res.status(400).json({ success: false, error: 'driverId is required' });
            }

            const banUntil = new Date(Date.now() + (hours || 24) * 60 * 60 * 1000).toISOString();

            const { error } = await supabase
                .from('drivers')
                .update({
                    is_banned: true,
                    ban_reason: reason || 'مخالفة شروط الخدمة',
                    ban_until: banUntil
                })
                .eq('id', driverId);

            if (error) throw error;
            return res.status(200).json({ success: true, banUntil });
        }

        // --- TOGGLE DRIVER STATUS ---
        if (action === 'toggle_driver') {
            const { id, is_active } = req.body;
            const { error } = await supabase
                .from('drivers')
                .update({ is_active })
                .eq('id', id);

            if (error) throw error;
            return res.status(200).json({ success: true });
        }

        // --- ADD DRIVER BALANCE (SUPPORT ADD & SUBTRACT) ---
        if (action === 'add_balance') {
            const { driverId, amount, note, balanceAction } = req.body;
            if (!driverId || !amount) {
                return res.status(400).json({ success: false, error: 'بيانات غير صالحة' });
            }

            const { data: driver, error: fErr } = await supabase
                .from('drivers')
                .select('balance, full_name')
                .eq('id', driverId)
                .single();

            if (fErr) throw fErr;

            let changeAmount = parseInt(amount);
            if (balanceAction === 'subtract') {
                changeAmount = -Math.abs(changeAmount);
            }

            const newBalance = (driver.balance || 0) + changeAmount;

            const { error: uErr } = await supabase
                .from('drivers')
                .update({ balance: newBalance })
                .eq('id', driverId);

            if (uErr) throw uErr;

            // Log transaction
            await supabase
                .from('balance_transactions')
                .insert([{
                    driver_id: driverId,
                    amount: changeAmount,
                    type: balanceAction === 'subtract' ? 'admin_subtract' : 'admin_add',
                    description: note || `عملية إدارية: ${balanceAction === 'subtract' ? 'خصم' : 'إضافة'} ${amount} جنيـه`
                }]);

            return res.status(200).json({ success: true, newBalance, driverName: driver.full_name });
        }

        // --- SAVE SYSTEM SETTINGS ---
        if (action === 'save_settings') {
            const { settings } = req.body;
            if (!settings || !Array.isArray(settings)) {
                return res.status(400).json({ success: false, error: 'Settings array is required' });
            }

            // Never allow the generic settings endpoint to write the admin passcode.
            if (settings.some((setting) => setting && setting.key === 'staff_passcode')) {
                return res.status(400).json({ success: false, error: 'استخدم مسار تغيير كلمة مرور الإدارة المخصص' });
            }

            const promises = settings.map(async (setting) => {
                const { error } = await supabase
                    .from('system_settings')
                    .upsert({ key: setting.key, value: setting.value }, {
                        onConflict: 'key',
                        ignoreDuplicates: false
                    });

                if (error) throw error;
                return true;
            });

            await Promise.all(promises);
            return res.status(200).json({ success: true });
        }

        // --- DELETE RIDE OR REQUEST ---
        if (action === 'delete_ride') {
            const { rideId } = req.body;
            if (!rideId) {
                return res.status(400).json({ success: false, error: 'rideId is required' });
            }

            if (typeof rideId === 'string' && rideId.startsWith('req_')) {
                const realId = rideId.replace('req_', '');
                const { error } = await supabase
                    .from('ride_requests')
                    .delete()
                    .eq('id', realId);
                if (error) throw error;
            } else {
                const { error } = await supabase
                    .from('rides')
                    .delete()
                    .eq('id', rideId);
                if (error) throw error;
            }

            return res.status(200).json({ success: true });
        }

        // --- CANONICAL VEHICLE TYPES FOR DRIVER ACTIVATION / ADMIN-ADDED DRIVERS ---
        if (action === 'get_driver_vehicle_types') {
            const vehicles = await getConfiguredDriverVehicleTypes();
            return res.status(200).json({ success: true, vehicles });
        }

        // --- ACTIVE VEHICLE CATEGORIES FOR OTHER ADMIN SCREENS ---
        if (action === 'get_vehicle_categories') {
            const { data, error } = await supabase
                .from('vehicle_categories')
                .select('id,name_ar,description_ar,price_multiplier,is_active,sort_order')
                .eq('is_active', true)
                .order('sort_order', { ascending: true });
            if (error) throw error;
            return res.status(200).json({ success: true, categories: data || [] });
        }

        // --- ADD VEHICLE CATEGORY ---
        if (action === 'add_category') {
            const { name, description, multiplier, sort_order } = req.body;
            if (!name || !multiplier) {
                return res.status(400).json({ success: false, error: 'Name and multiplier are required' });
            }

            const { data, error } = await supabase
                .from('vehicle_categories')
                .insert([{
                    name_ar: name,
                    description_ar: description || '',
                    price_multiplier: parseFloat(multiplier),
                    is_active: true,
                    sort_order: sort_order || 1
                }])
                .select()
                .single();

            if (error) throw error;
            return res.status(200).json({ success: true, category: data });
        }

        // --- UPDATE VEHICLE CATEGORY ---
        if (action === 'update_category') {
            const { id, updates } = req.body;
            if (!id || !updates) {
                return res.status(400).json({ success: false, error: 'Category ID and updates are required' });
            }

            const { data, error } = await supabase
                .from('vehicle_categories')
                .update(updates)
                .eq('id', id)
                .select()
                .single();

            if (error) throw error;
            return res.status(200).json({ success: true, category: data });
        }

        // --- ADD TRAVEL ROUTE ---
        if (action === 'add_travel_route') {
            const { fromCity, toCity, distanceKm, isActive } = req.body;
            if (!fromCity || !toCity || distanceKm === undefined) {
                return res.status(400).json({ success: false, error: 'الرجاء إدخال المدن والمسافة' });
            }

            const { data, error } = await supabase
                .from('travel_routes')
                .insert([{
                    from_city: fromCity.trim(),
                    to_city: toCity.trim(),
                    distance_km: parseFloat(distanceKm),
                    is_active: isActive !== false,
                    created_at: new Date().toISOString(),
                    updated_at: new Date().toISOString()
                }])
                .select()
                .single();

            if (error) throw error;
            return res.status(200).json({ success: true, route: data });
        }

        // --- UPDATE TRAVEL ROUTE ---
        if (action === 'update_travel_route') {
            const { id, updates } = req.body;
            if (!id || !updates) {
                return res.status(400).json({ success: false, error: 'Route ID and updates are required' });
            }

            // Convert distance_km if specified
            const formattedUpdates = { ...updates, updated_at: new Date().toISOString() };
            if (updates.distance_km !== undefined) {
                formattedUpdates.distance_km = parseFloat(updates.distance_km);
            }

            const { data, error } = await supabase
                .from('travel_routes')
                .update(formattedUpdates)
                .eq('id', id)
                .select()
                .single();

            if (error) throw error;
            return res.status(200).json({ success: true, route: data });
        }

        // --- DELETE TRAVEL ROUTE ---
        if (action === 'delete_travel_route') {
            const { id } = req.body;
            if (!id) {
                return res.status(400).json({ success: false, error: 'Route ID is required' });
            }

            const { error } = await supabase
                .from('travel_routes')
                .delete()
                .eq('id', id);

            if (error) throw error;
            return res.status(200).json({ success: true });
        }

        // --- ADD NEW DRIVER (SECURE BCRYPT) ---
        if (action === 'add_driver') {
            const { name, phone, password, carModel, carType, carPlate, carColor, initialBalance } = req.body;

            if (!name || !phone || !password || !carModel || !carType || !carPlate || !carColor) {
                return res.status(400).json({ success: false, error: 'الرجاء ملء جميع الحقول المطلوبة' });
            }

            const normalizedCarType = await normalizeConfiguredDriverVehicleType(carType);
            if (!normalizedCarType) {
                return res.status(400).json({ success: false, error: 'فئة السيارة المختارة غير موجودة ضمن فئات الرحلات الفورية المعتمدة' });
            }

            // Check plate duplicate
            const { data: dupPlate } = await supabase
                .from('drivers')
                .select('id')
                .eq('car_plate', carPlate.toUpperCase())
                .maybeSingle();

            if (dupPlate) {
                return res.status(400).json({ success: false, error: 'رقم اللوحة مسجل بالفعل لسائق آخر' });
            }

            // Check phone duplicate
            const { data: dupPhone } = await supabase
                .from('drivers')
                .select('id')
                .eq('whatsapp_number', phone)
                .maybeSingle();

            if (dupPhone) {
                return res.status(400).json({ success: false, error: 'رقم الواتساب مسجل بالفعل لسائق آخر' });
            }

            // Hash with bcryptjs
            const passwordHash = bcrypt.hashSync(password, 10);

            const { error: insertErr } = await supabase
                .from('drivers')
                .insert([{
                    full_name: name.trim(),
                    whatsapp_number: phone.trim(),
                    password: passwordHash,
                    car_model: carModel.trim(),
                    car_type: normalizedCarType,
                    car_plate: carPlate.toUpperCase().trim(),
                    car_color: carColor.trim(),
                    balance: parseInt(initialBalance) || 15000,
                    status: 'OFFLINE',
                    is_active: true,
                    work_mode: true,
                    created_at: new Date().toISOString()
                }]);

            if (insertErr) throw insertErr;

            return res.status(200).json({ success: true });
        }

        // --- UPDATE STAFF PASSCODE ---
        if (action === 'update_passcode') {
            const { newPasscode } = req.body;
            if (typeof newPasscode !== 'string' || newPasscode.length < 8) {
                return res.status(400).json({ success: false, error: 'الرجاء إدخال كلمة مرور قوية (8 أحرف على الأقل)' });
            }

            // Always store admin passcodes as bcrypt hashes; never persist plaintext.
            const hashedPasscode = await bcrypt.hash(newPasscode, 12);
            const { error } = await supabase
                .from('system_settings')
                .upsert({ key: 'staff_passcode', value: hashedPasscode }, {
                    onConflict: 'key',
                    ignoreDuplicates: false
                });

            if (error) throw error;

            return res.status(200).json({ success: true });
        }

        // --- UPDATE ADMIN WHATSAPP ---
        if (action === 'update_whatsapp') {
            const { whatsapp } = req.body;
            if (!whatsapp) {
                return res.status(400).json({ success: false, error: 'الرجاء إدخال رقم واتساب صحيح' });
            }

            const { error } = await supabase
                .from('system_settings')
                .update({ value: whatsapp })
                .eq('key', 'admin_whatsapp');

            if (error) {
                await supabase
                    .from('system_settings')
                    .insert([{ key: 'admin_whatsapp', value: whatsapp }]);
            }

            return res.status(200).json({ success: true });
        }

        // --- GET INSTANT VEHICLE PRICES ---
        if (action === 'get_instant_vehicles') {
            const { data, error } = await supabase
                .from('system_settings')
                .select('value')
                .eq('key', 'instant_vehicle_prices')
                .maybeSingle();

            const defaultVehicles = [
                { id: "tuktuk", name: "ركشة", icon: "🛺", base: 5000, perKm: 2000, travelMultiplier: 1.0 },
                { id: "economy", name: "توفير", icon: "🚗", base: 6000, perKm: 3000, travelMultiplier: 1.0 },
                { id: "comfort", name: "مريح", icon: "🚙", base: 7000, perKm: 3500, travelMultiplier: 1.3 },
                { id: "vip", name: "VIP", icon: "🚘", base: 10000, perKm: 5000, travelMultiplier: 1.6 }
            ];

            if (error) {
                return res.status(200).json({ success: true, vehicles: defaultVehicles });
            }

            if (!data) {
                return res.status(200).json({ success: true, vehicles: defaultVehicles });
            }

            try {
                const vehicles = JSON.parse(data.value);
                return res.status(200).json({ success: true, vehicles });
            } catch (e) {
                return res.status(200).json({ success: true, vehicles: defaultVehicles });
            }
        }

        // --- SAVE INSTANT VEHICLE PRICES ---
        if (action === 'save_instant_vehicles') {
            const { vehicles } = req.body;
            if (!vehicles || !Array.isArray(vehicles)) {
                return res.status(400).json({ success: false, error: 'الرجاء إرسال مصفوفة المركبات بشكل صحيح' });
            }
            const vehicleIds = vehicles.map(vehicle => String(vehicle?.id || '').trim().toLowerCase());
            if (vehicleIds.some(id => !/^[a-z][a-z0-9_-]{0,49}$/.test(id)) ||
                new Set(vehicleIds).size !== vehicleIds.length) {
                return res.status(400).json({ success: false, error: 'معرفات فئات المركبات يجب أن تكون إنجليزية فريدة وتبدأ بحرف، مثل pickup أو minibus' });
            }

            const valueStr = JSON.stringify(vehicles);

            // Upsert or Update
            const { error: selectError, data: existingData } = await supabase
                .from('system_settings')
                .select('key')
                .eq('key', 'instant_vehicle_prices')
                .maybeSingle();

            let saveErr;
            if (existingData) {
                const { error } = await supabase
                    .from('system_settings')
                    .update({ value: valueStr })
                    .eq('key', 'instant_vehicle_prices');
                saveErr = error;
            } else {
                const { error } = await supabase
                    .from('system_settings')
                    .insert([{ key: 'instant_vehicle_prices', value: valueStr }]);
                saveErr = error;
            }

            if (saveErr) throw saveErr;

            return res.status(200).json({ success: true });
        }

        // --- DELETE CUSTOMER ---
        if (action === 'delete_customer') {
            const { id } = req.body;
            if (!id) {
                return res.status(400).json({ success: false, error: 'معرف الراكب مطلوب' });
            }

            const { error } = await supabase
                .from('customers')
                .delete()
                .eq('id', id);

            if (error) throw error;
            return res.status(200).json({ success: true, message: 'تم حذف حساب الراكب بنجاح' });
        }

        // --- DELETE DRIVER ---
        if (action === 'delete_driver') {
            const { id } = req.body;
            if (!id) {
                return res.status(400).json({ success: false, error: 'معرف السائق مطلوب' });
            }

            const { error } = await supabase
                .from('drivers')
                .delete()
                .eq('id', id);

            if (error) throw error;
            return res.status(200).json({ success: true, message: 'تم حذف حساب السائق بنجاح' });
        }

        // --- LIST COMPLAINTS ---
        if (action === 'list_complaints') {
            const { status, user_type, limit = 100 } = req.body;
            let query = supabase
                .from('complaints')
                .select('*')
                .order('created_at', { ascending: false })
                .limit(Math.min(parseInt(limit, 10) || 100, 200));

            if (status && status !== 'all') {
                query = query.eq('status', status);
            }
            if (user_type && user_type !== 'all') {
                query = query.eq('user_type', user_type);
            }

            const { data: complaints, error: complaintsErr } = await query;
            if (complaintsErr) throw complaintsErr;

            return res.status(200).json({ success: true, complaints: complaints || [] });
        }

        // --- UPDATE COMPLAINT STATUS ---
        if (action === 'update_complaint_status') {
            const { complaint_id, status } = req.body;
            if (!complaint_id || !status) {
                return res.status(400).json({ success: false, error: 'معرف الشكوى والحالة مطلوبان' });
            }

            const allowedStatuses = ['new', 'read', 'in_progress', 'replied', 'resolved'];
            if (!allowedStatuses.includes(status)) {
                return res.status(400).json({ success: false, error: 'حالة غير صالحة' });
            }

            const { data, error } = await supabase
                .from('complaints')
                .update({ status: status, updated_at: new Date().toISOString() })
                .eq('id', complaint_id)
                .select()
                .single();

            if (error) throw error;
            return res.status(200).json({ success: true, complaint: data });
        }

        // --- DELETE COMPLAINT ---
        if (action === 'delete_complaint') {
            const { complaint_id } = req.body;
            if (!complaint_id) {
                return res.status(400).json({ success: false, error: 'معرف الشكوى مطلوب' });
            }

            const { error } = await supabase
                .from('complaints')
                .delete()
                .eq('id', complaint_id);

            if (error) throw error;
            return res.status(200).json({ success: true });
        }

        // --- POPUP MESSAGES: LIST ---
        if (action === 'list_popup_messages') {
            const { data, error } = await supabase
                .from('popup_messages')
                .select('*')
                .order('priority', { ascending: false })
                .order('created_at', { ascending: false });

            if (error) throw error;
            return res.status(200).json({ success: true, messages: data || [] });
        }

        // --- POPUP MESSAGES: SAVE (create or update) ---
        if (action === 'save_popup_message') {
            const payload = buildPopupPayload(req.body.message || req.body);
            if (payload.error) {
                return res.status(400).json({ success: false, error: payload.error });
            }

            const record = payload.record;
            const messageId = req.body.message && req.body.message.id ? req.body.message.id : req.body.id;

            let result;
            if (messageId) {
                const { data, error } = await supabase
                    .from('popup_messages')
                    .update(record)
                    .eq('id', messageId)
                    .select()
                    .single();
                if (error) throw error;
                result = data;
            } else {
                const { data, error } = await supabase
                    .from('popup_messages')
                    .insert([record])
                    .select()
                    .single();
                if (error) throw error;
                result = data;
            }

            return res.status(200).json({ success: true, message: result });
        }

        // --- POPUP MESSAGES: TOGGLE ACTIVE ---
        if (action === 'toggle_popup_message') {
            const { message_id, is_active } = req.body;
            if (!message_id) {
                return res.status(400).json({ success: false, error: 'معرف الرسالة مطلوب' });
            }
            if (typeof is_active !== 'boolean') {
                return res.status(400).json({ success: false, error: 'قيمة الحالة غير صالحة' });
            }

            const { data, error } = await supabase
                .from('popup_messages')
                .update({ is_active })
                .eq('id', message_id)
                .select()
                .single();

            if (error) throw error;
            return res.status(200).json({ success: true, message: data });
        }

        // --- POPUP MESSAGES: DELETE ---
        if (action === 'delete_popup_message') {
            const { message_id } = req.body;
            if (!message_id) {
                return res.status(400).json({ success: false, error: 'معرف الرسالة مطلوب' });
            }

            const { error } = await supabase
                .from('popup_messages')
                .delete()
                .eq('id', message_id);

            if (error) throw error;
            return res.status(200).json({ success: true });
        }

        return res.status(400).json({ success: false, error: 'Unknown action' });

    } catch (error) {
        console.error('Error in secure admin handler:', error);
        return res.status(500).json({ success: false, error: 'حدث خطأ في تنفيذ العملية الإدارية: ' + error.message });
    }
}
