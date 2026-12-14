-- An abandoned awaiting_driver_acceptance ride must not block a driver forever.
create or replace function public.driver_has_active_internal_ride(p_driver_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $function$
  select exists (
    select 1
    from public.rides r
    where r.driver_id = p_driver_id
      and r.status in (
        'awaiting_driver_acceptance',
        'accepted',
        'arrived',
        'driver_arrived',
        'ongoing',
        'in_progress'
      )
      and coalesce(r.driver_rejected, false) = false
      and (
        r.status <> 'awaiting_driver_acceptance'
        or r.updated_at >= now() - interval '10 minutes'
      )
  );
$function$;

revoke all on function public.driver_has_active_internal_ride(uuid) from public, anon, authenticated;
grant execute on function public.driver_has_active_internal_ride(uuid) to service_role;

drop index if exists public.rides_one_active_per_driver_idx;
create unique index rides_one_active_per_driver_idx
  on public.rides (driver_id)
  where driver_id is not null
    and status in ('accepted', 'arrived', 'driver_arrived', 'ongoing', 'in_progress')
    and coalesce(driver_rejected, false) = false;

create or replace function public.cleanup_old_data()
returns void
language plpgsql
as $function$
begin
  update public.rides
     set status = 'no_drivers_found',
         search_ended_at = coalesce(search_ended_at, now()),
         updated_at = now()
   where status = 'awaiting_driver_acceptance'
     and updated_at < now() - interval '10 minutes';

  update public.ride_requests
     set status = 'expired'
   where status = 'pending'
     and departure_time is not null
     and departure_time < now();

  delete from public.ride_requests
   where created_at < now() - interval '30 days'
     and status in ('expired', 'cancelled');

  delete from public.activity_logs
   where created_at < now() - interval '30 days';
end;
$function$;
