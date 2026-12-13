-- Point limousine notification pushes at the production deployment.
-- The Vercel bypass header is kept optional so the same trigger also works
-- against protected preview deployments when the Vault secret is present.
CREATE OR REPLACE FUNCTION public.limousine_enqueue_notification_push()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'vault', 'net', 'pg_temp'
AS $function$
declare
  v_secret text;
  v_bypass text;
  v_base_url text;
  v_headers jsonb;
begin
  if new.recipient_type not in ('passenger','driver') then
    return new;
  end if;

  select decrypted_secret into v_secret
  from vault.decrypted_secrets
  where name = 'tracka_limo_cron_secret'
  limit 1;

  select decrypted_secret into v_bypass
  from vault.decrypted_secrets
  where name = 'tracka_limo_vercel_bypass_secret'
  limit 1;

  if v_secret is null or length(v_secret) < 16 then
    raise warning '[LIMO_PUSH] Vault secret tracka_limo_cron_secret is unavailable; push was not queued.';
    return new;
  end if;

  v_base_url := coalesce(nullif(current_setting('app.limo_api_base_url', true), ''), 'https://tracka.zoonasd.com');
  v_headers := jsonb_build_object(
    'Content-Type', 'application/json',
    'Authorization', 'Bearer ' || v_secret
  );
  if v_bypass is not null and length(v_bypass) >= 32 then
    v_headers := v_headers || jsonb_build_object('x-vercel-protection-bypass', v_bypass);
  end if;

  perform net.http_post(
    url := v_base_url || '/api/travel-platform?module=limousine',
    body := jsonb_build_object('action','dispatch_notification','notification_id',new.id),
    headers := v_headers,
    timeout_milliseconds := 10000
  );
  return new;
exception when others then
  raise warning '[LIMO_PUSH] Could not queue notification %: %', new.id, sqlerrm;
  return new;
end;
$function$;
