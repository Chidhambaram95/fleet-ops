/**
 * Bank and fuel card alert mails, read into lines to review.
 *
 * Only the fields below are kept from a mail. The mail itself, full account
 * numbers and OTPs are never stored.
 */

export type BankSource = "kvb" | "hdfc" | "hpcl";

/** What kind of alert a mail was. */
export type AlertKind =
  /** KVB account debit (NEFT, net banking, DLite, within-bank transfer). */
  | "account_debit"
  /** KVB "your NEFT transfer … is settled": the same money as an account_debit. */
  | "neft_settled"
  /** KVB debit card swipe. */
  | "card_debit"
  /** Money in: KVB RTGS or IMPS inward, HDFC NEFT credit. */
  | "credit"
  /** HDFC money out to another account (IMPS or completed RTGS). */
  | "transfer_out"
  /** HPCL DriveTrack Plus (CCMS) wallet recharge. */
  | "fuel_recharge";

export type Channel = "neft" | "rtgs" | "imps" | "upi" | "card" | "net_banking" | "internal" | "wallet" | "other";

/** One transaction read from one mail. Amounts are in paise, so nothing is rounded here. */
export type ParsedAlert = {
  source: BankSource;
  kind: AlertKind;
  direction: "debit" | "credit";
  /**
   * Last four digits of the account the money left or reached. For a card
   * swipe it is the card's last four, and the import maps it to its account.
   * For the HPCL wallet it is "HPCL".
   */
  accountRef: string;
  amountPaise: number;
  /** ISO time in India time (+05:30). Date only mails use the mail's arrival time. */
  occurredAt: string;
  channel: Channel;
  /** Bank reference (NEFT/UTR/IMPS/card/track ID), when the mail has one. */
  reference: string | null;
  /** Payee, merchant or sender as the mail writes it (may be cut short by the bank). */
  counterparty: string;
  /** Last four digits of the other account, when the mail shows them. */
  counterpartyAccount: string | null;
  /** Town of a card swipe. */
  place: string | null;
  /** Balance after this transaction, as the mail shows it. */
  balanceAfterPaise: number | null;
};

/** A mail as the import receives it. */
export type AlertMail = {
  /** Gmail message id: the same mail is never read twice. */
  mailId: string;
  from: string;
  subject: string;
  /** Plain-text body. */
  body: string;
  /** When Gmail received it (ISO). */
  receivedAt: string;
  /**
   * The Gmail feed couldn't confirm the bank's signature on this mail. It is
   * listed for a person to check in Gmail and never read as a transaction.
   */
  unverified?: boolean;
};

export type ParseOutcome =
  | { status: "parsed"; alert: ParsedAlert }
  /** Not a transaction (OTP, login, payee added, offers) or a duplicate notice: dropped, nothing stored. */
  | { status: "skipped"; reason: SkipReason }
  /** From a tracked sender but in a wording the reader doesn't know. */
  | { status: "unreadable"; reason: string };

export type SkipReason =
  | "not_a_bank_sender"
  | "otp_or_login"
  | "not_a_transaction"
  | "duplicate_notice"
  | "hdfc_not_tracked"
  /** A KVB account or card, or the HPCL wallet, that isn't in the company's bank settings. */
  | "account_not_tracked";

/** One company's settings that the import needs to decide what to keep. */
export type AlertSettings = {
  /** Last four digits of the company's own accounts (KVB). */
  ownAccounts: string[];
  /** Card last four → account last four, for KVB card swipes. */
  cardAccounts: Record<string, string>;
  /** Payer names (or a part of them) that mean an IntrCity payout into HDFC. */
  intercityPayers: string[];
  /** Last four digits of the company's own HDFC accounts. */
  hdfcAccounts: string[];
  /** True when the company tracks an HPCL DriveTrack wallet. */
  hpclTracked: boolean;
};
