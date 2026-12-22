import { describe, expect, it } from "vitest";
import { SUPPLIER_REMINDER_TERMS, SUPPLIER_CLARIFICATION_TERMS, SUPPLIER_NEGOTIATION_TERMS } from "../src/lib/unattended/commercialWording";

describe("supplier follow-up wording", () => {
  it.each([SUPPLIER_REMINDER_TERMS, SUPPLIER_CLARIFICATION_TERMS, SUPPLIER_NEGOTIATION_TERMS])(
    "asks for a real price and lead time instead of assuming delivered AED", (text) => {
      expect(text).toMatch(/unit price/i);
      expect(text).toMatch(/currency/i);
      expect(text).toMatch(/lead time/i);
      expect(text).not.toMatch(/in AED|delivered unit price|required delivery|Dubai/i);
    }
  );
  it("preserves the currency and basis of an existing quote during negotiation", () => {
    expect(SUPPLIER_NEGOTIATION_TERMS).toContain("same currency and delivery basis");
    expect(SUPPLIER_NEGOTIATION_TERMS).toContain("change in currency or delivery terms separately");
  });
});
