import { describeMail, readAlertMail } from "./parse";
import { matchCrew, payeeKey, suggestBus, type CrewDay, type CrewName } from "./match";
import type { AlertMail, AlertSettings, ParsedAlert, SkipReason } from "./types";

/**
 * Turns a batch of alert mails into what the import saves: new transaction
 * rows with their suggestions, fuller payee names for rows already saved, and
 * the mails that couldn't be read. Pure rules, no database: the caller loads
 * the company's own settings, crew, rules and existing rows and passes them in.
 */

export type BankTag =
  | "bus"
  | "company"
  | "salary"
  | "personal"
  | "own_transfer"
  | "fuel_topup"
  | "intercity_income"
  | "other_income";

export const BANK_TAGS: { id: BankTag; label: string }[] = [
  { id: "bus", label: "Bus cost" },
  { id: "company", label: "Company cost" },
  { id: "salary", label: "Crew pay" },
  { id: "personal", label: "Personal" },
  { id: "own_transfer", label: "Own transfer" },
  { id: "fuel_topup", label: "Fuel card top-up" },
  { id: "intercity_income", label: "IntrCity payout" },
  { id: "other_income", label: "Other income" },
];

/** A remembered answer for one payee. */
export type PayeeRule = {
  payeeKey: string;
  tag: BankTag;
  /** Buses the spend is for; empty when none were picked. */
  busIds: string[];
  category: string | null;
  crewPersonId: string | null;
};

/** A transaction row ready to save. Stored kinds never include "neft_settled". */
export type PlannedTransaction = Omit<ParsedAlert, "kind"> & {
  kind: Exclude<ParsedAlert["kind"], "neft_settled">;
  mailId: string;
  /** The bank's own sentence for the transaction, with long numbers masked (see describeMail). */
  description: string;
  payeeKey: string;
  suggestedCrewPersonId: string | null;
  suggestedBusId: string | null;
  /** Filled from a payee rule or the kind of alert; the row stays "new" until reviewed. */
  tag: BankTag | null;
  busIds: string[];
  category: string | null;
  crewPersonId: string | null;
};

/**
 * A row already saved, as far as the import needs it. The money fields let the
 * import spot the same transaction arriving under another mail id (a mail
 * pasted by hand and later read by the Gmail feed).
 */
export type SavedTransaction = {
  id: string;
  mailId: string;
  reference: string;
  counterparty: string;
  source?: string;
  accountRef?: string;
  amountPaise?: number;
  occurredAt?: string;
};

export type ImportContext = {
  settings: AlertSettings;
  crew: CrewName[];
  crewDays: CrewDay[];
  /** Bus each crew person's login is linked to, if any. */
  loginBus: Record<string, string | null>;
  rules: PayeeRule[];
  saved: SavedTransaction[];
  /** Mails already listed as unreadable. */
  savedUnreadable: string[];
};

export type ImportPlan = {
  inserts: PlannedTransaction[];
  /** Saved rows whose payee a "settled" mail spells out in full. */
  payeeUpdates: { id: string; counterparty: string; payeeKey: string }[];
  unreadable: { mailId: string; sender: string; subject: string; receivedAt: string }[];
  skipped: Partial<Record<SkipReason, number>>;
  /** Mails read before. */
  alreadyRead: number;
  /** "Settled" mails whose debit isn't in the import or saved yet. */
  settledWithoutDebit: number;
};

/** How far back the Day book is checked for the bus a crew payment belongs to. */
export const CREW_LOOKBACK_DAYS = 35;

const dayOf = (iso: string) => iso.slice(0, 10);

function daysBefore(day: string, days: number): string {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() - days);
  return date.toISOString().slice(0, 10);
}

/** A bank cuts long names short; the settled mail's name is fuller when it starts the same way. */
function fuller(current: string, offered: string): string | null {
  const a = current.trim();
  const b = offered.trim();
  if (b.length <= a.length) return null;
  return b.toLowerCase().startsWith(a.toLowerCase()) || !a ? b : null;
}

