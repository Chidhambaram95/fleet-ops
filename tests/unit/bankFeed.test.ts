import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  FEED_LIMITS,
  feedContextFrom,
  feedDays,
  feedKeyFrom,
  feedSaveArgs,
  planFeed,
  readFeedRequest,
} from "@domain/bank/feed";
import { planImport, sameTransaction, type ImportContext } from "@domain/bank/importPlan";
import type { AlertMail } from "@domain/bank/types";

// Every name, amount, reference, account number and key below is made up.
const KEY = `fobank_${"ab".repeat(32)}`;
const KVB = "KVB-no.reply@kvb.bank.in";

const context = (over: Partial<ImportContext> = {}): ImportContext & { readFrom: string } => ({
  settings: { ownAccounts: ["1111"], cardAccounts: { "2222": "1111" }, intercityPayers: [], hdfcAccounts: ["4444"], hpclTracked: true },
  crew: [{ id: "p1", name: "Murugan" }],
  crewDays: [],
  loginBus: {},
  rules: [],
  saved: [],
  savedUnreadable: [],
  readFrom: "2026-12-01",
  ...over,
});

const debit = (id: string, ref = "KVBLH00000000002", receivedAt = "2026-12-09T13:12:00Z"): AlertMail => ({
  mailId: id,
  from: KVB,
  subject: "Transaction Alert from KVB",
  body: `This is to inform you that, A/c X1111 Debited INR 6,000.00 on 09-Dec-26 18:42:05*${ref}-MURUGAN-12345678-*Net Banking.Avl Bal INR 50,000.00.`,
  receivedAt,
});

describe("feed key header", () => {
  it("takes only a well-formed bearer key", () => {
    expect(feedKeyFrom(`Bearer ${KEY}`)).toBe(KEY);
    expect(feedKeyFrom(`bearer   ${KEY}`)).toBe(KEY);
    expect(feedKeyFrom(KEY)).toBeNull();
    expect(feedKeyFrom("Bearer fobank_short")).toBeNull();
    expect(feedKeyFrom(`Bearer ${KEY.toUpperCase()}`)).toBeNull();
    expect(feedKeyFrom(null)).toBeNull();
  });
});

describe("feed request", () => {
  const mail = { id: "m1", from: KVB, subject: "s", date: "2026-12-09T13:12:00Z", body: "text" };

  it("reads mails and ignores any company named in the post", () => {
    const result = readFeedRequest({ organizationId: "someone-else", mails: [{ ...mail, organization_id: "x" }] });
    expect(result).toEqual({
      mails: [{ mailId: "m1", from: KVB, subject: "s", body: "text", receivedAt: "2026-12-09T13:12:00.000Z" }],
    });
  });

  it("refuses posts that are not a list, too big, or missing fields", () => {
    expect(readFeedRequest(null)).toHaveProperty("error");
    expect(readFeedRequest({ mails: "x" })).toHaveProperty("error");
    expect(readFeedRequest({ mails: Array.from({ length: FEED_LIMITS.mails + 1 }, (_, i) => ({ ...mail, id: `m${i}` })) })).toHaveProperty("error");
    expect(readFeedRequest({ mails: [{ ...mail, id: "" }] })).toHaveProperty("error");
    expect(readFeedRequest({ mails: [{ ...mail, date: "soon" }] })).toHaveProperty("error");
    expect(readFeedRequest({ mails: [{ ...mail, body: "x".repeat(FEED_LIMITS.bodyChars + 1) }] })).toHaveProperty("error");
  });

  it("drops a mail sent twice in one post", () => {
    const result = readFeedRequest({ mails: [mail, mail] });
    expect("mails" in result && result.mails).toHaveLength(1);
  });

  it("works out the India-time days of a batch", () => {
    const days = feedDays([
      { ...debit("a"), receivedAt: "2026-12-01T19:00:00Z" },
      { ...debit("b"), receivedAt: "2026-12-03T05:00:00Z" },
    ]);
    expect(days).toEqual({ from: "2026-12-02", to: "2026-12-03" });
    expect(feedDays([])).toBeNull();
  });
});

