-- Three held findings from the Branch2 test on 3 Dec 2026.
-- Run after 0037. Safe to run more than once.
--
-- 1. Swapping crew between two buses (M1). The "one bus per person per day"
--    check ran on each row as it was written, so a swap failed whatever the
--    order: the first row always met the other person still on the other bus.
--    The check now runs once, at the end of the save (a deferred constraint
--    trigger), and looks at the finished day. set_day_crew (0031) can swap
--    two people in one call. A save that really puts someone on two buses is
--    still refused, with the same message.
-- 2. Who can close a day (M2). close_day froze every module's entries, but a
--    manager limited to one module could call it. Now only admins and managers
--    of all modules can close a day (can_close_day), and only they see the
--    close blockers.
-- 3. Odometer readings on a closed day (L5). Readings now lock with their day,
--    like money entries (Tour buses stay open, as for money entries).

-- ---------------------------------------------------------------------------
-- 1. One bus per person per day, checked at the end of the save
-- ---------------------------------------------------------------------------

-- Fires after the save. The row may have changed or gone since the event was
-- queued, so it reads the row as it is now.
create or replace function public.check_day_crew_one_bus()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.day_crew;
begin
  select * into v_row from public.day_crew where id = new.id;
  if not found then
    return null;
  end if;
  if exists (
    select 1 from public.day_crew as c
    where c.day = v_row.day and c.person_id = v_row.person_id and c.bus_id <> v_row.bus_id
      and c.id <> v_row.id
  ) or exists (
    select 1 from public.day_crew_relief as r
    where r.day = v_row.day and r.person_id = v_row.person_id and r.bus_id <> v_row.bus_id
  ) then
    raise exception 'That person is already on another bus today.';
  end if;
  return null;
end;
$$;

drop trigger if exists day_crew_one_bus on public.day_crew;
create constraint trigger day_crew_one_bus
  after insert or update on public.day_crew
  deferrable initially deferred
  for each row execute function public.check_day_crew_one_bus();

-- ---------------------------------------------------------------------------
-- 2. Only admins and managers of all modules close a day
-- ---------------------------------------------------------------------------

