-- Archiving stops a category being used. In an open month where nothing was filed
-- into it, its budget goes too, so that money is free to budget again. Closed months,
-- and open months where it was used, keep their budget as history.
--
-- Archiving takes the user's lock, as starting a month does, so a month start never
-- copies a budget the archive is removing. Setting a budget and filing hold the
-- category row while they check it, so an archive waits for them or they see it.
create or replace function public.archive_category(p_user uuid, p_category uuid)
returns void
language plpgsql
set search_path = public
as $$
begin
  perform 1 from users where id = p_user for update;
  update categories set archived_at = now()
  where id = p_category and user_id = p_user and archived_at is null;
  if not found then
    raise exception 'category not found' using errcode = 'no_data_found';
  end if;
  delete from month_budgets b
  using months m
  where b.user_id = p_user
    and b.category_id = p_category
    and m.id = b.month_id
    and m.user_id = p_user
    and m.status = 'open'
    and not exists (
      select 1 from filings f
      where f.user_id = p_user and f.month_id = b.month_id and f.category_id = p_category
    );
end;
$$;

revoke execute on function public.archive_category(uuid, uuid) from public, anon, authenticated;
grant execute on function public.archive_category(uuid, uuid) to service_role;

create or replace function public.set_budget(p_user uuid, p_month uuid, p_category uuid, p_amount numeric)
returns void
language plpgsql
set search_path = public
as $$
begin
  perform 1 from months where id = p_month and user_id = p_user;
  if not found then
    raise exception 'month not found' using errcode = 'no_data_found';
  end if;
  perform 1 from categories where id = p_category and user_id = p_user for share;
  if not found then
    raise exception 'category not found' using errcode = 'no_data_found';
  end if;
  if p_amount is null or p_amount < 0 or p_amount <> round(p_amount, 2) then
    raise exception 'a budget is zero or more, with at most two decimals'
      using errcode = 'invalid_parameter_value';
  end if;
  perform 1 from categories c
  where c.id = p_category and c.archived_at is not null
    and not exists (select 1 from month_budgets b where b.month_id = p_month and b.category_id = c.id);
  if found then
    raise exception 'archived category' using errcode = 'invalid_parameter_value';
  end if;
  insert into month_budgets (user_id, month_id, category_id, amount, confirmed)
  values (p_user, p_month, p_category, p_amount, true)
  on conflict (month_id, category_id) do update set amount = excluded.amount, confirmed = true;
end;
$$;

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
    perform 1 from categories where id = v_part.category_id and user_id = p_user for share;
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

-- Categories archived before this rule: free their unused budgets in open months.
delete from month_budgets b
using months m, categories c
where m.id = b.month_id and m.user_id = b.user_id and m.status = 'open'
  and c.id = b.category_id and c.user_id = b.user_id and c.archived_at is not null
  and not exists (
    select 1 from filings f
    where f.user_id = b.user_id and f.month_id = b.month_id and f.category_id = b.category_id
  );
