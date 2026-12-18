-- Database checks for migration 0043 (bank types, several buses, description).
-- Runs inside one transaction and rolls back. Run with scripts/test-db.sh
-- against a local or test database with migrations 0001 to 0043 (never
-- production). All names, amounts and references here are made up.
\set ON_ERROR_STOP 1
\set QUIET 1
set client_min_messages = notice;
begin;

create function pg_temp.act_as(p_user uuid) returns void language sql as $$
  select set_config('request.jwt.claim.sub', coalesce(p_user::text, ''), true),
         set_config('request.jwt.claims', json_build_object('sub', p_user, 'role', 'authenticated')::text, true);
$$;

insert into auth.users (id, email, raw_app_meta_data, raw_user_meta_data) values
  ('00000000-0000-0000-0000-0000000043f2', 'reviewer@a43.test', '{}', '{}'),
  ('00000000-0000-0000-0000-0000000043b1', 'reviewer@b43.test', '{}', '{}');

insert into public.organizations (id, name, bus_types) values
  ('00000000-0000-0000-0000-00000000043a', 'Company A43', array['town']),
  ('00000000-0000-0000-0000-00000000043b', 'Company B43', array['town']);

insert into public.buses (id, organization_id, registration_number, route_label, bus_type) values
  ('00000000-0000-0000-0000-000000043b01', '00000000-0000-0000-0000-00000000043a', 'TN 43 T 0001', 'Town', 'town'),
  ('00000000-0000-0000-0000-000000043b02', '00000000-0000-0000-0000-00000000043a', 'TN 43 T 0002', 'Town', 'town'),
  ('00000000-0000-0000-0000-000000043b09', '00000000-0000-0000-0000-00000000043b', 'TN 43 B 0009', 'B', 'town');

insert into public.organization_members (organization_id, user_id, role, module) values
  ('00000000-0000-0000-0000-00000000043a', '00000000-0000-0000-0000-0000000043f2', 'admin', null),
  ('00000000-0000-0000-0000-00000000043b', '00000000-0000-0000-0000-0000000043b1', 'admin', null);

insert into public.bank_alert_settings (organization_id, reviewers) values
  ('00000000-0000-0000-0000-00000000043a', array['00000000-0000-0000-0000-0000000043f2']::uuid[]),
  ('00000000-0000-0000-0000-00000000043b', array['00000000-0000-0000-0000-0000000043b1']::uuid[]);
insert into public.bank_accounts (organization_id, bank, account_ref, card_refs) values
  ('00000000-0000-0000-0000-00000000043a', 'kvb', '1111', '{}');

insert into public.bank_transactions (id, organization_id, mail_id, source, kind, direction, account_ref, amount_paise, occurred_at, description) values
  ('00000000-0000-0000-0000-000000043c01', '00000000-0000-0000-0000-00000000043a', 'm43-1', 'kvb', 'account_debit', 'debit', '1111', 120000, '2026-12-10T10:00:00+05:30', 'A/c X1111 Debited INR 1200.00');

set local role authenticated;

-- T1: a spend can be tagged with no bus, or with several of the company's buses.
select pg_temp.act_as('00000000-0000-0000-0000-0000000043f2');
update public.bank_transactions set status = 'tagged', tag = 'bus', category = 'laundry_curtains', bus_ids = '{}'
 where id = '00000000-0000-0000-0000-000000043c01';
update public.bank_transactions
   set bus_ids = array['00000000-0000-0000-0000-000000043b01', '00000000-0000-0000-0000-000000043b02']::uuid[]
 where id = '00000000-0000-0000-0000-000000043c01';
do $$ begin
  if (select cardinality(bus_ids) from public.bank_transactions where id = '00000000-0000-0000-0000-000000043c01') <> 2 then
    raise exception 'FAIL T1 two buses not saved';
  end if;
end $$;

-- T2: another company's bus is refused, in a row and in a rule.
do $$ begin
  update public.bank_transactions
     set bus_ids = array['00000000-0000-0000-0000-000000043b09']::uuid[]
   where id = '00000000-0000-0000-0000-000000043c01';
  raise exception 'FAIL T2 another company''s bus was saved';
exception when raise_exception then
  if sqlerrm like 'FAIL%' then raise; end if;
end $$;
do $$ begin
  insert into public.bank_payee_rules (organization_id, payee_key, tag, category, bus_ids)
  values ('00000000-0000-0000-0000-00000000043a', 'laundry shop', 'bus', 'laundry_linen',
          array['00000000-0000-0000-0000-000000043b09']::uuid[]);
  raise exception 'FAIL T2 a rule took another company''s bus';
exception when raise_exception then
  if sqlerrm like 'FAIL%' then raise; end if;
end $$;

-- T3: new tags and categories are taken; unknown ones are refused.
update public.bank_transactions set tag = 'other_income', category = null
 where id = '00000000-0000-0000-0000-000000043c01';
do $$ begin
  update public.bank_transactions set tag = 'bus', category = 'holiday'
   where id = '00000000-0000-0000-0000-000000043c01';
  raise exception 'FAIL T3 an unknown category was saved';
exception when check_violation then null;
end $$;

-- T4: another company's reviewer can't see or change the row.
select pg_temp.act_as('00000000-0000-0000-0000-0000000043b1');
do $$ begin
  if exists (select 1 from public.bank_transactions where id = '00000000-0000-0000-0000-000000043c01') then
    raise exception 'FAIL T4 another company read the row';
  end if;
end $$;

-- T5: a deleted bus drops out of the rows that listed it.
reset role;
update public.bank_transactions
   set bus_ids = array['00000000-0000-0000-0000-000000043b01', '00000000-0000-0000-0000-000000043b02']::uuid[]
 where id = '00000000-0000-0000-0000-000000043c01';
delete from public.buses where id = '00000000-0000-0000-0000-000000043b02';
do $$ begin
  if (select bus_ids from public.bank_transactions where id = '00000000-0000-0000-0000-000000043c01')
     <> array['00000000-0000-0000-0000-000000043b01']::uuid[] then
    raise exception 'FAIL T5 the deleted bus is still listed';
  end if;
end $$;

-- T6: the Gmail feed saves the description, into the key's company only.
insert into public.bank_feed_keys (organization_id, key_hash, key_hint)
values ('00000000-0000-0000-0000-00000000043a', public.bank_feed_hash('fobank_' || repeat('43', 32)), '4343');
set local role anon;
select public.bank_feed_save(
  'fobank_' || repeat('43', 32),
  jsonb_build_array(jsonb_build_object(
    'mail_id', 'm43-2', 'source', 'kvb', 'kind', 'account_debit', 'direction', 'debit',
    'account_ref', '1111', 'amount_paise', 50000, 'occurred_at', '2026-12-11T09:00:00+05:30',
    'organization_id', '00000000-0000-0000-0000-00000000043b',
    'description', 'A/c X1111 Debited INR 500.00')),
  '[]'::jsonb, '[]'::jsonb, now()) \gset
reset role;
do $$ begin
  if (select description from public.bank_transactions where mail_id = 'm43-2'
        and organization_id = '00000000-0000-0000-0000-00000000043a') <> 'A/c X1111 Debited INR 500.00' then
    raise exception 'FAIL T6 description not saved by the feed';
  end if;
  if exists (select 1 from public.bank_transactions where organization_id = '00000000-0000-0000-0000-00000000043b') then
    raise exception 'FAIL T6 the feed wrote into another company';
  end if;
end $$;

\echo 'PASS 0043 bank types, buses and description'
rollback;
