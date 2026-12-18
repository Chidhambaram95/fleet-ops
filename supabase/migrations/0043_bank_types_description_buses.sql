-- Bank alerts: richer tagging.
--
-- 1. One list of types. A spend is tagged with its type as the category
--    (fuel, laundry, tyres, mechanic …); the vehicle is optional on every
--    type, so the old "a bus cost names its bus" rule goes.
-- 2. A spend can be for several buses (bus_ids), like company costs. The old
--    single bus_id column is copied in and no longer written by the app.
-- 3. Money in can be tagged "Other income".
-- 4. Each transaction keeps the bank's own sentence as its description, with
--    long numbers already cut to their last four by the reader.
--
-- Safe to run more than once. Each company's rows stay its own: the same row level security as 0040, and
-- every listed bus must belong to the row's company.

alter table public.bank_transactions
  add column if not exists description text not null default ''
    check (length(description) <= 500);

alter table public.bank_transactions
  add column if not exists bus_ids uuid[] not null default '{}';
alter table public.bank_payee_rules
  add column if not exists bus_ids uuid[] not null default '{}';

update public.bank_transactions
   set bus_ids = array[bus_id]
 where bus_id is not null and bus_ids = '{}';
update public.bank_payee_rules
   set bus_ids = array[bus_id]
 where bus_id is not null and bus_ids = '{}';

-- Replace the tag and category checks, and drop "a bus spend names its bus".
do $$
declare
  t text;
  c record;
begin
  foreach t in array array['bank_transactions', 'bank_payee_rules']
  loop
    for c in
      select con.conname, pg_get_constraintdef(con.oid) as def
      from pg_constraint as con
      where con.conrelid = format('public.%I', t)::regclass
        and con.contype = 'c'
    loop
      if c.def ilike '%category%'
         or (c.def ilike '%tag%' and c.def ilike '%intercity_income%')
         or (c.def ilike '%''bus''%' and c.def ilike '%bus_id IS NOT NULL%') then
        execute format('alter table public.%I drop constraint %I', t, c.conname);
      end if;
    end loop;

    execute format($f$
      alter table public.%I add constraint %I check (tag in (
        'bus', 'company', 'salary', 'personal', 'own_transfer', 'fuel_topup',
        'intercity_income', 'other_income'
      ))$f$, t, t || '_tag_check');

    execute format($f$
      alter table public.%I add constraint %I check (category in (
        'fuel', 'laundry_linen', 'laundry_curtains', 'new_tyre', 'tyre_retread',
        'air_check', 'mechanic', 'electrical', 'spare_parts', 'breakdown',
        'fastag_toll', 'parking', 'oil_change', 'battery', 'body_paint',
        'ac_service', 'passenger_supplies', 'crew_food', 'fines', 'permit_tax',
        'insurance', 'loan_emi', 'gps_fee', 'platform_commission', 'office',
        'accident_repair', 'manager_salary', 'auditor', 'bank_fees', 'other',
        'workshop', 'new_purchase'
      ))$f$, t, t || '_category_check');

    execute format('alter table public.%I drop constraint if exists %I', t, t || '_bus_ids_size');
    execute format(
      'alter table public.%I add constraint %I check (cardinality(bus_ids) <= 200)',
      t, t || '_bus_ids_size');
  end loop;
end;
$$;

-- A transaction or rule may only point at buses and crew of its own company
-- (now including every bus in bus_ids).
create or replace function public.check_bank_refs()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  bus_ids uuid[];
  person_ids uuid[];
begin
  if tg_table_name = 'bank_transactions' then
    bus_ids := array[new.bus_id, new.suggested_bus_id] || coalesce(new.bus_ids, '{}');
    person_ids := array[new.crew_person_id, new.suggested_crew_person_id];
  else
    bus_ids := array[new.bus_id] || coalesce(new.bus_ids, '{}');
    person_ids := array[new.crew_person_id];
  end if;

  if exists (
    select 1 from unnest(bus_ids) as b(id)
    where b.id is not null
      and not exists (
        select 1 from public.buses as bus
        where bus.id = b.id and bus.organization_id = new.organization_id
      )
  ) then
    raise exception 'That bus is not in this company.';
  end if;

  if exists (
    select 1 from unnest(person_ids) as p(id)
    where p.id is not null
      and not exists (
        select 1 from public.crew_people as person
        where person.id = p.id and person.organization_id = new.organization_id
      )
  ) then
    raise exception 'That person is not in this company.';
  end if;

  return new;
end;
$$;

revoke all on function public.check_bank_refs() from public, anon, authenticated;

