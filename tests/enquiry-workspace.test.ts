import { describe, expect, it } from "vitest";
import { ENQUIRY_TABS, enquiryNextStep, enquiryReviewPresentation, enquiryTab, enquiryTabHref } from "@/lib/enquiries/workspace";

const enquiry = {
  status: "READY",
  requestReview: null,
  productCount: 47,
  productBlockers: 0,
  sourcingBlockers: 0,
  hasProspectiveSuppliers: false,
  searchPending: false,
  allCovered: false,
};

describe("Enquiry workspace", () => {
  it("keeps exactly five distinct tab destinations and defaults safely to Overview", () => {
    expect(ENQUIRY_TABS.map(({ label }) => label)).toEqual(["Overview", "Products", "Supplier quotes", "Selling price", "Activity"]);
    for (const { key } of ENQUIRY_TABS) expect(enquiryTab(key)).toBe(key);
    expect(enquiryTab(undefined)).toBe("overview");
    expect(enquiryTab("unknown")).toBe("overview");
    expect(enquiryTab(["products", "activity"])).toBe("overview");
    expect(enquiryTabHref("enq", "overview")).toBe("/enquiries/enq");
    expect(enquiryTabHref("enq", "products")).toBe("/enquiries/enq?tab=products");
  });

  it("keeps legacy comparisons and offer-selection previews in Supplier quotes", () => {
    expect(enquiryTab("compare")).toBe("supplier-quotes");
    expect(enquiryTab(undefined, "offer-preview")).toBe("supplier-quotes");
    expect(enquiryTab("activity", "offer-preview")).toBe("supplier-quotes");
  });

  const question = "The system could not confirm this is a quotation request. The customer asked about availability.";
  const ambiguous = { status: "NEEDS_REVIEW", classification: "UNCLEAR", requiresReview: true, reason: question,
    hasIncompleteSource: false, lines: [] };

  it("offers the quotation classification decision only for a clear intake classification prompt", () => {
    const review = enquiryReviewPresentation(ambiguous);
    expect(review).toEqual({ kind: "classification", detail: question });
    expect(enquiryNextStep({ ...enquiry, requestReview: review }).title).toBe("Confirm the customer's request");
    expect(enquiryReviewPresentation({ ...ambiguous, lines: [
      { lineNo: 3, status: "NEEDS_REVIEW", missingFields: [] },
    ] })?.kind).not.toBe("classification");
    expect(enquiryReviewPresentation({ ...ambiguous, reason: "First message from an unknown sender." })?.kind).toBe("source");
  });

  it("does not offer reclassification to recover an incomplete or unreadable original", () => {
    const incomplete = enquiryReviewPresentation({ ...ambiguous, hasIncompleteSource: true });
    expect(incomplete).toMatchObject({ kind: "source", detail: expect.stringContaining("incomplete") });
    const unreadable = enquiryReviewPresentation({
      ...ambiguous, reason: "Argus could not verify a product list in the attached images. Check the originals before sourcing.",
    });
    expect(enquiryNextStep({ ...enquiry, requestReview: unreadable })).toMatchObject({
      title: "Review the original request", detail: unreadable?.detail, tab: "products", action: "Open Products",
    });
  });

  it("shows the actual missing buyer-critical quantity or product detail without promising it was requested", () => {
    const reason = "The original order quantity uses a comma that may mean a decimal or a thousands separator. Ask for the quantity in unambiguous notation before sourcing.";
    const quantity = enquiryReviewPresentation({ ...ambiguous, classification: "RFQ", reason });
    expect(enquiryNextStep({ ...enquiry, requestReview: quantity })).toMatchObject({
      title: "Needs buyer clarification", detail: reason, tab: "products",
    });
    const spec = enquiryReviewPresentation({
      ...ambiguous, classification: "RFQ", reason: "One or more product lines need clarification or source review.",
      lines: [{ lineNo: 4, status: "NEEDS_CLARIFICATION", missingFields: ["Pressure class", "Size"] }],
    });
    expect(spec).toEqual({ kind: "buyer", detail: "Argus could not confirm required details from the buyer's request. Line 4: pressure class, size." });
  });

  it("keeps missing supplier evidence on the supplier path, not with the buyer", () => {
    const review = enquiryReviewPresentation({ ...ambiguous, requiresReview: false, reason: null,
      lines: [{ lineNo: 6, status: "NEEDS_CLARIFICATION", missingFields: ["Supplier price", "Standard lead time"] }],
    });
    expect(review).toBeNull();
    expect(enquiryNextStep({ ...enquiry, requestReview: review, sourcingBlockers: 1, hasProspectiveSuppliers: true }))
      .toMatchObject({ title: "Check supplier sourcing", tab: "supplier-quotes" });
  });

  it("routes the owner to the approval, missing details, or failed search that needs attention", () => {
    expect(enquiryNextStep({ ...enquiry, approvalTab: "selling-price", sourcingBlockers: 3 }).tab).toBe("selling-price");
    expect(enquiryNextStep({ ...enquiry, productBlockers: 1, searchPending: true }).tab).toBe("products");
    expect(enquiryNextStep({ ...enquiry, sourcingBlockers: 3 }).tab).toBe("supplier-quotes");
    expect(enquiryNextStep({ ...enquiry, status: "EXTRACTING", productCount: 0 }).tab).toBe("activity");
    expect(enquiryNextStep({ ...enquiry, quotationStatus: "SENT" }).title).toBe("Waiting for the customer");
    expect(enquiryNextStep({ ...enquiry, status: "CLOSED" }).tab).toBeUndefined();
  });
});