function suggestionsFor(
  alert: Omit<ParsedAlert, "kind"> & { kind: PlannedTransaction["kind"] },
  key: string,
  context: ImportContext,
): Pick<PlannedTransaction, "suggestedCrewPersonId" | "suggestedBusId" | "tag" | "busIds" | "category" | "crewPersonId"> {
  const none = { suggestedCrewPersonId: null, suggestedBusId: null, tag: null, busIds: [], category: null, crewPersonId: null };

  const rule = key ? context.rules.find((candidate) => candidate.payeeKey === key) : undefined;
  if (rule) {
    return {
      ...none,
      tag: rule.tag,
      busIds: [...rule.busIds],
      category: rule.category,
      crewPersonId: rule.crewPersonId,
    };
  }
  if (alert.kind === "fuel_recharge") return { ...none, tag: "fuel_topup" };
  if (alert.kind === "transfer_out") return { ...none, tag: "own_transfer" };
  if (alert.source === "hdfc" && alert.direction === "credit") return { ...none, tag: "intercity_income" };
  if (alert.direction !== "debit" || alert.channel === "card") return none;

  const personId = matchCrew(alert.counterparty, context.crew);
  if (!personId) return none;
  const day = dayOf(alert.occurredAt);
  return {
    ...none,
    suggestedCrewPersonId: personId,
    suggestedBusId: suggestBus(
      personId,
      context.crewDays,
      daysBefore(day, CREW_LOOKBACK_DAYS),
      day,
      context.loginBus[personId] ?? null,
    ),
  };
}

export function planImport(mails: AlertMail[], context: ImportContext): ImportPlan {
  const plan: ImportPlan = {
    inserts: [],
    payeeUpdates: [],
    unreadable: [],
    skipped: {},
    alreadyRead: 0,
    settledWithoutDebit: 0,
  };
  const seen = new Set([...context.saved.map((row) => row.mailId), ...context.savedUnreadable]);
  const settled: ParsedAlert[] = [];

  for (const mail of mails) {
    if (seen.has(mail.mailId)) {
      plan.alreadyRead += 1;
      continue;
    }
    seen.add(mail.mailId);
    if (mail.unverified) {
      // The bank's signature didn't check out: list it, never read it.
      plan.unreadable.push({ mailId: mail.mailId, sender: mail.from, subject: mail.subject, receivedAt: mail.receivedAt });
      continue;
    }
    const outcome = readAlertMail(mail, context.settings);
    if (outcome.status === "skipped") {
      plan.skipped[outcome.reason] = (plan.skipped[outcome.reason] ?? 0) + 1;
      continue;
    }
    if (outcome.status === "unreadable") {
      plan.unreadable.push({
        mailId: mail.mailId,
        sender: mail.from,
        subject: mail.subject,
        receivedAt: mail.receivedAt,
      });
      continue;
    }
    const { alert } = outcome;
    // A row the database would refuse is listed instead, so one odd mail never blocks the rest.
    if (!/^(\d{4}|HPCL)$/.test(alert.accountRef) || !(alert.amountPaise > 0) || Number.isNaN(Date.parse(alert.occurredAt))) {
      plan.unreadable.push({ mailId: mail.mailId, sender: mail.from, subject: mail.subject, receivedAt: mail.receivedAt });
      continue;
    }
    if (alert.kind === "neft_settled") {
      settled.push(alert);
      continue;
    }
    if (context.saved.some((row) => sameTransaction(row, alert))) {
      plan.alreadyRead += 1;
      continue;
    }
    const kind = alert.kind;
    const key = payeeKey(alert.counterparty);
    plan.inserts.push({
      ...alert,
      kind,
      mailId: mail.mailId,
      description: describeMail(mail.body),
      payeeKey: key,
      ...suggestionsFor({ ...alert, kind }, key, context),
    });
  }

  // A settled mail names the payee in full; give that name to its debit.
  for (const alert of settled) {
    const reference = alert.reference ?? "";
    const planned = reference ? plan.inserts.find((row) => row.reference === reference) : undefined;
    if (planned) {
      const name = fuller(planned.counterparty, alert.counterparty);
      if (name) {
        planned.counterparty = name;
        planned.payeeKey = payeeKey(name);
        Object.assign(planned, suggestionsFor(planned, planned.payeeKey, context));
      }
      continue;
    }
    const saved = reference ? context.saved.find((row) => row.reference === reference) : undefined;
    if (saved) {
      const name = fuller(saved.counterparty, alert.counterparty);
      if (name) plan.payeeUpdates.push({ id: saved.id, counterparty: name, payeeKey: payeeKey(name) });
      continue;
    }
    plan.settledWithoutDebit += 1;
  }
  return plan;
}

const minuteOf = (iso: string) => {
  const time = Date.parse(iso);
  return Number.isNaN(time) ? null : Math.floor(time / 60000);
};

/**
 * True when a saved row is the same transaction as a newly read alert: same
 * bank, account and amount, and the same bank reference. When neither has a
 * reference, the same minute stands in for it.
 */
