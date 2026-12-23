-- Direct client read model for limousine status.
-- The limousine tables are service-role only, so the apps used to poll
-- /api/travel-platform every 30 seconds just to read their own contract.
-- These RPCs expose only the current signed session's rows, which lets the
-- clients read directly from Supabase and keeps Vercel functions out of the
-- periodic-status path.

begin;

create or replace function public.get_my_limousine_contract()
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := public.get_custom_session_id();
  c public.limousine_contracts%rowtype;
  v_request public.limousine_requests%rowtype;
  v_driver_model text;
  v_category_name text;
  v_start_date date;
  v_first_day_end timestamptz;
  v_elapsed integer;
begin
  if v_uid is null then
    return jsonb_build_object('contract', null);
  end if;

  select *
    into c
  from public.limousine_contracts
  where (passenger_id = v_uid or driver_id = v_uid)
    and status in ('booked', 'active', 'completion_requested', 'disputed')
    and commission_held > 0
    and scheduled_end_at > now()
    and actual_ended_at is null
  order by created_at desc
  limit 1;

  if not found then
    return jsonb_build_object('contract', null);
  end if;

  select * into v_request
  from public.limousine_requests
  where id = c.request_id;

  select car_model into v_driver_model
  from public.drivers
  where id = c.driver_id;

  if v_request.requested_category_id is not null then
    select name_ar into v_category_name
    from public.vehicle_categories
    where id = v_request.requested_category_id;
  end if;

  v_start_date := (c.start_at at time zone 'Africa/Khartoum')::date;
  v_first_day_end := (v_start_date::timestamp + time '17:00:00') at time zone 'Africa/Khartoum';

  if now() < v_first_day_end then
    v_elapsed := 0;
  else
    v_elapsed := least(
      c.duration_days,
      1 + floor(extract(epoch from (now() - v_first_day_end)) / 86400)::integer
    );
  end if;

  return jsonb_build_object('contract', jsonb_build_object(
    'id', c.id,
    'status', c.status,
    'start_at', c.start_at,
    'duration_days', c.duration_days,
    'days_completed', v_elapsed,
    'days_remaining', greatest(0, c.duration_days - v_elapsed),
    'daily_price', c.daily_price_snapshot,
    'total', c.contract_value_snapshot,
    'category_name', coalesce(v_category_name, 'سيارة'),
    'car_model', coalesce(v_driver_model, '—'),
    'pickup_area', coalesce(v_request.pickup_area, '—'),
    'scheduled_end_at', c.scheduled_end_at
  ));
end;
$$;

revoke all on function public.get_my_limousine_contract() from public;
grant execute on function public.get_my_limousine_contract() to anon, authenticated;

create or replace function public.get_my_limousine_funding()
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := public.get_custom_session_id();
  v_balance numeric := 0;
  v_funding jsonb := '[]'::jsonb;
begin
  if v_uid is null then
    return jsonb_build_object('funding', '[]'::jsonb, 'balance', 0);
  end if;

  select coalesce(balance, 0) into v_balance
  from public.drivers
  where id = v_uid;

  if not found then
    return jsonb_build_object('funding', '[]'::jsonb, 'balance', 0);
  end if;

  select coalesce(
           jsonb_agg(row_to_json(f)::jsonb order by f.funding_deadline),
           '[]'::jsonb
         )
    into v_funding
  from (
    select c.id,
           c.request_id,
           c.status,
           c.funding_deadline,
           c.commission_due,
           c.start_at,
           c.duration_days,
           c.daily_price_snapshot,
           c.commission_rate_snapshot,
           c.contract_value_snapshot
    from public.limousine_contracts c
    where c.driver_id = v_uid
      and c.status = 'awaiting_funding'
      and c.funding_deadline is not null
    order by c.funding_deadline
    limit 5
  ) f;

  return jsonb_build_object('funding', v_funding, 'balance', v_balance);
end;
$$;

revoke all on function public.get_my_limousine_funding() from public;
grant execute on function public.get_my_limousine_funding() to anon, authenticated;

-- Ride-status watchdog read. Keeps the passenger/driver fallback on direct
-- Supabase instead of spending Vercel function CPU every minute.
create or replace function public.get_my_ride_status(p_ride_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := public.get_custom_session_id();
  v_ride public.rides%rowtype;
begin
  if v_uid is null or p_ride_id is null then
    return jsonb_build_object('ride', null);
  end if;

  select * into v_ride
  from public.rides r
  where r.id = p_ride_id
    and (r.passenger_id = v_uid or r.driver_id = v_uid)
  limit 1;

  if not found then
    return jsonb_build_object('ride', null);
  end if;

  return jsonb_build_object('ride', jsonb_build_object(
    'id', v_ride.id,
    'status', v_ride.status,
    'cancellation_reason', v_ride.cancellation_reason,
    'driver_rejected', v_ride.driver_rejected,
    'driver_id', v_ride.driver_id,
    'passenger_id', v_ride.passenger_id
  ));
end;
$$;

revoke all on function public.get_my_ride_status(uuid) from public;
grant execute on function public.get_my_ride_status(uuid) to anon, authenticated;

commit;
