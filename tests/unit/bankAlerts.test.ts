import { describe, expect, it } from "vitest";
import { paise, readAlertMail } from "@domain/bank/parse";
import { balanceGaps, matchCrew, nameKey, payeeKey, suggestBus } from "@domain/bank/match";
import type { AlertMail, AlertSettings, ParsedAlert } from "@domain/bank/types";

// Every name, amount, reference and account number below is made up. The
// wording follows the real KVB, HDFC and DriveTrack alert mails.
const settings: AlertSettings = {
  ownAccounts: ["1111"],
  cardAccounts: { "2222": "1111" },
  intercityPayers: ["SAMPLE PAYER"],
  hdfcAccounts: ["4444"], hpclTracked: true,
};

const KVB = "KVB-no.reply@kvb.bank.in";
const HDFC = "HDFC Bank InstaAlerts <alerts@hdfcbank.bank.in>";
const HPCL = "report@drivetrackplus.com";
const FOOTER =
  " Not you?,call 1800000000-KVB Note: Notify the bank immediately in case you notice unauthorized transactions in your KVB account. |";

function mail(from: string, subject: string, body: string, receivedAt = "2026-12-10T09:00:00Z"): AlertMail {
  return { mailId: "m1", from, subject, body, receivedAt };
}

function alertOf(outcome: ReturnType<typeof readAlertMail>): ParsedAlert {
  if (outcome.status !== "parsed") throw new Error(`expected parsed, got ${JSON.stringify(outcome)}`);
  return outcome.alert;
}

describe("amounts", () => {
  it("reads Indian and odd comma groupings to paise", () => {
    expect(paise("1,02,000.50")).toBe(10200050);
    expect(paise("1,02000.50")).toBe(10200050);
    expect(paise("12500.00")).toBe(1250000);
  });
});

