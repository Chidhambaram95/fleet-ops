-- Bank alerts feed: the feed's context also lists the company's tracked HDFC
-- accounts. HDFC's "RTGS transfer has been completed" mail names only the
-- account the money went to, so the reader uses the company's HDFC account
-- for the account it left. Run after 0041. Safe to run more than once. Only
-- bank_feed_context changes; its access stays as in 0041 (anon only).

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
