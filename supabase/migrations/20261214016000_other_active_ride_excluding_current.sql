-- A driver must not be blocked by the very ride currently being offered/accepted.
create or replace function public.driver_has_other_active_internal_ride(
  p_driver_id uuid,
  p_ride_id uuid
)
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
      and r.id <> p_ride_id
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

revoke all on function public.driver_has_other_active_internal_ride(uuid, uuid) from public, anon, authenticated;
grant execute on function public.driver_has_other_active_internal_ride(uuid, uuid) to service_role;