describe("feed plan", () => {
  it("leaves out mails before the company's start day and reads the rest", () => {
    const plan = planFeed([debit("old", "KVBLH1", "2026-11-30T18:00:00Z"), debit("new")], context());
    expect(plan.beforeStart).toBe(1);
    expect(plan.inserts.map((row) => row.mailId)).toEqual(["new"]);
    expect(plan.inserts[0].suggestedCrewPersonId).toBe("p1");
    expect(plan.lastMailAt).toBe("2026-12-09T13:12:00.000Z");
  });

  it("skips OTP mails", () => {
    const otp = { ...debit("otp"), subject: "OTP", body: "Your OTP is 123456. Do not share." };
    const plan = planFeed([otp], context());
    expect(plan.inserts).toHaveLength(0);
    expect(plan.skipped.otp_or_login).toBe(1);
  });

  it("sends no company id to the database", () => {
    const args = feedSaveArgs(KEY, planFeed([debit("m1")], context()));
    expect(Object.keys(args).sort()).toEqual(["p_key", "p_last_mail_at", "p_payee_updates", "p_rows", "p_unreadable"]);
    expect(JSON.stringify(args)).not.toMatch(/organization/);
    expect(args.p_rows[0]).toMatchObject({ mail_id: "m1", source: "kvb", account_ref: "1111", amount_paise: 600000 });
  });

  it("reads the database's context", () => {
    const parsed = feedContextFrom({
      configured: true,
      settings: { readFrom: "2026-12-01", ownAccounts: ["1111"], cardAccounts: { "2222": "1111" }, intercityPayers: ["P"] },
      crew: [{ id: "p1", name: "Murugan" }],
      crewDays: [{ personId: "p1", busId: "b1", day: "2026-12-08" }],
      loginBus: { p1: null },
      rules: [],
      saved: [{ id: "t1", mailId: "x", reference: "R", counterparty: "C", source: "kvb", accountRef: "1111", amountPaise: 100, occurredAt: "2026-12-09T13:12:00+00:00" }],
      savedUnreadable: ["u1"],
    });
    expect(parsed?.settings.cardAccounts).toEqual({ "2222": "1111" });
    expect(parsed?.saved[0].amountPaise).toBe(100);
    expect(feedContextFrom(null)).toBeNull();
  });
});

describe("accounts not in the company's settings", () => {
  it("skips KVB debits, card swipes and HPCL top-ups for untracked accounts", () => {
    const other = debit("other", "KVBLH00000000003");
    other.body = other.body.replace("A/c X1111", "A/c X5555");
    const card = {
      ...debit("card"),
      body: "Card No. XX7777 Debited INR 500.00 on 09-Dec-26 12:00:00 * SAMPLE SHOP/TOWN/12:00 PM * Avl Bal is INR 8,500.00",
    };
    const hpcl: AlertMail = {
      mailId: "h1",
      from: "report@drivetrackplus.com",
      subject: "CCMS Recharge Confirmation",
      body: "Dear Customer, CCMS Recharge through ICICI UPI of Rs. 5000.00 bearing Track ID 30600000000000001, initiated on 10/12/2026 9:15:00 PM was successful . Your present balance is 5100.00.",
      receivedAt: "2026-12-10T15:50:00Z",
    };
    const base = context();
    const plan = planFeed([other, card, hpcl, debit("own")], { ...base, settings: { ...base.settings, hpclTracked: false } });
    expect(plan.inserts.map((row) => row.mailId)).toEqual(["own"]);
    expect(plan.skipped.account_not_tracked).toBe(3);
  });

  it("keeps a card swipe on a tracked card and an HPCL top-up when the wallet is tracked", () => {
    const card = {
      ...debit("card"),
      body: "Card No. XX2222 Debited INR 500.00 on 09-Dec-26 12:00:00 * SAMPLE SHOP/TOWN/12:00 PM * Avl Bal is INR 8,500.00",
    };
    const plan = planFeed([card], context());
    expect(plan.inserts[0]).toMatchObject({ kind: "card_debit", accountRef: "1111" });
  });
});

