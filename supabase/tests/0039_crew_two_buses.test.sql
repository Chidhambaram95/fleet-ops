-- Database checks for migration 0039. Runs inside one transaction and rolls
-- back, so it leaves no data behind. Run with scripts/test-db.sh against a
-- local or test database that has migrations 0001 to 0039 (never production).
\set ON_ERROR_STOP 1
\set QUIET 1
set client_min_messages = notice;
begin;

create function pg_temp.act_as(p_user uuid) returns void language sql as $$
  select set_config('request.jwt.claim.sub', coalesce(p_user::text, ''), true),
         set_config('request.jwt.claims', json_build_object('sub', p_user, 'role', 'authenticated')::text, true);
$$;

insert into auth.users (id, email, raw_app_meta_data, raw_user_meta_data) values
  ('00000000-0000-0000-0000-0000000039a1', 'admin@a39.test', '{}', '{}');

insert into public.organizations (id, name, bus_types) values
  ('00000000-0000-0000-0000-00000000039a', 'Company A39', array['town']);

insert into public.buses (id, organization_id, registration_number, route_label, bus_type) values
  ('00000000-0000-0000-0000-000000390b01', '00000000-0000-0000-0000-00000000039a', 'TN 39 T 0001', 'Town 1', 'town'),
  ('00000000-0000-0000-0000-000000390b02', '00000000-0000-0000-0000-00000000039a', 'TN 39 T 0002', 'Town 2', 'town'),
  ('00000000-0000-0000-0000-000000390b03', '00000000-0000-0000-0000-00000000039a', 'TN 39 T 0003', 'Town 3', 'town');

insert into public.organization_members (organization_id, user_id, role, module) values
  ('00000000-0000-0000-0000-00000000039a', '00000000-0000-0000-0000-0000000039a1', 'admin', null);

insert into public.crew_people (id, organization_id, name, job, module, active) values
  ('00000000-0000-0000-0000-000000390f01', '00000000-0000-0000-0000-00000000039a', 'Murugan', 'driver', 'town', true),
  ('00000000-0000-0000-0000-000000390f02', '00000000-0000-0000-0000-00000000039a', 'Arul', 'conductor', 'town', true),
  ('00000000-0000-0000-0000-000000390f03', '00000000-0000-0000-0000-00000000039a', 'Ravi', 'conductor', 'town', true),
  ('00000000-0000-0000-0000-000000390f04', '00000000-0000-0000-0000-00000000039a', 'Kannan', 'driver', 'town', true),
  ('00000000-0000-0000-0000-000000390f05', '00000000-0000-0000-0000-00000000039a', 'Babu', 'cleaner', 'town', true);

-- Ticket money on buses 1 and 2 yesterday, so the close-day checks look at them.
insert into public.daily_entries (organization_id, bus_id, entry_date, kind, category, amount_inr) values
  ('00000000-0000-0000-0000-00000000039a', '00000000-0000-0000-0000-000000390b01', public.today_ist() - 1, 'income', 'ticket_collection', 5000),
  ('00000000-0000-0000-0000-00000000039a', '00000000-0000-0000-0000-000000390b02', public.today_ist() - 1, 'income', 'ticket_collection', 4000);

set local role authenticated;
\pset tuples_only on

select pg_temp.act_as('00000000-0000-0000-0000-0000000039a1');

-- T1 the one-bus trigger and its function are gone.
do $$ begin
  if exists (select 1 from pg_trigger where tgname = 'day_crew_one_bus') then
    raise exception 'FAIL T1 day_crew_one_bus trigger still there';
  end if;
  if exists (select 1 from pg_proc where proname = 'check_day_crew_one_bus') then
    raise exception 'FAIL T1 check_day_crew_one_bus function still there';
  end if;
  raise notice 'PASS T1 one-bus trigger removed';
end $$;

