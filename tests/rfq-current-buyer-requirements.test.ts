import { describe, expect, it, vi } from "vitest";
import type { Prisma } from "@prisma/client";
import { currentCustomerRfqRequirements, readCurrentRfqRequirements } from "../src/lib/unattended/rfqCustomerTerms";
import { authoredRfqRequirements, queuedRfqRequirementsMatch } from "../src/lib/unattended/rfqRequirements";
import { formatSupplierRfq } from "../src/lib/unattended/supplierRfq";
import { buildRfqEmail } from "../src/lib/unattended/historicalRfqRender";

const terms = "We would appreciate it if you could provide a quotation on ex-works terms at your earliest convenience. Additionally, please provide datasheets, packaging details, gross weight.";
const expected = ["exw", "datasheet", "packaging", "grossWeight"] as const;
const source = (rawText = terms, meta = { authoredRfqTermsVersion: 1 }) => ({
  channel: "EMAIL", organizationId: "tenant", rawText,
  Message: { organizationId: "tenant", channel: "EMAIL", direction: "INBOUND", body: rawText,
    bodyRetained: true, subject: "Quote", rawMeta: JSON.stringify(meta) },
});
const row = { lineNo: 1, description: "Synthetic seal 2 inch", quantity: 20, unit: "EA" };
const legacy = (buyerRequirements = expected) => formatSupplierRfq({
  enquiryPublicRef: "SYNTH-05", correlationToken: "test", amendment: false, lines: [row],
  deliveryLocation: "Do not leak this stale location", deliveryDate: new Date("2026-10-01"), buyerRequirements,
  presentation: { introduction: "DELIVERY_FOCUSED", subjectEmphasis: "DELIVERY", optionalQuestions: ["TECHNICAL_DATASHEET"] },
});
const company = () => buildRfqEmail({
  roundKey: "SYNTH-05", supplierName: "Example Vendor", correlationToken: "test", hasXlsx: false,
  publicDeliveryCity: "Dubai", buyerRequirements: expected,
  lines: [{ ...row, lineRef: "R1", canonicalKey: "part", specs: "", specsJson: {}, tiers: [20], allocations: [] }],
});

describe("current source buyer requirements", () => {
  it("reads positive EXW and all required documents from the verified exact buyer turn", () => {
    expect(currentCustomerRfqRequirements(source())).toEqual(expected);
    expect(authoredRfqRequirements("Quote terms: EXW\nManufacturer datasheets are required.")).toEqual(["exw", "datasheet"]);
  });
  it("does not borrow quoted terms, or make a datasheet reference into a demand", () => {
    const history = "Please quote 10 pcs.\n\n-----Original Message-----\n" + terms;
    expect(currentCustomerRfqRequirements(source(history))).toEqual([]);
    expect(authoredRfqRequirements("See attached datasheet for drawings.")).toEqual([]);
  });
  it.each([
    "Quote on EXW or DDP terms.",
    "Quote EXW. Also quote on delivered price terms.",
    "Quote EXW.\nDDP as an alternative.",
    "Please quote EXW Supplier City.",
    "Please quote EXW terms.\nCollection point: Supplier City.",
    "Do not quote on ex-works terms.",
    "Please include gross weight if available.",
    "Previous quote was EXW.",
  ])("fails closed for ambiguous, conditional and historical-looking wording: %s", text => {
    expect(currentCustomerRfqRequirements(source(text))).toBeNull();
  });
  it("rejects missing, edited, truncated, unretained, cross-tenant, outward and ambiguous HTML source", () => {
    const s = source();
    expect(currentCustomerRfqRequirements({ ...s, Message: null })).toBeNull();
    expect(currentCustomerRfqRequirements({ ...s, rawText: "Please quote new product." })).toBeNull();
    expect(currentCustomerRfqRequirements({ ...s, Message: { ...s.Message, bodyRetained: false } })).toBeNull();
    expect(currentCustomerRfqRequirements({ ...s, Message: { ...s.Message, direction: "OUTBOUND" } })).toBeNull();
    expect(currentCustomerRfqRequirements({ ...s, Message: { ...s.Message, organizationId: "other" } })).toBeNull();
    for (const meta of [{ authoredRfqTermsVersion: 1, bodyTruncated: true },
      { authoredRfqTermsVersion: 0 }, { authoredRfqTermsVersion: 1, htmlReplyScope: { authoredHasTable: false, authoredLineCount: null } }]) {
      expect(currentCustomerRfqRequirements(source(terms, meta))).toBeNull();
    }
  });
  it("requires unanimous tenant-scoped current allocator terms", async () => {
    const findMany = vi.fn().mockResolvedValue([{ id: "a", ...source() }, { id: "b", ...source("Please quote.") }]);
    const client = { enquiry: { findMany } } as unknown as Prisma.TransactionClient;
    expect(await readCurrentRfqRequirements(client, "tenant", ["a", "b"])).toBeNull();
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { organizationId: "tenant", id: { in: ["a", "b"] } } }));
    findMany.mockResolvedValueOnce([{ id: "a", ...source() }, { id: "b", ...source() }]);
    expect(await readCurrentRfqRequirements(client, "tenant", ["a", "b", "a"])).toEqual(expected);
    findMany.mockResolvedValueOnce([{ id: "a", ...source() }]);
    expect(await readCurrentRfqRequirements(client, "tenant", ["a", "b"])).toBeNull();
  });
});

describe("supplier-facing company and legacy RFQ formats", () => {
  it.each([legacy(), company()])("prints the exact requirements in plain text and HTML without guessing a place", result => {
    for (const output of [result.subject, result.body, result.html]) {
      expect(output).not.toMatch(/Do not leak|Dubai|2026|delivered unit price|where available|delivery destination/i);
    }
    for (const content of [result.body, result.html]) {
      expect(content).toMatch(/EXW \(Ex Works\).*named collection point/);
      expect(content).toContain("Manufacturer datasheets");
      expect(content).toContain("Packaging details");
      expect(content).toContain("Gross weight");
    }
    expect(queuedRfqRequirementsMatch(result.body, result.html, expected)).toBe(true);
    expect(queuedRfqRequirementsMatch(result.body, result.html, [])).toBe(false);
    expect(queuedRfqRequirementsMatch(result.body, result.html, null)).toBe(false);
    expect(queuedRfqRequirementsMatch("Simple RFQ, no requirements", result.html, expected)).toBe(false);
    expect(queuedRfqRequirementsMatch(result.body, result.html.replace("Gross weight", "Net weight"), expected)).toBe(false);
    expect(queuedRfqRequirementsMatch(result.body + "\nRequested quote basis: DDP", result.html, expected)).toBe(false);
    expect(queuedRfqRequirementsMatch(result.body + "\nDelivery destination: Dubai", result.html, expected)).toBe(false);
    expect(queuedRfqRequirementsMatch(result.body + "\nRequired from supplier: Gross weight, including packaging, with the unit of measure.", result.html, expected)).toBe(false);
  });
});
