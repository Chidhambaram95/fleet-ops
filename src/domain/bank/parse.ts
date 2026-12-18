import type { AlertMail, AlertSettings, ParseOutcome, ParsedAlert, SkipReason } from "./types";

/**
 * Reads one KVB, HDFC or HPCL DriveTrack alert mail.
 *
 * Each bank writes its alerts in a fixed sentence, so each kind of alert has
 * one pattern. A mail from a tracked sender that matches no pattern comes
 * back "unreadable" so it can be shown, never silently lost. OTP and login
 * mails, and every HDFC mail other than a transfer to a company account or an
 * IntrCity payout, are skipped before any field is kept.
 */
export function readAlertMail(mail: AlertMail, settings: AlertSettings): ParseOutcome {
  const sender = senderOf(mail.from);
  if (!sender) return skip("not_a_bank_sender");

  const subject = squash(mail.subject);
  const text = squash(mail.body);
  if (/tokencode/i.test(subject) || /\bOTP\b|one[- ]time password/i.test(text)) return skip("otp_or_login");

  if (sender === "kvb") return onlyTracked(readKvb(subject, text, mail, settings), settings);
  if (sender === "hdfc") return readHdfc(text, mail, settings);
  return onlyTracked(readHpcl(subject, text), settings);
}

/**
 * Keeps a KVB or HPCL transaction only when its account, card or wallet is in
 * the company's bank settings, so other accounts that write to the same Gmail
 * never reach the review list. (HDFC has its own rules in readHdfc.)
 */
function onlyTracked(outcome: ParseOutcome, settings: AlertSettings): ParseOutcome {
  if (outcome.status !== "parsed") return outcome;
  const { alert } = outcome;
  const tracked = alert.source === "hpcl" ? settings.hpclTracked : settings.ownAccounts.includes(alert.accountRef);
  return tracked ? outcome : skip("account_not_tracked");
}

// ---------------------------------------------------------------- senders

function senderOf(from: string): "kvb" | "hdfc" | "hpcl" | null {
  const address = (from.match(/<([^>]+)>/)?.[1] ?? from).trim().toLowerCase();
  if (address === "kvb-no.reply@kvb.bank.in") return "kvb";
  if (address === "alerts@hdfcbank.bank.in" || address === "alerts@hdfcbank.net") return "hdfc";
  if (address === "report@drivetrackplus.com") return "hpcl";
  return null;
}

// ---------------------------------------------------------------- KVB

const AMOUNT = String.raw`([\d,]+\.\d{2})`;

