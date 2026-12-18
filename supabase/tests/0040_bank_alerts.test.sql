-- Database checks for migration 0040. Runs inside one transaction and rolls
-- back, so it leaves no data behind. Run with scripts/test-db.sh against a
-- local or test database that has migrations 0001 to 0040 (never production).
-- All names, amounts and references here are made up.
\set ON_ERROR_STOP 1
\set QUIET 1
set client_min_messages = notice;
begin;

create function pg_temp.act_as(p_user uuid) returns void language sql as $$
  select set_config('request.jwt.claim.sub', coalesce(p_user::text, ''), true),
         set_config('request.jwt.claims', json_build_object('sub', p_user, 'role', 'authenticated')::text, true);
$$;

-- Company A: a reviewer who is both a super admin and an admin of A, a second
-- admin who only views, a manager and a crew login. Company B: an admin.
-- A super admin who is in no company.
insert into auth.users (id, email, raw_app_meta_data, raw_user_meta_data) values
  ('00000000-0000-0000-0000-0000000040f1', 'super@x40.test', '{}', '{}'),
  ('00000000-0000-0000-0000-0000000040f2', 'reviewer@a40.test', '{}', '{}'),
  ('00000000-0000-0000-0000-0000000040a1', 'admin@a40.test', '{}', '{}'),
  ('00000000-0000-0000-0000-0000000040d1', 'manager@a40.test', '{}', '{}'),
  ('00000000-0000-0000-0000-0000000040c1', 'crew@a40.test', '{}', '{}'),
  ('00000000-0000-0000-0000-0000000040b1', 'admin@b40.test', '{}', '{}');

insert into public.super_admins (user_id) values
  ('00000000-0000-0000-0000-0000000040f1'), ('00000000-0000-0000-0000-0000000040f2');

insert into public.organizations (id, name, bus_types) values
  ('00000000-0000-0000-0000-00000000040a', 'Company A40', array['town']),
  ('00000000-0000-0000-0000-00000000040b', 'Company B40', array['town']);

insert into public.buses (id, organization_id, registration_number, route_label, bus_type) values
  ('00000000-0000-0000-0000-000000040b01', '00000000-0000-0000-0000-00000000040a', 'TN 40 T 0001', 'Town', 'town'),
  ('00000000-0000-0000-0000-000000040b09', '00000000-0000-0000-0000-00000000040b', 'TN 40 B 0009', 'B', 'town');

insert into public.crew_people (id, organization_id, name, job) values
  ('00000000-0000-0000-0000-000000040e01', '00000000-0000-0000-0000-00000000040a', 'Driver One', 'driver'),
  ('00000000-0000-0000-0000-000000040e09', '00000000-0000-0000-0000-00000000040b', 'Driver Nine', 'driver');

insert into public.organization_members (organization_id, user_id, role, module) values
  ('00000000-0000-0000-0000-00000000040a', '00000000-0000-0000-0000-0000000040f2', 'admin', null),
  ('00000000-0000-0000-0000-00000000040a', '00000000-0000-0000-0000-0000000040a1', 'admin', null),
  ('00000000-0000-0000-0000-00000000040a', '00000000-0000-0000-0000-0000000040d1', 'manager', null),
  ('00000000-0000-0000-0000-00000000040a', '00000000-0000-0000-0000-0000000040c1', 'crew', null),
  ('00000000-0000-0000-0000-00000000040b', '00000000-0000-0000-0000-0000000040b1', 'admin', null);

-- The reviewer list is set from the database, not the app.
insert into public.bank_alert_settings (organization_id, intercity_payers, reviewers) values
  ('00000000-0000-0000-0000-00000000040a', array['PAYER CO'], array['00000000-0000-0000-0000-0000000040f2']::uuid[]),
  ('00000000-0000-0000-0000-00000000040b', '{}', array['00000000-0000-0000-0000-0000000040b1']::uuid[]);

set local role authenticated;