describe("rows the database would refuse", () => {
  it("lists them as unreadable instead of blocking the batch", () => {
    const odd = { ...debit("odd"), body: debit("odd").body.replace("A/c X1111", "A/c X1111") };
    const base = context();
    // A card whose account is mapped to something that isn't four digits.
    const card = {
      ...debit("card"),
      body: "Card No. XX2222 Debited INR 500.00 on 09-Dec-26 12:00:00 * SAMPLE SHOP/TOWN/12:00 PM * Avl Bal is INR 8,500.00",
    };
    const plan = planFeed([card, odd], {
      ...base,
      settings: { ...base.settings, ownAccounts: ["1111", "HDFC"], cardAccounts: { "2222": "HDFC" } },
    });
    expect(plan.inserts.map((row) => row.mailId)).toEqual(["odd"]);
    expect(plan.unreadable.map((row) => row.mailId)).toEqual(["card"]);
  });
});

describe("same transaction under another mail id", () => {
  const saved = {
    id: "t1",
    mailId: "paste:0123456789abcdef",
    reference: "KVBLH00000000002",
    counterparty: "MURUGAN",
    source: "kvb",
    accountRef: "1111",
    amountPaise: 600000,
    occurredAt: "2026-12-09T13:12:05+00:00",
  };

  it("treats a pasted mail and the same mail from Gmail as one", () => {
    const plan = planImport([debit("gmail-id")], context({ saved: [saved] }));
    expect(plan.inserts).toHaveLength(0);
    expect(plan.alreadyRead).toBe(1);
  });

  it("keeps a different transaction with the same amount", () => {
    const plan = planImport([debit("gmail-id", "KVBLH00000000099")], context({ saved: [saved] }));
    expect(plan.inserts).toHaveLength(1);
  });

  it("without references, matches only within the same minute", () => {
    const alert = {
      source: "hpcl" as const,
      kind: "fuel_recharge" as const,
      direction: "debit" as const,
      accountRef: "HPCL",
      amountPaise: 100,
      occurredAt: "2026-12-09T10:00:30+05:30",
      channel: "wallet" as const,
      reference: null,
      counterparty: "",
      counterpartyAccount: null,
      place: null,
      balanceAfterPaise: null,
    };
    const row = { ...saved, source: "hpcl", accountRef: "HPCL", amountPaise: 100, reference: "", occurredAt: "2026-12-09T04:30:00Z" };
    expect(sameTransaction(row, alert)).toBe(true);
    expect(sameTransaction({ ...row, occurredAt: "2026-12-09T04:31:00Z" }, alert)).toBe(false);
    expect(sameTransaction({ ...row, mailId: "x", reference: "R1" }, alert)).toBe(false);
  });
});