function readKvb(subject: string, text: string, mail: AlertMail, settings: AlertSettings): ParseOutcome {
  // Account debit: "A/c X1111 Debited INR 1,000.00 on 01-Jan-27 10:00:00*NEFT DR-REF-PAYEE*DLite.Avl Bal INR 9,000.00."
  let m = text.match(
    new RegExp(
      String.raw`A/c\s+X+(\d{4})\s+Debited\s+INR\s+${AMOUNT}\s+on\s+(\d{2}-[A-Za-z]{3}-\d{2})\s+(\d{2}:\d{2}:\d{2})\s*\*(.*?)\*\s*([^*]*?)\.\s*Avl Bal INR\s+${AMOUNT}`,
    ),
  );
  if (m) {
    const [, account, amount, day, time, details, app, balance] = m;
    const detail = kvbDebitDetails(details, app);
    return parsed({
      source: "kvb",
      kind: "account_debit",
      direction: "debit",
      accountRef: account,
      amountPaise: paise(amount),
      occurredAt: istTime(monthNameDate(day), time),
      channel: detail.channel,
      reference: detail.reference ?? subjectRef(subject),
      counterparty: detail.counterparty,
      counterpartyAccount: detail.counterpartyAccount,
      place: null,
      balanceAfterPaise: paise(balance),
    });
  }

  // NEFT settled: "Your NEFT Transfer of INR: 1,000.00 from A/c No:XX01111 to PAYEE NAME Ref No : REF is settled. Avl Bal INR …"
  m = text.match(
    new RegExp(
      String.raw`NEFT Transfer of INR:\s*${AMOUNT}\s+from A/c No:\s*X*(\d+)\s+to\s+(.+?)\s+Ref No\s*:\s*(\S+)\s+is settled`,
    ),
  );
  if (m) {
    const [, amount, account, payee, reference] = m;
    return parsed({
      source: "kvb",
      kind: "neft_settled",
      direction: "debit",
      accountRef: account.slice(-4),
      amountPaise: paise(amount),
      occurredAt: receivedIst(mail.receivedAt),
      channel: "neft",
      reference,
      counterparty: payee.trim(),
      counterpartyAccount: null,
      place: null,
      // The balance on a "settled" mail is the balance when it settled, not after this debit.
      balanceAfterPaise: null,
    });
  }

  // Card swipe: "Card No. XX2222 Debited INR 500.00 on 01-Jan-27 12:00:00 * Merchant/Town/12:00 PM * Avl Bal is INR 8,500.00"
  m = text.match(
    new RegExp(
      String.raw`Card No\.\s*X*(\d{4})\s+Debited\s+INR\s+${AMOUNT}\s+on\s+(\d{2}-[A-Za-z]{3}-\d{2})\s+(\d{2}:\d{2}:\d{2})\s*\*\s*(.+?)\s*\*\s*Avl Bal is INR\s+${AMOUNT}`,
    ),
  );
  if (m) {
    const [, card, amount, day, time, details, balance] = m;
    const parts = details.split("/").map((part) => part.trim());
    const merchant = parts[0] ?? details;
    const place = parts.length >= 3 ? parts[1] : null;
    return parsed({
      source: "kvb",
      kind: "card_debit",
      direction: "debit",
      accountRef: settings.cardAccounts[card] ?? card,
      amountPaise: paise(amount),
      occurredAt: istTime(monthNameDate(day), time),
      channel: "card",
      reference: subjectRef(subject),
      counterparty: merchant,
      counterpartyAccount: null,
      place: place || null,
      balanceAfterPaise: paise(balance),
    });
  }

  // RTGS inward: "YOU HAVE RECEIVED AN RTGS INWARD Date : 01-JAN-27 Acct No : XXXX01111 Amt : 10,000.00 Sender Name : X … Utr No : UTR"
  m = text.match(
    new RegExp(
      String.raw`RTGS INWARD\s+Date\s*:\s*(\d{2}-[A-Za-z]{3}-\d{2})\s+Acct No\s*:\s*X*(\d+)\s+Amt\s*:\s*${AMOUNT}\s+Sender Name\s*:\s*(.+?)\s+Sender Bank.*?Utr No\s*:\s*(\S+)`,
    ),
  );
  if (m) {
    const [, day, account, amount, sender, utr] = m;
    const date = monthNameDate(day);
    return parsed({
      source: "kvb",
      kind: "credit",
      direction: "credit",
      accountRef: account.slice(-4),
      amountPaise: paise(amount),
      occurredAt: onDay(date, mail.receivedAt),
      channel: "rtgs",
      reference: utr,
      counterparty: sender.trim(),
      counterpartyAccount: text.match(/Sender Bank Acct No\s*:\s*X*(\d+)/)?.[1]?.slice(-4) ?? null,
      place: null,
      balanceAfterPaise: null,
    });
  }

  // IMPS inward: "Your a/c no. XXXXXXXXXXXX1111 is credited by INR 2,000.00 on 01-01-27 by a/c linked to mobile xxxxxx0000 (IMPS Ref no. N). Avl Bal INR …"
  m = text.match(
    new RegExp(
      String.raw`a/c no\.\s*X*(\d{4})\s+is credited by INR\s+${AMOUNT}\s+on\s+(\d{2}-\d{2}-\d{2})\s+by\s+(.+?)\s*\(IMPS Ref no\.\s*(\d+)\)\.?\s*Avl Bal INR\s+${AMOUNT}`,
      "i",
    ),
  );
  if (m) {
    const [, account, amount, day, by, reference, balance] = m;
    return parsed({
      source: "kvb",
      kind: "credit",
      direction: "credit",
      accountRef: account,
      amountPaise: paise(amount),
      occurredAt: onDay(numericDate(day), mail.receivedAt),
      channel: "imps",
      reference,
      counterparty: by.replace(/^a\/c\s+/i, "").trim(),
      counterpartyAccount: null,
      place: null,
      balanceAfterPaise: paise(balance),
    });
  }

  if (/beneficiary|login|logged in|password|offer/i.test(subject + " " + text) && !/debited|credited/i.test(text)) {
    return skip("not_a_transaction");
  }
  return { status: "unreadable", reason: "This KVB mail is in a wording Fleetops doesn't know yet." };
}

