-- Hide travel requests whose departure time is missing or already in the past.
-- Legacy requests without departure_time must not appear in the driver list.
create or replace view public.ride_requests_available
with (security_barrier = true)
as
select id, from_city, to_city, vehicle_category, estimated_price, notes, status, created_at, departure_time, driver_id
from public.ride_requests
where status = 'pending'
  and departure_time is not null
  and departure_time > now()
  and public.is_tracka_driver_session();
