-- Database checks for migration 0041 (bank alert Gmail feed). Runs inside one
-- transaction and rolls back, so it leaves no data behind. Run with
-- scripts/test-db.sh against a local or test database that has migrations
-- 0001 to 0042 (never production). All names, amounts and references here are
-- made up.
\set ON_ERROR_STOP 1
\set QUIET 1
set client_min_messages = notice;
begin;

create function pg_temp.act_as(p_user uuid) returns void language sql as $$
  select set_config('request.jwt.claim.sub', coalesce(p_user::text, ''), true),
         set_config('request.jwt.claims', json_build_object('sub', p_user, 'role', 'authenticated')::text, true);
$$;

-- Company A: a reviewer, a second admin who only views, a manager.
-- Company B: a reviewer. A super admin who is in no company.
insert into auth.users (id, email, raw_app_meta_data, raw_user_meta_data) values
  ('00000000-0000-0000-0000-0000000041f1', 'super@x41.test', '{}', '{}'),
  ('00000000-0000-0000-0000-0000000041f2', 'reviewer@a41.test', '{}', '{}'),
  ('00000000-0000-0000-0000-0000000041a1', 'admin@a41.test', '{}', '{}'),
  ('00000000-0000-0000-0000-0000000041d1', 'manager@a41.test', '{}', '{}'),
  ('00000000-0000-0000-0000-0000000041b1', 'reviewer@b41.test', '{}', '{}');

insert into public.super_admins (user_id) values ('00000000-0000-0000-0000-0000000041f1');

insert into public.organizations (id, name, bus_types) values
  ('00000000-0000-0000-0000-00000000041a', 'Company A41', array['town']),
  ('00000000-0000-0000-0000-00000000041b', 'Company B41', array['town']);

insert into public.buses (id, organization_id, registration_number, route_label, bus_type) values
  ('00000000-0000-0000-0000-000000041b01', '00000000-0000-0000-0000-00000000041a', 'TN 41 T 0001', 'Town', 'town'),
  ('00000000-0000-0000-0000-000000041b09', '00000000-0000-0000-0000-00000000041b', 'TN 41 B 0009', 'B', 'town');

insert into public.crew_people (id, organization_id, name, job) values
  ('00000000-0000-0000-0000-000000041e01', '00000000-0000-0000-0000-00000000041a', 'Driver One', 'driver'),
  ('00000000-0000-0000-0000-000000041e09', '00000000-0000-0000-0000-00000000041b', 'Driver Nine', 'driver');

insert into public.organization_members (organization_id, user_id, role, module) values
  ('00000000-0000-0000-0000-00000000041a', '00000000-0000-0000-0000-0000000041f2', 'admin', null),
  ('00000000-0000-0000-0000-00000000041a', '00000000-0000-0000-0000-0000000041a1', 'admin', null),
  ('00000000-0000-0000-0000-00000000041a', '00000000-0000-0000-0000-0000000041d1', 'manager', null),
  ('00000000-0000-0000-0000-00000000041b', '00000000-0000-0000-0000-0000000041b1', 'admin', null);

insert into public.bank_alert_settings (organization_id, reviewers) values
  ('00000000-0000-0000-0000-00000000041a', array['00000000-0000-0000-0000-0000000041f2']::uuid[]),
  ('00000000-0000-0000-0000-00000000041b', array['00000000-0000-0000-0000-0000000041b1']::uuid[]);
insert into public.bank_accounts (organization_id, bank, account_ref, card_refs) values
  ('00000000-0000-0000-0000-00000000041a', 'kvb', '1111', array['2222']),
  ('00000000-0000-0000-0000-00000000041a', 'hdfc', '4444', '{}'),
  ('00000000-0000-0000-0000-00000000041b', 'kvb', '9999', '{}');

set local role authenticated;

-- ---------------------------------------------------------------------------
-- K1: only a named reviewer makes a key; the key is shown once, kept as a hash.
-- ---------------------------------------------------------------------------
select pg_temp.act_as('00000000-0000-0000-0000-0000000041a1');
do $$ begin
  perform public.bank_feed_create_key('00000000-0000-0000-0000-00000000041a');
  raise exception 'FAIL K1 an admin who is not a reviewer made a key';
exception when raise_exception then
  if sqlerrm like 'FAIL%' then raise; end if;
