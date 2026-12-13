(function () {
    'use strict';

    if (window.__trackaPwaUpdaterStarted) return;
    window.__trackaPwaUpdaterStarted = true;

    const APP = window.TRACKA_PWA_APP || (location.pathname.indexOf('/driver_app/') !== -1 ? 'driver' : 'passenger');
    const STORAGE_KEY = 'tracka_pwa_version_' + APP;
    const VERSION_URL = '/api/turnstile-config';
    const CHECK_INTERVAL = 5 * 60 * 1000;

    let latestVersion = null;
    let banner = null;
    let checking = false;

    function isBusy() {
        try {
            if (APP === 'driver') {
                return Boolean(localStorage.getItem('active_ride_id'));
            }
            return localStorage.getItem('is_searching') === 'true' || Boolean(localStorage.getItem('active_ride_id'));
        } catch (error) {
            return false;
        }
    }

    function createBanner() {
        if (banner) return banner;

        banner = document.createElement('div');
        banner.id = 'tracka-pwa-update-banner';
        banner.setAttribute('role', 'button');
        banner.setAttribute('tabindex', '0');
        banner.style.cssText = [
            'position:fixed',
            'left:50%',
            'bottom:calc(86px + env(safe-area-inset-bottom, 0px))',
            'transform:translateX(-50%)',
            'z-index:2147483000',
            'display:none',
            'align-items:center',
            'gap:8px',
            'padding:10px 16px',
            'border-radius:999px',
            'background:#0f766e',
            'color:#ffffff',
            'font-family:Tajawal, sans-serif',
            'font-size:13px',
            'font-weight:700',
            'box-shadow:0 10px 30px rgba(15, 118, 110, 0.35)',
            'cursor:pointer',
            'user-select:none',
            'max-width:calc(100vw - 32px)',
            'text-align:center'
        ].join(';');
        banner.innerHTML = '<span aria-hidden="true">🔄</span><span>تحديث جديد متاح — اضغط للتحديث</span>';
        banner.addEventListener('click', applyUpdate);
        banner.addEventListener('keydown', function (event) {
            if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                applyUpdate();
            }
        });
        document.body.appendChild(banner);
        return banner;
    }

    function showBanner() {
        if (isBusy()) return;
        createBanner().style.display = 'inline-flex';
    }

    function hideBanner() {
        if (banner) banner.style.display = 'none';
    }

    async function fetchVersion() {
        const response = await fetch(VERSION_URL + '?t=' + Date.now(), {
            cache: 'no-store',
            headers: { Accept: 'application/json' }
        });
        if (!response.ok) throw new Error('Version check failed: ' + response.status);
        return response.json();
    }

    async function checkForUpdate() {
        if (checking || !navigator.onLine) return;
        checking = true;
        try {
            const data = await fetchVersion();
            const version = String(data.version || data.deploymentId || data.commitSha || '');
            if (!version) return;

            latestVersion = version;
            const stored = localStorage.getItem(STORAGE_KEY);
            if (!stored) {
                localStorage.setItem(STORAGE_KEY, version);
                return;
            }
            if (stored !== version) {
                let swJustUpdated = false;
                try {
                    swJustUpdated = sessionStorage.getItem('tracka_sw_updated') === '1';
                    if (swJustUpdated) sessionStorage.removeItem('tracka_sw_updated');
                } catch (error) {
                    // Ignore storage failures.
                }
                if (swJustUpdated) {
                    localStorage.setItem(STORAGE_KEY, version);
                    hideBanner();
                    return;
                }
                showBanner();
            } else {
                hideBanner();
            }
        } catch (error) {
            console.warn('[PWA Updater] Version check failed:', error.message);
        } finally {
            checking = false;
        }
    }

    async function applyUpdate() {
        if (isBusy()) {
            hideBanner();
            return;
        }

        window.__trackaPwaUpdating = true;

        if (banner) {
            banner.innerHTML = '<span aria-hidden="true">⏳</span><span>جاري التحديث...</span>';
            banner.style.pointerEvents = 'none';
        }

        try {
            if ('serviceWorker' in navigator) {
                const registrations = await navigator.serviceWorker.getRegistrations();
                await Promise.all(registrations.map(function (registration) {
                    return registration.unregister();
                }));
            }
            if ('caches' in window) {
                const keys = await caches.keys();
                await Promise.all(keys.map(function (key) {
                    return caches.delete(key);
                }));
            }
        } catch (error) {
            console.warn('[PWA Updater] Cleanup failed:', error);
        }

        try {
            if (latestVersion) localStorage.setItem(STORAGE_KEY, latestVersion);
        } catch (error) {
            // Ignore storage failures.
        }

        const url = new URL(window.location.href);
        url.searchParams.set('app_v', Date.now().toString());
        window.location.replace(url.toString());
    }

    function scheduleChecks() {
        window.setTimeout(checkForUpdate, 1500);
        window.setInterval(checkForUpdate, CHECK_INTERVAL);
        document.addEventListener('visibilitychange', function () {
            if (!document.hidden) checkForUpdate();
        });
        window.addEventListener('online', checkForUpdate);
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', scheduleChecks);
    } else {
        scheduleChecks();
    }
})();
