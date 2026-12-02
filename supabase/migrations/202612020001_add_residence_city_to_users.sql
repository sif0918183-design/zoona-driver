-- Add optional residence city fields; legacy accounts remain NULL.
begin;

alter table public.customers
  add column if not exists residence_city text;

alter table public.drivers
  add column if not exists residence_city text;

create index if not exists customers_residence_city_idx
  on public.customers (residence_city)
  where residence_city is not null;

create index if not exists drivers_residence_city_idx
  on public.drivers (residence_city)
  where residence_city is not null;

commit;