describe("KVB mails", () => {
  it("reads an NEFT account debit", () => {
    const alert = alertOf(
      readAlertMail(
        mail(
          KVB,
          "Transaction Alert from KVB (Ref.No:1210101010101010001)",
          "| Dear Customer, This is to inform you that, A/c X1111 Debited INR 12,500.00 on 10-Dec-26 14:05:35*NEFT DR-KVBLH00000000001-ACME FUEL S*DLite.Avl Bal INR 1,02,000.50." + FOOTER,
        ),
        settings,
      ),
    );
    expect(alert).toMatchObject({
      source: "kvb",
      kind: "account_debit",
      direction: "debit",
      accountRef: "1111",
      amountPaise: 1250000,
      occurredAt: "2026-12-10T14:05:35+05:30",
      channel: "neft",
      reference: "KVBLH00000000001",
      counterparty: "ACME FUEL S",
      balanceAfterPaise: 10200050,
    });
  });

  it("reads a net banking debit to a named person", () => {
    const alert = alertOf(
      readAlertMail(
        mail(
          KVB,
          "Transaction Alert from KVB (A/c: XXXX1111)",
          "This is to inform you that, A/c X1111 Debited INR 6,000.00 on 09-Dec-26 18:42:05*KVBLH00000000002-Murugan-12345678-*Net Banking.Avl Bal INR 50,000.00." + FOOTER,
        ),
        settings,
      ),
    );
    expect(alert).toMatchObject({ channel: "neft", reference: "KVBLH00000000002", counterparty: "Murugan" });
  });

  it("reads a within-bank transfer", () => {
    const alert = alertOf(
      readAlertMail(
        mail(
          KVB,
          "Transaction Alert from KVB (Ref.No:121117514000000001)",
          "A/c X1111 Debited INR 4,000.00 on 11-Dec-26 17:51:40*MB-WITHIN-DR:XXXX1111-CR:XXXX3333-3*DLite.Avl Bal INR 94,000.00." + FOOTER,
        ),
        settings,
      ),
    );
    expect(alert).toMatchObject({
      channel: "internal",
      counterpartyAccount: "3333",
      reference: "121117514000000001",
    });
  });

  it("reads the NEFT settled notice without a balance", () => {
    const alert = alertOf(
      readAlertMail(
        mail(
          KVB,
          "NEFT Alert from KVB (Ref.No: KVBLH00000000001)",
          "Your NEFT Transfer of INR: 12,500.00 from A/c No:XX01111 to ACME FUEL STATION Ref No : KVBLH00000000001 is settled. Avl Bal INR 90,000.00 -KVB Note:",
          "2026-12-10T10:00:00Z",
        ),
        settings,
      ),
    );
    expect(alert).toMatchObject({
      kind: "neft_settled",
      accountRef: "1111",
      counterparty: "ACME FUEL STATION",
      reference: "KVBLH00000000001",
      balanceAfterPaise: null,
      occurredAt: "2026-12-10T15:30:00+05:30",
    });
  });

  it("reads a card swipe and maps the card to its account", () => {
    const alert = alertOf(
      readAlertMail(
        mail(
          KVB,
          "Transaction Alert from KVB (Ref.No:001234      )",
          "Card No. XX2222 Debited INR 3,000.00 on 16-Dec-26 12:43:14 * Sample Fuels/Townville/12:43 PM * Avl Bal is INR 18,000.00 .For disputes, call 1800000000 -KVB.",
        ),
        settings,
      ),
    );
    expect(alert).toMatchObject({
      kind: "card_debit",
      accountRef: "1111",
      counterparty: "Sample Fuels",
      place: "Townville",
      reference: "001234",
      channel: "card",
    });
  });

  it("reads an RTGS inward credit", () => {
    const alert = alertOf(
      readAlertMail(
        mail(
          KVB,
          "RTGS Alert from KVB",
          "Dear Customer,\n\nYOU HAVE RECEIVED AN RTGS INWARD\n\n Date : 16-DEC-26\n\n Acct No : XXXX01111\n\n Amt : 5,00,000.00\n\n Sender Name : SAMPLE TRAVELS\n\n Sender Bank IFSC Code :ABCD0000001\n\n Sender Bank Acct No : XXXX99\n\n Utr No : ABCDR52026121600000001\n\n HAS BEEN CREDITED.",
          "2026-12-16T14:17:14Z",
        ),
        settings,
      ),
    );
    expect(alert).toMatchObject({
      kind: "credit",
      direction: "credit",
      accountRef: "1111",
      amountPaise: 50000000,
      channel: "rtgs",
      reference: "ABCDR52026121600000001",
      counterparty: "SAMPLE TRAVELS",
      occurredAt: "2026-12-16T19:47:14+05:30",
    });
  });

  it("reads an IMPS inward credit", () => {
    const alert = alertOf(
      readAlertMail(
        mail(
          KVB,
          "IMPS Alert from KVB",
          "Your a/c no. XXXXXXXXXXXX1111 is credited by INR 50,000.00 on 11-12-26 by a/c linked to mobile xxxxxx0000 (IMPS Ref no. 600000000001). Avl Bal INR 1,44,000.00 -KVB",
          "2026-12-11T15:28:55Z",
        ),
        settings,
      ),
    );
    expect(alert).toMatchObject({ kind: "credit", channel: "imps", reference: "600000000001", balanceAfterPaise: 14400000 });
  });

  it("drops OTP mails and payee notices without keeping anything", () => {
    expect(
      readAlertMail(mail(KVB, "On-Demand Tokencode", "Your OTP is 12345678 for Rs.6500 TXN to Someone"), settings),
    ).toEqual({ status: "skipped", reason: "otp_or_login" });
    expect(
      readAlertMail(
        mail(KVB, "Beneficiary Activation Alert from KVB", "Beneficiary (Bene ID: 1) added by you is activated"),
        settings,
      ),
    ).toEqual({ status: "skipped", reason: "not_a_transaction" });
  });

  it("shows a new KVB wording as unreadable", () => {
    expect(readAlertMail(mail(KVB, "Transaction Alert", "Your account was debited in a new way"), settings).status).toBe(
      "unreadable",
    );
  });
});

