ALTER TABLE public.system_settings ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Public Read Settings" ON public.system_settings;
CREATE POLICY tracka_public_settings_read_only
ON public.system_settings FOR SELECT TO anon, authenticated
USING (is_public = true);
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER
ON TABLE public.system_settings FROM PUBLIC, anon, authenticated;
