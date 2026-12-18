import type { BankTag } from "./importPlan";

/**
 * What a bank transaction can be tagged as: one list, picked in one go. Each
 * type is stored as the row's tag plus, for spends, a category. The vehicle is
 * optional on every type; only "Crew pay" needs a person.
 *
 * The order here is the starting order. The page re-sorts it by how often the
 * company has used each type, so the common ones rise to the top.
 */

/** Categories a tagged bank row can carry. Keep in step with the database check (migration 0043). */
export const BANK_CATEGORIES = [
  "fuel",
  "laundry_linen",
  "laundry_curtains",
  "new_tyre",
  "tyre_retread",
  "air_check",
  "mechanic",
  "electrical",
  "spare_parts",
  "breakdown",
  "fastag_toll",
  "parking",
  "oil_change",
  "battery",
  "body_paint",
  "ac_service",
  "passenger_supplies",
  "crew_food",
  "fines",
  "permit_tax",
  "insurance",
  "loan_emi",
  "gps_fee",
  "platform_commission",
  "office",
  "accident_repair",
  "manager_salary",
  "auditor",
  "bank_fees",
  "other",
  // Older choices, kept so rows tagged with them still read.
  "workshop",
  "new_purchase",
] as const;

export type BankCategory = (typeof BANK_CATEGORIES)[number];

/** Which way the money moved for a type to make sense. */
export type BankFlow = "out" | "in" | "both";

export type BankTypeOption = { category: BankCategory; label: string };

export type BankType = {
  id: string;
  label: string;
  tag: BankTag;
  flow: BankFlow;
  /** The stored category; for a type with options, the first option's. */
  category: BankCategory | null;
  /** A second choice inside the type (Laundry: bedsheets or curtains). */
  options?: BankTypeOption[];
  /** A crew person must be picked. */
  needsPerson?: boolean;
};

const spend = (id: BankCategory, label: string, tag: BankTag = "bus"): BankType => ({
  id,
  label,
  tag,
  flow: "out",
  category: id,
});

export const BANK_TYPES: BankType[] = [
  { id: "salary", label: "Crew pay", tag: "salary", flow: "out", category: null, needsPerson: true },
  spend("fuel", "Fuel"),
  { id: "fuel_topup", label: "Fuel card top-up", tag: "fuel_topup", flow: "both", category: null },
  {
    id: "laundry",
    label: "Laundry",
    tag: "bus",
    flow: "out",
    category: "laundry_linen",
    options: [
      { category: "laundry_linen", label: "Bedsheets and blankets" },
      { category: "laundry_curtains", label: "Curtains" },
    ],
  },
  spend("new_tyre", "New tyre"),
  spend("tyre_retread", "Tyre retread"),
  spend("air_check", "Air check"),
  spend("mechanic", "Mechanic"),
  spend("electrical", "Electrical"),
  spend("spare_parts", "Spare parts"),
  spend("breakdown", "Breakdown"),
  spend("fastag_toll", "FASTag / toll"),
  spend("parking", "Parking"),
  spend("oil_change", "Oil and grease change"),
  spend("battery", "Battery"),
  spend("body_paint", "Body, paint and denting"),
  spend("ac_service", "AC service"),
  spend("passenger_supplies", "Passenger supplies (water, cleaning)"),
  spend("crew_food", "Crew food / bata"),
  spend("fines", "Fines (police, RTO)"),
  spend("permit_tax", "Permit, tax and FC"),
  spend("insurance", "Insurance"),
  spend("loan_emi", "Loan EMI"),
  spend("gps_fee", "GPS / tracking fee"),
  spend("accident_repair", "Accident repair"),
  spend("platform_commission", "Booking platform commission", "company"),
  spend("office", "Office rent and phone", "company"),
  spend("manager_salary", "Manager salary", "company"),
  spend("auditor", "Auditor", "company"),
  spend("bank_fees", "Bank fees and fines", "company"),
  { id: "intercity_income", label: "IntrCity payout", tag: "intercity_income", flow: "in", category: null },
  { id: "other_income", label: "Other income", tag: "other_income", flow: "in", category: null },
  { id: "own_transfer", label: "Own transfer", tag: "own_transfer", flow: "both", category: null },
  { id: "personal", label: "Personal", tag: "personal", flow: "out", category: null },
  spend("other", "Other cost", "company"),
];

const OLD_CATEGORY_LABELS: Record<string, string> = { workshop: "Workshop bill", new_purchase: "New purchase" };

/** The type a saved tag and category belong to, if any. */
export function bankTypeOf(tag: BankTag | null, category: string | null): BankType | undefined {
  if (!tag) return undefined;
  return BANK_TYPES.find(
    (type) =>
      type.tag === tag &&
      (type.options ? type.options.some((option) => option.category === category) : (type.category ?? null) === (category ?? null)),
  );
}

/** "Laundry · Curtains", "Mechanic", "Crew pay"; older categories keep their old names. */
export function bankTypeLabel(tag: BankTag | null, category: string | null): string {
  const type = bankTypeOf(tag, category);
  if (!type) return (category && OLD_CATEGORY_LABELS[category]) || (tag ? "Tagged" : "Not tagged");
  const option = type.options?.find((item) => item.category === category);
  return option ? `${type.label} · ${option.label}` : type.label;
}

/**
 * The types that fit a transaction's direction, most used first. Ties keep the
 * list's own order, so a company with no tags yet sees the starting order.
 */
export function bankTypesFor(
  direction: "debit" | "credit",
  used: { tag: BankTag | null; category: string | null }[],
): BankType[] {
  const counts = new Map<string, number>();
  for (const row of used) {
    const type = bankTypeOf(row.tag, row.category);
    if (type) counts.set(type.id, (counts.get(type.id) ?? 0) + 1);
  }
  const wanted: BankFlow = direction === "credit" ? "in" : "out";
  return BANK_TYPES.map((type, index) => ({ type, index }))
    .filter(({ type }) => type.flow === "both" || type.flow === wanted)
    .sort((a, b) => (counts.get(b.type.id) ?? 0) - (counts.get(a.type.id) ?? 0) || a.index - b.index)
    .map(({ type }) => type);
}