describe("HDFC mails", () => {
  it("keeps an IMPS transfer to the company account", () => {
    const alert = alertOf(
      readAlertMail(
        mail(
          HDFC,
          "View: Account update for your HDFC Bank A/c",
          "| Dear Customer, Greetings from HDFC Bank! INR 1,00,000.00 has been debited from your account ending xxxxxxxxxx4444 on 02-12-26 and credited to the account ending xxxxxxxxxx1111 via IMPS. IMPS Reference No: 600000000002 Available Balance: INR 16,000.23 Did you know?",
          "2026-12-02T14:13:06Z",
        ),
        settings,
      ),
    );
    expect(alert).toMatchObject({
      source: "hdfc",
      kind: "transfer_out",
      accountRef: "4444",
      counterpartyAccount: "1111",
      channel: "imps",
      balanceAfterPaise: 1600023,
    });
  });

  it("drops an IMPS transfer to anyone else", () => {
    expect(
      readAlertMail(
        mail(
          HDFC,
          "View: Account update",
          "INR 25,000.00 has been debited from your account ending xxxxxxxxxx4444 on 02-12-26 and credited to the account ending xxxxxxxxxx5555 via IMPS. IMPS Reference No: 600000000003 Available Balance: INR 1.00",
        ),
        settings,
      ),
    ).toEqual({ status: "skipped", reason: "hdfc_not_tracked" });
  });

  it("keeps a completed RTGS to the company account and skips the 'initiated' notice", () => {
    const alert = alertOf(
      readAlertMail(
        mail(
          HDFC,
          "View: Account update",
          "Important Note: Your RTGS transfer has been completed successfully. We know timely updates matter. Transaction Details: Amount: INR 5,00,000.00 Credited to beneficiary A/c ending: XX1111 Date & Time: 16-12-2026 at 19:39:04 Reference Number: ABCDR52026121600000001 Thank you",
        ),
        settings,
      ),
    );
    expect(alert).toMatchObject({
      kind: "transfer_out",
      // The mail doesn't name the HDFC account; the company's only one is used.
      accountRef: "4444",
      occurredAt: "2026-12-16T19:39:04+05:30",
      reference: "ABCDR52026121600000001",
    });
    const completed = mail(
      HDFC,
      "View: Account update for your HDFC Bank A/c",
      "Important Note: Your RTGS transfer has been completed successfully. Transaction Details: Amount: INR 5,00,000.00 Credited to beneficiary A/c ending: XX1111 Date & Time: 16-12-2026 at 19:39:04 Reference Number: ABCDR52026121600000001 Thank you",
    );
    expect(readAlertMail(completed, { ...settings, hdfcAccounts: [] }).status).toBe("unreadable");
    expect(readAlertMail(completed, { ...settings, hdfcAccounts: ["4444", "5555"] }).status).toBe("unreadable");
    expect(
      readAlertMail(
        mail(HDFC, "View", "You have successfully initiated RTGS transaction of Rs. 500000 from your HDFC Bank A/c XX4444 for a transfer to payee Sample"),
        settings,
      ),
    ).toEqual({ status: "skipped", reason: "duplicate_notice" });
  });

  it("keeps an IntrCity payout and drops other credits", () => {
    const body = (payer: string) =>
      `You have received a credit in your HDFC Bank account. Details of the transaction: Amount received: INR 1,46,844.00 Account: XX4444 Date: 16-DEC-2026 Reference Details: NEFT Cr-ICIC0000001-${payer}-Sample Travels-INXXXXXXXXXX0001 Available Balance: INR 6,66,597.23 For real-time`;
    const alert = alertOf(readAlertMail(mail(HDFC, "New Deposit Alert", body("SAMPLE PAYER TRAVEL PRIVATE LIMITED")), settings));
    expect(alert).toMatchObject({
      kind: "credit",
      counterparty: "SAMPLE PAYER TRAVEL PRIVATE LIMITED",
      reference: "INXXXXXXXXXX0001",
      amountPaise: 14684400,
    });
    expect(readAlertMail(mail(HDFC, "New Deposit Alert", body("SOMEONE ELSE")), settings)).toEqual({
      status: "skipped",
      reason: "hdfc_not_tracked",
    });
  });

  it("drops UPI and card spends", () => {
    expect(
      readAlertMail(mail(HDFC, "UPI txn", "Rs.250.00 is debited from your account XX4444 towards VPA shop@upi (SHOP) on 01-12-26"), settings),
    ).toEqual({ status: "skipped", reason: "hdfc_not_tracked" });
  });
});

describe("HPCL DriveTrack", () => {
  it("reads a wallet recharge", () => {
    const alert = alertOf(
      readAlertMail(
        mail(
          HPCL,
          "CCMS Recharge Confirmation",
          "Dear Customer, CCMS Recharge through ICICI UPI of Rs. 5000.00 bearing Track ID 30600000000000001, initiated on 1/2/2027 9:15:00 PM was successful . Your present balance is 5100.00. Please keep Track ID",
        ),
        settings,
      ),
    );
    expect(alert).toMatchObject({
      source: "hpcl",
      kind: "fuel_recharge",
      accountRef: "HPCL",
      occurredAt: "2027-01-02T21:15:00+05:30",
      amountPaise: 500000,
      balanceAfterPaise: 510000,
    });
  });

  it("ignores other DriveTrack mails", () => {
    expect(readAlertMail(mail(HPCL, "Email for Customer Address Update Request", "Your request to update address"), settings)).toEqual({
      status: "skipped",
      reason: "not_a_transaction",
    });
  });
});