-- True for the super admin, admins, and managers of all modules.
create or replace function public.can_close_day(p_org uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select public.is_super_admin()
    or (
      public.is_trip_editor(p_org)
      and (public.get_user_role(p_org) in ('owner', 'admin') or public.my_module(p_org) is null)
    );
$$;

revoke all on function public.can_close_day(uuid) from public, anon;
grant execute on function public.can_close_day(uuid) to authenticated, service_role;

-- Same as 0036 (the latest copy), but only for those who can close the day.
create or replace function public.day_close_blockers(p_org uuid, p_day date)
returns table (code text, bus_id uuid, detail text)
language sql
stable
security definer
set search_path = public
as $$
  select 'crew_missing'::text,
         m.bus_id,
         m.registration_number || ' (' || array_to_string(m.missing, ' and ') || ')'
  from public.town_day_crew_missing(p_org, p_day) as m
  where public.can_close_day(p_org)
  union all
  select case when s.id is null then 'settlement_missing' else 'settlement_pending' end,
         b.id,
         b.registration_number || ': ' || p.name
           || case when s.id is null then ' has not settled' else '''s settlement is waiting for approval' end
  from public.buses as b
  join public.organizations as o on o.id = b.organization_id
  join lateral (
    select c.person_id from public.day_crew as c
    where c.bus_id = b.id and c.day = p_day and c.duty = 'conductor'
    union
    select r.person_id from public.day_crew_relief as r
    where r.bus_id = b.id and r.day = p_day and r.duty = 'conductor'
  ) as crew on true
  join public.crew_people as p on p.id = crew.person_id
  left join public.conductor_settlements as s
    on s.bus_id = b.id and s.day = p_day and s.person_id = crew.person_id
  where b.organization_id = p_org
    and b.bus_type = 'town'
    and o.require_conductor_settlement
    and public.can_close_day(p_org)
    and exists (
      select 1 from public.daily_entries as e where e.bus_id = b.id and e.entry_date = p_day
    )
    and (s.id is null or s.status = 'draft');
$$;

revoke all on function public.day_close_blockers(uuid, date) from public, anon;
grant execute on function public.day_close_blockers(uuid, date) to authenticated;

-- Same as 0033, but a manager limited to one module is refused.
create or replace function public.close_day(p_org uuid, p_day date)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_blockers text;
begin
  if not public.is_trip_editor(p_org) then
    raise exception 'Only an admin or manager can close a day.';
  end if;
  if not public.can_close_day(p_org) then
    raise exception 'Only an admin or a manager of all modules can close a day.';
  end if;
  if p_day is null or p_day > public.today_ist() then
    raise exception 'You can close today or an earlier day.';
  end if;
  select string_agg(b.detail, ', ' order by b.detail)
  into v_blockers
  from public.day_close_blockers(p_org, p_day) as b;
  if v_blockers is not null then
    raise exception 'The day cannot be closed yet: %.', v_blockers;
  end if;
  insert into public.closed_days (organization_id, day)
  values (p_org, p_day)
  on conflict (organization_id, day) do nothing;
end;
$$;

revoke all on function public.close_day(uuid, date) from public, anon;
grant execute on function public.close_day(uuid, date) to authenticated;

-- ---------------------------------------------------------------------------
-- 3. Odometer readings lock with their day
-- ---------------------------------------------------------------------------

-- Same as 0036 (the latest copy), plus odometer_readings.
create or replace function public.freeze_key(p_table text, p_row jsonb, out k_day date, out k_trip uuid)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_trip public.trips;
begin
  if p_row is null then
    return;
  end if;
  case p_table
    when 'daily_entries' then
      if coalesce(public.bus_module((p_row ->> 'bus_id')::uuid), '') <> 'tour' then
        k_day := (p_row ->> 'entry_date')::date;
      end if;
    when 'odometer_readings' then
      if coalesce(public.bus_module((p_row ->> 'bus_id')::uuid), '') <> 'tour' then
        k_day := (p_row ->> 'reading_date')::date;
      end if;
    when 'day_crew', 'day_crew_relief', 'conductor_settlements' then
      k_day := (p_row ->> 'day')::date;
    when 'trips', 'trip_items' then
      if p_table = 'trips' then
        v_trip := jsonb_populate_record(null::public.trips, p_row);
      else
        select * into v_trip from public.trips where id = (p_row ->> 'trip_id')::uuid;
      end if;
      if v_trip.status = 'approved'
        and v_trip.approved_at is not null
        and coalesce(public.bus_module(v_trip.bus_id), '') <> 'tour'
      then
        k_day := (v_trip.approved_at at time zone 'Asia/Kolkata')::date;
        k_trip := v_trip.id;
      end if;
    when 'pump_statements' then
      if p_row ->> 'module' <> 'tour' then k_day := (p_row ->> 'statement_on')::date; end if;
    when 'pump_payments' then
      if p_row ->> 'module' <> 'tour' then k_day := (p_row ->> 'paid_on')::date; end if;
    when 'company_expenses' then
      k_day := (p_row ->> 'spent_on')::date;
    when 'salary_payments' then
      k_day := (p_row ->> 'paid_on')::date;
    when 'intercity_income' then
      k_day := (p_row ->> 'received_on')::date;
    else
      null;
  end case;
end;
$$;

drop trigger if exists guard_frozen on public.odometer_readings;
create trigger guard_frozen before insert or update or delete on public.odometer_readings
  for each row execute function public.guard_frozen_rows();

-- Keep the 0029 rights: trigger functions and internal helpers for nobody.
revoke execute on function public.check_day_crew_one_bus() from public, anon, authenticated;
revoke execute on function public.freeze_key(text, jsonb) from public, anon, authenticated;
grant execute on function public.check_day_crew_one_bus() to service_role;
grant execute on function public.freeze_key(text, jsonb) to service_role;
