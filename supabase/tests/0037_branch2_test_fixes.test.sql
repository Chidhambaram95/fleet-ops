-- Database checks for migration 0037. Runs inside one transaction and rolls
-- back, so it leaves no data behind. Run with scripts/test-db.sh against a
-- local or test database that has migrations 0001 to 0037 (never production).
\set ON_ERROR_STOP 1
\set QUIET 1
set client_min_messages = notice;
begin;

create function pg_temp.act_as(p_user uuid) returns void language sql as $$
  select set_config('request.jwt.claim.sub', coalesce(p_user::text, ''), true),
         set_config('request.jwt.claims', json_build_object('sub', p_user, 'role', 'authenticated')::text, true);
$$;

-- F1 no trigger function in public can be run by signed-out or signed-in callers.
do $$ declare v text; begin
  select string_agg(p.oid::regprocedure::text, ', ' order by p.proname) into v
  from pg_proc as p join pg_namespace as n on n.oid = p.pronamespace
  where n.nspname = 'public' and p.prokind = 'f' and p.prorettype = 'trigger'::regtype
    and (has_function_privilege('anon', p.oid, 'execute') or has_function_privilege('authenticated', p.oid, 'execute'));
  if v is not null then raise exception 'FAIL F1 callable trigger functions: %', v; end if;
  raise notice 'PASS F1 trigger functions are not callable';
end $$;

insert into auth.users (id, email, raw_app_meta_data, raw_user_meta_data) values
  ('00000000-0000-0000-0000-0000000037a1', 'admin@a37.test', '{}', '{}'),
  ('00000000-0000-0000-0000-0000000037c1', 'crew@a37.test', '{}', '{}');

insert into public.organizations (id, name, bus_types) values
  ('00000000-0000-0000-0000-00000000037a', 'Company A37', array['town']);

insert into public.buses (id, organization_id, registration_number, route_label, bus_type) values
  ('00000000-0000-0000-0000-000000370b01', '00000000-0000-0000-0000-00000000037a', 'TN 37 T 0001', 'Town 1', 'town');

insert into public.organization_members (organization_id, user_id, role, module) values
  ('00000000-0000-0000-0000-00000000037a', '00000000-0000-0000-0000-0000000037a1', 'admin', null),
  ('00000000-0000-0000-0000-00000000037a', '00000000-0000-0000-0000-0000000037c1', 'crew', null);

insert into public.crew_assignments (organization_id, user_id, bus_id) values
  ('00000000-0000-0000-0000-00000000037a', '00000000-0000-0000-0000-0000000037c1', '00000000-0000-0000-0000-000000370b01');

set local role authenticated;

-- F2 an admin cannot add money for tomorrow, through add_daily_entry or a plain insert.
select pg_temp.act_as('00000000-0000-0000-0000-0000000037a1');
do $$ begin
  begin
    perform public.add_daily_entry('00000000-0000-0000-0000-00000000037a', '00000000-0000-0000-0000-000000370b01',
      public.today_ist() + 1, 'income', 'ticket_collection', 100);
    raise exception 'FAIL F2 tomorrow accepted by add_daily_entry';
  exception when raise_exception then
    if sqlerrm like 'FAIL%' then raise; end if;
  end;
  begin
    insert into public.daily_entries (organization_id, bus_id, entry_date, kind, category, amount_inr, created_by)
    values ('00000000-0000-0000-0000-00000000037a', '00000000-0000-0000-0000-000000370b01',
      public.today_ist() + 1, 'income', 'ticket_collection', 100, auth.uid());
    raise exception 'FAIL F2 tomorrow accepted by insert';
  exception when raise_exception then
    if sqlerrm like 'FAIL%' then raise; end if;
  end;
  raise notice 'PASS F2 tomorrow refused';
end $$;

-- F3 today still works, and an entry cannot be moved to tomorrow.
do $$ declare v uuid; begin
  v := public.add_daily_entry('00000000-0000-0000-0000-00000000037a', '00000000-0000-0000-0000-000000370b01',
    public.today_ist(), 'income', 'ticket_collection', 100);
  begin
    update public.daily_entries set entry_date = public.today_ist() + 1 where id = v;
    raise exception 'FAIL F3 entry moved to tomorrow';
  exception when raise_exception then
    if sqlerrm like 'FAIL%' then raise; end if;
  end;
  raise notice 'PASS F3 today saves; moving to tomorrow refused';
end $$;

-- F4 crew are refused tomorrow too.
select pg_temp.act_as('00000000-0000-0000-0000-0000000037c1');
do $$ begin
  begin
    perform public.add_daily_entry('00000000-0000-0000-0000-00000000037a', '00000000-0000-0000-0000-000000370b01',
      public.today_ist() + 1, 'income', 'ticket_collection', 100);
    raise exception 'FAIL F4 crew saved tomorrow';
  exception when raise_exception then
    if sqlerrm like 'FAIL%' then raise; end if;
  end;
  raise notice 'PASS F4 crew refused tomorrow';
end $$;

rollback;
