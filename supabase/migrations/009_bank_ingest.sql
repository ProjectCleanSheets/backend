-- Bank rows come in through one function, ingest_bank, which adds new transactions,
-- leaves ones already stored alone, and replaces the balances. A refetch, a second
-- device or a renewed consent never adds a transaction twice.
--
-- A transaction is the same one when user, account, entry_reference, booking date,
-- amount and balance after all match. Balance after is on every Danske row and differs
-- between the lines of a split payment (which share a reference) and between two
-- identical purchases on one day, so no counter is needed. A bank that leaves balance
-- after empty would have such rows merged into one: the key relies on it, as Danske
-- sends it on every row. account_id is the bank's identification hash, which survives
-- a new consent; the consent's account uid doesn't.

alter table public.bank_transactions add column if not exists balance_after numeric(14, 2);
alter table public.bank_transactions add column if not exists remittance text;

create unique index if not exists bank_transactions_dedup_key
  on public.bank_transactions (user_id, account_id, entry_reference, booking_date, amount, balance_after)
  nulls not distinct;

-- p_transactions: an array of {account_id, entry_reference, booking_date, purchase_date,
-- amount, currency, merchant, remittance, balance_after, raw}. p_balances: an array of
-- {account_id, booked, available, currency} with every account in the consent, or null
-- to keep the stored ones (pass null when any account's balances were incomplete);
-- balances of accounts not in the array are dropped. Returns how many transactions
-- were new.
create or replace function public.ingest_bank(p_user uuid, p_transactions jsonb, p_balances jsonb)
returns integer
language plpgsql
set search_path = public
as $$
declare
  v_added integer;
begin
  perform 1 from users where id = p_user;
  if not found then
    raise exception 'user not found' using errcode = 'no_data_found';
  end if;

  insert into bank_transactions (user_id, account_id, entry_reference, booking_date, purchase_date,
                                 amount, currency, merchant, remittance, balance_after, raw)
  select p_user, r.account_id, r.entry_reference, r.booking_date, r.purchase_date,
         r.amount, r.currency, r.merchant, r.remittance, r.balance_after, r.raw
  from jsonb_to_recordset(coalesce(p_transactions, '[]'::jsonb)) as r (
    account_id text, entry_reference text, booking_date date, purchase_date date,
    amount numeric, currency text, merchant text, remittance text, balance_after numeric, raw jsonb)
  on conflict (user_id, account_id, entry_reference, booking_date, amount, balance_after) do nothing;
  get diagnostics v_added = row_count;

  if p_balances is not null then
    delete from bank_balances where user_id = p_user;
    insert into bank_balances (user_id, account_id, booked, available, currency)
    select p_user, b.account_id, b.booked, b.available, b.currency
    from jsonb_to_recordset(p_balances) as b (account_id text, booked numeric, available numeric, currency text);
  end if;

  return v_added;
end;
$$;

-- Whether a transaction belongs before the user's first month: history fetched at the
-- first connect that no month can take, so it never enters the queue.
create or replace function public.before_first_month(p_user uuid, p_purchase_date date, p_booking_date date)
returns boolean
language sql
stable
set search_path = public
as $$
  select default_month(p_purchase_date, p_booking_date) < (select min(month) from months where user_id = p_user);
$$;

-- The queue: stored transactions with no filing, newest first, with the month each
-- defaults to. Split lines are separate rows with their own id and remittance text.
create or replace function public.queue_transactions(p_user uuid)
returns table (
  id uuid,
  booking_date date,
  purchase_date date,
  default_month date,
  amount numeric,
  currency text,
  merchant text,
  remittance text
)
language sql
stable
set search_path = public
as $$
  select t.id, t.booking_date, t.purchase_date, default_month(t.purchase_date, t.booking_date),
         t.amount, t.currency, t.merchant, t.remittance
  from bank_transactions t
  where t.user_id = p_user
    and not exists (select 1 from filings f where f.transaction_id = t.id and f.user_id = p_user)
    and before_first_month(p_user, t.purchase_date, t.booking_date) is not true
  order by t.booking_date desc, t.id;
$$;

-- The queue's length, counted the same way as queue_transactions.
create or replace function public.unfiled_count(p_user uuid)
returns integer
language sql
stable
set search_path = public
as $$
  select count(*)::integer
  from bank_transactions t
  where t.user_id = p_user
    and not exists (select 1 from filings f where f.transaction_id = t.id and f.user_id = p_user)
    and before_first_month(p_user, t.purchase_date, t.booking_date) is not true;
$$;

revoke execute on function
  public.ingest_bank(uuid, jsonb, jsonb),
  public.before_first_month(uuid, date, date),
  public.queue_transactions(uuid),
  public.unfiled_count(uuid)
from public, anon, authenticated;

grant execute on function
  public.ingest_bank(uuid, jsonb, jsonb),
  public.before_first_month(uuid, date, date),
  public.queue_transactions(uuid),
  public.unfiled_count(uuid)
to service_role;