/** The part between the two stars of a KVB debit: reference, payee, and how it was paid. */
function kvbDebitDetails(details: string, app: string) {
  const d = details.trim();
  // Within-bank transfer: "MB-WITHIN-DR:XXXX1111-CR:XXXX3333-1"
  const within = d.match(/WITHIN-DR:X*(\d{4})-CR:X*(\d{4})/i);
  if (within) {
    return {
      channel: "internal" as const,
      reference: null,
      counterparty: `KVB A/c ending ${within[2]}`,
      counterpartyAccount: within[2],
    };
  }
  // "NEFT DR-REF-PAYEE" or "REF-PAYEE-BENEFICIARY ID-"
  const body = d.replace(/^(NEFT|RTGS|IMPS|UPI)\s*DR-/i, "");
  const scheme = d.match(/^(NEFT|RTGS|IMPS|UPI)\s*DR-/i)?.[1]?.toLowerCase();
  const pieces = body.split("-").map((piece) => piece.trim()).filter(Boolean);
  const reference = pieces[0] && /\d/.test(pieces[0]) ? pieces[0] : null;
  const payee = (reference ? pieces[1] : pieces[0]) ?? d;
  const channel =
    scheme === "neft" || scheme === "rtgs" || scheme === "imps" || scheme === "upi"
      ? scheme
      : reference && /^KVBLH/i.test(reference)
        ? "neft"
        : /net\s*banking|dlite/i.test(app)
          ? "net_banking"
          : "other";
  return { channel: channel as ParsedAlert["channel"], reference, counterparty: payee, counterpartyAccount: null };
}

function subjectRef(subject: string): string | null {
  const ref = subject.match(/Ref\.?\s*No\s*[:.]?\s*([A-Za-z0-9]+)/i)?.[1];
  return ref ?? null;
}

// ---------------------------------------------------------------- HDFC