-- T2 a driver and a conductor each work two buses on one day, saved one row at a time.
do $$ declare n int; begin
  insert into public.day_crew (organization_id, day, bus_id, duty, person_id) values
    ('00000000-0000-0000-0000-00000000039a', public.today_ist() - 1, '00000000-0000-0000-0000-000000390b01', 'driver', '00000000-0000-0000-0000-000000390f01'),
    ('00000000-0000-0000-0000-00000000039a', public.today_ist() - 1, '00000000-0000-0000-0000-000000390b01', 'conductor', '00000000-0000-0000-0000-000000390f02');
  insert into public.day_crew (organization_id, day, bus_id, duty, person_id) values
    ('00000000-0000-0000-0000-00000000039a', public.today_ist() - 1, '00000000-0000-0000-0000-000000390b02', 'driver', '00000000-0000-0000-0000-000000390f01');
  insert into public.day_crew (organization_id, day, bus_id, duty, person_id) values
    ('00000000-0000-0000-0000-00000000039a', public.today_ist() - 1, '00000000-0000-0000-0000-000000390b02', 'conductor', '00000000-0000-0000-0000-000000390f02');
  select count(distinct bus_id) into n from public.day_crew
  where day = public.today_ist() - 1 and person_id = '00000000-0000-0000-0000-000000390f01';
  if n <> 2 then raise exception 'FAIL T2 Murugan on % buses, expected 2', n; end if;
  select count(distinct bus_id) into n from public.day_crew
  where day = public.today_ist() - 1 and person_id = '00000000-0000-0000-0000-000000390f02';
  if n <> 2 then raise exception 'FAIL T2 Arul on % buses, expected 2', n; end if;
  raise notice 'PASS T2 driver and conductor each on two buses';
end $$;

-- T3 one person as driver on one bus and conductor on another, and a cleaner on two buses, in one set_day_crew call.
do $$ declare n int; begin
  perform public.set_day_crew('00000000-0000-0000-0000-00000000039a', public.today_ist() - 1, jsonb_build_array(
    jsonb_build_object('bus_id', '00000000-0000-0000-0000-000000390b03', 'duty', 'driver', 'person_id', '00000000-0000-0000-0000-000000390f04'),
    jsonb_build_object('bus_id', '00000000-0000-0000-0000-000000390b03', 'duty', 'conductor', 'person_id', '00000000-0000-0000-0000-000000390f01'),
    jsonb_build_object('bus_id', '00000000-0000-0000-0000-000000390b01', 'duty', 'cleaner', 'person_id', '00000000-0000-0000-0000-000000390f05'),
    jsonb_build_object('bus_id', '00000000-0000-0000-0000-000000390b02', 'duty', 'cleaner', 'person_id', '00000000-0000-0000-0000-000000390f05')));
  select count(*) into n from public.day_crew
  where day = public.today_ist() - 1 and person_id = '00000000-0000-0000-0000-000000390f01';
  if n <> 3 then raise exception 'FAIL T3 Murugan has % jobs, expected 3', n; end if;
  select count(*) into n from public.day_crew
  where day = public.today_ist() - 1 and person_id = '00000000-0000-0000-0000-000000390f05';
  if n <> 2 then raise exception 'FAIL T3 Babu has % jobs, expected 2', n; end if;
  raise notice 'PASS T3 mixed jobs across buses saved in one call';
end $$;

-- T4 a swap still saves in one call, in either order.
do $$ declare v uuid; begin
  perform public.set_day_crew('00000000-0000-0000-0000-00000000039a', public.today_ist() - 1, jsonb_build_array(
    jsonb_build_object('bus_id', '00000000-0000-0000-0000-000000390b01', 'duty', 'conductor', 'person_id', '00000000-0000-0000-0000-000000390f03'),
    jsonb_build_object('bus_id', '00000000-0000-0000-0000-000000390b02', 'duty', 'conductor', 'person_id', '00000000-0000-0000-0000-000000390f02')));
  perform public.set_day_crew('00000000-0000-0000-0000-00000000039a', public.today_ist() - 1, jsonb_build_array(
    jsonb_build_object('bus_id', '00000000-0000-0000-0000-000000390b02', 'duty', 'conductor', 'person_id', '00000000-0000-0000-0000-000000390f03'),
    jsonb_build_object('bus_id', '00000000-0000-0000-0000-000000390b01', 'duty', 'conductor', 'person_id', '00000000-0000-0000-0000-000000390f02')));
  select person_id into v from public.day_crew
  where bus_id = '00000000-0000-0000-0000-000000390b02' and day = public.today_ist() - 1 and duty = 'conductor';
  if v <> '00000000-0000-0000-0000-000000390f03' then raise exception 'FAIL T4 bus 2 has %, expected Ravi', v; end if;
  raise notice 'PASS T4 swaps save in either order';
end $$;

