-- A ride the driver rejected must not count as their live ride.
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
  );
$function$;

revoke all on function public.driver_has_active_internal_ride(uuid) from public, anon, authenticated;
grant execute on function public.driver_has_active_internal_ride(uuid) to service_role;

drop index if exists public.rides_one_active_per_driver_idx;
create unique index rides_one_active_per_driver_idx
  on public.rides (driver_id)
  where driver_id is not null
    and status in (
      'awaiting_driver_acceptance',
      'accepted',
      'arrived',
      'driver_arrived',
      'ongoing',
      'in_progress'
    )
    and coalesce(driver_rejected, false) = false;
