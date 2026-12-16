-- The bank a user connected (name and country as Enable Banking lists it), so Renew
-- goes back to it from any device. It rides on the pending session from the callback
-- to finalize, like the consent itself. Both stay null for a consent from before.
alter table public.users add column if not exists bank_name text;
alter table public.users add column if not exists bank_country text;
alter table public.bank_pending_sessions add column if not exists bank_name text;
alter table public.bank_pending_sessions add column if not exists bank_country text;
