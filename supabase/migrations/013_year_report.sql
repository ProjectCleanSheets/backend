-- The year overview: per category and month, the budget and what was spent. Spent is
-- money out as a positive number (refunds lower it); for Income it is money in, as a
-- negative, as GET /api/budgets reports it. Only started months appear.
--
-- A budget year runs December to November, as the owner's sheet does, and is named by
-- the year its January falls in: 2027 is December 2026 to November 2027.
create or replace function public.year_report(p_user uuid, p_year integer)
returns table (category_id uuid, month date, budget numeric, spent numeric)
language sql
stable
set search_path = public
as $$
  with year_months as (
    select m.id, m.month from months m
    where m.user_id = p_user and extract(year from m.month + interval '1 month') = p_year
  ),
  spent as (
    select fi.category_id, ym.month, (-sum(fi.amount))::numeric(14, 2) as spent
    from filings fi join year_months ym on ym.id = fi.month_id
    where fi.user_id = p_user
    group by fi.category_id, ym.month
  ),
  budgeted as (
    select mb.category_id, ym.month, sum(mb.amount)::numeric(14, 2) as budget
    from month_budgets mb join year_months ym on ym.id = mb.month_id
    where mb.user_id = p_user
    group by mb.category_id, ym.month
  )
  select coalesce(s.category_id, b.category_id), coalesce(s.month, b.month),
         b.budget, coalesce(s.spent, 0)::numeric(14, 2)
  from spent s full join budgeted b on b.category_id = s.category_id and b.month = s.month
  order by 2, 1;
$$;

revoke execute on function public.year_report(uuid, integer) from public, anon, authenticated;
grant execute on function public.year_report(uuid, integer) to service_role;