-- ---------------------------------------------------------------------------
-- S1: the reviewer sets up accounts and reads in transactions.
-- ---------------------------------------------------------------------------
select pg_temp.act_as('00000000-0000-0000-0000-0000000040f2');
do $$ begin
  insert into public.bank_accounts (organization_id, bank, account_ref, label, card_refs) values
    ('00000000-0000-0000-0000-00000000040a', 'kvb', '1111', 'Current account', array['2222']),
    ('00000000-0000-0000-0000-00000000040a', 'hpcl', 'HPCL', 'Fuel wallet', '{}');
  begin
    update public.bank_alert_settings set reviewers = reviewers || '00000000-0000-0000-0000-0000000040a1'::uuid
    where organization_id = '00000000-0000-0000-0000-00000000040a';
    raise exception 'FAIL S1 the app should not change the reviewer list';
  exception when insufficient_privilege then null;
  end;

  insert into public.bank_transactions (
    id, organization_id, mail_id, source, kind, direction, account_ref, amount_paise,
    occurred_at, channel, reference, counterparty, payee_key, balance_after_paise,
    suggested_crew_person_id, suggested_bus_id)
  values
    ('00000000-0000-0000-0000-0000000401a1', '00000000-0000-0000-0000-00000000040a', 'mail-1', 'kvb',
     'account_debit', 'debit', '1111', 500000, '2026-12-14 18:00+05:30', 'neft', 'REF1', 'Driver One',
     'driver one', 1000000, '00000000-0000-0000-0000-000000040e01', '00000000-0000-0000-0000-000000040b01'),
    ('00000000-0000-0000-0000-0000000401a2', '00000000-0000-0000-0000-00000000040a', 'mail-2', 'kvb',
     'card_debit', 'debit', '1111', 300000, '2026-12-15 12:00+05:30', 'card', 'REF2', 'Some Shop',
     'some shop', 700000, null, null);

  begin
    insert into public.bank_transactions (organization_id, mail_id, source, kind, direction, account_ref, amount_paise, occurred_at)
    values ('00000000-0000-0000-0000-00000000040a', 'mail-1', 'kvb', 'account_debit', 'debit', '1111', 100, now());
    raise exception 'FAIL S1 the same mail should not be read twice';
  exception when unique_violation then null;
  end;
  begin
    insert into public.bank_transactions (organization_id, mail_id, source, kind, direction, account_ref, amount_paise, occurred_at)
    values ('00000000-0000-0000-0000-00000000040a', 'mail-3', 'kvb', 'account_debit', 'debit', '1111', 0, now());
    raise exception 'FAIL S1 a zero amount should be refused';
  exception when check_violation then null;
  end;
  begin
    insert into public.bank_accounts (organization_id, bank, account_ref) values
      ('00000000-0000-0000-0000-00000000040a', 'kvb', '123456789');
    raise exception 'FAIL S1 a full account number should be refused';
  exception when check_violation then null;
  end;
  raise notice 'PASS S1 the reviewer adds accounts and transactions; repeats, zero amounts and full account numbers refused; reviewer list not changeable from the app';
end $$;

-- ---------------------------------------------------------------------------
-- S2: the reviewer reviews. Tags must be complete and stay in the company.
-- ---------------------------------------------------------------------------
do $$ begin
  begin
    update public.bank_transactions set status = 'tagged' where id = '00000000-0000-0000-0000-0000000401a1';
    raise exception 'FAIL S2 a tagged row needs a tag';
  exception when check_violation then null;
  end;
  -- Since 0043 the bus is optional on every spend.
  update public.bank_transactions set status = 'tagged', tag = 'bus' where id = '00000000-0000-0000-0000-0000000401a2';
  update public.bank_transactions set status = 'new', tag = null where id = '00000000-0000-0000-0000-0000000401a2';
  begin
    update public.bank_transactions set status = 'tagged', tag = 'bus', bus_id = '00000000-0000-0000-0000-000000040b09'
    where id = '00000000-0000-0000-0000-0000000401a2';
    raise exception 'FAIL S2 a bus from another company should be refused';
  exception when others then
    if sqlerrm like 'FAIL%' then raise; end if;
  end;
  begin
    update public.bank_transactions set status = 'tagged', tag = 'salary', crew_person_id = '00000000-0000-0000-0000-000000040e09'
    where id = '00000000-0000-0000-0000-0000000401a1';
    raise exception 'FAIL S2 a person from another company should be refused';
  exception when others then
    if sqlerrm like 'FAIL%' then raise; end if;
  end;

  update public.bank_transactions
  set status = 'tagged', tag = 'salary', crew_person_id = '00000000-0000-0000-0000-000000040e01',
      bus_id = '00000000-0000-0000-0000-000000040b01', reviewed_at = now()
  where id = '00000000-0000-0000-0000-0000000401a1';
  insert into public.bank_payee_rules (organization_id, payee_key, tag, bus_id, category)
  values ('00000000-0000-0000-0000-00000000040a', 'some shop', 'bus', '00000000-0000-0000-0000-000000040b01', 'workshop');
  insert into public.bank_unreadable_mails (organization_id, mail_id, sender, subject, received_at)
  values ('00000000-0000-0000-0000-00000000040a', 'mail-9', 'bank@x.test', 'Odd alert', now());
  raise notice 'PASS S2 the reviewer tags a salary, saves a payee rule and an unreadable mail; incomplete or cross-company tags refused';
end $$;

