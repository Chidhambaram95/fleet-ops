-- Bank alerts, stage 1: tables for reading bank alert mails and reviewing them.
-- Run after 0039. Safe to run more than once.
--
-- Stage 1 only reads and stores. Nothing here writes to company_expenses or
-- salary_payments; filing a reviewed spend as an expense comes in stage 2.
--
-- Bank data stays inside the company it belongs to:
-- - Only the company's own owners and admins can see it.
-- - Only the reviewers named in that company's settings can change it, and a
--   reviewer must also be an owner or admin of the company.
-- - There is no super admin rule on these tables. Being a super admin of
--   Fleetops gives no access to any company's bank data; only membership of
--   that company does. Other companies see nothing.
-- - The reviewer list is set from the database only (the service role), not
--   from the app.
-- No mail body is stored anywhere. A transaction keeps only the fields read
-- from its mail, accounts keep only their last four digits, and an unreadable
-- mail keeps only its sender and subject.

-- Who may see a company's bank alerts: its own owners and admins.
create or replace function public.can_view_bank_alerts(org_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(public.get_user_role(org_id) in ('owner', 'admin'), false);
$$;

revoke all on function public.can_view_bank_alerts(uuid) from public, anon;
grant execute on function public.can_view_bank_alerts(uuid) to authenticated;

-- The accounts and cards the company tracks. account_ref is the last four
-- digits of the account, or 'HPCL' for the fuel wallet.
create table if not exists public.bank_accounts (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete cascade,
  bank text not null check (bank in ('kvb', 'hdfc', 'hpcl')),
  account_ref text not null check (account_ref ~ '^([0-9]{4}|HPCL)$'),
  label text not null default '',
  -- Last four digits of the debit cards that draw on this account.
  card_refs text[] not null default '{}'
    check (array_position(card_refs, null) is null),
  tracked boolean not null default true,
  created_at timestamptz not null default now(),
  unique (organization_id, bank, account_ref)
);

-- One row per company: names that mark a credit as an IntrCity payout.
create table if not exists public.bank_alert_settings (
  organization_id uuid primary key references public.organizations (id) on delete cascade,
  intercity_payers text[] not null default '{}',
  -- Logins that review and tag. Each must also be an owner or admin here.
  reviewers uuid[] not null default '{}',
  -- First day to read mails from (the back-fill start).
  read_from date not null default date '2026-12-01',
  updated_at timestamptz not null default now()
);

-- Who may change a company's bank alerts: a named reviewer who is also one
-- of its owners or admins.
create or replace function public.can_review_bank_alerts(org_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select public.can_view_bank_alerts(org_id)
     and exists (
       select 1 from public.bank_alert_settings as s
       where s.organization_id = org_id and auth.uid() = any (s.reviewers)
     );
$$;

revoke all on function public.can_review_bank_alerts(uuid) from public, anon;
grant execute on function public.can_review_bank_alerts(uuid) to authenticated;

-- One row per transaction read from a mail.
create table if not exists public.bank_transactions (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete cascade,
  -- Gmail's id for the mail it came from, so a mail is never read twice.
  mail_id text not null check (length(trim(mail_id)) > 0),
  source text not null check (source in ('kvb', 'hdfc', 'hpcl')),
  kind text not null check (kind in (
    'account_debit', 'card_debit', 'credit', 'transfer_out', 'fuel_recharge'
  )),
  direction text not null check (direction in ('debit', 'credit')),
  account_ref text not null check (account_ref ~ '^([0-9]{4}|HPCL)$'),
  amount_paise bigint not null check (amount_paise > 0),
  occurred_at timestamptz not null,
  channel text not null default 'other' check (channel in (
    'neft', 'rtgs', 'imps', 'upi', 'card', 'net_banking', 'internal', 'wallet', 'other'
  )),
  reference text not null default '',
  counterparty text not null default '',
  counterparty_account text not null default '',
  place text not null default '',
  balance_after_paise bigint,
  -- The payee name cleaned for matching (see src/domain/bank/match.ts).
  payee_key text not null default '',

  -- Suggestions, made when the mail is read. The reviewer can change them.
  suggested_crew_person_id uuid references public.crew_people (id) on delete set null,
  suggested_bus_id uuid references public.buses (id) on delete set null,

  -- The review.
  status text not null default 'new' check (status in ('new', 'tagged', 'ignored')),
  tag text check (tag in (
    'bus', 'company', 'salary', 'personal', 'own_transfer', 'fuel_topup', 'intercity_income'
  )),
  bus_id uuid references public.buses (id) on delete set null,
  category text check (category in (
    'accident_repair', 'workshop', 'tyre_retread', 'new_purchase',
    'manager_salary', 'auditor', 'office', 'loan_emi', 'insurance', 'permit_tax',
    'bank_fees', 'other'
  )),
  crew_person_id uuid references public.crew_people (id) on delete set null,
  note text not null default '',
  reviewed_by uuid references auth.users (id) on delete set null,
  reviewed_at timestamptz,
  created_at timestamptz not null default now(),

  unique (organization_id, mail_id),
  -- A tagged row says what it is.
  check (status <> 'tagged' or tag is not null),
  -- A bus spend names its bus.
  check (tag is distinct from 'bus' or bus_id is not null),
  -- A salary names its person.
  check (tag is distinct from 'salary' or crew_person_id is not null)
);

create index if not exists bank_transactions_org_time
  on public.bank_transactions (organization_id, occurred_at desc);
create index if not exists bank_transactions_org_reference
  on public.bank_transactions (organization_id, reference)
  where reference <> '';
create index if not exists bank_transactions_org_status
  on public.bank_transactions (organization_id, status);

-- Remembered answers: once a payee is tagged, the next spend to that payee
-- is tagged the same way as a suggestion.
create table if not exists public.bank_payee_rules (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete cascade,
  payee_key text not null check (length(trim(payee_key)) > 0),
  tag text not null check (tag in (
    'bus', 'company', 'salary', 'personal', 'own_transfer', 'fuel_topup', 'intercity_income'
  )),
  bus_id uuid references public.buses (id) on delete cascade,
  category text check (category in (
    'accident_repair', 'workshop', 'tyre_retread', 'new_purchase',
    'manager_salary', 'auditor', 'office', 'loan_emi', 'insurance', 'permit_tax',
    'bank_fees', 'other'
  )),
  crew_person_id uuid references public.crew_people (id) on delete cascade,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, payee_key)
);

-- Bank mails that could not be read, so the reviewer can look at them in Gmail.
create table if not exists public.bank_unreadable_mails (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete cascade,
  mail_id text not null check (length(trim(mail_id)) > 0),
  sender text not null default '',
  subject text not null default '',
  received_at timestamptz not null,
  resolved boolean not null default false,
  created_at timestamptz not null default now(),
  unique (organization_id, mail_id)
);

-- Row level security: the company's owners and admins read; its named
-- reviewers change. The settings row (and so the reviewer list) can only be
-- changed from the database.
do $$
declare
  t text;
begin
  foreach t in array array[
    'bank_accounts', 'bank_alert_settings', 'bank_transactions',
    'bank_payee_rules', 'bank_unreadable_mails'
  ]
  loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from anon', t);

    execute format('drop policy if exists "Company owners and admins read" on public.%I', t);
    execute format(
      'create policy "Company owners and admins read" on public.%I for select to authenticated
         using (public.can_view_bank_alerts(organization_id))', t);
  end loop;

  revoke all on public.bank_alert_settings from authenticated;
  grant select on public.bank_alert_settings to authenticated;

  foreach t in array array[
    'bank_accounts', 'bank_transactions', 'bank_payee_rules', 'bank_unreadable_mails'
  ]
  loop
    execute format('grant select, insert, update, delete on public.%I to authenticated', t);
    execute format('drop policy if exists "Reviewers manage" on public.%I', t);
    execute format(
      'create policy "Reviewers manage" on public.%I for all to authenticated
         using (public.can_review_bank_alerts(organization_id))
         with check (public.can_review_bank_alerts(organization_id))', t);
    execute format('drop policy if exists "Overdue companies are view-only" on public.%I', t);
    execute format(
      'create policy "Overdue companies are view-only" on public.%I as restrictive for all to authenticated
         using (true)
         with check (public.org_in_good_standing(organization_id))', t);
    execute format('drop policy if exists "Overdue companies are view-only (delete)" on public.%I', t);
    execute format(
      'create policy "Overdue companies are view-only (delete)" on public.%I as restrictive for delete to authenticated
         using (public.org_in_good_standing(organization_id))', t);
  end loop;
end;
$$;

-- A transaction or rule may only point at buses and crew of its own company.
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
    bus_ids := array[new.bus_id, new.suggested_bus_id];
    person_ids := array[new.crew_person_id, new.suggested_crew_person_id];
  else
    bus_ids := array[new.bus_id];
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

-- Trigger functions are not for calling directly (see 0029).
revoke all on function public.check_bank_refs() from public, anon, authenticated;

drop trigger if exists bank_transactions_check_refs on public.bank_transactions;
create trigger bank_transactions_check_refs
  before insert or update on public.bank_transactions
  for each row execute function public.check_bank_refs();

drop trigger if exists bank_payee_rules_check_refs on public.bank_payee_rules;
create trigger bank_payee_rules_check_refs
  before insert or update on public.bank_payee_rules
  for each row execute function public.check_bank_refs();