function readHdfc(text: string, mail: AlertMail, settings: AlertSettings): ParseOutcome {
  const own = new Set(settings.ownAccounts);

  // Completed RTGS: "Amount: INR 10,000.00 Credited to beneficiary A/c ending: XX1111 Date & Time: 01-01-2027 at 10:00:00 Reference Number: UTR"
  let m = text.match(
    new RegExp(
      String.raw`RTGS transfer has been completed.*?Amount:\s*INR\s+${AMOUNT}\s+Credited to beneficiary A/c ending:\s*X*(\d{4})\s+Date & Time:\s*(\d{2}-\d{2}-\d{4})\s+at\s+(\d{2}:\d{2}:\d{2})\s+Reference Number:\s*(\S+)`,
      "i",
    ),
  );
  if (m) {
    const [, amount, to, day, time, reference] = m;
    if (!own.has(to)) return skip("hdfc_not_tracked");
    // This mail doesn't always say which HDFC account the money left.
    const from = hdfcAccount(text, settings);
    if (!from) {
      return { status: "unreadable", reason: "This HDFC transfer mail doesn't say which HDFC account it left." };
    }
    return parsed({
      source: "hdfc",
      kind: "transfer_out",
      direction: "debit",
      accountRef: from,
      amountPaise: paise(amount),
      occurredAt: istTime(numericDate(day), time),
      channel: "rtgs",
      reference,
      counterparty: `Own account ending ${to}`,
      counterpartyAccount: to,
      place: null,
      balanceAfterPaise: null,
    });
  }

  // IMPS out: "INR 2,000.00 has been debited from your account ending xxxxxxxxxx4444 on 01-01-27 and credited to the account ending xxxxxxxxxx1111 via IMPS. IMPS Reference No: N Available Balance: INR …"
  m = text.match(
    new RegExp(
      String.raw`INR\s+${AMOUNT}\s+has been debited from your account ending\s+x*(\d{4})\s+on\s+(\d{2}-\d{2}-\d{2})\s+and credited to the account ending\s+x*(\d{4})\s+via IMPS\.?\s*IMPS Reference No:\s*(\d+)(?:\s+Available Balance:\s*INR\s+${AMOUNT})?`,
      "i",
    ),
  );
  if (m) {
    const [, amount, from, day, to, reference, balance] = m;
    if (!own.has(to)) return skip("hdfc_not_tracked");
    return parsed({
      source: "hdfc",
      kind: "transfer_out",
      direction: "debit",
      accountRef: from,
      amountPaise: paise(amount),
      occurredAt: onDay(numericDate(day), mail.receivedAt),
      channel: "imps",
      reference,
      counterparty: `Own account ending ${to}`,
      counterpartyAccount: to,
      place: null,
      balanceAfterPaise: balance ? paise(balance) : null,
    });
  }

  // Credit: "Amount received: INR 5,000.00 Account: XX4444 Date: 01-JAN-2027 Reference Details: NEFT Cr-IFSC-PAYER-BENEFICIARY-REF Available Balance: INR …"
  m = text.match(
    new RegExp(
      String.raw`Amount received:\s*INR\s+${AMOUNT}\s+Account:\s*X*(\d{4})\s+Date:\s*(\d{2}-[A-Za-z]{3}-\d{4})\s+Reference Details:\s*(.+?)\s+Available Balance:\s*INR\s+${AMOUNT}`,
      "i",
    ),
  );
  if (m) {
    const [, amount, account, day, reference, balance] = m;
    const pieces = reference.split("-").map((piece) => piece.trim());
    // "NEFT Cr", IFSC, payer, beneficiary name, reference
    const payer = pieces.length >= 5 ? pieces[2] : reference;
    const isIntercity = settings.intercityPayers.some((name) => payer.toLowerCase().includes(name.toLowerCase()));
    if (!isIntercity) return skip("hdfc_not_tracked");
    return parsed({
      source: "hdfc",
      kind: "credit",
      direction: "credit",
      accountRef: account,
      amountPaise: paise(amount),
      occurredAt: onDay(monthNameDate(day), mail.receivedAt),
      channel: /^NEFT/i.test(reference) ? "neft" : /^RTGS/i.test(reference) ? "rtgs" : "other",
      reference: pieces.length >= 5 ? pieces[pieces.length - 1] : null,
      counterparty: payer,
      counterpartyAccount: null,
      place: null,
      balanceAfterPaise: paise(balance),
    });
  }

  if (/initiated RTGS transaction/i.test(text)) return skip("duplicate_notice");

  // Anything else from HDFC is Praveen's own banking and is not kept. Only a
  // mail that names a company account but can't be read is shown.
  const namesOwn = [...own].some((last4) => new RegExp(String.raw`(?:X|x|ending\s*:?\s*)${last4}\b`).test(text));
  if (namesOwn && /debited|credited/i.test(text)) {
    return { status: "unreadable", reason: "This HDFC mail mentions a company account in a wording Fleetops doesn't know yet." };
  }
  return skip("hdfc_not_tracked");
}

/** The HDFC account a mail names, else the company's only tracked HDFC account, else null. */
function hdfcAccount(text: string, settings: AlertSettings): string | null {
  const named = text.match(/HDFC Bank A\/c\s+X*(\d{4})/i)?.[1] ?? text.match(/account ending\s+x*(\d{4})/i)?.[1];
  if (named) return named;
  return settings.hdfcAccounts.length === 1 ? settings.hdfcAccounts[0] : null;
}

// ---------------------------------------------------------------- HPCL DriveTrack Plus