end $$;
select pg_temp.act_as('00000000-0000-0000-0000-0000000041d1');
do $$ begin
  perform public.bank_feed_create_key('00000000-0000-0000-0000-00000000041a');
  raise exception 'FAIL K1 a manager made a key';
exception when raise_exception then
  if sqlerrm like 'FAIL%' then raise; end if;
end $$;
select pg_temp.act_as('00000000-0000-0000-0000-0000000041b1');
do $$ begin
  perform public.bank_feed_create_key('00000000-0000-0000-0000-00000000041a');
  raise exception 'FAIL K1 another company''s reviewer made a key';
exception when raise_exception then
  if sqlerrm like 'FAIL%' then raise; end if;
end $$;
select pg_temp.act_as('00000000-0000-0000-0000-0000000041f1');
do $$ begin
  perform public.bank_feed_create_key('00000000-0000-0000-0000-00000000041a');
  raise exception 'FAIL K1 a super admin made a key';
exception when raise_exception then
  if sqlerrm like 'FAIL%' then raise; end if;
end $$;

select pg_temp.act_as('00000000-0000-0000-0000-0000000041b1');
select public.bank_feed_create_key('00000000-0000-0000-0000-00000000041b') as key_b \gset
select pg_temp.act_as('00000000-0000-0000-0000-0000000041f2');
select public.bank_feed_create_key('00000000-0000-0000-0000-00000000041a') as key_a_old \gset
select public.bank_feed_create_key('00000000-0000-0000-0000-00000000041a') as key_a \gset
-- psql variables don't reach inside $$ blocks, so keep the keys as settings.
select set_config('t.key_a', :'key_a', true), set_config('t.key_a_old', :'key_a_old', true), set_config('t.key_b', :'key_b', true) \gset

reset role;
do $$ begin
  if current_setting('t.key_a') !~ '^fobank_[0-9a-f]{64}$' then raise exception 'FAIL K1 key looks wrong'; end if;
  if current_setting('t.key_a') = current_setting('t.key_a_old') or current_setting('t.key_a') = current_setting('t.key_b') then raise exception 'FAIL K1 keys repeat'; end if;
  if exists (select 1 from public.bank_feed_keys as k where k.key_hash = current_setting('t.key_a') or k.key_hash like '%' || substr(current_setting('t.key_a'), 8) || '%') then
    raise exception 'FAIL K1 the plain key is stored';
  end if;
  if (select count(*) from public.bank_feed_keys where organization_id = '00000000-0000-0000-0000-00000000041a' and disabled_at is null) <> 1 then
    raise exception 'FAIL K1 a company should have one working key';
  end if;
  raise notice 'PASS K1 only the company''s reviewer makes keys; a new key switches the old off; only a hash is kept';
end $$;

-- ---------------------------------------------------------------------------
-- K2: who can see keys. Owners and admins see details, never the hash.
-- ---------------------------------------------------------------------------
set local role authenticated;
select pg_temp.act_as('00000000-0000-0000-0000-0000000041a1');
do $$ begin
  if (select count(*) from public.bank_feed_keys) <> 2 then raise exception 'FAIL K2 admin should see A''s two keys'; end if;
  begin
    perform key_hash from public.bank_feed_keys;
    raise exception 'FAIL K2 the hash should not be readable';
  exception when insufficient_privilege then null;
  end;
  begin
    update public.bank_feed_keys set disabled_at = null;
    raise exception 'FAIL K2 keys should not be changed directly';
  exception when insufficient_privilege then null;
  end;
end $$;
select pg_temp.act_as('00000000-0000-0000-0000-0000000041d1');
do $$ begin
  if exists (select 1 from public.bank_feed_keys) then raise exception 'FAIL K2 a manager sees keys'; end if;
end $$;
select pg_temp.act_as('00000000-0000-0000-0000-0000000041f1');
do $$ begin
  if exists (select 1 from public.bank_feed_keys) then raise exception 'FAIL K2 a super admin sees keys'; end if;
end $$;
select pg_temp.act_as('00000000-0000-0000-0000-0000000041b1');
do $$ begin
  if (select count(*) from public.bank_feed_keys) <> 1 then raise exception 'FAIL K2 B should see only its own key'; end if;
  raise notice 'PASS K2 owners and admins see their own company''s keys without the hash; managers, super admins and other companies see none';
end $$;

