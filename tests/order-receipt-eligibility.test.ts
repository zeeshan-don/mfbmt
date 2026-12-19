import { describe, expect, it } from "vitest";
import { money } from "../src/lib/orders/money";
import { invoicesEligibleForReceipt } from "../src/lib/orders/receiptEligibility";

function invoice(id: string, status: string, paid = "0") {
  return { id, status, total: money("100"), amountPaid: money(paid) };
}

describe("invoices eligible for the order receipt picker", () => {
  it("does not offer an unpaid invoice draft or a void invoice", () => {
    expect(invoicesEligibleForReceipt([
      invoice("draft", "AWAITING_APPROVAL"),
      invoice("void", "VOID"),
    ])).toEqual([]);
  });

  it("offers only issued or partly paid invoices with a positive balance", () => {
    expect(invoicesEligibleForReceipt([
      invoice("draft", "AWAITING_APPROVAL"),
      invoice("open", "ISSUED"),
      invoice("part", "PARTIALLY_PAID", "99.9999"),
      invoice("paid", "PAID", "100"),
      invoice("issued-without-balance", "ISSUED", "100"),
      invoice("void", "VOID"),
    ]).map(({ id }) => id)).toEqual(["open", "part"]);
  });
});
