-- Archiving stops a category being used. In an open month where nothing was filed
-- into it, its budget goes too, so that money is free to budget again. Closed months,
-- and open months where it was used, keep their budget as history.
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