-- ---------------------------------------------------------------------------
-- K3: the feed (no login) reads only the key's company.
-- ---------------------------------------------------------------------------
set local role anon;
select set_config('request.jwt.claim.sub', '', true), set_config('request.jwt.claims', '', true);
do $$ declare ctx jsonb; begin
  if public.bank_feed_context('fobank_' || repeat('0', 64), '2026-12-01', '2026-12-09') is not null then
    raise exception 'FAIL K3 a wrong key got data';
  end if;
  if public.bank_feed_context(current_setting('t.key_a_old'), '2026-12-01', '2026-12-09') is not null then
    raise exception 'FAIL K3 a switched-off key got data';
  end if;
  ctx := public.bank_feed_context(current_setting('t.key_a'), '2026-12-01', '2026-12-09');
  if ctx is null or ctx -> 'crew' -> 0 ->> 'name' <> 'Driver One' or jsonb_array_length(ctx -> 'crew') <> 1 then
    raise exception 'FAIL K3 A''s key should read A''s crew only: %', ctx -> 'crew';
  end if;
  if ctx -> 'settings' -> 'ownAccounts' <> '["1111"]'::jsonb or ctx -> 'settings' ->> 'readFrom' <> '2026-12-01'
     or ctx -> 'settings' -> 'hpclTracked' <> 'false'::jsonb
     or ctx -> 'settings' -> 'hdfcAccounts' <> '["4444"]'::jsonb or ctx -> 'settings' -> 'cardAccounts' <> '{"2222": "1111"}'::jsonb then
    raise exception 'FAIL K3 A''s settings wrong: %', ctx -> 'settings';
  end if;
  begin
    perform 1 from public.bank_feed_keys;
    raise exception 'FAIL K3 anon should not read keys';
  exception when insufficient_privilege then null;
  end;
  begin
    perform public.bank_feed_company(current_setting('t.key_a'));
    raise exception 'FAIL K3 anon should not run the internal helper';
  exception when insufficient_privilege then null;
  end;
  begin
    perform public.bank_feed_create_key('00000000-0000-0000-0000-00000000041a');
    raise exception 'FAIL K3 anon should not make keys';
  exception when insufficient_privilege then null;
  end;
  raise notice 'PASS K3 the feed reads only the key''s company; wrong and switched-off keys get nothing';
end $$;

