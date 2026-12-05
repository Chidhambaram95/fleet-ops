-- Crew may work two buses on one day.
-- Run after 0038. Safe to run more than once.
--
-- 0035 kept each person on one bus a day, and 0038 moved that check to the
-- end of the save. The owner has since said that drivers, conductors and
-- cleaners can all work more than one bus on the same day (for example a
-- morning shift on one bus and an evening shift on another). So:
--
-- 1. The day_crew_one_bus trigger and its function are dropped. day_crew
--    still holds one person per bus, duty and day (its unique key), and
--    check_day_crew (0023) still checks company, Town crew, left and future
--    days.
-- 2. Relief crew (day_crew_relief) loses the same cross-bus check. A relief
--    still needs a starter on that bus and duty, and must be a different
--    person from the starter.
--
-- Nothing else changes. Conductor settlements are already kept per bus, day
-- and person, so a conductor on two buses settles each bus separately, and
-- the close-day blockers name each bus.

-- 1. day_crew: no more one-bus rule.
drop trigger if exists day_crew_one_bus on public.day_crew;
drop function if exists public.check_day_crew_one_bus();

-- 2. Relief crew: same as 0035, without the "already on another bus" check.
create or replace function public.check_day_crew_relief()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_primary uuid;
begin
  if not exists (
    select 1 from public.buses as b
    where b.id = new.bus_id and b.organization_id = new.organization_id and b.bus_type = 'town'
  ) then
    raise exception 'Relief crew is kept for Town buses of this company only.';
  end if;
  if not exists (
    select 1 from public.crew_people as p
    where p.id = new.person_id and p.organization_id = new.organization_id and p.module = 'town'
  ) then
    raise exception 'That person is not in this company''s Town crew.';
  end if;
  if tg_op = 'INSERT' or new.person_id <> old.person_id then
    if not exists (select 1 from public.crew_people where id = new.person_id and active) then
      raise exception 'That person has left. Pick someone who still works here.';
    end if;
  end if;
  if new.day > public.today_ist() then
    raise exception 'You can set relief crew for today or an earlier day.';
  end if;

  -- There must be someone to relieve.
  select c.person_id into v_primary
  from public.day_crew as c
  where c.bus_id = new.bus_id and c.day = new.day and c.duty = new.duty;
  if v_primary is null then
    raise exception 'Set who started this duty on the bus first, then add the relief.';
  end if;
  if v_primary = new.person_id then
    raise exception 'The relief must be a different person from the one who started.';
  end if;

  new.updated_at := now();
  return new;
end;
$$;

-- Keep the 0029 rights: trigger functions for nobody.
revoke execute on function public.check_day_crew_relief() from public, anon, authenticated;
grant execute on function public.check_day_crew_relief() to service_role;
