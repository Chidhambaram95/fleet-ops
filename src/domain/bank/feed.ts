import { planImport, toIso, type ImportContext, type ImportPlan } from "./importPlan";
import type { AlertMail } from "./types";

/**
 * The automatic Gmail feed (stage 2): checks what the company's Gmail script
 * posts, and turns the plan into what the database's feed functions save.
 * Pure rules, no database or network.
 */

/** Limits on one post from the script. */
export const FEED_LIMITS = { mails: 50, bodyChars: 30000, requestBytes: 1_000_000 } as const;

/** A feed key as made by the database: "fobank_" and 64 hex characters. */
export const FEED_KEY_PATTERN = /^fobank_[0-9a-f]{64}$/;

/** The key from an "Authorization: Bearer …" header, or null when it isn't one. */
export function feedKeyFrom(header: string | null): string | null {
  const match = /^Bearer\s+(\S+)$/i.exec((header ?? "").trim());
  return match && FEED_KEY_PATTERN.test(match[1]) ? match[1] : null;
}

export type FeedRequest = { mails: AlertMail[] };

/**
 * Checks a post: {"mails": [{"id", "from", "subject", "date", "body"}]}. Any
 * other field, a company id included, is ignored: the key decides the company.
 */
export function readFeedRequest(body: unknown): FeedRequest | { error: string } {
  const list = (body as { mails?: unknown } | null)?.mails;
  if (!Array.isArray(list)) return { error: "Send a list of mails." };
  if (list.length > FEED_LIMITS.mails) return { error: `Send at most ${FEED_LIMITS.mails} mails at a time.` };
  const mails: AlertMail[] = [];
  const ids = new Set<string>();
  for (const item of list) {
    const row = (item ?? {}) as Record<string, unknown>;
    const text = (key: string) => (typeof row[key] === "string" ? (row[key] as string) : "");
    const mailId = text("id").trim();
    const from = text("from").trim();
    const receivedAt = toIso(text("date"));
    const body = text("body");
    if (!mailId || mailId.length > 200 || !from || !receivedAt) {
      return { error: "Each mail needs an id, a sender and a date." };
    }
    if (body.length > FEED_LIMITS.bodyChars) return { error: "A mail is too long." };
    if (ids.has(mailId)) continue;
    ids.add(mailId);
    const unverified = row.unverified === true;
    mails.push({
      mailId,
      from,
      subject: text("subject").slice(0, 500),
      // An unverified mail's text is never read, so it isn't kept even in memory.
      body: unverified ? "" : body,
      receivedAt,
      ...(unverified ? { unverified: true } : {}),
    });
  }
  return { mails };
}

/** India-time days of the earliest and latest mail, for loading the company's context. */
export function feedDays(mails: AlertMail[]): { from: string; to: string } | null {
  const days = mails
    .map((mail) => new Date(Date.parse(mail.receivedAt) + 330 * 60000).toISOString().slice(0, 10))
    .sort();
  return days.length ? { from: days[0], to: days[days.length - 1] } : null;
}

export type FeedPlan = ImportPlan & { beforeStart: number; lastMailAt: string | null };

/** Plans a feed post: mails before the company's start day are left out, the rest go through the stage 1 import. */
export function planFeed(mails: AlertMail[], context: ImportContext & { readFrom: string }): FeedPlan {
  const start = context.readFrom ? Date.parse(`${context.readFrom}T00:00:00+05:30`) : Number.NaN;
  const kept = Number.isNaN(start) ? mails : mails.filter((mail) => Date.parse(mail.receivedAt) >= start);
  const plan = planImport(kept, context);
  const times = mails.map((mail) => Date.parse(mail.receivedAt)).filter((time) => !Number.isNaN(time));
  return {
    ...plan,
    beforeStart: mails.length - kept.length,
    lastMailAt: times.length ? new Date(Math.max(...times)).toISOString() : null,
  };
}

/** The plan as the database's bank_feed_save takes it. No company id: the key decides that. */
export function feedSaveArgs(key: string, plan: FeedPlan) {
  return {
    p_key: key,
    p_rows: plan.inserts.map((row) => ({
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
      category: row.category,
      crew_person_id: row.crewPersonId,
      description: row.description,
    })),
    p_payee_updates: plan.payeeUpdates.map((update) => ({
      id: update.id,
      counterparty: update.counterparty,
      payee_key: update.payeeKey,
    })),
    p_unreadable: plan.unreadable.map((mail) => ({
      mail_id: mail.mailId,
      sender: mail.sender,
      subject: mail.subject,
      received_at: mail.receivedAt,
    })),
    p_last_mail_at: plan.lastMailAt,
  };
}

type Json = Record<string, unknown>;
const list = (value: unknown): Json[] => (Array.isArray(value) ? (value as Json[]) : []);
const text = (value: unknown) => (typeof value === "string" ? value : "");
const textOrNull = (value: unknown) => (typeof value === "string" && value ? value : null);
const strings = (value: unknown) => (Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []);

/** Reads what bank_feed_context returns into the import's context. */
export function feedContextFrom(raw: unknown): (ImportContext & { readFrom: string; configured: boolean }) | null {
  if (!raw || typeof raw !== "object") return null;
  const data = raw as Json;
  const settings = (data.settings ?? {}) as Json;
  const cardAccounts: Record<string, string> = {};
  for (const [card, account] of Object.entries((settings.cardAccounts ?? {}) as Json)) {
    if (typeof account === "string") cardAccounts[card] = account;
  }
  const loginBus: Record<string, string | null> = {};
  for (const [person, bus] of Object.entries((data.loginBus ?? {}) as Json)) loginBus[person] = textOrNull(bus);
  return {
    configured: data.configured === true,
    readFrom: text(settings.readFrom),
    settings: {
      ownAccounts: strings(settings.ownAccounts),
      cardAccounts,
      intercityPayers: strings(settings.intercityPayers),
      hdfcAccounts: strings(settings.hdfcAccounts),
      hpclTracked: settings.hpclTracked === true,
    },
    crew: list(data.crew).map((row) => ({ id: text(row.id), name: text(row.name) })),
    crewDays: list(data.crewDays).map((row) => ({ personId: text(row.personId), busId: text(row.busId), day: text(row.day) })),
    loginBus,
    rules: list(data.rules).map((row) => ({
      payeeKey: text(row.payeeKey),
      tag: text(row.tag) as ImportContext["rules"][number]["tag"],
      busIds: Array.isArray(row.busIds) ? row.busIds.filter((id): id is string => typeof id === "string") : [],
      category: textOrNull(row.category),
      crewPersonId: textOrNull(row.crewPersonId),
    })),
    saved: list(data.saved).map((row) => ({
      id: text(row.id),
      mailId: text(row.mailId),
      reference: text(row.reference),
      counterparty: text(row.counterparty),
      source: text(row.source),
      accountRef: text(row.accountRef),
      amountPaise: typeof row.amountPaise === "number" ? row.amountPaise : Number(row.amountPaise),
      occurredAt: text(row.occurredAt),
    })),
    savedUnreadable: strings(data.savedUnreadable),
  };
}
