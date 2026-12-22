/**
 * حارس جلسات تراكا (Tracka Session Guard)
 * ----------------------------------------
 * مسؤول عن:
 *  1. قراءة توكن الجلسة والتحقق من صلاحيته محلياً (تاريخ الانتهاء داخل التوكن).
 *  2. التحقق من الجلسة على الخادم وتجديد صلاحيتها تلقائياً (Sliding Session).
 *  3. إنهاء الجلسة بشكل نظيف وإظهار واجهة تسجيل الدخول عند انتهائها.
 *  4. اعتراض أي رد 401 من واجهات /api لإخراج المستخدم فوراً بدل ترك واجهة معطلة.
 */
(function () {
    'use strict';

    if (window.TrackaSession) return;

    var AUTH_ENDPOINT = '/api/auth';
    var NOTICE_KEY = 'tracka_session_notice';
    var NOTICE_MAX_AGE_MS = 10 * 60 * 1000;
    var CLOCK_SKEW_MS = 60 * 1000;
    var VALIDATE_TIMEOUT_MS = 15000;
    var WATCH_INTERVAL_MS = 30 * 60 * 1000;
    var WATCH_THROTTLE_MS = 5 * 60 * 1000;

    var TOKEN_KEYS = ['session_token', 'tarhal_session_token'];
    var ADMIN_TOKEN_KEY = 'tarhal_admin_token';

    var SESSION_KEYS = {
        driver: [
            'tarhal_driver', 'driver_id', 'tarhal_driver_id', 'user_data', 'user_type',
            'active_ride_id', 'active_ride_status', 'active_ride_data',
            'tarhal_active_trip_id', 'pending_fcm_token'
        ],
        passenger: [
            'tarhal_customer', 'tarhal_passenger', 'user_data', 'user_type',
            'active_ride_id', 'active_ride_status', 'active_ride_data',
            'tarhal_current_ride_id', 'tarhal_active_trip_id', 'is_searching',
            'ride_request_id', 'pending_fcm_token'
        ],
        admin: [ADMIN_TOKEN_KEY]
    };

    var LOGIN_URLS = {
        driver: '/driver_app/index.html',
        passenger: '/passenger_app/index.html',
        admin: '/admin-login.html'
    };

    var nativeFetch = typeof window.fetch === 'function' ? window.fetch.bind(window) : null;

    function readKey(key) {
        try { return window.localStorage.getItem(key); } catch (e) { return null; }
    }

    function writeKey(key, value) {
        try { window.localStorage.setItem(key, value); } catch (e) { /* التخزين غير متاح */ }
    }

    function removeKey(key) {
        try { window.localStorage.removeItem(key); } catch (e) { /* التخزين غير متاح */ }
    }

    function decodeBase64Url(input) {
        var normalized = String(input).replace(/-/g, '+').replace(/_/g, '/');
        var padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
        var binary = window.atob(padded);
        var bytes = new Uint8Array(binary.length);
        for (var i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        return new TextDecoder().decode(bytes);
    }

    /** يفك حِمل التوكن ويعيد { id, role, exp } أو null إن كان تالفاً */
    function decodeToken(token) {
        if (typeof token !== 'string' || token.indexOf('.') === -1) return null;
        var parts = token.split('.');
        if (parts.length !== 2) return null;
        try {
            var payload = JSON.parse(decodeBase64Url(parts[0]));
            if (!payload || typeof payload !== 'object' || typeof payload.exp !== 'number') return null;
            return payload;
        } catch (e) {
            return null;
        }
    }

    function getToken(role) {
        if (role === 'admin') {
            var adminToken = readKey(ADMIN_TOKEN_KEY);
            if (adminToken) return adminToken;
        }
        for (var i = 0; i < TOKEN_KEYS.length; i++) {
            var token = readKey(TOKEN_KEYS[i]);
            if (token) return token;
        }
        return '';
    }

    function saveToken(token, role) {
        if (!token) return;
        TOKEN_KEYS.forEach(function (key) { writeKey(key, token); });
        if (role === 'driver') {
            try {
                if (window.flutter_inappwebview && window.flutter_inappwebview.callHandler) {
                    window.flutter_inappwebview.callHandler('driverSessionToken', JSON.stringify({ token: token }));
                }
            } catch (e) { /* الجسر غير متاح */ }
        }
    }

    function getExpiresAt(token) {
        var payload = decodeToken(token || getToken());
        return payload ? payload.exp : 0;
    }

    function isExpired(token, skewMs) {
        var expiresAt = getExpiresAt(token);
        if (!expiresAt) return true;
        return expiresAt <= Date.now() + (skewMs || CLOCK_SKEW_MS);
    }

    /** حالة الجلسة محلياً دون أي طلب شبكة */
    function inspect(role) {
        var token = getToken(role);
        var payload = decodeToken(token);
        return {
            token: token,
            payload: payload,
            expiresAt: payload ? payload.exp : 0,
            hasToken: !!token,
            expired: !payload || payload.exp <= Date.now() + CLOCK_SKEW_MS,
            usable: !!payload && payload.exp > Date.now() + CLOCK_SKEW_MS
        };
    }

    function clearTokens() {
        TOKEN_KEYS.forEach(removeKey);
    }

    function clearSession(role) {
        clearTokens();
        var keys = SESSION_KEYS[role] || [];
        keys.forEach(removeKey);
    }

    function setNotice(role, message) {
        writeKey(NOTICE_KEY, JSON.stringify({
            role: role || '',
            message: message || '',
            at: Date.now()
        }));
    }

    /** يستهلك رسالة "انتهت الجلسة" مرة واحدة فقط لعرضها في شاشة الدخول */
    function consumeNotice(role) {
        var raw = readKey(NOTICE_KEY);
        if (!raw) return null;
        removeKey(NOTICE_KEY);
        try {
            var notice = JSON.parse(raw);
            if (!notice || Date.now() - Number(notice.at || 0) > NOTICE_MAX_AGE_MS) return null;
            if (role && notice.role && notice.role !== role) return null;
            return notice.message || 'انتهت جلسة الدخول، يرجى تسجيل الدخول من جديد';
        } catch (e) {
            return null;
        }
    }

    var unauthorizedHandler = null;
    var unauthorizedFired = false;

    function onUnauthorized(handler) {
        unauthorizedHandler = typeof handler === 'function' ? handler : null;
    }

    function fireUnauthorized() {
        if (unauthorizedFired) return;
        // لا توجد جلسة محفوظة أصلاً: لا داعي لإظهار رسالة انتهاء الجلسة
        if (!getToken()) return;
        unauthorizedFired = true;
        if (unauthorizedHandler) {
            try { unauthorizedHandler(); } catch (e) { console.error('[SessionGuard] handler error', e); }
        }
    }

    /**
     * اعتراض ردود 401 من واجهات /api (غير مسار المصادقة نفسه)
     * حتى لا تبقى الواجهة مفتوحة ببيانات قديمة بينما كل الوظائف معطلة.
     */
    if (nativeFetch && !window.__trackaSessionFetchPatched) {
        window.__trackaSessionFetchPatched = true;
        window.fetch = function (input, init) {
            return nativeFetch(input, init).then(function (response) {
                try {
                    var url = typeof input === 'string' ? input : (input && input.url) || '';
                    var isApiCall = url.indexOf('/api/') !== -1;
                    var isAuthCall = url.indexOf('/api/auth') !== -1;
                    if (response && response.status === 401 && isApiCall && !isAuthCall) fireUnauthorized();
                } catch (e) { /* تجاهل */ }
                return response;
            });
        };
    }

    /**
     * التحقق من الجلسة على الخادم مع تجديد تلقائي للصلاحية.
     * status: 'valid' | 'invalid' | 'offline'
     * لا يتم إخراج المستخدم عند انقطاع الشبكة (offline) حفاظاً على الجلسة المحلية.
     */
    async function validate(options) {
        var opts = options || {};
        var role = opts.role || '';
        var current = inspect(role);

        if (!current.hasToken) return { status: 'invalid', reason: 'missing', error: 'يرجى تسجيل الدخول للمتابعة' };
        if (current.expired) return { status: 'invalid', reason: 'expired', error: 'انتهت جلسة الدخول، يرجى تسجيل الدخول من جديد' };
        if (!nativeFetch) return { status: 'offline', error: 'fetch unavailable' };

        var controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
        var timer = null;
        if (controller) {
            timer = setTimeout(function () { controller.abort(); }, opts.timeoutMs || VALIDATE_TIMEOUT_MS);
        }

        try {
            var response = await nativeFetch(AUTH_ENDPOINT, {
                method: 'POST',
                cache: 'no-store',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': 'Bearer ' + current.token
                },
                body: JSON.stringify({ action: 'session', role: role }),
                signal: controller ? controller.signal : undefined
            });

            var data = {};
            try { data = await response.json(); } catch (e) { data = {}; }

            if (response.ok && data && data.success) {
                if (data.token && data.token !== current.token) saveToken(data.token, role);
                return {
                    status: 'valid',
                    user: data.user || null,
                    token: data.token || current.token,
                    expiresAt: data.expiresAt || getExpiresAt(data.token)
                };
            }

            if (response.status === 401 || response.status === 403) {
                return {
                    status: 'invalid',
                    reason: data.code || 'rejected',
                    statusCode: response.status,
                    error: data.error || 'انتهت جلسة الدخول، يرجى تسجيل الدخول من جديد'
                };
            }

            return { status: 'offline', error: data.error || ('HTTP ' + response.status) };
        } catch (e) {
            return { status: 'offline', error: (e && e.message) || 'network error' };
        } finally {
            if (timer) clearTimeout(timer);
        }
    }

    /**
     * إنهاء الجلسة: تنظيف التخزين المحلي ثم استدعاء onEnd (إن وُجد)
     * أو إعادة التوجيه إلى شاشة الدخول.
     */
    function endSession(role, message, options) {
        var opts = options || {};
        var finalMessage = message || 'انتهت جلسة الدخول، يرجى تسجيل الدخول من جديد';
        clearSession(role);
        setNotice(role, finalMessage);
        if (typeof opts.onEnd === 'function') {
            opts.onEnd(finalMessage);
            return;
        }
        if (opts.redirect === false) return;
        var target = opts.redirectUrl || LOGIN_URLS[role] || LOGIN_URLS.passenger;
        window.location.replace(target);
    }

    /**
     * حماية الصفحات الفرعية (رحلة نشطة، منصة السفر، الشكاوى...):
     * إن كانت الجلسة منتهية محلياً يتم التحويل لواجهة تسجيل الدخول مباشرة.
     */
    function guardPage(role, options) {
        var opts = options || {};
        var state = inspect(role);
        if (!state.usable) {
            endSession(role, state.hasToken
                ? 'انتهت جلسة الدخول، يرجى تسجيل الدخول من جديد'
                : 'يرجى تسجيل الدخول للمتابعة', opts);
            return false;
        }
        // أي 401 لاحق من واجهات الخدمة يعني انتهاء الجلسة: تحويل فوري لواجهة الدخول
        onUnauthorized(function () {
            endSession(role, 'انتهت جلسة الدخول، يرجى تسجيل الدخول من جديد', opts);
        });
        return true;
    }

    var watchedRoles = {};

    /** مراقبة دورية للجلسة أثناء بقاء التطبيق مفتوحاً */
    function watch(options) {
        var opts = options || {};
        var role = opts.role || '';
        if (watchedRoles[role]) return;
        watchedRoles[role] = true;

        var lastCheck = 0;
        var running = false;

        async function check() {
            if (running || !inspect(role).usable) return;
            running = true;
            lastCheck = Date.now();
            try {
                var result = await validate({ role: role });
                if (result.status === 'invalid') {
                    endSession(role, result.error, opts);
                }
            } finally {
                running = false;
            }
        }

        setInterval(check, opts.intervalMs || WATCH_INTERVAL_MS);

        document.addEventListener('visibilitychange', function () {
            if (document.visibilityState !== 'visible') return;
            if (Date.now() - lastCheck < WATCH_THROTTLE_MS) return;
            check();
        });
    }

    window.TrackaSession = {
        decodeToken: decodeToken,
        getToken: getToken,
        saveToken: saveToken,
        getExpiresAt: getExpiresAt,
        isExpired: isExpired,
        inspect: inspect,
        clearTokens: clearTokens,
        clearSession: clearSession,
        validate: validate,
        onUnauthorized: onUnauthorized,
        fireUnauthorized: fireUnauthorized,
        setNotice: setNotice,
        consumeNotice: consumeNotice,
        endSession: endSession,
        guardPage: guardPage,
        watch: watch
    };
})();
