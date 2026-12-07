-- Drivers may update only their own phone, push token and travel-notification preference.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER
ON TABLE public.drivers FROM PUBLIC, anon, authenticated;
GRANT UPDATE (phone, fcm_token, last_fcm_sync, travel_notifications_enabled)
ON TABLE public.drivers TO anon, authenticated;
