-- Filing a transaction into a month and categories, changing it, undoing it, and the
-- lists of what was filed. Each change is one transaction; the filings trigger keeps
-- every later month's carry-in right.
--
-- Parts are a jsonb array of {category_id, amount}. One part is a plain filing, more are
-- a split. Every part has the transaction's sign (money out negative), so a refund
-- filed into an expense category is positive and lowers that category's spent, and the
-- parts add up to the transaction's amount exactly.
--
-- The month is given as its first day, as the queue shows it.
--
-- Errors: no_data_found (P0002) for a missing or foreign transaction or category;
-- object_not_in_prerequisite_state (55000) for a month not started yet, which the app
-- answers by offering to start it; unique_violation (23505) for a transaction already
-- filed, or not filed for a change, which another device did first;
-- invalid_parameter_value (22023) for parts that are malformed, don't add up or have
-- the wrong sign, and for an archived category.
--
-- Money out filed into an Income category is allowed and lowers income: it corrects
-- income booked too high, as a refund does for spending.

-- Locks and checks the transaction, the month and the parts, and returns the month's id.
create or replace function public.check_filing(p_user uuid, p_transaction uuid, p_month date, p_parts jsonb)
returns uuid
language plpgsql
set search_path = public
as $$
declare
  v_amount numeric;
  v_month_id uuid;
  v_part record;
  v_sum numeric := 0;
begin
  select amount into v_amount from bank_transactions
  where id = p_transaction and user_id = p_user for update;
  if not found then
    raise exception 'transaction not found' using errcode = 'no_data_found';
  end if;

  select id into v_month_id from months where month = p_month and user_id = p_user;
  if not found then
    raise exception 'start that month first' using errcode = 'object_not_in_prerequisite_state';
  end if;

  if p_parts is null or jsonb_typeof(p_parts) <> 'array' or jsonb_array_length(p_parts) = 0 then
    raise exception 'a filing needs at least one part' using errcode = 'invalid_parameter_value';
  end if;
  if exists (select 1 from jsonb_array_elements(p_parts) as x
             where jsonb_typeof(x) <> 'object' or jsonb_typeof(x->'category_id') is distinct from 'string'
                or jsonb_typeof(x->'amount') is distinct from 'number') then
    raise exception 'each part needs a category_id and a numeric amount' using errcode = 'invalid_parameter_value';
  end if;
  if (select count(distinct x->>'category_id') from jsonb_array_elements(p_parts) as x)
     <> jsonb_array_length(p_parts) then
    raise exception 'each category once per filing' using errcode = 'invalid_parameter_value';
  end if;

  for v_part in
    select (x->>'category_id')::uuid as category_id, (x->>'amount')::numeric as amount
    from jsonb_array_elements(p_parts) as x
  loop
    if v_part.amount is null or v_part.amount = 0 or v_part.amount <> round(v_part.amount, 2)
       or sign(v_part.amount) <> sign(v_amount) then
      raise exception 'each part is non-zero, has at most two decimals and the transaction''s sign'
        using errcode = 'invalid_parameter_value';
    end if;
    perform 1 from categories where id = v_part.category_id and user_id = p_user;
    if not found then
      raise exception 'category not found' using errcode = 'no_data_found';
    end if;
    -- An archived category takes filings only in a month where it already has some.
    perform 1 from categories c
    where c.id = v_part.category_id and c.archived_at is not null
      and not exists (select 1 from filings f
                      where f.category_id = c.id and f.month_id = v_month_id and f.user_id = p_user);
    if found then
      raise exception 'archived category' using errcode = 'invalid_parameter_value';
    end if;
    v_sum := v_sum + v_part.amount;
  end loop;

  if v_sum <> v_amount then
    raise exception 'the parts add up to %, the transaction is %', v_sum, v_amount
      using errcode = 'invalid_parameter_value';
  end if;
  return v_month_id;
end;
$$;

create or replace function public.insert_parts(p_user uuid, p_transaction uuid, p_month uuid, p_parts jsonb)
returns void
language sql
set search_path = public
as $$
  insert into filings (user_id, transaction_id, month_id, category_id, amount)
  select p_user, p_transaction, p_month, (x->>'category_id')::uuid, (x->>'amount')::numeric
  from jsonb_array_elements(p_parts) as x;
$$;

