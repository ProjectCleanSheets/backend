-- Skips live on the server: a skipped transaction stays unfiled but leaves the queue's
-- counts, so the Queue's number and the Budget tab's "Still to file" always agree, on
-- every device. A skip can be undone; filing never needs one undone first.

alter table public.bank_transactions add column if not exists skipped_at timestamptz;

-- The queue, skipped transactions included and marked, so the app can list them to
-- put back. Its return type changes, hence the drop.
drop function if exists public.queue_transactions(uuid);
create function public.queue_transactions(p_user uuid)
returns table (
  id uuid,
  booking_date date,
  purchase_date date,
  default_month date,
  amount numeric,
  currency text,
  merchant text,
  remittance text,
  skipped boolean
)
language sql
stable
set search_path = public
as $$
  select t.id, t.booking_date, t.purchase_date, default_month(t.purchase_date, t.booking_date),
         t.amount, t.currency, t.merchant, t.remittance, t.skipped_at is not null
  from bank_transactions t
  where t.user_id = p_user
    and not exists (select 1 from filings f where f.transaction_id = t.id and f.user_id = p_user)
    and before_first_month(p_user, t.purchase_date, t.booking_date) is not true
  order by t.booking_date desc, t.id;
$$;

-- The queue's length: unfiled and not skipped, counted the same way as the queue.
create or replace function public.unfiled_count(p_user uuid)
returns integer
language sql
stable
set search_path = public
as $$
  select count(*)::integer
  from bank_transactions t
  where t.user_id = p_user
    and t.skipped_at is null
    and not exists (select 1 from filings f where f.transaction_id = t.id and f.user_id = p_user)
    and before_first_month(p_user, t.purchase_date, t.booking_date) is not true;
$$;

-- Each month's in_queue leaves skipped transactions out too.
create or replace function public.month_summaries(p_user uuid)
returns table (
  id uuid,
  month date,
  status text,
  carry_in numeric,
  income numeric,
  spent_expenses numeric,
  spent_bills numeric,
  spent_liabilities numeric,
  spent_savings numeric,
  spent numeric,
  leftover numeric,
  budgeted numeric,
  unconfirmed integer,
  available numeric,
  in_queue integer
)
language sql
stable
set search_path = public
as $$
  select m.id, m.month, m.status, m.carry_in,
         f.income, f.expenses, f.bills, f.liabilities, f.savings,
         f.expenses + f.bills + f.liabilities + f.savings,
         m.carry_in + f.income - (f.expenses + f.bills + f.liabilities + f.savings),
         b.budgeted, b.unconfirmed,
         m.carry_in + f.income - b.budgeted,
         q.in_queue
  from months m
  cross join lateral (
    select coalesce(sum(fi.amount) filter (where s.kind = 'income'), 0)::numeric(14, 2) as income,
           coalesce(-sum(fi.amount) filter (where s.kind = 'expenses'), 0)::numeric(14, 2) as expenses,
           coalesce(-sum(fi.amount) filter (where s.kind = 'bills'), 0)::numeric(14, 2) as bills,
           coalesce(-sum(fi.amount) filter (where s.kind = 'liabilities'), 0)::numeric(14, 2) as liabilities,
           coalesce(-sum(fi.amount) filter (where s.kind = 'savings'), 0)::numeric(14, 2) as savings
    from filings fi
    join categories c on c.id = fi.category_id
    join sections s on s.id = c.section_id
    where fi.month_id = m.id and fi.user_id = p_user
  ) f
  cross join lateral (
    select coalesce(sum(mb.amount) filter (where s.kind <> 'income'), 0)::numeric(14, 2) as budgeted,
           (count(*) filter (where not mb.confirmed))::integer as unconfirmed
    from month_budgets mb
    join categories c on c.id = mb.category_id
    join sections s on s.id = c.section_id
    where mb.month_id = m.id and mb.user_id = p_user
  ) b
  cross join lateral (
    select count(*)::integer as in_queue
    from bank_transactions t
    where t.user_id = p_user
      and default_month(t.purchase_date, t.booking_date) = m.month
      and not exists (select 1 from filings fi where fi.transaction_id = t.id and fi.user_id = p_user)
      and t.skipped_at is null
  ) q
  where m.user_id = p_user
  order by m.month;
$$;

-- Filing a transaction ends its skip, so an undo brings it back to the queue rather
-- than hiding it again.
create or replace function public.clear_skip_on_filing()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  update bank_transactions set skipped_at = null
  where id = new.transaction_id and user_id = new.user_id and skipped_at is not null;
  return new;
end;
$$;

drop trigger if exists filings_clear_skip on public.filings;
create trigger filings_clear_skip after insert on public.filings
  for each row execute function public.clear_skip_on_filing();

revoke execute on function public.clear_skip_on_filing() from public, anon, authenticated;
grant execute on function public.clear_skip_on_filing() to service_role;

-- Skips (p_skipped) or puts back the caller's unfiled transactions among p_ids; others'
-- rows and filed ones are left alone. Returns how many changed.
create or replace function public.skip_transactions(p_user uuid, p_ids uuid[], p_skipped boolean)
returns integer
language plpgsql
set search_path = public
as $$
declare
  v_count integer;
begin
  update bank_transactions t
  set skipped_at = case when p_skipped then coalesce(t.skipped_at, now()) else null end
  where t.user_id = p_user
    and t.id = any(p_ids)
    and (t.skipped_at is null) = p_skipped
    and not exists (select 1 from filings f where f.transaction_id = t.id and f.user_id = p_user);
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

revoke execute on function
  public.queue_transactions(uuid),
  public.unfiled_count(uuid),
  public.month_summaries(uuid),
  public.skip_transactions(uuid, uuid[], boolean)
from public, anon, authenticated;

grant execute on function
  public.queue_transactions(uuid),
  public.unfiled_count(uuid),
  public.month_summaries(uuid),
  public.skip_transactions(uuid, uuid[], boolean)
to service_role;
