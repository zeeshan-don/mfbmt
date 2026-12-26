export type NegotiationConcession = "PRICE" | "DELIVERY" | "PAYMENT_TERMS";

export type CreateNegotiationInput = {
  sourceQuoteId: string;
  concession: NegotiationConcession;
  targetPrice?: number | null;
  targetCurrency?: string | null;
  targetDeliveryDays?: number | null;
  targetPaymentTerms?: string | null;
  userId: string;
  actorLabel: string;
  client?: unknown;
};

const FORBIDDEN_NEGOTIATION_PHRASES = [
  /\bwe accept\b/i,
  /\border (?:is )?confirmed\b/i,
  /\bpurchase order\b/i,
  /\bwe will buy\b/i,
  /\bwe are placing an order\b/i,
  /\bcommitted to purchase\b/i,
];

export function validateNegotiationDraft(subject: string, body: string): string[] {
  const problems: string[] = [];
  if (!subject.trim()) problems.push("Subject is required.");
  if (!body.trim()) problems.push("Message body is required.");
  const combined = `${subject}\n${body}`;
  for (const pattern of FORBIDDEN_NEGOTIATION_PHRASES) {
    if (pattern.test(combined)) {
      problems.push("The draft must request terms, not accept the quote, place an order, or promise a purchase.");
      break;
    }
  }
  return problems;
}
