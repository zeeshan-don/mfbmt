import { describe, expect, it } from "vitest";
import { explicitSupplierQuoteCurrency, formatRfqSpecification, formatSupplierRfq } from "@/lib/unattended/supplierRfq";

const fixture = {
  enquiryPublicRef: "ENQ-2026-0001",
  supplierName: "kosenvalve.com",
  correlationToken: "abcdef0123456789",
  amendment: false,
  lines: [{
    lineNo: 36,
    description: "VLV-GATE, CL 300, FLG-RF, API 600/SAMSS-001/003, A352LCB, API TRIM 12, FLEX OS&Y REN SEAT (Size 3)",
    quantity: 18,
    unit: "pcs",
  }],
};

describe("supplier-facing legacy RFQ", () => {
  it("renders the real-style example without a domain greeting or invented commercial terms", () => {
    const { subject, body, html } = formatSupplierRfq(fixture);
    expect(subject).toBe("RFQ ENQ-2026-0001 [ARGUS-RFQ:abcdef0123456789]");
    expect(body).toBe([
      "Hello Sales Team,",
      "Could you quote the item below for RFQ ENQ-2026-0001?",
      "Items to quote\nLine 36 | Gate valve, NPS 3; Class 300; Raised-face flanged ends (FLG-RF); Standards: API 600/SAMSS-001/003; A352LCB; Trim: API TRIM 12; FLEX OS&Y REN SEAT | Qty 18 pcs",
      "Delivery location is to be confirmed. Please quote supply only and state the collection point.",
      "Please include:\n- Unit price and currency, quantity available, and standard lead time.\n- Quote validity, minimum order or pack size if applicable, and any deviations from the specification.",
      "Please reply to this email with the line number and let us know if you cannot supply an item.",
      "Kind regards,\nProcurement",
    ].join("\n\n"));
    expect(body).not.toMatch(/kosenvalve\.com|AED|delivered price|required delivery date:/i);
    const audited = body.match(/^Line (\d+) \| (.*?) \| Qty (\d+) (\w+)$/m);
    expect(audited?.slice(1)).toEqual(["36", expect.stringContaining("API 600/SAMSS-001/003"), "18", "pcs"]);
    expect(html).toContain("<table");
    expect(html).toContain("FLEX OS&amp;Y REN SEAT");
    expect(html).not.toContain("kosenvalve.com");
  });

  it("keeps a real destination, date and explicitly requested quote currency, with separate freight", () => {
    const { body, html } = formatSupplierRfq({
      ...fixture,
      supplierName: "Apex Valve & Fittings L.L.C.",
      deliveryLocation: "Jebel Ali, Dubai, UAE",
      deliveryDate: new Date("2027-01-05T00:00:00Z"),
      requestedCurrency: "usd",
    });
    expect(body).toContain("Hello Apex Valve & Fittings L.L.C. team,");
    expect(body).toContain("Delivery destination: Jebel Ali, Dubai, UAE");
    expect(body).toContain("Required delivery date: 5 January 2027");
    expect(body).toContain("Requested quote currency: USD");
    expect(body).toContain("Unit price in USD, with freight listed separately");
    expect(body).not.toContain("to be confirmed");
    expect(html).toContain("Apex Valve &amp; Fittings");
  });

  it("does not reinterpret ambiguous sizes, placeholders or HTML-like supplier data", () => {
    expect(formatRfqSpecification("Bulk fitting (Size 3)")).toBe("Bulk fitting (Size 3)");
    expect(formatRfqSpecification("Gate valve, raw spec (Size DN80)")).toBe("Gate valve; raw spec (Size DN80)");
    const { body, html } = formatSupplierRfq({
      ...fixture,
      supplierName: "sales@example.test",
      deliveryLocation: "as stated (ENQ-2026-0001)",
      deliveryDate: new Date("invalid"),
      requestedCurrency: "N/A",
      lines: [{ lineNo: 5, description: "<img onerror=alert(1)>", quantity: 2, unit: "ea" }],
    });
    expect(body).toContain("Delivery location is to be confirmed.");
    expect(body).not.toMatch(/as stated|sales@example\.test|Required delivery date|Requested quote currency/);
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img");
  });

  it("states which amendment lines were removed and does not ask for a new quote on a pure removal", () => {
    const updated = formatSupplierRfq({ ...fixture, amendment: true, removedLineNos: [8, 18] });
    expect(updated.subject).toBe("Amended RFQ ENQ-2026-0001 [ARGUS-RFQ:abcdef0123456789]");
    expect(updated.body).toContain("Line 36");
    expect(updated.body).toContain("No longer required: lines 8, 18.");
    const cancelled = formatSupplierRfq({ ...fixture, amendment: true, lines: [], removedLineNos: [36] });
    expect(cancelled.body).toContain("No longer required: line 36.");
    expect(cancelled.body).toContain("Please reply to confirm the change.");
    expect(cancelled.body).not.toMatch(/unit price|delivery location|items to quote/i);
    expect(cancelled.html).not.toContain("<table");
  });

  it("uses only explicit quote currency in the current message, not a generic AED mention, footer, or ambiguity", () => {
    expect(explicitSupplierQuoteCurrency("Could you quote in EUR?")).toBe("EUR");
    expect(explicitSupplierQuoteCurrency("Requested currency: USD.")).toBe("USD");
    expect(explicitSupplierQuoteCurrency("The estimated order value was AED 10,000.")).toBeNull();
    expect(explicitSupplierQuoteCurrency("Please quote in EUR or USD.")).toBeNull();
    expect(explicitSupplierQuoteCurrency("Please quote in EXW.")).toBeNull();
    expect(explicitSupplierQuoteCurrency("Please see the RFQ.\n\nOn Tuesday, Alex wrote:\nPlease quote in AED.")).toBeNull();
  });

  it("applies supported AI presentation choices without replacing facts or creating delivery requirements", () => {
    const preferred = formatSupplierRfq({
      ...fixture,
      deliveryLocation: "Jebel Ali, Dubai",
      deliveryDate: new Date("2027-01-05T00:00:00Z"),
      presentation: { subjectEmphasis: "DELIVERY", introduction: "DELIVERY_FOCUSED", optionalQuestions: ["MILL_CERTIFICATE", "TECHNICAL_DATASHEET"] },
    });
    expect(preferred.subject).toBe("RFQ ENQ-2026-0001: delivery 5 January 2027 [ARGUS-RFQ:abcdef0123456789]");
    expect(preferred.body).toContain("confirm delivery availability");
    expect(preferred.body).toContain("test certificate is available");
    expect(preferred.body).toContain("technical datasheet");
    expect(preferred.body).toContain("A352LCB");
    const notApplicable = formatSupplierRfq({
      ...fixture,
      lines: [{ lineNo: 1, description: "Plastic label", quantity: 1, unit: "ea" }],
      presentation: { subjectEmphasis: "DELIVERY", introduction: "DELIVERY_FOCUSED", optionalQuestions: ["MILL_CERTIFICATE", "PARTIAL_SUPPLY"] },
    });
    expect(notApplicable.subject).toBe("RFQ ENQ-2026-0001 [ARGUS-RFQ:abcdef0123456789]");
    expect(notApplicable.body).not.toMatch(/confirm delivery availability|test certificate|full quantity/i);
    expect(notApplicable.body).toContain("Unit price and currency, quantity available, and standard lead time.");
  });
});
