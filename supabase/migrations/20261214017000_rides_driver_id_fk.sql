-- rides.driver_id was never backed by a foreign key, so PostgREST could not
-- resolve the driver:driver_id relationship used by the passenger ride page.
alter table public.rides
  add constraint rides_driver_id_fkey
  foreign key (driver_id) references public.drivers(id) on delete set null;

notify pgrst, 'reload schema';
