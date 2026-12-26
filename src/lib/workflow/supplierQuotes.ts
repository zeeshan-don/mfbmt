import { retiredSupplierQuoteEntry } from "../procurement/retiredSupplierQuoteEntry";

import { composeSupplierRfq } from "../outbound/supplierRfq";

/**
 * Backwards-compatible helper. New code composes through composeSupplierRfq so
 * internal fields and specification strings are never concatenated into a
 * supplier-facing message.
 */
export function draftSupplierMessage(input: {
  supplierName: string;
  companyName: string;
  enquiryRef: string;
  items: Array<{ description: string; quantity: number; unit: string; specs?: string | null }>;
  link: string;
  correlationToken?: string | null;
}): { subject: string; body: string } {
  const draft = composeSupplierRfq({
    supplierName: input.supplierName,
    companyName: input.companyName,
    enquiryRef: input.enquiryRef,
    items: input.items.map((item) => ({
      description: item.description,
      quantity: item.quantity,
      unit: item.unit,
    })),
    link: input.link,
    correlationToken: input.correlationToken ?? null,
  });
  return { subject: draft.subject, body: draft.body };
}

/**
 * Sends an approved supplier quotation request. Never runs without approval.
 *
 * The provider call is protected by the durable outbound ledger: the message is
 * claimed atomically before the call, and a provider timeout/5xx leaves an
 * UNKNOWN record that is never retried automatically.
 */
export type SupplierQuoteSendResult =
  | { ok: true; detail: string; disposition?: "DELEGATED" }
  | { ok: false; detail: string; disposition?: "POLICY_BLOCKED" };

export async function sendSupplierQuoteRequest(supplierQuoteId: string): Promise<SupplierQuoteSendResult> {
  return { ok:false, disposition:"POLICY_BLOCKED", detail:await retiredSupplierQuoteEntry(supplierQuoteId,"rfq") };
}
/**
 * Sends one approved reminder for an unanswered RFQ.
 *
 * A reminder is an external business message, so it requires its own APPROVED
 * approval row for the exact next reminder round. The scheduled reminder job
 * only creates that pending approval; it never sends on its own.
 */
export async function sendSupplierReminder(supplierQuoteId: string): Promise<{ ok: boolean; detail: string }> {
  return { ok:false, detail:await retiredSupplierQuoteEntry(supplierQuoteId,"reminder") };
}

export type SupplierResponseInput = {
  token: string;
  unitPrice: number;
  currency: string;
  offeredDescription?: string | null;
  size?: string | null;
  material?: string | null;
  grade?: string | null;
  pressureRating?: string | null;
  standard?: string | null;
  fastenerType?: string | null;
  threadSeries?: string | null;
  pitchMm?: number | null;
  lengthMm?: number | null;
  propertyClass?: string | null;
  finish?: string | null;
  moq?: number | null;
  quantityAvailable?: number | null;
  leadTimeDays?: number | null;
  /** "DELIVERED" means the unit price already includes delivery. */
  priceBasis?: "DELIVERED" | "EX_WORKS" | null;
  shippingCost?: number | null;
  otherCharges?: number | null;
  taxes?: number | null;
  deliveryLocation?: string | null;
  paymentTerms?: string | null;
  validityDays?: number | null;
  availability?: string | null;
  notes?: string | null;
};

/** Server-side validation for the public supplier form. Never trust the browser. */
export function validateSupplierResponse(input: SupplierResponseInput): string | null {
  if (!input.token) return "This link is not valid.";
  if (!Number.isFinite(input.unitPrice) || input.unitPrice <= 0) return "Enter a valid unit price.";
  if (!/^[A-Z]{3}$/.test(input.currency.toUpperCase())) return "Use a three-letter currency such as AED.";
  for (const [label, value] of [
    ["Minimum order quantity", input.moq],
    ["Available quantity", input.quantityAvailable],
    ["Shipping charges", input.shippingCost],
    ["Other charges", input.otherCharges],
    ["Taxes", input.taxes],
    ["Lead time", input.leadTimeDays],
  ] as const) {
    if (value != null && (!Number.isFinite(value) || value < 0)) return `${label} must be a number of zero or more.`;
  }
  if (input.priceBasis === "DELIVERED" && input.shippingCost != null && input.shippingCost > 0) {
    return "Delivery is included, but a separate shipping charge was entered. Correct the delivery basis or the charge.";
  }
  if (input.validityDays != null && (!Number.isInteger(input.validityDays) || input.validityDays < 1 || input.validityDays > 365)) {
    return "Quote validity must be between 1 and 365 days.";
  }
  return null;
}
