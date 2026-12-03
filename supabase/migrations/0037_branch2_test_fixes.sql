-- Fixes from the Branch2 test on 3 Dec 2026.
-- Run after 0036. Safe to run more than once.
--
-- 1. Function rights. The trigger functions added in 0034 to 0036
--    (check_crew_login_link, check_day_crew_one_bus, check_day_crew_relief,
--    check_conductor_settlement) kept the EXECUTE that every new function gets
--    from public, so signed-out callers could run them. Trigger functions need
--    no EXECUTE to fire. This repeats the 0029 sweep, so that any function
--    added since 0029 follows the same rule: triggers and internal helpers for
--    nobody, everything else for signed-in users only, get_invite also for anon.
-- 2. Money entries cannot be dated after today (India time). The day book's
--    date picker already stops at today; this makes the database agree, also
--    for add_daily_entry (0030) and direct calls.

do $$
declare
  f record;
  internal constant text[] := array[
    'tyre_rebuild', 'freeze_key', 'row_is_locked', 'row_module', 'login_lookup'
  ];
begin
  for f in
    select
      p.oid::regprocedure as sig,
      p.proname as name,
      p.prorettype = 'trigger'::regtype as is_trigger,
      has_function_privilege('authenticated', p.oid, 'execute') as signed_in
    from pg_proc as p
    join pg_namespace as n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.prokind = 'f'
  loop
    if f.is_trigger or f.name = any (internal) then
      execute format('revoke execute on function %s from public, anon, authenticated', f.sig);
    else
      if f.signed_in then
        execute format('grant execute on function %s to authenticated', f.sig);
      end if;
      execute format('revoke execute on function %s from public, anon', f.sig);
    end if;
    execute format('grant execute on function %s to service_role', f.sig);
  end loop;
end $$;

grant execute on function public.get_invite(text) to anon;

-- 2. No money entries dated after today.
create or replace function public.check_entry_not_future()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.entry_date > public.today_ist()
    and (tg_op = 'INSERT' or new.entry_date is distinct from old.entry_date)
  then
    raise exception 'You can add money for today or an earlier day.';
  end if;
  return new;
end;
$$;

revoke execute on function public.check_entry_not_future() from public, anon, authenticated;

drop trigger if exists daily_entries_not_future on public.daily_entries;
create trigger daily_entries_not_future
  before insert or update of entry_date on public.daily_entries
  for each row execute function public.check_entry_not_future();
