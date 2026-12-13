-- Product rule: travel requests may be created at most 30 days ahead.
insert into public.system_settings (key, value, is_public, category)
values ('max_advance_creation_days', '30', false, 'general')
on conflict (key) do update set value = '30';