describe("other senders", () => {
  it("never reads a mail from anyone else", () => {
    expect(
      readAlertMail(mail("someone@example.com", "A/c debited", "A/c X1111 Debited INR 1.00 on 10-Dec-26 10:00:00*x*y.Avl Bal INR 1.00."), settings),
    ).toEqual({ status: "skipped", reason: "not_a_bank_sender" });
  });
});

describe("crew suggestions", () => {
  const crew = [
    { id: "p1", name: "Jagadheesh" },
    { id: "p2", name: "Selvam" },
    { id: "p3", name: "Sakthivel" },
    { id: "p4", name: "Beer Mohammad" },
  ];

  it("matches common spelling differences", () => {
    expect(nameKey("jagadeesh")).toBe(nameKey("Jagadheesh"));
    expect(matchCrew("jagadeesh", crew)).toBe("p1");
    expect(matchCrew("selvam", crew)).toBe("p2");
    expect(matchCrew("Sakthi vel", crew)).toBe("p3");
    expect(matchCrew("BEER MOHAMED", crew)).toBe("p4");
  });

  it("doesn't guess for a different person", () => {
    expect(matchCrew("Selvaraj arasan", crew)).toBeNull();
    expect(matchCrew("Vishwanathan", crew)).toBeNull();
    expect(matchCrew("HP DRIVE TRACK", crew)).toBeNull();
  });

  it("doesn't guess between two people with the same name", () => {
    expect(matchCrew("selvam", [...crew, { id: "p5", name: "Selvam K" }])).toBeNull();
  });

  it("prefers the exact spelling over a near one", () => {
    expect(matchCrew("selvam", [...crew, { id: "p5", name: "Selvan" }])).toBe("p2");
  });

  it("suggests the bus worked most in the period, then the login bus, then none", () => {
    const days = [
      { personId: "p1", busId: "b1", day: "2026-12-01" },
      { personId: "p1", busId: "b2", day: "2026-12-02" },
      { personId: "p1", busId: "b2", day: "2026-12-03" },
      { personId: "p1", busId: "b1", day: "2026-11-01" },
      { personId: "p2", busId: "b3", day: "2026-12-02" },
    ];
    expect(suggestBus("p1", days, "2026-12-01", "2026-12-10", null)).toBe("b2");
    expect(suggestBus("p2", days, "2026-12-03", "2026-12-10", "b9")).toBe("b9");
    expect(suggestBus("p3", days, "2026-12-01", "2026-12-10", null)).toBeNull();
  });
});

describe("payee key", () => {
  it("drops case, punctuation and trailing ids", () => {
    expect(payeeKey("Selvaraj arasan-47")).toBe("selvaraj arasan");
    expect(payeeKey("HP DRIVE TRACK")).toBe("hp drive track");
  });
});

describe("balance check", () => {
  const base = { accountRef: "1111", kind: "account_debit" as const, direction: "debit" as const };

  it("passes when every balance follows from the one before", () => {
    expect(
      balanceGaps([
        { ...base, amountPaise: 10000, occurredAt: "2026-12-10T10:00:00+05:30", balanceAfterPaise: 90000 },
        { ...base, kind: "credit", direction: "credit", amountPaise: 50000, occurredAt: "2026-12-10T11:00:00+05:30", balanceAfterPaise: null },
        { ...base, amountPaise: 20000, occurredAt: "2026-12-10T12:00:00+05:30", balanceAfterPaise: 120000 },
        { ...base, kind: "neft_settled", amountPaise: 20000, occurredAt: "2026-12-10T13:00:00+05:30", balanceAfterPaise: 1 },
      ]),
    ).toEqual([]);
  });

  it("flags a missed mail", () => {
    expect(
      balanceGaps([
        { ...base, amountPaise: 10000, occurredAt: "2026-12-10T10:00:00+05:30", balanceAfterPaise: 90000 },
        { ...base, amountPaise: 10000, occurredAt: "2026-12-10T12:00:00+05:30", balanceAfterPaise: 70000 },
      ]),
    ).toEqual([{ accountRef: "1111", at: "2026-12-10T12:00:00+05:30", expectedPaise: 80000, shownPaise: 70000 }]);
  });
});
