import type { SupabaseClient } from "@supabase/supabase-js";
import { throwIfError } from "@data/supabase/errors";
import { num, str } from "@data/supabase/rows";
import type { BankTag, PayeeRule, PlannedTransaction, SavedTransaction } from "@domain/bank/importPlan";
import type { AlertSettings, BankSource, Channel } from "@domain/bank/types";

/**
 * Bank alert tables (migration 0040). Every query names the company, and the
 * database lets only that company's owners and admins read, and its named
 * reviewers change, so one company never sees another's bank data.
 */

type Row = Record<string, unknown>;
const ids = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((id): id is string => typeof id === "string" && id !== "") : [];
const strOrNull = (value: unknown): string | null => (typeof value === "string" && value ? value : null);

export type BankSettings = AlertSettings & {
  reviewers: string[];
  readFrom: string;
  /** False until the database has a settings row for this company. */
  configured: boolean;
};

export type BankTransaction = {
  id: string;
  mailId: string;
  source: BankSource;
  kind: PlannedTransaction["kind"];
  direction: "debit" | "credit";
  accountRef: string;
  amountPaise: number;
  occurredAt: string;
  channel: Channel;
  reference: string;
  counterparty: string;
  counterpartyAccount: string;
  place: string;
  balanceAfterPaise: number | null;
  payeeKey: string;
  suggestedCrewPersonId: string | null;
  suggestedBusId: string | null;
  status: "new" | "tagged" | "ignored";
  tag: BankTag | null;
  busIds: string[];
  category: string | null;
  crewPersonId: string | null;
  note: string;
  description: string;
};

export type UnreadableMail = { id: string; mailId: string; sender: string; subject: string; receivedAt: string; resolved: boolean };

/** The company's tracked accounts and settings, read as the mail reader needs them. */
export async function getBankSettings(client: SupabaseClient, organizationId: string): Promise<BankSettings> {
  const [settings, accounts] = await Promise.all([
    client.from("bank_alert_settings").select("*").eq("organization_id", organizationId).maybeSingle(),
    client.from("bank_accounts").select("*").eq("organization_id", organizationId).eq("tracked", true),
  ]);
  throwIfError(settings.error);
  throwIfError(accounts.error);
  const row = (settings.data ?? {}) as Row;
  const ownAccounts: string[] = [];
  const cardAccounts: Record<string, string> = {};
  for (const account of (accounts.data ?? []) as Row[]) {
    const ref = str(account.account_ref);
    if (account.bank === "kvb") ownAccounts.push(ref);
    for (const card of Array.isArray(account.card_refs) ? account.card_refs : []) {
      if (typeof card === "string") cardAccounts[card] = ref;
    }
  }
  const list = (value: unknown) => (Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []);
  return {
    ownAccounts,
    cardAccounts,
    intercityPayers: list(row.intercity_payers),
    hdfcAccounts: ((accounts.data ?? []) as Row[]).filter((account) => account.bank === "hdfc").map((account) => str(account.account_ref)),
    hpclTracked: ((accounts.data ?? []) as Row[]).some((account) => account.bank === "hpcl"),
    reviewers: list(row.reviewers),
    readFrom: str(row.read_from),
    configured: Boolean(settings.data),
  };
}

function toTransaction(row: Row): BankTransaction {
  const balance = row.balance_after_paise;
  return {
    id: str(row.id),
    mailId: str(row.mail_id),
    source: str(row.source) as BankSource,
    kind: str(row.kind) as BankTransaction["kind"],
    direction: row.direction === "credit" ? "credit" : "debit",
    accountRef: str(row.account_ref),
    amountPaise: num(row.amount_paise),
    occurredAt: str(row.occurred_at),
    channel: (str(row.channel) || "other") as Channel,
    reference: str(row.reference),
    counterparty: str(row.counterparty),
    counterpartyAccount: str(row.counterparty_account),
    place: str(row.place),
    balanceAfterPaise: balance === null || balance === undefined ? null : num(balance),
    payeeKey: str(row.payee_key),
    suggestedCrewPersonId: strOrNull(row.suggested_crew_person_id),
    suggestedBusId: strOrNull(row.suggested_bus_id),
    status: row.status === "tagged" || row.status === "ignored" ? row.status : "new",
    tag: strOrNull(row.tag) as BankTag | null,
    busIds: ids(row.bus_ids),
    category: strOrNull(row.category),
    crewPersonId: strOrNull(row.crew_person_id),
    note: str(row.note),
    description: str(row.description),
  };
}

