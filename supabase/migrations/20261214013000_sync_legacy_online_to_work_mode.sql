-- Keep work_mode in sync for installed clients that still update driver_locations.is_online directly.
-- cleanup_old_data must not turn is_online off, otherwise it would turn persistent work_mode off.
create or replace function public.sync_driver_work_mode_from_legacy()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $function$
begin
  if new.is_online is distinct from old.is_online then
    update public.drivers
       set work_mode = new.is_online,
           work_mode_updated_at = now()
     where id = new.driver_id
       and work_mode is distinct from new.is_online;
  end if;
  return new;
end;
$function$;

drop trigger if exists trg_sync_driver_work_mode on public.driver_locations;
create trigger trg_sync_driver_work_mode
after update of is_online on public.driver_locations
for each row execute function public.sync_driver_work_mode_from_legacy();

create or replace function public.cleanup_old_data()
returns void
language plpgsql
as $function$
begin
  delete from public.ride_requests
   where expires_at < now() - interval '1 day';

  update public.ride_requests
     set status = 'expired'
   where status = 'pending' and expires_at < now();

  delete from public.activity_logs
   where created_at < now() - interval '30 days';
end;
$function$;
