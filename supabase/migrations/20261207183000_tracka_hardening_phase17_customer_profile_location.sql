-- Permit only the passenger's own secondary-phone setting through the custom session.
ALTER TABLE public.customers ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tracka_customers_update_own_custom_session ON public.customers;
CREATE POLICY tracka_customers_update_own_custom_session
ON public.customers FOR UPDATE TO anon, authenticated
USING (id = public.get_custom_session_id())
WITH CHECK (id = public.get_custom_session_id());

REVOKE UPDATE ON TABLE public.customers FROM PUBLIC, anon, authenticated;
GRANT UPDATE (phone2) ON TABLE public.customers TO anon, authenticated;

-- Driver location rows may be inserted/updated by their owner, but never deleted by clients.
REVOKE DELETE, TRUNCATE, REFERENCES, TRIGGER
ON TABLE public.driver_locations FROM PUBLIC, anon, authenticated;