/** Transactions between two India-time days (inclusive), newest first. */
export async function listBankTransactions(
  client: SupabaseClient,
  organizationId: string,
  range: { from: string; to: string },
): Promise<BankTransaction[]> {
  const { data, error } = await client
    .from("bank_transactions")
    .select("*")
    .eq("organization_id", organizationId)
    .gte("occurred_at", `${range.from}T00:00:00+05:30`)
    .lte("occurred_at", `${range.to}T23:59:59+05:30`)
    .order("occurred_at", { ascending: false })
    .limit(3000);
  throwIfError(error);
  return ((data ?? []) as Row[]).map(toTransaction);
}

/** What the import needs to know of saved rows: mail ids, references and payees. */
export async function listSavedForImport(
  client: SupabaseClient,
  organizationId: string,
): Promise<{ saved: SavedTransaction[]; savedUnreadable: string[] }> {
  const [rows, unreadable] = await Promise.all([
    client
      .from("bank_transactions")
      .select("id, mail_id, reference, counterparty, source, account_ref, amount_paise, occurred_at")
      .eq("organization_id", organizationId)
      .limit(20000),
    client.from("bank_unreadable_mails").select("mail_id").eq("organization_id", organizationId).limit(20000),
  ]);
  throwIfError(rows.error);
  throwIfError(unreadable.error);
  return {
    saved: ((rows.data ?? []) as Row[]).map((row) => ({
      id: str(row.id),
      mailId: str(row.mail_id),
      reference: str(row.reference),
      counterparty: str(row.counterparty),
      source: str(row.source),
      accountRef: str(row.account_ref),
      amountPaise: num(row.amount_paise),
      occurredAt: str(row.occurred_at),
    })),
    savedUnreadable: ((unreadable.data ?? []) as Row[]).map((row) => str(row.mail_id)),
  };
}

/** Tag and category of every tagged row of the company, to put the most used types first. */
export async function listTagUsage(
  client: SupabaseClient,
  organizationId: string,
): Promise<{ tag: BankTag | null; category: string | null }[]> {
  const { data, error } = await client
    .from("bank_transactions")
    .select("tag, category")
    .eq("organization_id", organizationId)
    .eq("status", "tagged")
    .limit(5000);
  throwIfError(error);
  return ((data ?? []) as Row[]).map((row) => ({ tag: strOrNull(row.tag) as BankTag | null, category: strOrNull(row.category) }));
}

export async function listPayeeRules(client: SupabaseClient, organizationId: string): Promise<PayeeRule[]> {
  const { data, error } = await client.from("bank_payee_rules").select("*").eq("organization_id", organizationId);
  throwIfError(error);
  return ((data ?? []) as Row[]).map((row) => ({
    payeeKey: str(row.payee_key),
    tag: str(row.tag) as BankTag,
    busIds: ids(row.bus_ids),
    category: strOrNull(row.category),
    crewPersonId: strOrNull(row.crew_person_id),
  }));
}

/** Bus each crew person's login is linked to, for the bus suggestion. Empty when it can't be read. */
export async function listCrewLoginBuses(client: SupabaseClient, organizationId: string): Promise<Record<string, string | null>> {
  const [people, members] = await Promise.all([
    client.from("crew_people").select("id, user_id").eq("organization_id", organizationId).not("user_id", "is", null),
    client
      .from("crew_assignments")
      .select("user_id, bus_id, created_at")
      .eq("organization_id", organizationId)
      .order("created_at", { ascending: true }),
  ]);
  if (people.error || members.error) return {};
  // The newest assignment wins when a login has had more than one bus.
  const busOfLogin = new Map(((members.data ?? []) as Row[]).map((row) => [str(row.user_id), strOrNull(row.bus_id)]));
  const result: Record<string, string | null> = {};
  for (const row of (people.data ?? []) as Row[]) result[str(row.id)] = busOfLogin.get(str(row.user_id)) ?? null;
  return result;
}