export function sameTransaction(saved: SavedTransaction, alert: ParsedAlert): boolean {
  if (saved.source !== alert.source || saved.accountRef !== alert.accountRef || saved.amountPaise !== alert.amountPaise) {
    return false;
  }
  const savedRef = saved.reference.trim();
  const alertRef = (alert.reference ?? "").trim();
  if (savedRef || alertRef) return savedRef === alertRef;
  const a = minuteOf(saved.occurredAt ?? "");
  return a !== null && a === minuteOf(alert.occurredAt);
}

/** A short, stable id for a pasted mail, so pasting it twice doesn't save it twice. */
export function pastedMailId(mail: Omit<AlertMail, "mailId">): string {
  const text = [mail.from, mail.subject, mail.receivedAt, mail.body.replace(/\s+/g, " ").trim()].join("\n");
  let hash = 0x811c9dc5;
  let second = 0x01000193;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    hash = Math.imul(hash ^ code, 0x01000193) >>> 0;
    second = Math.imul(second ^ code, 0x5bd1e995) >>> 0;
  }
  return `paste:${hash.toString(16).padStart(8, "0")}${second.toString(16).padStart(8, "0")}`;
}

const HEADER = /^(from|subject|date|id):\s*(.*)$/i;

/**
 * Reads pasted mails. Either a JSON list of {id?, from, subject, body, date}
 * (what an export script gives), or mails written out as
 *
 *   From: sender address
 *   Subject: subject line
 *   Date: 2026-12-16 22:05
 *   (blank line, then the body)
 *
 * with a line of five or more "=" between mails. A date without a time zone
 * is India time. Returns the mails and the number of blocks that were missing
 * a sender or a date.
 */
export function readPastedMails(text: string): { mails: AlertMail[]; badBlocks: number } {
  const trimmed = text.trim();
  if (!trimmed) return { mails: [], badBlocks: 0 };
  if (trimmed.startsWith("[")) return readJson(trimmed);

  const mails: AlertMail[] = [];
  let badBlocks = 0;
  for (const block of trimmed.split(/^\s*={5,}\s*$/m)) {
    if (!block.trim()) continue;
    const lines = block.replace(/\r/g, "").split("\n");
    const fields: Record<string, string> = {};
    let index = 0;
    while (index < lines.length && !lines[index].trim()) index += 1;
    for (; index < lines.length; index++) {
      const match = HEADER.exec(lines[index].trim());
      if (!match) break;
      fields[match[1].toLowerCase()] = match[2].trim();
    }
    const body = lines.slice(index).join("\n").trim();
    const receivedAt = toIso(fields.date ?? "");
    if (!fields.from || !receivedAt || !body) {
      badBlocks += 1;
      continue;
    }
    const mail = { from: fields.from, subject: fields.subject ?? "", body, receivedAt };
    mails.push({ ...mail, mailId: fields.id || pastedMailId(mail) });
  }
  return { mails, badBlocks };
}

function readJson(text: string): { mails: AlertMail[]; badBlocks: number } {
  let list: unknown;
  try {
    list = JSON.parse(text);
  } catch {
    return { mails: [], badBlocks: 1 };
  }
  if (!Array.isArray(list)) return { mails: [], badBlocks: 1 };
  const mails: AlertMail[] = [];
  let badBlocks = 0;
  for (const item of list) {
    const row = (item ?? {}) as Record<string, unknown>;
    const text = (key: string) => (typeof row[key] === "string" ? (row[key] as string) : "");
    const receivedAt = toIso(text("date") || text("receivedAt"));
    const from = text("from");
    const body = text("body");
    if (!from || !receivedAt || !body) {
      badBlocks += 1;
      continue;
    }
    const mail = { from, subject: text("subject"), body, receivedAt };
    mails.push({ ...mail, mailId: text("id") || pastedMailId(mail) });
  }
  return { mails, badBlocks };
}

/** "2026-12-16 22:05" (India time) or any ISO time → ISO time; "" when unreadable. */
export function toIso(value: string): string {
  const text = value.trim();
  if (!text) return "";
  const local = /^(\d{4}-\d{2}-\d{2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(text);
  if (local) {
    const [, day, hour, minute, second = "00"] = local;
    return `${day}T${hour.padStart(2, "0")}:${minute}:${second}+05:30`;
  }
  const parsed = Date.parse(text);
  return Number.isNaN(parsed) ? "" : new Date(parsed).toISOString();
}
