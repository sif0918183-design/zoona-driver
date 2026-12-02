-- Re-enable the live limousine notification dispatch trigger after the prior temporary pause.
-- This only enables the existing trigger; it does not add API routes or change main.
ALTER TABLE public.limousine_notifications
  ENABLE TRIGGER trg_limo_notification_push;