export async function listUnreadableMails(client: SupabaseClient, organizationId: string): Promise<UnreadableMail[]> {
  const { data, error } = await client
    .from("bank_unreadable_mails")
    .select("*")
    .eq("organization_id", organizationId)
    .order("received_at", { ascending: false })
    .limit(500);
  throwIfError(error);
  return ((data ?? []) as Row[]).map((row) => ({
    id: str(row.id),
    mailId: str(row.mail_id),
    sender: str(row.sender),
    subject: str(row.subject),
    receivedAt: str(row.received_at),
    resolved: row.resolved === true,
  }));
}

/** Saves an import: new rows, fuller payee names and unreadable mails. Rows already saved are left alone. */
export async function saveImport(
  client: SupabaseClient,
  organizationId: string,
  plan: {
    inserts: PlannedTransaction[];
    payeeUpdates: { id: string; counterparty: string; payeeKey: string }[];
    unreadable: { mailId: string; sender: string; subject: string; receivedAt: string }[];
  },
) {
  if (plan.inserts.length) {
    const { error } = await client.from("bank_transactions").upsert(
      plan.inserts.map((row) => ({
        organization_id: organizationId,
        mail_id: row.mailId,
        source: row.source,
        kind: row.kind,
        direction: row.direction,
        account_ref: row.accountRef,
        amount_paise: row.amountPaise,
        occurred_at: row.occurredAt,
        channel: row.channel,
        reference: row.reference ?? "",
        counterparty: row.counterparty,
        counterparty_account: row.counterpartyAccount ?? "",
        place: row.place ?? "",
        balance_after_paise: row.balanceAfterPaise,
        payee_key: row.payeeKey,
        suggested_crew_person_id: row.suggestedCrewPersonId,
        suggested_bus_id: row.suggestedBusId,
        tag: row.tag,
        bus_ids: row.busIds,
        description: row.description,
        category: row.category,
        crew_person_id: row.crewPersonId,
      })),
      { onConflict: "organization_id,mail_id", ignoreDuplicates: true },
    );
    throwIfError(error);
  }
  for (const update of plan.payeeUpdates) {
    const { error } = await client
      .from("bank_transactions")
      .update({ counterparty: update.counterparty, payee_key: update.payeeKey })
      .eq("organization_id", organizationId)
      .eq("id", update.id);
    throwIfError(error);
  }
  if (plan.unreadable.length) {
    const { error } = await client.from("bank_unreadable_mails").upsert(
      plan.unreadable.map((mail) => ({
        organization_id: organizationId,
        mail_id: mail.mailId,
        sender: mail.sender,
        subject: mail.subject,
        received_at: mail.receivedAt,
      })),
      { onConflict: "organization_id,mail_id", ignoreDuplicates: true },
    );
    throwIfError(error);
  }
}

export type ReviewInput = {
  status: "tagged" | "ignored" | "new";
  tag: BankTag | null;
  busIds: string[];
  category: string | null;
  crewPersonId: string | null;
  note: string;
};

/** Saves the reviewer's answer for one transaction, and remembers it for the payee when asked. */
export async function reviewBankTransaction(
  client: SupabaseClient,
  organizationId: string,
  transaction: Pick<BankTransaction, "id" | "payeeKey">,
  input: ReviewInput,
  remember: boolean,
  reviewerId: string,
) {
  const { error } = await client
    .from("bank_transactions")
    .update({
      status: input.status,
      tag: input.tag,
      bus_ids: input.busIds,
      category: input.category,
      crew_person_id: input.crewPersonId,
      note: input.note,
      reviewed_by: input.status === "new" ? null : reviewerId || null,
      reviewed_at: input.status === "new" ? null : new Date().toISOString(),
    })
    .eq("organization_id", organizationId)
    .eq("id", transaction.id);
  throwIfError(error);
  if (remember && input.tag && transaction.payeeKey) {
    const rule = await client.from("bank_payee_rules").upsert(
      {
        organization_id: organizationId,
        payee_key: transaction.payeeKey,
        tag: input.tag,
        bus_ids: input.busIds,
        category: input.category,
        crew_person_id: input.crewPersonId,
        updated_at: new Date().toISOString(),
      },
      { onConflict: "organization_id,payee_key" },
    );
    throwIfError(rule.error);
  }
}

export async function setUnreadableResolved(client: SupabaseClient, organizationId: string, id: string, resolved: boolean) {
  const { error } = await client
    .from("bank_unreadable_mails")
    .update({ resolved })
    .eq("organization_id", organizationId)
    .eq("id", id);
  throwIfError(error);
}
