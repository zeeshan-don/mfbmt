import { describe, expect, it } from "vitest";
import { supplierSourcePurpose } from "../src/lib/sourcing/sourcePurpose";
describe("legacy outreach evidence screening", () => {
  it("blocks old tender archive PDFs even with no persisted excerpt", () => {
    expect(supplierSourcePurpose("https://buyer.example/files/oldtender/global/Doc_CPG0857P19.pdf", null)).toBe("BUYER");
  });
  it("holds opaque numbered volume PDFs when there is no sales or product evidence", () => {
    expect(supplierSourcePurpose("https://buyer.example/wp-content/uploads/2018/05/Vol.-II-of-II-Web-2-1.pdf", null)).toBe("REVIEW");
  });
  it("preserves actual stockist catalogues and documented sales evidence", () => {
    expect(supplierSourcePurpose("https://supplier.example/catalogue/Vol-II-of-II.pdf", null)).toBe("OTHER");
    expect(supplierSourcePurpose("https://supplier.example/uploads/Vol-II-of-II.pdf", "We stock forged steel flanges. Request a quote.")).toBe("OTHER");
  });
});
