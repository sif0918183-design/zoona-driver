// sw-passenger.js - Optimized Service Worker for Passenger App (v4)
const CACHE_NAME = 'tarhal-passenger-v9';
const ASSETS = [
    './',
    './index.html',
    './manifest.json',
    '../shared/supabase-config.js',
    '../shared/notification-utils.js',
    '../shared/session-guard.js',
    '../shared/pwa-updater.js'
];

// Domains to NEVER cache
const EXCLUDED_DOMAINS = [
    'maps.googleapis.com',
    'maps.gstatic.com',
    'cdn.onesignal.com',
    'supabase.co'
];

// Assets to cache aggressively (CDN icons, etc.)
const CDN_ASSETS = [
    'unpkg.com/@phosphor-icons/web',
    'fonts.googleapis.com',
    'fonts.gstatic.com'
];

const MAX_CACHE_ITEMS = 25;

// Helper to limit cache size
async function limitCacheSize(name, size) {
    try {
        const cache = await caches.open(name);
        const keys = await cache.keys();
        if (keys.length > size) {
            await cache.delete(keys[0]);
            // Recursive call for more if needed
            if (keys.length - 1 > size) {
                await limitCacheSize(name, size);
            }
        }
    } catch (e) {
        console.error('Cache limit error:', e);
    }
}

self.addEventListener('install', (event) => {
    event.waitUntil(
        caches.open(CACHE_NAME).then((cache) => cache.addAll(ASSETS))
    );
    self.skipWaiting();
});

self.addEventListener('activate', (event) => {
    event.waitUntil(
        caches.keys().then((keys) => {
            return Promise.all(
                keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))
            );
        })
    );
    self.clients.claim();
});

// Advanced Cache Strategy: Stale-While-Revalidate for UI, Cache-First for Icons
self.addEventListener('fetch', (event) => {
    if (event.request.method !== 'GET') return;

    const url = new URL(event.request.url);

    // Never cache API responses (including the PWA version check).
    if (url.pathname.startsWith('/api/')) return;

    // 1. Skip caching for excluded domains (Maps, Supabase, etc.)
    // Also skip any large images or media from external sources
    if (EXCLUDED_DOMAINS.some(domain => url.hostname.includes(domain)) ||
        url.hostname.includes('google.com') ||
        url.hostname.includes('gstatic.com')) {
        return;
    }

    // 2. Aggressive Caching for Phosphor Icons and Google Fonts
    if (CDN_ASSETS.some(asset => url.href.includes(asset))) {
        event.respondWith(
            caches.match(event.request).then((cached) => {
                if (cached) return cached;
                return fetch(event.request).then((response) => {
                    if (!response || response.status !== 200) return response;
                    const responseClone = response.clone();
                    caches.open(CACHE_NAME).then((cache) => {
                        cache.put(event.request, responseClone);
                        limitCacheSize(CACHE_NAME, MAX_CACHE_ITEMS);
                    });
                    return response;
                });
            })
        );
        return;
    }

    // 3. Stale-While-Revalidate for Same-Origin App Logic only
    // This prevents external 3rd party assets from bloating the 33MB cache
    if (url.origin === self.location.origin) {
        event.respondWith(
            caches.match(event.request).then((cached) => {
                const fetched = fetch(event.request).then((networkResponse) => {
                    if (networkResponse && networkResponse.status === 200) {
                        const responseClone = networkResponse.clone();
                        caches.open(CACHE_NAME).then((cache) => {
                            cache.put(event.request, responseClone);
                            limitCacheSize(CACHE_NAME, MAX_CACHE_ITEMS);
                        });
                    }
                    return networkResponse;
                }).catch(() => null);

                return cached || fetched;
            })
        );
    }
});

// Ride Update Notifications
self.addEventListener('push', (event) => {
    let data = {};
    try {
        if (event.data) {
            data = event.data.json();
        }
    } catch (e) {
        data = { title: 'تحديث جديد 🚘', body: event.data.text() };
    }

    // الإشعارات العامة من لوحة الإدارة: وسم مستقل حتى لا تستبدل تحديثات الرحلات.
    // مسار إشعارات الرحلات أدناه لم يتغير إطلاقاً.
    const broadcast = (data.data && typeof data.data === 'object') ? data.data : {};
    if (data.broadcast === true || data.broadcast === 'true'
        || broadcast.broadcast === true || broadcast.broadcast === 'true') {
        event.waitUntil(self.registration.showNotification(broadcast.title || data.title || 'إشعار من إدارة تراكا', {
            body: broadcast.body || data.body || 'لديك إشعار جديد من إدارة تراكا',
            icon: '../assets/branding/icon-192x192.png',
            badge: '../assets/branding/icon-72x72.png',
            data: './index.html',
            tag: 'general-notice',
            renotify: false,
            silent: false
        }));
        return;
    }

    const title = data.title || 'تحديث لرحلتك 🚘';
    const options = {
        body: data.body || 'هناك تحديث جديد بخصوص طلب رحلتك.',
        icon: '../assets/branding/icon-192x192.png',
        badge: '../assets/branding/icon-72x72.png',
        data: data.url || './index.html',
        tag: 'ride-update',
        renotify: true
    };

    event.waitUntil(
        self.registration.showNotification(title, options)
    );
});

self.addEventListener('notificationclick', (event) => {
    event.notification.close();
    event.waitUntil(
        clients.openWindow(event.notification.data)
    );
});
