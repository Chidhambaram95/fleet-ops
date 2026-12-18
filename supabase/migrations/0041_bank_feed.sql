-- Bank alerts, stage 2: the automatic Gmail feed. Run after 0040. Safe to run
-- more than once.
--
-- A script in the company's own Gmail posts new bank alert mails to Fleetops
-- with that company's feed key. The key alone decides the company:
-- - The plain key is made here, shown once to the reviewer who asked for it,
--   and never stored. Only its SHA-256 hash is kept, so nobody can read it
--   back, super admins included.
-- - The feed functions below take the key, find the one company it belongs
--   to, and read or write only that company's bank rows. Nothing a caller
--   sends can name another company, and the existing checks still refuse a
--   bus or crew person of another company.
-- - Only a named reviewer of the company (0040) can make or switch off its
--   key. Its owners and admins can see that a key exists, its last four
--   characters and when it was last used. There is no super admin rule.
-- - One working key per company. Making a new key switches the old one off.
-- No mail body is stored, as in stage 1.

create table if not exists public.bank_feed_keys (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete cascade,
  -- Hex SHA-256 of the key. The key itself is never stored.
  key_hash text not null unique check (key_hash ~ '^[0-9a-f]{64}$'),
  -- Last four characters, so people can tell keys apart.
  key_hint text not null check (length(key_hint) = 4),
  created_by uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  last_used_at timestamptz,
  -- Arrival time of the newest mail the feed has sent.
  last_mail_at timestamptz,
  disabled_at timestamptz,
  disabled_by uuid references auth.users (id) on delete set null
);

create unique index if not exists bank_feed_keys_one_working
  on public.bank_feed_keys (organization_id)
  where disabled_at is null;

alter table public.bank_feed_keys enable row level security;
revoke all on public.bank_feed_keys from anon, authenticated;
-- Every column but the hash; changes only through the functions below.
grant select (
  id, organization_id, key_hint, created_by, created_at,
  last_used_at, last_mail_at, disabled_at, disabled_by
) on public.bank_feed_keys to authenticated;

drop policy if exists "Company owners and admins read" on public.bank_feed_keys;
create policy "Company owners and admins read" on public.bank_feed_keys
  for select to authenticated
  using (public.can_view_bank_alerts(organization_id));

-- Hex SHA-256 of a key (core sha256, no extension needed).
create or replace function public.bank_feed_hash(p_key text)
returns text
language sql
immutable
strict
set search_path = public
as $$
  select encode(sha256(convert_to(p_key, 'UTF8')), 'hex');
$$;

revoke all on function public.bank_feed_hash(text) from public, anon, authenticated;

-- The company of a working key, or null. Internal: not callable from the app.
create or replace function public.bank_feed_company(p_key text)
returns uuid
language sql
stable
security definer
set search_path = public
as $$
  select k.organization_id
  from public.bank_feed_keys as k
  where p_key ~ '^fobank_[0-9a-f]{64}$'
    and k.key_hash = public.bank_feed_hash(p_key)
    and k.disabled_at is null;
$$;

revoke all on function public.bank_feed_company(text) from public, anon, authenticated;

-- A reviewer makes a new key for their company. Returns the plain key once.
create or replace function public.bank_feed_create_key(org_id uuid)
returns text
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  new_key text;
begin
  if not public.can_review_bank_alerts(org_id) then
    raise exception 'Only a bank alerts reviewer of this company can make a feed key.';
  end if;
  if not public.org_in_good_standing(org_id) then
    raise exception 'This company is view-only until its bill is paid.';
  end if;

  update public.bank_feed_keys
     set disabled_at = now(), disabled_by = auth.uid()
   where organization_id = org_id and disabled_at is null;

  -- 256 random bits from two random UUIDs' 122 bits each, plus the clock.
  new_key := 'fobank_' || encode(sha256(convert_to(
    gen_random_uuid()::text || gen_random_uuid()::text || clock_timestamp()::text, 'UTF8')), 'hex');

  insert into public.bank_feed_keys (organization_id, key_hash, key_hint, created_by)
  values (org_id, public.bank_feed_hash(new_key), right(new_key, 4), auth.uid());

  return new_key;
end;
$$;

revoke all on function public.bank_feed_create_key(uuid) from public, anon;
grant execute on function public.bank_feed_create_key(uuid) to authenticated;

-- A reviewer switches off their company's key.
create or replace function public.bank_feed_disable_key(org_id uuid)
returns void
language plpgsql
volatile
security definer
set search_path = public
as $$
begin
  if not public.can_review_bank_alerts(org_id) then
    raise exception 'Only a bank alerts reviewer of this company can switch off the feed key.';
  end if;
  update public.bank_feed_keys
     set disabled_at = now(), disabled_by = auth.uid()
   where organization_id = org_id and disabled_at is null;
end;
$$;

revoke all on function public.bank_feed_disable_key(uuid) from public, anon;
grant execute on function public.bank_feed_disable_key(uuid) to authenticated;

-- What the feed needs to read a batch of mails for the key's company: its
-- settings, crew, crew days, logins' buses, payee rules, and the rows already
-- saved around the batch's dates. Null for a wrong or switched-off key.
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
        'payeeKey', r.payee_key, 'tag', r.tag, 'busId', r.bus_id,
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

-- Saves what the feed read, into the key's company only. Rows already saved
-- (same mail) are left alone. Returns how many rows and unreadable mails were
-- new. Raises for a wrong or switched-off key.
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

  -- organization_id is always the key's company; anything sent for it is ignored.
  -- Rows arrive as new; only a reviewer marks them tagged or ignored.
  with added as (
    insert into public.bank_transactions (
      organization_id, mail_id, source, kind, direction, account_ref, amount_paise,
      occurred_at, channel, reference, counterparty, counterparty_account, place,
      balance_after_paise, payee_key, suggested_crew_person_id, suggested_bus_id,
      tag, bus_id, category, crew_person_id
    )
    select
      org, r.mail_id, r.source, r.kind, r.direction, r.account_ref, r.amount_paise,
      r.occurred_at, coalesce(r.channel, 'other'), coalesce(r.reference, ''),
      coalesce(r.counterparty, ''), coalesce(r.counterparty_account, ''), coalesce(r.place, ''),
      r.balance_after_paise, coalesce(r.payee_key, ''), r.suggested_crew_person_id, r.suggested_bus_id,
      r.tag, r.bus_id, r.category, r.crew_person_id
    from jsonb_to_recordset(p_rows) as r (
      mail_id text, source text, kind text, direction text, account_ref text, amount_paise bigint,
      occurred_at timestamptz, channel text, reference text, counterparty text,
      counterparty_account text, place text, balance_after_paise bigint, payee_key text,
      suggested_crew_person_id uuid, suggested_bus_id uuid, tag text, bus_id uuid,
      category text, crew_person_id uuid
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