-- A deleted bus drops out of the bank rows and rules that listed it.
create or replace function public.remove_bus_from_bank_lists()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  update public.bank_transactions
     set bus_ids = array_remove(bus_ids, old.id)
   where organization_id = old.organization_id and old.id = any(bus_ids);
  update public.bank_payee_rules
     set bus_ids = array_remove(bus_ids, old.id)
   where organization_id = old.organization_id and old.id = any(bus_ids);
  return old;
end;
$$;

revoke all on function public.remove_bus_from_bank_lists() from public, anon, authenticated;

drop trigger if exists buses_remove_from_bank_lists on public.buses;
create trigger buses_remove_from_bank_lists
  after delete on public.buses
  for each row execute function public.remove_bus_from_bank_lists();

-- The Gmail feed saves the description too. Same rules as 0041: the company
-- is always the key's, and rows arrive as "new".
create or replace function public.bank_feed_save(
  p_key text,
  p_rows jsonb,
  p_payee_updates jsonb,
  p_unreadable jsonb,
  p_last_mail_at timestamptz
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  org uuid := public.bank_feed_company(p_key);
  saved_rows integer := 0;
  saved_unreadable integer := 0;
  item jsonb;
begin
  if org is null then
    raise exception 'Feed key not recognised.' using errcode = '28000';
  end if;
  if not public.org_in_good_standing(org) then
    raise exception 'This company is view-only until its bill is paid.';
  end if;
  if not exists (select 1 from public.bank_alert_settings where organization_id = org) then
    raise exception 'Bank alerts are not set up for this company.';
  end if;
  p_rows := coalesce(p_rows, '[]'::jsonb);
  p_payee_updates := coalesce(p_payee_updates, '[]'::jsonb);
  p_unreadable := coalesce(p_unreadable, '[]'::jsonb);
  if jsonb_typeof(p_rows) <> 'array' or jsonb_typeof(p_payee_updates) <> 'array'
     or jsonb_typeof(p_unreadable) <> 'array' then
    raise exception 'Rows must be lists.';
  end if;
  if jsonb_array_length(p_rows) + jsonb_array_length(p_payee_updates)
     + jsonb_array_length(p_unreadable) > 300 then
    raise exception 'Send at most 300 rows at a time.';
  end if;

  with added as (
    insert into public.bank_transactions (
      organization_id, mail_id, source, kind, direction, account_ref, amount_paise,
      occurred_at, channel, reference, counterparty, counterparty_account, place,
      balance_after_paise, payee_key, suggested_crew_person_id, suggested_bus_id,
      tag, bus_ids, category, crew_person_id, description
    )
    select
      org, r.mail_id, r.source, r.kind, r.direction, r.account_ref, r.amount_paise,
      r.occurred_at, coalesce(r.channel, 'other'), coalesce(r.reference, ''),
      coalesce(r.counterparty, ''), coalesce(r.counterparty_account, ''), coalesce(r.place, ''),
      r.balance_after_paise, coalesce(r.payee_key, ''), r.suggested_crew_person_id, r.suggested_bus_id,
      r.tag, coalesce(r.bus_ids, '{}'), r.category, r.crew_person_id, left(coalesce(r.description, ''), 500)
    from jsonb_to_recordset(p_rows) as r (
      mail_id text, source text, kind text, direction text, account_ref text, amount_paise bigint,
      occurred_at timestamptz, channel text, reference text, counterparty text,
      counterparty_account text, place text, balance_after_paise bigint, payee_key text,
      suggested_crew_person_id uuid, suggested_bus_id uuid, tag text, bus_ids uuid[],
      category text, crew_person_id uuid, description text
    )
    on conflict (organization_id, mail_id) do nothing
    returning 1
  )
  select count(*) into saved_rows from added;

  for item in select * from jsonb_array_elements(p_payee_updates)
  loop
    update public.bank_transactions
       set counterparty = coalesce(item ->> 'counterparty', counterparty),
           payee_key = coalesce(item ->> 'payee_key', payee_key)
     where organization_id = org
       and id = (item ->> 'id')::uuid;
  end loop;

  with added as (
    insert into public.bank_unreadable_mails (organization_id, mail_id, sender, subject, received_at)
    select org, u.mail_id, coalesce(u.sender, ''), coalesce(u.subject, ''), u.received_at
    from jsonb_to_recordset(p_unreadable) as u (
      mail_id text, sender text, subject text, received_at timestamptz
    )
    on conflict (organization_id, mail_id) do nothing
    returning 1
  )
  select count(*) into saved_unreadable from added;

  update public.bank_feed_keys
     set last_used_at = now(),
         last_mail_at = greatest(last_mail_at, p_last_mail_at)
   where organization_id = org and disabled_at is null;

  return jsonb_build_object('saved', saved_rows, 'unreadable', saved_unreadable);
end;
$$;

revoke all on function public.bank_feed_save(text, jsonb, jsonb, jsonb, timestamptz) from public, authenticated;
grant execute on function public.bank_feed_save(text, jsonb, jsonb, jsonb, timestamptz) to anon;

-- The feed context hands out each payee rule's buses as a list (busIds).
create or replace function public.bank_feed_context(p_key text, p_from date, p_to date)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  org uuid := public.bank_feed_company(p_key);
  first_day date := least(p_from, p_to);
  last_day date := greatest(p_from, p_to);
begin
  if org is null or p_from is null or p_to is null then
    return null;
  end if;
  if last_day - first_day > 400 then
    raise exception 'Send mails from at most 400 days at a time.';
  end if;

  return jsonb_build_object(
    'settings', (
      select jsonb_build_object(
        'readFrom', coalesce(s.read_from::text, ''),
        'intercityPayers', to_jsonb(coalesce(s.intercity_payers, '{}')),
        'ownAccounts', coalesce((
          select jsonb_agg(a.account_ref order by a.account_ref)
          from public.bank_accounts as a
          where a.organization_id = org and a.tracked and a.bank = 'kvb'
        ), '[]'::jsonb),
        'hdfcAccounts', coalesce((
          select jsonb_agg(a.account_ref order by a.account_ref)
          from public.bank_accounts as a
          where a.organization_id = org and a.tracked and a.bank = 'hdfc'
        ), '[]'::jsonb),
        'hpclTracked', exists (
          select 1 from public.bank_accounts as a
          where a.organization_id = org and a.tracked and a.bank = 'hpcl'
        ),
        'cardAccounts', coalesce((
          select jsonb_object_agg(card, a.account_ref)
          from public.bank_accounts as a, unnest(a.card_refs) as card
          where a.organization_id = org and a.tracked
        ), '{}'::jsonb)
      )
      from (select org as organization_id) as o
      left join public.bank_alert_settings as s on s.organization_id = o.organization_id
    ),
    'configured', exists (select 1 from public.bank_alert_settings where organization_id = org),
    'crew', coalesce((
      select jsonb_agg(jsonb_build_object('id', p.id, 'name', p.name) order by p.name)
      from public.crew_people as p
      where p.organization_id = org
    ), '[]'::jsonb),
    'crewDays', coalesce((
      select jsonb_agg(jsonb_build_object('personId', d.person_id, 'busId', d.bus_id, 'day', d.day))
      from public.day_crew as d
      where d.organization_id = org
        and d.day between first_day - 40 and last_day
    ), '[]'::jsonb),
    'loginBus', coalesce((
      select jsonb_object_agg(p.id, (
        select ca.bus_id from public.crew_assignments as ca
        where ca.organization_id = org and ca.user_id = p.user_id
        order by ca.created_at desc
        limit 1
      ))
      from public.crew_people as p
      where p.organization_id = org and p.user_id is not null
    ), '{}'::jsonb),
    'rules', coalesce((
      select jsonb_agg(jsonb_build_object(
        'payeeKey', r.payee_key, 'tag', r.tag, 'busIds', to_jsonb(r.bus_ids),
        'category', r.category, 'crewPersonId', r.crew_person_id))
      from public.bank_payee_rules as r
      where r.organization_id = org
    ), '[]'::jsonb),
    'saved', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', t.id, 'mailId', t.mail_id, 'reference', t.reference,
        'counterparty', t.counterparty, 'source', t.source,
        'accountRef', t.account_ref, 'amountPaise', t.amount_paise,
        'occurredAt', t.occurred_at))
      from public.bank_transactions as t
      where t.organization_id = org
        and t.occurred_at >= (first_day - 3)::timestamp at time zone 'Asia/Kolkata'
        and t.occurred_at < (last_day + 4)::timestamp at time zone 'Asia/Kolkata'
    ), '[]'::jsonb),
    'savedUnreadable', coalesce((
      select jsonb_agg(u.mail_id)
      from public.bank_unreadable_mails as u
      where u.organization_id = org
        and u.received_at >= (first_day - 3)::timestamp at time zone 'Asia/Kolkata'
        and u.received_at < (last_day + 4)::timestamp at time zone 'Asia/Kolkata'
    ), '[]'::jsonb)
  );
end;
$$;

-- The feed has no login, so only these two functions are open to anon. A
-- wrong key gets nothing. Signed-in users do not need them.
revoke all on function public.bank_feed_context(text, date, date) from public, authenticated;
grant execute on function public.bank_feed_context(text, date, date) to anon;
