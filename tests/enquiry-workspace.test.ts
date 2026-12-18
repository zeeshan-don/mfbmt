import { describe, expect, it } from "vitest";
import { ENQUIRY_TABS, enquiryNextStep, enquiryTab, enquiryTabHref } from "@/lib/enquiries/workspace";

const enquiry = {
  status: "READY",
  needsRequestReview: false,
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

  it("routes the owner to the approval, missing details, or failed search that needs attention", () => {
    expect(enquiryNextStep({ ...enquiry, approvalTab: "selling-price", sourcingBlockers: 3 }).tab).toBe("selling-price");
    expect(enquiryNextStep({ ...enquiry, productBlockers: 1, searchPending: true }).tab).toBe("products");
    expect(enquiryNextStep({ ...enquiry, sourcingBlockers: 3 }).tab).toBe("supplier-quotes");
    expect(enquiryNextStep({ ...enquiry, status: "EXTRACTING", productCount: 0 }).tab).toBe("activity");
    expect(enquiryNextStep({ ...enquiry, quotationStatus: "SENT" }).title).toBe("Waiting for the customer");
    expect(enquiryNextStep({ ...enquiry, status: "CLOSED" }).tab).toBeUndefined();
  });
});
