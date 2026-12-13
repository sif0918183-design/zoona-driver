-- Let the limousine dispatch endpoint validate the Vault-held cron secret.
-- This keeps the database trigger working when the Vercel CRON_SECRET differs.
CREATE OR REPLACE FUNCTION public.limousine_cron_secret_matches(p_secret text)
RETURNS boolean
LANGUAGE sql
SECURITY DEFINER
SET search_path TO 'public', 'vault', 'pg_temp'
AS $function$
  SELECT EXISTS (
    SELECT 1
    FROM vault.decrypted_secrets
    WHERE name = 'tracka_limo_cron_secret'
      AND decrypted_secret = p_secret
  );
$function$;

REVOKE ALL ON FUNCTION public.limousine_cron_secret_matches(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.limousine_cron_secret_matches(text) TO service_role;
