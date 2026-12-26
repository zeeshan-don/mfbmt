import { describe, expect, it } from "vitest";
import { buildRfqEmail } from "../src/lib/unattended/historicalRfqRender";

describe("grouped supplier RFQ with no confirmed destination", () => {
  it("asks for supply-only price, currency and lead time without making up delivery terms", () => {
    const mail = buildRfqEmail({
      roundKey: "pilot-round", supplierName: "Example Supplier",
      correlationToken: "synthetic-thread", hasXlsx: true,
      lines: [{
        lineNo: 1, lineRef: "ARG-L-SAMPLE", canonicalKey: "example",
        description: "Zinc plated M12 x 50 mm bolts", specs: "DIN 933, class 8.8",
        specsJson: {}, quantity: 100, unit: "pcs", tiers: [100], allocations: [],
      }],
    });
    expect(mail.subject).toContain("[ARGUS-RFQ:synthetic-thread]");
    for (const content of [mail.body, mail.html]) {
      expect(content).toContain("supply-only");
      expect(content).toContain("collection point");
      expect(content).toContain("unit price and currency");
      expect(content).toContain("standard lead time");
      expect(content).toContain("DIN 933, class 8.8");
      expect(content).not.toMatch(/delivered quotation|\bAED\b|required delivery|Dubai/i);
    }
  });
});
