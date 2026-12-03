-- Database checks for migration 0038. Runs inside one transaction and rolls
-- back, so it leaves no data behind. Run with scripts/test-db.sh against a
-- local or test database that has migrations 0001 to 0038 (never production).
\set ON_ERROR_STOP 1
\set QUIET 1
set client_min_messages = notice;
begin;

create function pg_temp.act_as(p_user uuid) returns void language sql as $$
  select set_config('request.jwt.claim.sub', coalesce(p_user::text, ''), true),
         set_config('request.jwt.claims', json_build_object('sub', p_user, 'role', 'authenticated')::text, true);
$$;

-- Company A: an admin, a manager of all modules, an Omni-only manager and a
-- crew login on town bus 1. Two Town buses and one Tour bus.
insert into auth.users (id, email, raw_app_meta_data, raw_user_meta_data) values
  ('00000000-0000-0000-0000-0000000038a1', 'admin@a38.test', '{}', '{}'),
  ('00000000-0000-0000-0000-0000000038e1', 'manager@a38.test', '{}', '{}'),
  ('00000000-0000-0000-0000-0000000038d1', 'omnimgr@a38.test', '{}', '{}'),
  ('00000000-0000-0000-0000-0000000038c1', 'crew@a38.test', '{}', '{}');

insert into public.organizations (id, name, bus_types) values
  ('00000000-0000-0000-0000-00000000038a', 'Company A38', array['town', 'omni', 'tour']);

insert into public.buses (id, organization_id, registration_number, route_label, bus_type) values
  ('00000000-0000-0000-0000-000000380b01', '00000000-0000-0000-0000-00000000038a', 'TN 38 T 0001', 'Town 1', 'town'),
  ('00000000-0000-0000-0000-000000380b02', '00000000-0000-0000-0000-00000000038a', 'TN 38 T 0002', 'Town 2', 'town'),
  ('00000000-0000-0000-0000-000000380b03', '00000000-0000-0000-0000-00000000038a', 'TN 38 R 0003', 'Tour', 'tour');

insert into public.organization_members (organization_id, user_id, role, module) values
  ('00000000-0000-0000-0000-00000000038a', '00000000-0000-0000-0000-0000000038a1', 'admin', null),
  ('00000000-0000-0000-0000-00000000038a', '00000000-0000-0000-0000-0000000038e1', 'manager', null),
  ('00000000-0000-0000-0000-00000000038a', '00000000-0000-0000-0000-0000000038d1', 'manager', 'omni'),
  ('00000000-0000-0000-0000-00000000038a', '00000000-0000-0000-0000-0000000038c1', 'crew', null);

insert into public.crew_assignments (organization_id, user_id, bus_id) values
  ('00000000-0000-0000-0000-00000000038a', '00000000-0000-0000-0000-0000000038c1', '00000000-0000-0000-0000-000000380b01');

insert into public.crew_people (id, organization_id, name, job, module, active) values
  ('00000000-0000-0000-0000-000000380f01', '00000000-0000-0000-0000-00000000038a', 'Arul', 'conductor', 'town', true),
  ('00000000-0000-0000-0000-000000380f02', '00000000-0000-0000-0000-00000000038a', 'Ravi', 'conductor', 'town', true),
  ('00000000-0000-0000-0000-000000380f03', '00000000-0000-0000-0000-00000000038a', 'Murugan', 'driver', 'town', true);

set local role authenticated;
\pset tuples_only on

-- W1 a swap of two conductors saves in one call, in either order.
select pg_temp.act_as('00000000-0000-0000-0000-0000000038a1');
do $$ declare v uuid; begin
  perform public.set_day_crew('00000000-0000-0000-0000-00000000038a', public.today_ist() - 1, jsonb_build_array(
    jsonb_build_object('bus_id', '00000000-0000-0000-0000-000000380b01', 'duty', 'conductor', 'person_id', '00000000-0000-0000-0000-000000380f01'),
    jsonb_build_object('bus_id', '00000000-0000-0000-0000-000000380b02', 'duty', 'conductor', 'person_id', '00000000-0000-0000-0000-000000380f02')));
  set constraints public.day_crew_one_bus immediate;
  set constraints public.day_crew_one_bus deferred;

  perform public.set_day_crew('00000000-0000-0000-0000-00000000038a', public.today_ist() - 1, jsonb_build_array(
    jsonb_build_object('bus_id', '00000000-0000-0000-0000-000000380b01', 'duty', 'conductor', 'person_id', '00000000-0000-0000-0000-000000380f02'),
    jsonb_build_object('bus_id', '00000000-0000-0000-0000-000000380b02', 'duty', 'conductor', 'person_id', '00000000-0000-0000-0000-000000380f01')));
  set constraints public.day_crew_one_bus immediate;
  set constraints public.day_crew_one_bus deferred;
  select person_id into v from public.day_crew
  where bus_id = '00000000-0000-0000-0000-000000380b01' and day = public.today_ist() - 1 and duty = 'conductor';
  if v <> '00000000-0000-0000-0000-000000380f02' then raise exception 'FAIL W1 bus 1 has %, expected Ravi', v; end if;

  -- Back again, the other bus first.
  perform public.set_day_crew('00000000-0000-0000-0000-00000000038a', public.today_ist() - 1, jsonb_build_array(
    jsonb_build_object('bus_id', '00000000-0000-0000-0000-000000380b02', 'duty', 'conductor', 'person_id', '00000000-0000-0000-0000-000000380f02'),
    jsonb_build_object('bus_id', '00000000-0000-0000-0000-000000380b01', 'duty', 'conductor', 'person_id', '00000000-0000-0000-0000-000000380f01')));
  set constraints public.day_crew_one_bus immediate;
  set constraints public.day_crew_one_bus deferred;
  select person_id into v from public.day_crew
  where bus_id = '00000000-0000-0000-0000-000000380b01' and day = public.today_ist() - 1 and duty = 'conductor';
  if v <> '00000000-0000-0000-0000-000000380f01' then raise exception 'FAIL W1 bus 1 has %, expected Arul', v; end if;
  raise notice 'PASS W1 swapping two conductors works in either order';
