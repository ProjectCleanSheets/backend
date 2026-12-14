-- Categories and budgets as database functions, so each change is one transaction
-- (a reorder rewrites every position of a section, or none). Each function takes the
-- verified caller's user id and touches only that user's rows. Errors the caller maps:
-- no_data_found (P0002) for a missing or foreign row; unique_violation (23505) for a
-- taken name; invalid_parameter_value (22023), check_violation (23514),
-- not_null_violation (23502), invalid_text_representation (22P02, a bad uuid) and
-- numeric_value_out_of_range (22003) for bad input.
--
-- Postgres lets everyone execute a new function by default, so each one is revoked
-- from public and granted to service_role only, like the tables.

-- Every user has the five sections, in this order. Safe to call again.
create or replace function public.ensure_sections(p_user uuid)
returns setof public.sections
language sql
set search_path = public
as $$
  insert into sections (user_id, kind, position)
  select p_user, k.kind, k.position
  from (values ('income', 1), ('expenses', 2), ('bills', 3), ('liabilities', 4), ('savings', 5))
    as k (kind, position)
  on conflict (user_id, kind) do nothing;

  select * from sections where user_id = p_user order by position;
$$;

-- Live categories of a section, in their order: the end of the list is max + 1.
create or replace function public.next_category_position(p_user uuid, p_section uuid)
returns integer
language sql
stable
set search_path = public
as $$
  select coalesce(max(position), 0) + 1
  from categories
  where user_id = p_user and section_id = p_section and archived_at is null;
$$;

-- Locks the section row, so changes to one section's order run one at a time: two
-- creates at once would otherwise both take the same next position.
create or replace function public.lock_section(p_user uuid, p_section uuid)
returns void
language plpgsql
set search_path = public
as $$
begin
  perform 1 from sections where id = p_section and user_id = p_user for update;
  if not found then
    raise exception 'section not found' using errcode = 'no_data_found';
  end if;
end;
$$;

-- A new category goes to the end of its section.
create or replace function public.create_category(p_user uuid, p_section uuid, p_name text)
returns uuid
language plpgsql
set search_path = public
as $$
declare
  v_id uuid;
begin
  perform lock_section(p_user, p_section);
  insert into categories (user_id, section_id, name, position)
  values (p_user, p_section, btrim(p_name), next_category_position(p_user, p_section))
  returning id into v_id;
  return v_id;
end;
$$;

create or replace function public.rename_category(p_user uuid, p_category uuid, p_name text)
returns void
language plpgsql
set search_path = public
as $$
begin
  update categories set name = btrim(p_name)
  where id = p_category and user_id = p_user and archived_at is null;
  if not found then
    raise exception 'category not found' using errcode = 'no_data_found';
  end if;
end;
$$;

-- Moving a category puts it at the end of its new section. Its filings and budgets
-- stay with it, so past months count it under the section it is in now. A category
-- with filings can't cross into or out of Income: that would turn past income into
-- spending, or the reverse.
create or replace function public.move_category(p_user uuid, p_category uuid, p_section uuid)
returns void
language plpgsql
set search_path = public
as $$
begin
  perform lock_section(p_user, p_section);
  if exists (
    select 1 from categories c
    join sections old on old.id = c.section_id
    join sections new on new.id = p_section
    where c.id = p_category and c.user_id = p_user
      and (old.kind = 'income') <> (new.kind = 'income')
      and exists (select 1 from filings f where f.category_id = c.id and f.user_id = p_user)
  ) then
    raise exception 'a category with filings can''t move into or out of Income'
      using errcode = 'invalid_parameter_value';
  end if;
  update categories
  set section_id = p_section, position = next_category_position(p_user, p_section)
  where id = p_category and user_id = p_user and archived_at is null and section_id <> p_section;
  if not found then
    perform 1 from categories
    where id = p_category and user_id = p_user and archived_at is null;
    if not found then
      raise exception 'category not found' using errcode = 'no_data_found';
    end if;
  end if;
end;
$$;

-- The new order of a section: the list must hold each of its live categories once,
-- so an app that missed a change can't scramble the order.
create or replace function public.reorder_categories(p_user uuid, p_section uuid, p_ids uuid[])
returns void
language plpgsql
set search_path = public
as $$
begin
  perform lock_section(p_user, p_section);
  if p_ids is null
     or cardinality(p_ids) <> (select count(distinct x) from unnest(p_ids) as x)
     or (select array_agg(id order by id) from categories
         where user_id = p_user and section_id = p_section and archived_at is null)
        is distinct from (select array_agg(x order by x) from unnest(p_ids) as x) then
    raise exception 'the order must list every live category of the section once'
      using errcode = 'invalid_parameter_value';
  end if;
  update categories c set position = o.ord
  from unnest(p_ids) with ordinality as o (id, ord)
  where c.id = o.id and c.user_id = p_user;
end;
$$;

-- Archiving keeps the category and its history; it just stops being live.
create or replace function public.archive_category(p_user uuid, p_category uuid)
returns void
language plpgsql
set search_path = public
as $$
begin
  update categories set archived_at = now()
  where id = p_category and user_id = p_user and archived_at is null;
  if not found then
    raise exception 'category not found' using errcode = 'no_data_found';
  end if;
end;
$$;

-- Setting a budget confirms it. An archived category takes a budget only in a month
-- where it already has one (correcting history), so it never returns to a new month.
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
  perform 1 from categories where id = p_category and user_id = p_user;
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

-- Keeps a placeholder's amount and marks it confirmed.
create or replace function public.confirm_budget(p_user uuid, p_month uuid, p_category uuid)
returns void
language plpgsql
set search_path = public
as $$
begin
  update month_budgets set confirmed = true
  where user_id = p_user and month_id = p_month and category_id = p_category;
  if not found then
    raise exception 'budget not found' using errcode = 'no_data_found';
  end if;
end;
$$;

revoke execute on function
  public.ensure_sections(uuid),
  public.next_category_position(uuid, uuid),
  public.lock_section(uuid, uuid),
  public.create_category(uuid, uuid, text),
  public.rename_category(uuid, uuid, text),
  public.move_category(uuid, uuid, uuid),
  public.reorder_categories(uuid, uuid, uuid[]),
  public.archive_category(uuid, uuid),
  public.set_budget(uuid, uuid, uuid, numeric),
  public.confirm_budget(uuid, uuid, uuid)
from public, anon, authenticated;

grant execute on function
  public.ensure_sections(uuid),
  public.next_category_position(uuid, uuid),
  public.lock_section(uuid, uuid),
  public.create_category(uuid, uuid, text),
  public.rename_category(uuid, uuid, text),
  public.move_category(uuid, uuid, uuid),
  public.reorder_categories(uuid, uuid, uuid[]),
  public.archive_category(uuid, uuid),
  public.set_budget(uuid, uuid, uuid, numeric),
  public.confirm_budget(uuid, uuid, uuid)
to service_role;
