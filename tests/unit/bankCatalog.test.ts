import { describe, expect, it } from "vitest";
import { BANK_CATEGORIES, BANK_TYPES, bankTypeLabel, bankTypeOf, bankTypesFor } from "@domain/bank/catalog";
import { describeMail } from "@domain/bank/parse";

describe("bank types", () => {
  it("every type maps to one stored tag and category, and back", () => {
    for (const type of BANK_TYPES) {
      const categories = type.options ? type.options.map((option) => option.category) : [type.category];
      for (const category of categories) {
        if (category) expect(BANK_CATEGORIES).toContain(category);
        expect(bankTypeOf(type.tag, category)?.id).toBe(type.id);
      }
    }
  });

  it("names laundry with its option", () => {
    expect(bankTypeLabel("bus", "laundry_curtains")).toBe("Laundry · Curtains");
    expect(bankTypeLabel("bus", "laundry_linen")).toBe("Laundry · Bedsheets and blankets");
    expect(bankTypeLabel("bus", "workshop")).toBe("Workshop bill");
    expect(bankTypeLabel(null, null)).toBe("Not tagged");
  });

  it("keeps money-in types off spends and spend types off money in", () => {
    const out = bankTypesFor("debit", []).map((type) => type.id);
    const into = bankTypesFor("credit", []).map((type) => type.id);
    expect(out).toContain("mechanic");
    expect(out).not.toContain("intercity_income");
    expect(into).toEqual(["fuel_topup", "intercity_income", "other_income", "own_transfer"]);
  });

  it("starts in the list's order and puts the most used first", () => {
    expect(bankTypesFor("debit", []).slice(0, 4).map((type) => type.id)).toEqual(["salary", "fuel", "fuel_topup", "laundry"]);
    const used = [
      { tag: "bus" as const, category: "mechanic" },
      { tag: "bus" as const, category: "mechanic" },
      { tag: "bus" as const, category: "laundry_curtains" },
    ];
    expect(bankTypesFor("debit", used).slice(0, 3).map((type) => type.id)).toEqual(["mechanic", "laundry", "salary"]);
  });
});

describe("describeMail", () => {
  it("keeps the bank's sentence and drops greeting and footer", () => {
    const body =
      "Dear Customer, This is to inform you that, A/c X4731 Debited INR 5000.00 on 17-Dec-26 20:38:35*NEFT DR-KVBLH00279230111-jagadeesh-*DLite.Avl Bal INR 4,61147.98.Not you?,call 18005721916-KVB Note: Notify the bank";
    expect(describeMail(body)).toBe(
      "A/c X4731 Debited INR 5000.00 on 17-Dec-26 20:38:35*NEFT DR-KVBLHXX0111-jagadeesh-*DLite.Avl Bal INR 4,61147.98",
    );
  });

  it("cuts long numbers to their last four and caps the length", () => {
    expect(describeMail("Rs 100 sent to account 50100123456789 ok")).toBe("Rs 100 sent to account XX6789 ok");
    expect(describeMail("x ".repeat(400)).length).toBeLessThanOrEqual(300);
  });
});