end $$;

-- W2 a save that leaves someone on two buses is still refused.
do $$ begin
  begin
    perform public.set_day_crew('00000000-0000-0000-0000-00000000038a', public.today_ist() - 1, jsonb_build_array(
      jsonb_build_object('bus_id', '00000000-0000-0000-0000-000000380b02', 'duty', 'conductor', 'person_id', '00000000-0000-0000-0000-000000380f01')));
    set constraints public.day_crew_one_bus immediate;
    raise exception 'FAIL W2 Arul saved on two buses';
  exception when raise_exception then
    if sqlerrm like 'FAIL%' then raise; end if;
    if sqlerrm <> 'That person is already on another bus today.' then raise exception 'FAIL W2 message: %', sqlerrm; end if;
  end;
  set constraints public.day_crew_one_bus deferred;
  raise notice 'PASS W2 one person on two buses is refused';
end $$;

-- C1 an Omni-only manager cannot close a day and sees no blockers.
select pg_temp.act_as('00000000-0000-0000-0000-0000000038d1');
do $$ declare n int; begin
  begin
    perform public.close_day('00000000-0000-0000-0000-00000000038a', public.today_ist() - 2);
    raise exception 'FAIL C1 Omni-only manager closed a day';
  exception when raise_exception then
    if sqlerrm like 'FAIL%' then raise; end if;
  end;
  select count(*) into n from public.day_close_blockers('00000000-0000-0000-0000-00000000038a', public.today_ist());
  if n <> 0 then raise exception 'FAIL C1 Omni-only manager saw % blockers', n; end if;
  raise notice 'PASS C1 Omni-only manager cannot close a day';
end $$;

-- C2 a manager of all modules can close a day.
select pg_temp.act_as('00000000-0000-0000-0000-0000000038e1');
do $$ begin
  perform public.close_day('00000000-0000-0000-0000-00000000038a', public.today_ist() - 2);
  if not exists (select 1 from public.closed_days where organization_id = '00000000-0000-0000-0000-00000000038a' and day = public.today_ist() - 2) then
    raise exception 'FAIL C2 day not closed';
  end if;
  raise notice 'PASS C2 manager of all modules can close a day';
end $$;

-- O1 crew save an odometer reading on an open day; on a closed day it is refused.
select pg_temp.act_as('00000000-0000-0000-0000-0000000038c1');
do $$ begin
  insert into public.odometer_readings (organization_id, bus_id, odometer_km)
  values ('00000000-0000-0000-0000-00000000038a', '00000000-0000-0000-0000-000000380b01', 1000);
  raise notice 'PASS O1a crew save the odometer on an open day';
end $$;

select pg_temp.act_as('00000000-0000-0000-0000-0000000038a1');
do $$ begin
  perform public.close_day('00000000-0000-0000-0000-00000000038a', public.today_ist());
end $$;

select pg_temp.act_as('00000000-0000-0000-0000-0000000038c1');
do $$ begin
  begin
    insert into public.odometer_readings (organization_id, bus_id, odometer_km)
    values ('00000000-0000-0000-0000-00000000038a', '00000000-0000-0000-0000-000000380b01', 1100);
    raise exception 'FAIL O1 crew saved the odometer on a closed day';
  exception when raise_exception then
    if sqlerrm like 'FAIL%' then raise; end if;
    if sqlerrm not like 'This day is closed%' then raise exception 'FAIL O1 message: %', sqlerrm; end if;
  end;
  raise notice 'PASS O1 odometer refused on a closed day';
end $$;

-- O2 a Tour bus reading is not locked, as for money entries.
select pg_temp.act_as('00000000-0000-0000-0000-0000000038a1');
do $$ begin
  insert into public.odometer_readings (organization_id, bus_id, odometer_km)
  values ('00000000-0000-0000-0000-00000000038a', '00000000-0000-0000-0000-000000380b03', 500);
  raise notice 'PASS O2 Tour bus reading saved on a closed day';
end $$;

rollback;