-- Files a transaction from the queue.
create or replace function public.file_transaction(p_user uuid, p_transaction uuid, p_month date, p_parts jsonb)
returns void
language plpgsql
set search_path = public
as $$
declare
  v_month_id uuid;
begin
  v_month_id := check_filing(p_user, p_transaction, p_month, p_parts);
  perform 1 from filings where transaction_id = p_transaction and user_id = p_user;
  if found then
    raise exception 'already filed' using errcode = 'unique_violation';
  end if;
  perform insert_parts(p_user, p_transaction, v_month_id, p_parts);
end;
$$;

-- Changes a filed transaction: its month, categories or split, all at once.
create or replace function public.refile_transaction(p_user uuid, p_transaction uuid, p_month date, p_parts jsonb)
returns void
language plpgsql
set search_path = public
as $$
declare
  v_month_id uuid;
begin
  v_month_id := check_filing(p_user, p_transaction, p_month, p_parts);
  delete from filings where transaction_id = p_transaction and user_id = p_user;
  if not found then
    raise exception 'not filed' using errcode = 'unique_violation';
  end if;
  perform insert_parts(p_user, p_transaction, v_month_id, p_parts);
end;
$$;

-- The one undo: removes a transaction's filings, so it goes back to the queue.
create or replace function public.undo_filing(p_user uuid, p_transaction uuid)
returns void
language plpgsql
set search_path = public
as $$
begin
  perform 1 from bank_transactions where id = p_transaction and user_id = p_user for update;
  delete from filings where transaction_id = p_transaction and user_id = p_user;
  if not found then
    raise exception 'filing not found' using errcode = 'no_data_found';
  end if;
end;
$$;

-- Filed transactions, newest filing first (a change counts as filing again): each with
-- its month and its parts. p_month (a month's first day) limits the list to one month
-- and p_search matches merchant, text or category name; p_limit caps it (Settings shows
-- the last 30). The filing functions give all of a transaction's parts one month, which
-- is what min() relies on.
create or replace function public.filed_transactions(
  p_user uuid, p_month date default null, p_search text default null, p_limit integer default null)
returns table (
  transaction_id uuid,
  filed_at timestamptz,
  month date,
  month_status text,
  booking_date date,
  purchase_date date,
  default_month date,
  amount numeric,
  currency text,
  merchant text,
  remittance text,
  parts jsonb
)
language sql
stable
set search_path = public
as $$
  select t.id, g.filed_at, m.month, m.status, t.booking_date, t.purchase_date,
         default_month(t.purchase_date, t.booking_date), t.amount, t.currency, t.merchant,
         t.remittance, g.parts
  from (
    select f.transaction_id, max(f.created_at) as filed_at, min(f.month_id::text)::uuid as month_id,
           jsonb_agg(jsonb_build_object('category_id', c.id, 'category', c.name, 'section', s.kind,
                                        'archived', c.archived_at is not null, 'amount', f.amount)
                     order by abs(f.amount) desc, c.name) as parts,
           string_agg(c.name, ' ') as names
    from filings f
    join categories c on c.id = f.category_id and c.user_id = p_user
    join sections s on s.id = c.section_id and s.user_id = p_user
    where f.user_id = p_user
    group by f.transaction_id
  ) g
  join bank_transactions t on t.id = g.transaction_id and t.user_id = p_user
  join months m on m.id = g.month_id and m.user_id = p_user
  where (p_month is null or m.month = p_month)
    and (p_search is null or btrim(p_search) = ''
         or position(lower(btrim(p_search)) in lower(concat_ws(' ', t.merchant, t.remittance, g.names))) > 0)
  order by g.filed_at desc, t.booking_date desc, t.id
  limit p_limit;
$$;

revoke execute on function
  public.check_filing(uuid, uuid, date, jsonb),
  public.insert_parts(uuid, uuid, uuid, jsonb),
  public.file_transaction(uuid, uuid, date, jsonb),
  public.refile_transaction(uuid, uuid, date, jsonb),
  public.undo_filing(uuid, uuid),
  public.filed_transactions(uuid, date, text, integer)
from public, anon, authenticated;

grant execute on function
  public.check_filing(uuid, uuid, date, jsonb),
  public.insert_parts(uuid, uuid, uuid, jsonb),
  public.file_transaction(uuid, uuid, date, jsonb),
  public.refile_transaction(uuid, uuid, date, jsonb),
  public.undo_filing(uuid, uuid),
  public.filed_transactions(uuid, date, text, integer)
to service_role;
