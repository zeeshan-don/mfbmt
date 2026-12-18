export const ENQUIRY_TABS = [
  { key: "overview", label: "Overview" },
  { key: "products", label: "Products" },
  { key: "supplier-quotes", label: "Supplier quotes" },
  { key: "selling-price", label: "Selling price" },
  { key: "activity", label: "Activity" },
] as const;

export type EnquiryTab = (typeof ENQUIRY_TABS)[number]["key"];

export function enquiryTab(tab: string | string[] | undefined, previewOffer?: string): EnquiryTab {
  if (previewOffer || tab === "compare") return "supplier-quotes";
  return ENQUIRY_TABS.find(({ key }) => key === tab)?.key ?? "overview";
}

export function enquiryTabHref(enquiryId: string, tab: EnquiryTab): string {
  const base = `/enquiries/${enquiryId}`;
  return tab === "overview" ? base : `${base}?tab=${tab}`;
}

export function enquiryNextStep(input: {
  status: string;
  needsRequestReview: boolean;
  productCount: number;
  productBlockers: number;
  sourcingBlockers: number;
  hasProspectiveSuppliers: boolean;
  searchPending: boolean;
  approvalTab?: "supplier-quotes" | "selling-price";
  quotationStatus?: string | null;
  quotationOutcome?: string | null;
  allCovered: boolean;
}): { title: string; detail: string; tab?: Exclude<EnquiryTab, "overview">; action?: string } {
  if (input.quotationOutcome || ["CLOSED", "REJECTED", "IGNORED"].includes(input.status)) {
    return { title: "No action needed", detail: "This enquiry is no longer active." };
  }
  if (input.needsRequestReview) {
    return { title: "Confirm the customer’s request", detail: "Check whether this should be treated as a quotation request." };
  }
  if (input.approvalTab) {
    return {
      title: input.approvalTab === "selling-price" ? "Review the customer quotation" : "Review the supplier approval",
      detail: "An approval is waiting for your decision.",
      tab: input.approvalTab,
      action: "Review approval",
    };
  }
  if (input.quotationStatus === "SENT" || input.status === "QUOTED") {
    return { title: "Waiting for the customer", detail: "Follow the conversation for their response.", tab: "activity", action: "View conversation" };
  }
  if (input.quotationStatus === "APPROVED") {
    return { title: "Open the approved quotation", detail: "Review the approved quote and its send options.", tab: "selling-price", action: "View quotation" };
  }
  if (input.status === "EXTRACTING" || (input.status === "NEW" && !input.productCount)) {
    return { title: "Reading the customer’s request", detail: "Argus is preparing the product lines.", tab: "activity", action: "View progress" };
  }
  if (!input.productCount || input.productBlockers) {
    return {
      title: input.productCount ? "Check the product details" : "Review the original request",
      detail: input.productCount
        ? "Confirm the missing or uncertain details. Other products can continue."
        : "No product lines are available yet. Check the request and its attachments.",
      tab: "products",
      action: "Review products",
    };
  }
  if (input.quotationStatus || input.allCovered || input.status === "APPROVED") {
    return { title: "Review your selling price", detail: "Check the price and margin before preparing or sending a customer quote.", tab: "selling-price", action: "Open selling price" };
  }
  if (input.sourcingBlockers) {
    return {
      title: "Check supplier sourcing",
      detail: input.hasProspectiveSuppliers
        ? "Some products still need a verified supplier. Review the available leads and search results."
        : "Some products still need a verified supplier. Check what held up the search.",
      tab: "supplier-quotes",
      action: "Review sourcing",
    };
  }
  if (input.searchPending || input.status === "SOURCING") {
    return { title: "Supplier sourcing is underway", detail: "Watch for search results and supplier replies.", tab: "supplier-quotes", action: "View supplier quotes" };
  }
  return { title: "Review supplier quotes", detail: "Compare the offers and check whether anything still needs sourcing.", tab: "supplier-quotes", action: "View supplier quotes" };
}
