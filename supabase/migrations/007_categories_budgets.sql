-- Categories and budgets as database functions, so each change is one transaction
-- (a reorder rewrites every position of a section, or none). Each function takes the
-- verified caller's user id and touches only that user's rows. A missing or foreign
-- row raises no_data_found (P0002), a bad argument invalid_parameter_value (22023); a
-- taken name surfaces as the unique index's unique_violation (23505).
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

create or replace function public.require_section(p_user uuid, p_section uuid)
returns void
language plpgsql
stable
set search_path = public
as $$
begin
  perform 1 from sections where id = p_section and user_id = p_user;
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
  perform require_section(p_user, p_section);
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
-- stay with it, so past months count it under the section it is in now.
create or replace function public.move_category(p_user uuid, p_category uuid, p_section uuid)
returns void
language plpgsql
set search_path = public
as $$
begin
  perform require_section(p_user, p_section);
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
  perform require_section(p_user, p_section);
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

-- Setting a budget confirms it. Past months stay editable, so an archived category's
-- budget in an old month can still be corrected.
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
  if p_amount is null or p_amount < 0 then
    raise exception 'a budget is zero or more' using errcode = 'invalid_parameter_value';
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
  public.require_section(uuid, uuid),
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
  public.require_section(uuid, uuid),
  public.create_category(uuid, uuid, text),
  public.rename_category(uuid, uuid, text),
  public.move_category(uuid, uuid, uuid),
  public.reorder_categories(uuid, uuid, uuid[]),
  public.archive_category(uuid, uuid),
  public.set_budget(uuid, uuid, uuid, numeric),
  public.confirm_budget(uuid, uuid, uuid)
to service_role;
