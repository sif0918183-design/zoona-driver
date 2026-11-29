-- Tracka Limousine: one daily price and commission per vehicle category, shared by every city.
begin;

create table if not exists public.limousine_category_pricing (
  vehicle_category_id uuid primary key references public.vehicle_categories(id) on delete restrict,
  daily_price numeric(14,2) not null check (daily_price > 0),
  commission_rate numeric(7,4) not null check (commission_rate > 0 and commission_rate <= 100),
  is_active boolean not null default true,
  min_days integer not null default 1 check (min_days > 0),
  max_days integer check (max_days is null or max_days >= min_days),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Refuse to silently choose a city price if existing cities disagree for the same category.
do $$
begin
  if exists (
    select vehicle_category_id
    from public.limousine_pricing
    where is_active
    group by vehicle_category_id
    having count(distinct (daily_price, commission_rate, min_days, max_days)) > 1
  ) then
    raise exception 'Global limousine pricing migration stopped: cities have different prices for a vehicle category; reconcile prices before applying.';
  end if;
end $$;

insert into public.limousine_category_pricing
  (vehicle_category_id,daily_price,commission_rate,is_active,min_days,max_days,created_at,updated_at)
select distinct on (vehicle_category_id)
  vehicle_category_id,daily_price,commission_rate,is_active,min_days,max_days,created_at,now()
from public.limousine_pricing
where is_active
order by vehicle_category_id,created_at desc
on conflict (vehicle_category_id) do nothing;

-- Add requested limousine cities without deleting or duplicating existing entries.
insert into public.limousine_cities(name_ar)
select requested.name
from unnest(array[
  'بحري','أم درمان','دنقلا','وادي حلفا','مروي','الدبة','كريمة','نوري','عبري','كورتي','القرير',
  'الدامر','عطبرة','شندي','بربر','ابو حمد','سواكن','القضارف','القلابات','كسلا','حلفا الجديدة',
  'الحصاحيصا','تمبول','المناقل','الكاملين','رفاعة','24 القرشي','سنجة','سنار','الدمازين','ربك',
  'كوستي','الدويم','القطينة'
]::text[]) as requested(name)
where not exists (
  select 1 from public.limousine_cities existing
  where lower(btrim(existing.name_ar))=lower(btrim(requested.name))
);

alter table public.limousine_category_pricing enable row level security;
revoke all on public.limousine_category_pricing from anon, authenticated;
grant all on public.limousine_category_pricing to service_role;

create or replace function public.limousine_create_request(
  p_passenger_id uuid,p_city_id uuid,p_pickup_area text,p_start_at timestamptz,
  p_duration_days integer,p_requested_category_id uuid,p_passenger_count integer,
  p_usage_purpose text default null,p_notes text default null
) returns jsonb
language plpgsql security definer
set search_path to 'public','pg_temp'
as $function$
declare
  p public.limousine_category_pricing%rowtype;
  v_id uuid;
  v_total numeric;
  v_start_local timestamp;
  v_category_key text;
begin
  v_start_local:=p_start_at at time zone 'Africa/Khartoum';
  if p_start_at<=now() then raise exception 'start_must_be_future'; end if;
  if v_start_local::time<>time '07:00:00' then raise exception 'invalid_start_time'; end if;
  if p_duration_days is null or p_duration_days<1 or p_duration_days>90 then raise exception 'invalid_duration'; end if;
  if p_passenger_count<1 or p_passenger_count>30
    or length(trim(coalesce(p_pickup_area,''))) not between 2 and 250
    or length(coalesce(p_usage_purpose,''))>250 or length(coalesce(p_notes,''))>1000 then
    raise exception 'invalid_request_details';
  end if;
  if not exists(select 1 from public.customers where id=p_passenger_id) then raise exception 'passenger_not_found'; end if;
  select instant_vehicle_id into v_category_key
    from public.vehicle_categories where id=p_requested_category_id and is_active=true;
  if v_category_key is null or v_category_key not in ('tuktuk','economy','comfort','minibus','pickup') then
    raise exception 'pricing_unavailable';
  end if;
  if not exists(select 1 from public.limousine_cities where id=p_city_id) then raise exception 'pricing_unavailable'; end if;
  select * into p from public.limousine_category_pricing
   where vehicle_category_id=p_requested_category_id and is_active for share;
  if not found then raise exception 'pricing_unavailable'; end if;
  if p.max_days is not null and p_duration_days>p.max_days then raise exception 'duration_out_of_pricing_range'; end if;
  v_total:=p.daily_price*p_duration_days;
  insert into public.limousine_requests(passenger_id,city_id,pickup_area,start_at,duration_days,requested_category_id,
    passenger_count,usage_purpose,notes,daily_price_snapshot,commission_rate_snapshot,estimated_total,status)
  values(p_passenger_id,p_city_id,trim(p_pickup_area),p_start_at,p_duration_days,p_requested_category_id,
    p_passenger_count,nullif(trim(coalesce(p_usage_purpose,'')),''),nullif(trim(coalesce(p_notes,'')),''), 
    p.daily_price,p.commission_rate,v_total,'open') returning id into v_id;
  insert into public.limousine_notifications(request_id,recipient_id,recipient_type,event_code,title,body,payload)
  select v_id,d.id,'driver','LIMO_NEW_REQUEST','طلب تأجير جديد','يوجد طلب تأجير يومي جديد يناسب فئة سيارتك.',
    jsonb_build_object('city_id',p_city_id,'start_at',p_start_at,'vehicle_category',v_category_key)
  from public.drivers d where coalesce(d.is_active,false) and coalesce(d.is_approved,false)
    and coalesce(d.is_available,false) and not coalesce(d.is_banned,false)
    and coalesce(nullif(d.car_type,''),d.vehicle_type,'')=v_category_key;
  return jsonb_build_object('ok',true,'request_id',v_id,'daily_price',p.daily_price,
    'estimated_total',v_total,'commission_rate',p.commission_rate);
end;
$function$;
comment on function public.limousine_create_request(uuid,uuid,text,timestamp with time zone,integer,uuid,integer,text,text)
is 'Creates full-day limousine requests at 07:00 Africa/Khartoum, minimum one day; category price applies globally across limousine cities.';

commit;