function readHpcl(subject: string, text: string): ParseOutcome {
  // "CCMS Recharge through ICICI UPI of Rs. 5000.00 bearing Track ID N, initiated on 1/2/2027 9:15:00 PM was successful . Your present balance is 5100.00."
  const m = text.match(
    new RegExp(
      String.raw`CCMS Recharge through\s+(.+?)\s+of Rs\.?\s*${AMOUNT}\s+bearing Track ID\s+(\d+),?\s+initiated on\s+(\d{1,2})/(\d{1,2})/(\d{4})\s+(\d{1,2}):(\d{2}):(\d{2})\s*(AM|PM)\s+was successful.*?present balance is\s+${AMOUNT}`,
      "i",
    ),
  );
  if (m) {
    const [, via, amount, track, month, day, year, hour, minute, second, half, balance] = m;
    let h = Number(hour) % 12;
    if (half.toUpperCase() === "PM") h += 12;
    const date = `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
    return parsed({
      source: "hpcl",
      kind: "fuel_recharge",
      direction: "credit",
      accountRef: "HPCL",
      amountPaise: paise(amount),
      occurredAt: istTime(date, `${String(h).padStart(2, "0")}:${minute}:${second}`),
      channel: "wallet",
      reference: track,
      counterparty: `Recharge via ${via.trim()}`,
      counterpartyAccount: null,
      place: null,
      balanceAfterPaise: paise(balance),
    });
  }
  if (/recharge/i.test(subject) && /successful/i.test(text)) {
    return { status: "unreadable", reason: "This DriveTrack recharge mail is in a wording Fleetops doesn't know yet." };
  }
  return skip("not_a_transaction");
}

// ---------------------------------------------------------------- helpers

function parsed(alert: ParsedAlert): ParseOutcome {
  return { status: "parsed", alert };
}

function skip(reason: SkipReason): ParseOutcome {
  return { status: "skipped", reason };
}

/**
 * The bank's own sentence for a transaction, to show as its description:
 * greetings and the footer (helpline, disclaimer) cut off, and any run of 7 or
 * more digits (account, phone or card numbers) cut to its last four, so no
 * full number is stored. At most 300 characters.
 */
export function describeMail(body: string): string {
  let text = squash(body);
  text = text.replace(/^(dear (customer|sir|madam)[^,.:]*[,.:]?\s*)/i, "");
  text = text.replace(/^(greetings from [^!.]*[!.]*\s*)/i, "");
  text = text.replace(/^(this is to inform you that,?\s*)/i, "");
  const footer = text.search(
    /\b(not you\?|for disputes|kvb note|notify the bank|if you did not|if this (transaction|was) not|disclaimer|warm regards|regards,|this is a system generated|please do not reply)/i,
  );
  if (footer > 0) text = text.slice(0, footer);
  text = text.replace(/\d{7,}/g, (digits) => `XX${digits.slice(-4)}`);
  text = text.replace(/[\s,.*-]+$/, "").trim();
  return text.length > 300 ? `${text.slice(0, 299).trimEnd()}…` : text;
}

/** One line, single spaces: alert bodies come wrapped in table bars and line breaks. */
function squash(value: string): string {
  return value.replace(/\|/g, " ").replace(/\s+/g, " ").trim();
}

/** "1,02,000.50" or "1,02000.50" → paise as a whole number. */
export function paise(amount: string): number {
  const clean = amount.replace(/,/g, "");
  const [rupees, fraction = "0"] = clean.split(".");
  return Number(rupees) * 100 + Number(fraction.padEnd(2, "0").slice(0, 2));
}

const MONTHS: Record<string, string> = {
  jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06",
  jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12",
};

/** "16-Dec-26", "16-DEC-26" or "16-DEC-2026" → "2026-12-16". */
function monthNameDate(value: string): string {
  const [day, month, year] = value.split("-");
  const fullYear = year.length === 2 ? `20${year}` : year;
  return `${fullYear}-${MONTHS[month.toLowerCase()]}-${day}`;
}

/** "11-12-26" or "16-12-2026" (day first) → "2026-12-11". */
function numericDate(value: string): string {
  const [day, month, year] = value.split("-");
  const fullYear = year.length === 2 ? `20${year}` : year;
  return `${fullYear}-${month}-${day}`;
}

function istTime(date: string, time: string): string {
  return `${date}T${time}+05:30`;
}

/** The mail's arrival time, in India time. */
function receivedIst(receivedAt: string): string {
  const shifted = new Date(new Date(receivedAt).getTime() + 330 * 60 * 1000);
  return `${shifted.toISOString().slice(0, 19)}+05:30`;
}

/** A date-only alert: the arrival time if it arrived that day (India time), else the start of that day. */
function onDay(date: string, receivedAt: string): string {
  const arrival = receivedIst(receivedAt);
  return arrival.startsWith(date) ? arrival : `${date}T00:00:00+05:30`;
}
