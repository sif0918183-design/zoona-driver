create or replace function public.cleanup_old_data()
returns void
language plpgsql
as $function$
begin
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
