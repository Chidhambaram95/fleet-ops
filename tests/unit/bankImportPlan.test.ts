import { describe, expect, it } from "vitest";
import { planImport, readPastedMails, pastedMailId, toIso, type ImportContext } from "@domain/bank/importPlan";
import type { AlertMail } from "@domain/bank/types";

// Every name, amount, reference and account number below is made up.
const KVB = "KVB-no.reply@kvb.bank.in";
const HPCL = "report@drivetrackplus.com";

const context = (over: Partial<ImportContext> = {}): ImportContext => ({
  settings: { ownAccounts: ["1111"], cardAccounts: { "2222": "1111" }, intercityPayers: ["SAMPLE PAYER"], hdfcAccounts: ["4444"], hpclTracked: true },
  crew: [
    { id: "p1", name: "Murugan" },
    { id: "p2", name: "Kannan" },
  ],
  crewDays: [
    { personId: "p1", busId: "bus-a", day: "2026-11-20" },
    { personId: "p1", busId: "bus-a", day: "2026-11-21" },
    { personId: "p1", busId: "bus-b", day: "2026-11-22" },
  ],
  loginBus: {},
  rules: [],
  saved: [],
  savedUnreadable: [],
  ...over,
});

const debit = (id: string, payee: string, ref = "KVBLH00000000002"): AlertMail => ({
  mailId: id,
  from: KVB,
  subject: "Transaction Alert from KVB",
  body: `This is to inform you that, A/c X1111 Debited INR 6,000.00 on 09-Dec-26 18:42:05*${ref}-${payee}-12345678-*Net Banking.Avl Bal INR 50,000.00.`,
  receivedAt: "2026-12-09T13:12:00Z",
});

const settled = (id: string, payee: string, ref = "KVBLH00000000002"): AlertMail => ({
  mailId: id,
  from: KVB,
  subject: `NEFT Alert from KVB (Ref.No: ${ref})`,
  body: `Your NEFT Transfer of INR: 6,000.00 from A/c No:XX01111 to ${payee} Ref No : ${ref} is settled. Avl Bal INR 50,000.00 -KVB Note:`,
  receivedAt: "2026-12-09T14:00:00Z",
});

