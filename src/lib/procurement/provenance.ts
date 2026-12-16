/**
 * Provenance of one commercial offer.
 *
 * A price is only independent evidence when it comes from a different supplier
 * than the buyer's offer and is not a revision of an earlier supplier quote.
 * The classifier is pure so every entry point (buyer capture, supplier email,
 * supplier form, worker) can apply the same rule before a comparison runs.
 */

export type OfferProvenance =
  | "BUYER_BUDGET"
  | "BUYER_SUBMITTED_OFFER"
  | "FIRST_SUPPLIER_QUOTE"
  | "SAME_SUPPLIER_REVISION"
  | "INDEPENDENT_ALTERNATIVE";

export const OFFER_PROVENANCE_LABELS: Record<OfferProvenance, string> = {
  BUYER_BUDGET: "Buyer target price",
  BUYER_SUBMITTED_OFFER: "Buyer-submitted offer",
  FIRST_SUPPLIER_QUOTE: "First written supplier quote",
  SAME_SUPPLIER_REVISION: "Same-supplier revision",
  INDEPENDENT_ALTERNATIVE: "Independent supplier alternative",
};

export type ProvenanceInput = {
  /** Stored offerSource value: BUYER | INDEPENDENT | PUBLIC | NEGOTIATED | VERBAL | BUDGET. */
  offerSource?: string | null;
  supplierId?: string | null;
  supplierName?: string | null;
  /** The supplier named on the buyer's own offer or buyer email. */
  buyerSupplierId?: string | null;
  buyerSupplierName?: string | null;
  /** Set when this offer revises an earlier offer row. */
  parentOfferId?: string | null;
  /** True when the case already has a written quote from this supplier. */
  hasEarlierSupplierOffer?: boolean;
  /** RFQ | NEGOTIATION_COUNTEROFFER | VERBAL_CONFIRMATION. */
  quoteKind?: string | null;
  /** True when the buyer forwarded a supplier's quote rather than a budget. */
  submittedByBuyer?: boolean;
};

function normalName(value: string | null | undefined): string {
  return (value ?? "").trim().toLowerCase().replace(/\s+/g, " ");
}

function sameSupplier(input: ProvenanceInput): boolean {
  if (input.supplierId && input.buyerSupplierId) return input.supplierId === input.buyerSupplierId;
  const left = normalName(input.supplierName);
  const right = normalName(input.buyerSupplierName);
  return Boolean(left && right && left === right);
}

export function classifyOfferProvenance(input: ProvenanceInput): OfferProvenance {
  const source = (input.offerSource ?? "").trim().toUpperCase();

  if (input.submittedByBuyer || source === "BUYER_SUBMITTED") return "BUYER_SUBMITTED_OFFER";

  // A buyer budget, target or verbally stated price is never supplier evidence.
  if (!source || source === "BUYER" || source === "BUDGET" || source === "VERBAL") {
    return "BUYER_BUDGET";
  }

  const quoteKind = (input.quoteKind ?? "").trim().toUpperCase();
  const revised =
    source === "NEGOTIATED" ||
    quoteKind === "NEGOTIATION_COUNTEROFFER" ||
    quoteKind === "VERBAL_CONFIRMATION" ||
    Boolean(input.parentOfferId) ||
    input.hasEarlierSupplierOffer === true;

  // A revision from the same supplier can never be an independent alternative.
  if (revised) return "SAME_SUPPLIER_REVISION";

  // The supplier that gave the buyer its price is not independent of that price.
  if (sameSupplier(input)) return "FIRST_SUPPLIER_QUOTE";

  return "INDEPENDENT_ALTERNATIVE";
}

export function isIndependentProvenance(provenance: OfferProvenance): boolean {
  return provenance === "INDEPENDENT_ALTERNATIVE";
}

/**
 * Stored `SupplierOffer.offerSource` value for a classified offer.
 *
 * A first written supplier quote is stored as INDEPENDENT because it is a
 * candidate benchmark. Whether it is truly independent of the buyer's price is
 * decided later, against the buyer's supplier. Only a same-supplier revision or
 * a counteroffer is stored as NEGOTIATED.
 */
export function offerSourceFor(provenance: OfferProvenance): "BUYER" | "INDEPENDENT" | "NEGOTIATED" {
  if (provenance === "BUYER_BUDGET" || provenance === "BUYER_SUBMITTED_OFFER") return "BUYER";
  if (provenance === "SAME_SUPPLIER_REVISION") return "NEGOTIATED";
  return "INDEPENDENT";
}
