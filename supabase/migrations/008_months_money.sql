-- Months and the money in them, computed from filings and never stored as formulas.
--
-- Sign rule (see filings): money out is negative. For a month:
--   income    = sum of its filings in Income categories
--   spent     = minus the sum of its filings in the other sections (a refund lowers it)
--   leftover  = carry_in + income − spent  (= carry_in + the sum of all its filings)
--   budgeted  = sum of its budgets outside Income (Income budgets are targets, not spending)
--   available = carry_in + income − budgeted  (the pot still to distribute)
-- A month's leftover is the next month's carry_in. Filings keep that true: any change
-- to one re-walks the user's months, so a change in a closed month reaches every later one.
--
-- Errors, as in the category functions: no_data_found (P0002) for a missing or foreign
-- row, invalid_parameter_value (22023) for a refused request.

-- The month a transaction belongs to unless the user picks another: the purchase date
-- when the bank text carries one, else the booking date.
create or replace function public.default_month(p_purchase_date date, p_booking_date date)
returns date
language sql
immutable
set search_path = public
as $$
  select date_trunc('month', coalesce(p_purchase_date, p_booking_date))::date;
$$;

-- Walks the user's months in order and sets each carry_in to the previous month's
-- leftover. The first month keeps its opening amount. Locks the user's row first, so
-- two filings saved at once walk one after the other and the second sees the first.
create or replace function public.refresh_carry_ins(p_user uuid)
returns void
language plpgsql
set search_path = public
as $$
declare
  m record;
  v_leftover numeric(14, 2);
begin
  perform 1 from users where id = p_user for update;
  for m in
    select mo.id, mo.carry_in,
           mo.carry_in + coalesce((select sum(f.amount) from filings f
                                   where f.month_id = mo.id and f.user_id = p_user), 0) as own
    from months mo where mo.user_id = p_user order by mo.month
  loop
    if v_leftover is not null and m.carry_in is distinct from v_leftover then
      update months set carry_in = v_leftover where id = m.id;
      v_leftover := m.own - m.carry_in + v_leftover;
    else
      v_leftover := m.own;
    end if;
  end loop;
end;
$$;

create or replace function public.filings_refresh_carry_ins()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  perform refresh_carry_ins(coalesce(new.user_id, old.user_id));
  return null;
end;
$$;

-- Only a change of amount or month moves money between months; a re-file into another
-- category of the same month leaves every leftover as it is.
drop trigger if exists filings_refresh_carry_ins on public.filings;
create trigger filings_refresh_carry_ins
  after insert or delete or update of amount, month_id on public.filings
  for each row execute function public.filings_refresh_carry_ins();

-- Starts a month. The first month takes an opening amount as its carry_in. Every later
-- one must be the month right after the latest: it closes that month, carries its
-- leftover in, and copies its budgets for live categories as unconfirmed placeholders.
create or replace function public.start_month(p_user uuid, p_month date, p_opening numeric default null)
returns uuid
language plpgsql
set search_path = public
as $$
declare
  v_latest months%rowtype;
  v_id uuid;
begin
  -- One month start per user at a time.
  perform 1 from users where id = p_user for update;
  if not found then
    raise exception 'user not found' using errcode = 'no_data_found';
  end if;
  if p_month is null or extract(day from p_month) <> 1 then
    raise exception 'a month starts on its first day' using errcode = 'invalid_parameter_value';
  end if;

  select * into v_latest from months where user_id = p_user order by month desc limit 1;

  if v_latest.id is null then
    if p_opening is not null and p_opening <> round(p_opening, 2) then
      raise exception 'the opening amount has at most two decimals' using errcode = 'invalid_parameter_value';
    end if;
    insert into months (user_id, month, carry_in)
    values (p_user, p_month, coalesce(p_opening, 0))
    returning id into v_id;
    return v_id;
  end if;

  if p_opening is not null then
    raise exception 'only the first month takes an opening amount' using errcode = 'invalid_parameter_value';
  end if;
  if p_month <> (v_latest.month + interval '1 month')::date then
    raise exception 'the next month to start is %', to_char(v_latest.month + interval '1 month', 'YYYY-MM')
      using errcode = 'invalid_parameter_value';
  end if;

  update months set status = 'closed', closed_at = now()
  where id = v_latest.id and status = 'open';

  insert into months (user_id, month) values (p_user, p_month) returning id into v_id;
  perform refresh_carry_ins(p_user);

  insert into month_budgets (user_id, month_id, category_id, amount, confirmed)
  select p_user, v_id, b.category_id, b.amount, false
  from month_budgets b
  join categories c on c.id = b.category_id
  where b.month_id = v_latest.id and b.user_id = p_user and c.archived_at is null;

  return v_id;
end;
$$;

-- Changes the first month's opening amount; every later carry-in follows.
create or replace function public.set_opening(p_user uuid, p_amount numeric)
returns void
language plpgsql
set search_path = public
as $$
begin
  if p_amount is null or p_amount <> round(p_amount, 2) then
    raise exception 'the opening amount has at most two decimals' using errcode = 'invalid_parameter_value';
  end if;
  update months set carry_in = p_amount
  where id = (select id from months where user_id = p_user order by month limit 1);
  if not found then
    raise exception 'no month started yet' using errcode = 'no_data_found';
  end if;
  perform refresh_carry_ins(p_user);
end;
$$;

-- Every month of the user, oldest first, with its money. in_queue counts transactions
-- with no filing whose default month is this month.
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
  ) q
  where m.user_id = p_user
  order by m.month;
$$;

-- All transactions with no filing, whatever their month: the queue's length, which also
-- counts bookings whose month isn't started yet.
create or replace function public.unfiled_count(p_user uuid)
returns integer
language sql
stable
set search_path = public
as $$
  select count(*)::integer
  from bank_transactions t
  where t.user_id = p_user
    and not exists (select 1 from filings f where f.transaction_id = t.id and f.user_id = p_user);
$$;

-- Money the bank has reserved but not booked yet: booked − available, from the latest
-- balance of each account in the user's currency (adding DKK to EUR means nothing).
-- Null before any such balance has been fetched.
create or replace function public.still_reserved(p_user uuid)
returns numeric
language sql
stable
set search_path = public
as $$
  select sum(booked - available)
  from (
    select distinct on (b.account_id) b.booked, b.available
    from bank_balances b
    join users u on u.id = b.user_id and u.currency = b.currency
    where b.user_id = p_user
    order by b.account_id, b.fetched_at desc, b.id
  ) latest;
$$;

revoke execute on function
  public.default_month(date, date),
  public.refresh_carry_ins(uuid),
  public.filings_refresh_carry_ins(),
  public.start_month(uuid, date, numeric),
  public.set_opening(uuid, numeric),
  public.month_summaries(uuid),
  public.unfiled_count(uuid),
  public.still_reserved(uuid)
from public, anon, authenticated;

grant execute on function
  public.default_month(date, date),
  public.refresh_carry_ins(uuid),
  public.filings_refresh_carry_ins(),
  public.start_month(uuid, date, numeric),
  public.set_opening(uuid, numeric),
  public.month_summaries(uuid),
  public.unfiled_count(uuid),
  public.still_reserved(uuid)
to service_role;