-- ---------------------------------------------------------------------------
-- S3: an admin who isn't a reviewer sees everything but can't change it.
-- ---------------------------------------------------------------------------
select pg_temp.act_as('00000000-0000-0000-0000-0000000040a1');
do $$
declare
  n int;
begin
  if (select count(*) from public.bank_transactions) <> 2
     or (select count(*) from public.bank_accounts) <> 2
     or (select count(*) from public.bank_payee_rules) <> 1
     or (select count(*) from public.bank_unreadable_mails) <> 1
     or (select count(*) from public.bank_alert_settings) <> 1 then
    raise exception 'FAIL S3 the company admin should see every bank alert table';
  end if;

  update public.bank_transactions set note = 'changed' where id = '00000000-0000-0000-0000-0000000401a2';
  get diagnostics n = row_count;
  if n <> 0 then
    raise exception 'FAIL S3 the company admin should not change a transaction';
  end if;
  delete from public.bank_payee_rules;
  get diagnostics n = row_count;
  if n <> 0 then
    raise exception 'FAIL S3 the company admin should not delete a payee rule';
  end if;
  begin
    insert into public.bank_transactions (organization_id, mail_id, source, kind, direction, account_ref, amount_paise, occurred_at)
    values ('00000000-0000-0000-0000-00000000040a', 'mail-4', 'kvb', 'account_debit', 'debit', '1111', 100, now());
    raise exception 'FAIL S3 the company admin should not add a transaction';
  exception when insufficient_privilege then null;
  end;
  raise notice 'PASS S3 the company admin reads every table and changes nothing';
end $$;

-- ---------------------------------------------------------------------------
-- S5: a super admin who isn't in the company sees and changes nothing.
-- ---------------------------------------------------------------------------
select pg_temp.act_as('00000000-0000-0000-0000-0000000040f1');
do $$
declare
  n int;
begin
  if exists (select 1 from public.bank_transactions)
     or exists (select 1 from public.bank_accounts)
     or exists (select 1 from public.bank_payee_rules)
     or exists (select 1 from public.bank_unreadable_mails)
     or exists (select 1 from public.bank_alert_settings) then
    raise exception 'FAIL S5 a super admin outside the company should not see its bank alerts';
  end if;
  update public.bank_transactions set note = 'x';
  get diagnostics n = row_count;
  if n <> 0 then
    raise exception 'FAIL S5 a super admin outside the company should not change its bank alerts';
  end if;
  begin
    insert into public.bank_transactions (organization_id, mail_id, source, kind, direction, account_ref, amount_paise, occurred_at)
    values ('00000000-0000-0000-0000-00000000040a', 'mail-5', 'kvb', 'account_debit', 'debit', '1111', 100, now());
    raise exception 'FAIL S5 a super admin outside the company should not add a transaction';
  exception when insufficient_privilege then null;
  end;
  raise notice 'PASS S5 a super admin outside the company sees and changes nothing';
end $$;

-- ---------------------------------------------------------------------------
-- S4: a manager, a crew login and another company's admin see nothing.
-- ---------------------------------------------------------------------------
select pg_temp.act_as('00000000-0000-0000-0000-0000000040d1');
do $$ begin
  if exists (select 1 from public.bank_transactions) or exists (select 1 from public.bank_accounts) then
    raise exception 'FAIL S4 a manager should not see bank alerts';
  end if;
  raise notice 'PASS S4 a manager sees no bank alerts';
end $$;

select pg_temp.act_as('00000000-0000-0000-0000-0000000040c1');
do $$ begin
  if exists (select 1 from public.bank_transactions) or exists (select 1 from public.bank_payee_rules) then
    raise exception 'FAIL S4 crew should not see bank alerts';
  end if;
  raise notice 'PASS S4 crew see no bank alerts';
end $$;

select pg_temp.act_as('00000000-0000-0000-0000-0000000040b1');
do $$ begin
  if exists (select 1 from public.bank_transactions)
     or exists (select 1 from public.bank_unreadable_mails)
     or (select count(*) from public.bank_alert_settings) <> 1 then
    raise exception 'FAIL S4 another company should see only its own settings';
  end if;
  begin
    insert into public.bank_transactions (organization_id, mail_id, source, kind, direction, account_ref, amount_paise, occurred_at)
    values ('00000000-0000-0000-0000-00000000040a', 'mail-6', 'kvb', 'account_debit', 'debit', '1111', 100, now());
    raise exception 'FAIL S4 another company''s reviewer should not add to this company';
  exception when insufficient_privilege then null;
  end;
  raise notice 'PASS S4 another company''s reviewer sees none of these bank alerts and can''t add any';
end $$;

rollback;