-- ---------------------------------------------------------------------------
-- K4: the feed saves only into the key's company, once per mail.
-- ---------------------------------------------------------------------------
do $$ declare result jsonb; begin
  result := public.bank_feed_save(current_setting('t.key_a'),
    '[{"organization_id": "00000000-0000-0000-0000-00000000041b", "mail_id": "g-1", "source": "kvb",
       "kind": "account_debit", "direction": "debit", "account_ref": "1111", "amount_paise": 600000,
       "occurred_at": "2026-12-09T18:42:05+05:30", "channel": "net_banking", "reference": "REF41",
       "counterparty": "Driver One", "payee_key": "driver one",
       "suggested_crew_person_id": "00000000-0000-0000-0000-000000041e01",
       "suggested_bus_id": "00000000-0000-0000-0000-000000041b01", "status": "tagged", "tag": "personal"}]'::jsonb,
    '[]'::jsonb,
    '[{"mail_id": "g-2", "sender": "kvb-no.reply@kvb.bank.in", "subject": "New wording", "received_at": "2026-12-09T13:00:00Z"}]'::jsonb,
    '2026-12-09T13:12:00Z');
  if result <> '{"saved": 1, "unreadable": 1}'::jsonb then raise exception 'FAIL K4 first save: %', result; end if;

  result := public.bank_feed_save(current_setting('t.key_a'),
    '[{"mail_id": "g-1", "source": "kvb", "kind": "account_debit", "direction": "debit", "account_ref": "1111",
       "amount_paise": 600000, "occurred_at": "2026-12-09T18:42:05+05:30"}]'::jsonb,
    '[]'::jsonb,
    '[{"mail_id": "g-2", "received_at": "2026-12-09T13:00:00Z"}]'::jsonb,
    null);
  if result <> '{"saved": 0, "unreadable": 0}'::jsonb then raise exception 'FAIL K4 second save should add nothing: %', result; end if;

  begin
    perform public.bank_feed_save(current_setting('t.key_b'),
      '[{"mail_id": "g-9", "source": "kvb", "kind": "account_debit", "direction": "debit", "account_ref": "9999",
         "amount_paise": 100, "occurred_at": "2026-12-09T10:00:00+05:30",
         "suggested_bus_id": "00000000-0000-0000-0000-000000041b01"}]'::jsonb, '[]'::jsonb, '[]'::jsonb, null);
    raise exception 'FAIL K4 B''s key pointed a row at A''s bus';
  exception when raise_exception then
    if sqlerrm like 'FAIL%' then raise; end if;
  end;
  begin
    perform public.bank_feed_save(current_setting('t.key_b'), '[]'::jsonb,
      '[{"id": "00000000-0000-0000-0000-000000000000", "counterparty": "x"}]'::jsonb, '[]'::jsonb, null);
  end;
  begin
    perform public.bank_feed_save(current_setting('t.key_a_old'), '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, null);
    raise exception 'FAIL K4 a switched-off key saved';
  exception when sqlstate '28000' then null;
  end;
  begin
    perform public.bank_feed_save('not a key', '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, null);
    raise exception 'FAIL K4 a wrong key saved';
  exception when sqlstate '28000' then null;
  end;
end $$;

reset role;
do $$ declare t record; begin
  select * into t from public.bank_transactions where mail_id = 'g-1';
  if t.organization_id <> '00000000-0000-0000-0000-00000000041a' then
    raise exception 'FAIL K4 the row went to another company';
  end if;
  if t.status <> 'new' or t.reviewed_by is not null then raise exception 'FAIL K4 a feed row should arrive as new'; end if;
  if exists (select 1 from public.bank_transactions where organization_id = '00000000-0000-0000-0000-00000000041b') then
    raise exception 'FAIL K4 B got rows';
  end if;
  if (select last_mail_at from public.bank_feed_keys where organization_id = '00000000-0000-0000-0000-00000000041a' and disabled_at is null)
     <> '2026-12-09T13:12:00Z'::timestamptz
     or (select last_used_at from public.bank_feed_keys where organization_id = '00000000-0000-0000-0000-00000000041a' and disabled_at is null) is null then
    raise exception 'FAIL K4 last mail and last use should be kept';
  end if;
  raise notice 'PASS K4 the feed saves once per mail, only into the key''s company, as new rows; other companies'' buses refused; wrong and switched-off keys refused';
end $$;

-- The feed's context shows the saved row for the duplicate check.
set local role anon;
do $$ declare ctx jsonb; begin
  ctx := public.bank_feed_context(current_setting('t.key_a'), '2026-12-09', '2026-12-09');
  if ctx -> 'saved' -> 0 ->> 'reference' <> 'REF41' or (ctx -> 'savedUnreadable') <> '["g-2"]'::jsonb then
    raise exception 'FAIL K5 saved rows missing from the context: %', ctx;
  end if;
  if public.bank_feed_context(current_setting('t.key_b'), '2026-12-09', '2026-12-09') -> 'saved' <> '[]'::jsonb then
    raise exception 'FAIL K5 B''s context shows A''s rows';
  end if;
  raise notice 'PASS K5 the context lists the key''s own saved rows only';
end $$;

-- ---------------------------------------------------------------------------
-- K6: signed-in users don't call the feed functions; switching off works.
-- ---------------------------------------------------------------------------
set local role authenticated;
select pg_temp.act_as('00000000-0000-0000-0000-0000000041f2');
do $$ begin
  begin
    perform public.bank_feed_context(current_setting('t.key_a'), '2026-12-01', '2026-12-09');
    raise exception 'FAIL K6 signed-in users should not call the feed';
  exception when insufficient_privilege then null;
  end;
  perform public.bank_feed_disable_key('00000000-0000-0000-0000-00000000041a');
end $$;
select pg_temp.act_as('00000000-0000-0000-0000-0000000041a1');
do $$ begin
  begin
    perform public.bank_feed_disable_key('00000000-0000-0000-0000-00000000041b');
    raise exception 'FAIL K6 another company switched off B''s key';
  exception when raise_exception then
    if sqlerrm like 'FAIL%' then raise; end if;
  end;
end $$;
set local role anon;
do $$ begin
  if public.bank_feed_context(current_setting('t.key_a'), '2026-12-01', '2026-12-09') is not null then
    raise exception 'FAIL K6 a switched-off key still reads';
  end if;
  if public.bank_feed_context(current_setting('t.key_b'), '2026-12-01', '2026-12-09') is null then
    raise exception 'FAIL K6 B''s key should still work';
  end if;
  raise notice 'PASS K6 the reviewer switches the key off; others can''t; signed-in users can''t call the feed';
end $$;

rollback;