-- T5 a relief can be someone who works another bus that day; the other relief rules stay.
do $$ begin
  -- Ravi is conductor on bus 2 and relieves Arul on bus 1 from trip 4.
  insert into public.day_crew_relief (organization_id, day, bus_id, duty, person_id, from_trip)
  values ('00000000-0000-0000-0000-00000000039a', public.today_ist() - 1, '00000000-0000-0000-0000-000000390b01', 'conductor', '00000000-0000-0000-0000-000000390f03', 4);
  -- Kannan drives bus 3 and relieves Murugan on bus 2.
  insert into public.day_crew_relief (organization_id, day, bus_id, duty, person_id)
  values ('00000000-0000-0000-0000-00000000039a', public.today_ist() - 1, '00000000-0000-0000-0000-000000390b02', 'driver', '00000000-0000-0000-0000-000000390f04');
  -- The starter still cannot relieve themselves.
  begin
    insert into public.day_crew_relief (organization_id, day, bus_id, duty, person_id)
    values ('00000000-0000-0000-0000-00000000039a', public.today_ist() - 1, '00000000-0000-0000-0000-000000390b02', 'conductor', '00000000-0000-0000-0000-000000390f03');
    raise exception 'FAIL T5 starter relieved themselves';
  exception when raise_exception then
    if sqlerrm like 'FAIL%' then raise; end if;
  end;
  -- A relief still needs a starter.
  begin
    delete from public.day_crew where bus_id = '00000000-0000-0000-0000-000000390b03' and day = public.today_ist() - 1 and duty = 'driver';
    insert into public.day_crew_relief (organization_id, day, bus_id, duty, person_id)
    values ('00000000-0000-0000-0000-00000000039a', public.today_ist() - 1, '00000000-0000-0000-0000-000000390b03', 'driver', '00000000-0000-0000-0000-000000390f01');
    raise exception 'FAIL T5 relief without a starter';
  exception when raise_exception then
    if sqlerrm like 'FAIL%' then raise; end if;
  end;
  raise notice 'PASS T5 relief from another bus allowed, starter and same-person rules kept';
end $$;

-- T6 with settlements on, a conductor on two buses settles each bus on its own.
reset role;
update public.organizations set require_conductor_settlement = true where id = '00000000-0000-0000-0000-00000000039a';
set local role authenticated;
select pg_temp.act_as('00000000-0000-0000-0000-0000000039a1');
do $$ declare v_text text; v_id uuid; n int; begin
  -- Ravi: conductor on bus 2, relief conductor on bus 1. Arul: conductor on bus 1.
  select string_agg(detail, ' | ' order by detail) into v_text
  from public.day_close_blockers('00000000-0000-0000-0000-00000000039a', public.today_ist() - 1)
  where code = 'settlement_missing';
  if v_text is distinct from 'TN 39 T 0001: Arul has not settled | TN 39 T 0001: Ravi has not settled | TN 39 T 0002: Ravi has not settled' then
    raise exception 'FAIL T6 blockers were: %', v_text;
  end if;

  v_id := public.save_conductor_settlement('00000000-0000-0000-0000-00000000039a', public.today_ist() - 1,
    '00000000-0000-0000-0000-000000390b02', '00000000-0000-0000-0000-000000390f03', 4000, 4000, 0, 0);
  perform public.approve_conductor_settlement(v_id);
  select count(*) into n
  from public.day_close_blockers('00000000-0000-0000-0000-00000000039a', public.today_ist() - 1)
  where detail like '%Ravi%';
  if n <> 1 then raise exception 'FAIL T6 Ravi has % blockers after settling bus 2, expected 1 (bus 1)', n; end if;

  v_id := public.save_conductor_settlement('00000000-0000-0000-0000-00000000039a', public.today_ist() - 1,
    '00000000-0000-0000-0000-000000390b01', '00000000-0000-0000-0000-000000390f03', 2000, 1800, 0, 0);
  perform public.approve_conductor_settlement(v_id, 200);
  select count(*) into n from public.conductor_settlements
  where person_id = '00000000-0000-0000-0000-000000390f03' and day = public.today_ist() - 1;
  if n <> 2 then raise exception 'FAIL T6 Ravi has % settlements, expected 2', n; end if;
  raise notice 'PASS T6 one settlement per bus for a conductor on two buses';
end $$;

rollback;