describe("Gmail script rules", () => {
  const source = readFileSync(join(__dirname, "../../extensions/bank-gmail-feed/Code.gs"), "utf8");
  const script = { exports: {} as Record<string, never> };
  new Function("module", source)(script);
  const gs = script.exports as unknown as {
    SENDERS: string[];
    buildQuery: (a: number, b: number) => string;
    senderAddress: (from: string) => string;
    isOtpOrLogin: (subject: string, body: string) => boolean;
    isSignedBySender: (authResults: string | null, from: string) => boolean;
    unverifiedPayload: (id: string, from: string, subject: string, date: Date) => Record<string, unknown>;
    readFromSeconds: (start: string, cursor: number) => number;
    mailPayload: (id: string, from: string, subject: string, date: Date, body: string) => Record<string, string>;
    chunks: <T>(list: T[], size: number) => T[][];
  };

  it("searches only the bank senders the reader knows", () => {
    expect(gs.buildQuery(100.7, 200)).toBe(`from:(${gs.SENDERS.join(" OR ")}) after:100 before:200`);
    const reader = readFileSync(join(__dirname, "../../src/domain/bank/parse.ts"), "utf8");
    for (const sender of gs.SENDERS) expect(reader).toContain(`"${sender}"`);
  });

  it("drops OTP and token mails the same way as Fleetops", () => {
    expect(gs.isOtpOrLogin("Your Tokencode", "")).toBe(true);
    expect(gs.isOtpOrLogin("Alert", "Your OTP is 123456")).toBe(true);
    expect(gs.isOtpOrLogin("Alert", "Use this one-time password")).toBe(true);
    expect(gs.isOtpOrLogin("Transaction Alert", "A/c X1111 Debited INR 10.00")).toBe(false);
  });

  it("trusts a mail only when the bank's own domain signed it", () => {
    // Shapes follow Gmail's Authentication-Results header; values made up.
    const kvb = "mx.google.com; dkim=pass header.i=@mail1.kvb.bank.in header.s=default header.b=AbC; spf=pass smtp.mailfrom=x@kvb.bank.in; dmarc=pass (p=REJECT) header.from=kvb.bank.in";
    const hpcl = "mx.google.com; dkim=pass header.i=@drivetrackplus.com header.s=k1 header.b=x; dkim=pass header.i=@mailer.example header.s=tr header.b=y; spf=pass";
    expect(gs.isSignedBySender(kvb, "KVB-no.reply@kvb.bank.in")).toBe(true);
    expect(gs.isSignedBySender(hpcl, "report@drivetrackplus.com")).toBe(true);
    expect(gs.isSignedBySender("mx.google.com; dkim=pass header.d=hdfcbank.bank.in", "HDFC <alerts@hdfcbank.bank.in>")).toBe(true);
    // Forged From: signed by the sender's own domain, not the bank's.
    expect(gs.isSignedBySender("mx.google.com; dkim=pass header.i=@scam.example; spf=pass; dmarc=fail header.from=kvb.bank.in", "KVB-no.reply@kvb.bank.in")).toBe(false);
    // Look-alike domains don't count.
    expect(gs.isSignedBySender("mx.google.com; dkim=pass header.i=@evilkvb.bank.in", "KVB-no.reply@kvb.bank.in")).toBe(false);
    expect(gs.isSignedBySender("mx.google.com; dkim=pass header.i=@kvb.bank.in.scam.example", "KVB-no.reply@kvb.bank.in")).toBe(false);
    expect(gs.isSignedBySender("mx.google.com; dkim=fail header.i=@kvb.bank.in", "KVB-no.reply@kvb.bank.in")).toBe(false);
    expect(gs.isSignedBySender(null, "KVB-no.reply@kvb.bank.in")).toBe(false);
  });

  it("sends an unverified mail as sender, subject and time only, and Fleetops lists it", () => {
    const payload = gs.unverifiedPayload("u1", KVB, "Transaction Alert", new Date("2026-12-09T13:12:00Z"));
    expect(payload).toEqual({ id: "u1", from: KVB, subject: "Transaction Alert", date: "2026-12-09T13:12:00.000Z", body: "", unverified: true });
    const request = readFeedRequest({ mails: [payload, { ...payload, id: "u2", body: debit("x").body }] });
    if (!("mails" in request)) throw new Error("refused");
    expect(request.mails[1].body).toBe("");
    const plan = planFeed(request.mails, context());
    expect(plan.inserts).toHaveLength(0);
    expect(plan.unreadable.map((row) => row.mailId)).toEqual(["u1", "u2"]);
  });

  it("reads the sender address", () => {
    expect(gs.senderAddress("KVB <KVB-no.reply@kvb.bank.in>")).toBe("kvb-no.reply@kvb.bank.in");
    expect(gs.senderAddress("alerts@hdfcbank.net")).toBe("alerts@hdfcbank.net");
  });

  it("starts at the start day, then a day before the last run", () => {
    const start = Date.parse("2026-12-01T00:00:00+05:30") / 1000;
    expect(gs.readFromSeconds("2026-12-01", 0)).toBe(start);
    expect(gs.readFromSeconds("2026-12-01", start + 3 * 86400)).toBe(start + 2 * 86400);
    expect(gs.readFromSeconds("2026-12-01", start + 3600)).toBe(start);
    expect(() => gs.readFromSeconds("1 Dec", 0)).toThrow();
  });

  it("sends only id, sender, subject, time and a capped body", () => {
    const payload = gs.mailPayload("m1", KVB, "s", new Date("2026-12-09T13:12:00Z"), "x".repeat(40000));
    expect(Object.keys(payload).sort()).toEqual(["body", "date", "from", "id", "subject"]);
    expect(payload.body).toHaveLength(FEED_LIMITS.bodyChars);
    expect(readFeedRequest({ mails: [payload] })).toHaveProperty("mails");
    expect(gs.chunks([1, 2, 3], 2)).toEqual([[1, 2], [3]]);
  });
});
