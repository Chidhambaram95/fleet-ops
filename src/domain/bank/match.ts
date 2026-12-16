import type { ParsedAlert } from "./types";

/**
 * Payee clean-up, crew name matching, bus suggestion and the balance check
 * for bank alert lines. Pure rules, no database.
 */

/** The payee key used for "remember this payee": lower case, no trailing ids. */
export function payeeKey(name: string): string {
  return name
    .toLowerCase()
    .replace(/[-*/]+\s*[\dx]*\s*$/i, "")
    .replace(/[^a-z0-9 ]+/g, " ")
    .replace(/\s+\d+\s*$/, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * A rough sound key for Tamil names written in English, so that spellings
 * such as "jagadeesh" and "Jagadheesh" or "Sakthivel" and "Sakthi vel" meet.
 */
export function nameKey(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z]/g, "")
    .replace(/([bcdgjkpt])h/g, "$1")
    .replace(/sh/g, "s")
    .replace(/w/g, "v")
    .replace(/z/g, "s")
    .replace(/ee|ii|y/g, "i")
    .replace(/oo|uu/g, "u")
    .replace(/aa/g, "a")
    .replace(/(.)\1+/g, "$1");
}

function distance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let previous = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const current = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, previous + (a[i - 1] === b[j - 1] ? 0 : 1));
      previous = current;
    }
  }
  return row[b.length];
}

function likeness(a: string, b: string): number {
  if (!a || !b) return 0;
  return 1 - distance(a, b) / Math.max(a.length, b.length);
}

export type CrewName = { id: string; name: string };

/**
 * The crew member a bank payee most likely is, or null. A match needs a close
 * spelling and must be clearly better than the next person, so two crew with
 * similar names never get a guess.
 */
export function matchCrew(payee: string, crew: CrewName[]): string | null {
  const cleaned = payeeKey(payee);
  if (!cleaned) return null;
  const full = nameKey(cleaned);
  const first = nameKey(cleaned.split(" ")[0]);
  const scored = crew
    .map((person) => {
      const personFull = nameKey(person.name);
      const personFirst = nameKey(person.name.trim().split(/\s+/)[0] ?? "");
      const score = Math.max(likeness(full, personFull), likeness(first, personFirst) - 0.05);
      return { id: person.id, score };
    })
    .sort((a, b) => b.score - a.score);
  const [best, next] = scored;
  if (!best || best.score < 0.85) return null;
  if (next && best.score - next.score < 0.1) return null;
  return best.id;
}

export type CrewDay = { personId: string; busId: string; day: string };

/**
 * The bus to suggest for a crew payment: the bus the person worked most days
 * on in the Day book between `from` and `to` (inclusive), else the bus their
 * crew login is linked to, else none. Ties go to the bus worked most recently.
 */
export function suggestBus(
  personId: string,
  crewDays: CrewDay[],
  from: string,
  to: string,
  loginBusId: string | null,
): string | null {
  const counts = new Map<string, { days: number; last: string }>();
  for (const row of crewDays) {
    if (row.personId !== personId || row.day < from || row.day > to) continue;
    const seen = counts.get(row.busId) ?? { days: 0, last: "" };
    seen.days += 1;
    if (row.day > seen.last) seen.last = row.day;
    counts.set(row.busId, seen);
  }
  const ranked = [...counts.entries()].sort(
    (a, b) => b[1].days - a[1].days || b[1].last.localeCompare(a[1].last),
  );
  return ranked[0]?.[0] ?? loginBusId ?? null;
}

export type ChainGap = {
  accountRef: string;
  /** The alert whose balance didn't follow from the one before. */
  at: string;
  /** Balance expected from the earlier alerts, and the one the bank showed. */
  expectedPaise: number;
  shownPaise: number;
};

/**
 * Checks each account's balances in time order. When an alert's balance
 * doesn't equal the previous balance plus or minus the alerts in between,
 * a mail was probably missed (or a charge came with no mail).
 */
export function balanceGaps(alerts: Pick<ParsedAlert, "accountRef" | "kind" | "direction" | "amountPaise" | "occurredAt" | "balanceAfterPaise">[]): ChainGap[] {
  const gaps: ChainGap[] = [];
  const byAccount = new Map<string, typeof alerts>();
  for (const alert of alerts) {
    // A "settled" mail repeats a debit already counted, and the fuel wallet
    // is spent at the pump with no mail, so neither can be chained.
    if (alert.kind === "neft_settled" || alert.accountRef === "HPCL") continue;
    const list = byAccount.get(alert.accountRef) ?? [];
    list.push(alert);
    byAccount.set(alert.accountRef, list);
  }
  for (const [accountRef, list] of byAccount) {
    const ordered = [...list].sort((a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt));
    let running: number | null = null;
    for (const alert of ordered) {
      const signed = alert.direction === "credit" ? alert.amountPaise : -alert.amountPaise;
      if (running !== null) running += signed;
      if (alert.balanceAfterPaise === null) continue;
      if (running !== null && running !== alert.balanceAfterPaise) {
        gaps.push({ accountRef, at: alert.occurredAt, expectedPaise: running, shownPaise: alert.balanceAfterPaise });
      }
      running = alert.balanceAfterPaise;
    }
  }
  return gaps;
}
