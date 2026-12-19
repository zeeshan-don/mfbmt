import { describe, expect, it } from "vitest";
import { parseSupplierReply, parseSupplierReplyText } from "../src/lib/unattended/extract";

const now = new Date("2026-02-20T09:00:00.000Z");

describe("unattended supplier reply expiry dates", () => {
  it.each(["2026-13-01", "2026-02-30"])("does not crash or roll over an impossible reply-level expiry: %s", async (badDate) => {
    const parsed = await parseSupplierReply({
      now,
      body: `Valid until: ${badDate}\n\nLine 1 | Gate valve | AED 125\nLead time: 5 days`,
    });
    expect(parsed.validityDate).toBeNull();
    expect(parsed.rows).toMatchObject([{ lineNo: 1, unitPrice: 125, validityDate: null, ambiguous: true }]);
  });

  it("holds an explicitly invalid table expiry without affecting another quote line", () => {
    const parsed = parseSupplierReplyText("Valid until: 2026-03-10", {
      now,
      bodyTables: [{
        header: ["Line", "Description", "Unit Price", "Currency", "Validity"],
        rows: [
          { cells: ["1", "Gate valve", "125", "AED", "2026-02-30"] },
          { cells: ["2", "Check valve", "150", "AED", "2026-03-09"] },
          { cells: ["3", "Globe valve", "175", "AED", ""] },
        ],
      }],
    });
    expect(parsed.rows).toMatchObject([
      { lineNo: 1, unitPrice: 125, validityDate: null, ambiguous: true, validityIssue: "The stated offer validity date is not a real calendar date." },
      { lineNo: 2, unitPrice: 150, validityDate: "2026-03-09T23:59:59.000Z", ambiguous: false },
      { lineNo: 3, unitPrice: 175, validityDate: "2026-03-10T23:59:59.000Z", ambiguous: false },
    ]);
  });

  it("holds an invalid line-level text expiry rather than borrowing the valid header expiry", () => {
    const parsed = parseSupplierReplyText(
      "Valid until: 2026-03-10\n\nLine 1 | Gate valve | AED 125\nValid until: 2026-02-30\n\nLine 2 | Check valve | AED 145",
      { now },
    );
    expect(parsed.rows).toMatchObject([
      { lineNo: 1, validityDate: null, ambiguous: true },
      { lineNo: 2, validityDate: "2026-03-10T23:59:59.000Z", ambiguous: false },
    ]);
  });
  it("does not inherit a neighbor's good expiry; a valid explicit row can override a bad shared date", () => {
    const items = "Line 1 | Gate valve | AED 125\nValid until: 2026-03-11\n\nLine 2 | Check valve | AED 145";
    expect(parseSupplierReplyText(items, { now }).rows).toMatchObject([
      { lineNo: 1, validityDate: "2026-03-11T23:59:59.000Z", ambiguous: false },
      { lineNo: 2, validityDate: null, ambiguous: false },
    ]);
    expect(parseSupplierReplyText("Valid until: 2026-02-30\n\n" + items, { now }).rows).toMatchObject([
      { lineNo: 1, validityDate: "2026-03-11T23:59:59.000Z", ambiguous: false },
      { lineNo: 2, validityDate: null, ambiguous: true },
    ]);
  });

});
