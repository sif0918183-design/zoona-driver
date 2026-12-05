-- Keep the legacy VIP key for existing drivers while allowing all current instant-ride vehicle IDs.
-- New driver registration and approval use only the IDs configured in system_settings.instant_vehicle_prices.
alter table public.drivers
  drop constraint if exists drivers_car_type_check;

alter table public.drivers
  add constraint drivers_car_type_check
  check (car_type = any (array[
    'tuktuk'::text,
    'economy'::text,
    'comfort'::text,
    'minibus'::text,
    'pickup'::text,
    'vip'::text
  ]));
