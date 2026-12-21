import { passiveCardReason, passiveCardDetail, passiveImageReason, passiveImageDetail } from "../workflow/passiveImageIntake";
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

export type EnquiryReviewPresentation = {
  kind: "classification" | "source" | "buyer";
  detail: string;
};

export function enquiryReviewPresentation(input: {
  status: string;
  classification?: string | null;
  requiresReview: boolean;
  reason?: string | null;
  hasIncompleteSource: boolean;
  lines: ReadonlyArray<{ lineNo: number; status: string; missingFields: readonly string[] }>;
}): EnquiryReviewPresentation | null {
  const reason = input.reason?.trim() ?? "";
  // Stored request reasons predate a dedicated field distinguishing these
  // decisions. Allow classification actions only for known intake prompts.
  const classificationPrompt =
    (input.classification === "UNCLEAR" &&
      /^The system could not (?:confirm this is a quotation request|tell whether this is a quotation request)\./.test(reason)) ||
    (input.classification === "AVAILABILITY" &&
      reason === "This asks about availability rather than asking for a quotation. Confirm if you want to prepare a quotation.");

  if (input.hasIncompleteSource) return {
    kind: "source",
    detail: reason && !classificationPrompt ? reason :
      "The original email or an attachment is incomplete. Recover the full source before sourcing.",
  };
  if (input.status === "NEEDS_REVIEW" && input.requiresReview && !input.lines.length && classificationPrompt) {
    return { kind: "classification", detail: reason };
  }

  // Known buyer-critical exceptions are different from facts requested
  // from suppliers, such as quote price, available stock and lead time.
  const buyerReason =
    /^The original order quantity uses a comma that may mean a decimal or a thousands separator\./.test(reason) ||
    /^The customer's bid deadline \(\d{4}-\d{2}-\d{2}\) has passed\./.test(reason) ||
    /^Argus verified all \d+ original body rows\. A requested part has a manufacturer marked as pending;/.test(reason);
  if (input.requiresReview && buyerReason) return { kind: "buyer", detail: reason };

  const hasUnverifiedLine = input.lines.some(({ status }) => status === "NEEDS_REVIEW");
  const readerHold = /^(?:Argus could not verify|Argus did not send these images|No product lines could be found|Some attachments|The (?:email provider|retained message|page images)|Products were recovered with OCR|Some document roles|Some pages could not be read completely)/.test(reason);
  if (input.requiresReview && reason && (readerHold || hasUnverifiedLine)) return { kind: "source", detail: reason };

  const supplierQuoteTerm = /\b(?:price|pricing|cost|lead time|currency|stock|availability|moq|offer validity|payment terms|pack size)\b/i;
  const missing = input.lines.filter(({ status }) => status === "NEEDS_CLARIFICATION")
    .map((line) => ({ ...line, missingFields: line.missingFields.filter((field) => !supplierQuoteTerm.test(field)) }))
    .filter(({ missingFields }) => missingFields.length > 0);
  if (missing.length && !hasUnverifiedLine) {
    const examples = missing.slice(0, 3).map(({ lineNo, missingFields }) =>
      "Line " + lineNo + ": " + missingFields.join(", ").toLowerCase()).join("; ");
    return {
      kind: "buyer",
      detail: "Argus could not confirm required details from the buyer's request. " + examples +
        (missing.length > 3 ? "; see Products for the other affected lines" : "") + ".",
    };
  }
  if (input.requiresReview && reason) return { kind: "source", detail: reason };
  return null;
}

export function enquiryNextStep(input: {
  status: string;
  requestReview?: EnquiryReviewPresentation | null;
  passiveProducts?: boolean;
  passiveImage?: boolean;
  partialCard?: boolean;
  attachmentIntegrity?: {title:string;detail:string}|null;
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
  if (input.requestReview?.kind === "classification") {
    return { title: "Confirm the customer's request", detail: input.requestReview.detail };
  }
  if (input.requestReview) {
    return {
      title: input.requestReview.kind === "buyer" ? "Needs buyer clarification" : "Review the original request",
      detail: input.requestReview.detail,
      tab: "products",
      action: "Open Products",
    };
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
  if (input.attachmentIntegrity) return {...input.attachmentIntegrity,tab:"products",action:"View attachment status"};
  if (input.passiveImage && input.partialCard) return {title:passiveCardReason,detail:passiveCardDetail,tab:"products",action:"View original attachments"};
  if (input.passiveImage) return {title:passiveImageReason,detail:passiveImageDetail,tab:"products",action:"View original attachments"};
  if (input.passiveProducts && input.productCount && !input.quotationStatus) {
    return { title: "Product details recorded", detail: "The Products tab shows the original lines and any unresolved specifications. No product confirmation is requested.", tab: "products", action: "View product details" };
  }
  if (!input.productCount || (input.productBlockers && !input.passiveProducts)) {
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