describe("import plan", () => {
  it("suggests the crew person and the bus they worked most", () => {
    const plan = planImport([debit("m1", "Murugan")], context());
    expect(plan.inserts).toHaveLength(1);
    expect(plan.inserts[0]).toMatchObject({
      mailId: "m1",
      kind: "account_debit",
      amountPaise: 600000,
      suggestedCrewPersonId: "p1",
      suggestedBusId: "bus-a",
      tag: null,
    });
  });

  it("uses a remembered payee rule before guessing", () => {
    const plan = planImport(
      [debit("m1", "Murugan")],
      context({ rules: [{ payeeKey: "murugan", tag: "salary", busIds: ["bus-b"], category: null, crewPersonId: "p1" }] }),
    );
    expect(plan.inserts[0]).toMatchObject({ tag: "salary", busIds: ["bus-b"], crewPersonId: "p1", suggestedCrewPersonId: null });
  });

  it("gives a debit the full payee name from its settled mail", () => {
    const plan = planImport([debit("m1", "ACME FUEL S"), settled("m2", "ACME FUEL STATION")], context());
    expect(plan.inserts).toHaveLength(1);
    expect(plan.inserts[0]).toMatchObject({ counterparty: "ACME FUEL STATION", payeeKey: "acme fuel station" });
  });

  it("updates a saved debit when its settled mail comes later", () => {
    const plan = planImport(
      [settled("m2", "ACME FUEL STATION")],
      context({ saved: [{ id: "t1", mailId: "m1", reference: "KVBLH00000000002", counterparty: "ACME FUEL S" }] }),
    );
    expect(plan.inserts).toHaveLength(0);
    expect(plan.payeeUpdates).toEqual([{ id: "t1", counterparty: "ACME FUEL STATION", payeeKey: "acme fuel station" }]);
  });

  it("counts a settled mail whose debit isn't there", () => {
    expect(planImport([settled("m2", "ACME FUEL STATION")], context()).settledWithoutDebit).toBe(1);
  });

  it("never reads the same mail twice", () => {
    const plan = planImport(
      [debit("m1", "Murugan"), debit("m1", "Murugan"), debit("m9", "Kannan", "KVBLH00000000009")],
      context({ saved: [{ id: "t9", mailId: "m9", reference: "", counterparty: "" }] }),
    );
    expect(plan.inserts).toHaveLength(1);
    expect(plan.alreadyRead).toBe(2);
  });

  it("marks a fuel card top-up and lists unreadable bank mails", () => {
    const plan = planImport(
      [
        {
          mailId: "h1",
          from: HPCL,
          subject: "CCMS Recharge Confirmation",
          body: "Dear Customer, CCMS Recharge through ICICI UPI of Rs. 5000.00 bearing Track ID 30600000000000001, initiated on 1/2/2027 9:15:00 PM was successful . Your present balance is 5100.00.",
          receivedAt: "2027-01-02T15:50:00Z",
        },
        { mailId: "k9", from: KVB, subject: "Something new", body: "A/c X1111 an unknown wording", receivedAt: "2026-12-01T00:00:00Z" },
        { mailId: "o1", from: KVB, subject: "On-Demand Tokencode", body: "The OTP is 000000", receivedAt: "2026-12-01T00:00:00Z" },
      ],
      context(),
    );
    expect(plan.inserts[0]).toMatchObject({ kind: "fuel_recharge", tag: "fuel_topup" });
    expect(plan.unreadable).toEqual([{ mailId: "k9", sender: KVB, subject: "Something new", receivedAt: "2026-12-01T00:00:00Z" }]);
    expect(plan.skipped).toEqual({ otp_or_login: 1 });
  });
});

describe("pasted mails", () => {
  it("reads mails written out with From, Subject and Date", () => {
    const { mails, badBlocks } = readPastedMails(
      [
        "From: KVB-no.reply@kvb.bank.in",
        "Subject: Transaction Alert from KVB",
        "Date: 2026-12-09 18:42",
        "",
        "A/c X1111 Debited INR 6,000.00 on 09-Dec-26 18:42:05*KVBLH1-Murugan-1-*Net Banking.Avl Bal INR 50,000.00.",
        "=====",
        "Subject: no sender here",
        "",
        "body",
      ].join("\n"),
    );
    expect(badBlocks).toBe(1);
    expect(mails).toHaveLength(1);
    expect(mails[0].receivedAt).toBe("2026-12-09T18:42:00+05:30");
    expect(mails[0].mailId).toMatch(/^paste:[0-9a-f]{16}$/);
  });

  it("reads a JSON export and keeps its ids", () => {
    const { mails } = readPastedMails(
      JSON.stringify([{ id: "gmail-1", from: KVB, subject: "S", body: "B", date: "2026-12-09T13:12:00Z" }]),
    );
    expect(mails).toEqual([{ mailId: "gmail-1", from: KVB, subject: "S", body: "B", receivedAt: "2026-12-09T13:12:00.000Z" }]);
  });

  it("gives the same mail the same id", () => {
    const mail = { from: KVB, subject: "S", body: "B  b", receivedAt: "2026-12-09T13:12:00Z" };
    expect(pastedMailId(mail)).toBe(pastedMailId({ ...mail, body: "B b" }));
    expect(pastedMailId(mail)).not.toBe(pastedMailId({ ...mail, subject: "T" }));
  });

  it("reads India time without a zone", () => {
    expect(toIso("2026-12-09 7:05")).toBe("2026-12-09T07:05:00+05:30");
    expect(toIso("nonsense")).toBe("");
  });
});
