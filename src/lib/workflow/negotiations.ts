import { db } from "../db";
import { requireTenantId } from "../tenant";
import { writeAudit } from "../audit";
import { stringifyJson } from "../json";
import { getCurrentOrganization } from "../organization";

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
  client?: any;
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

export async function createNegotiationCounteroffer(
  input: CreateNegotiationInput,
): Promise<{ ok: true; quoteId: string } | { ok: false; error: string }> {
  const { hasUnattendedPolicy } = await import("../unattended/policy");
  if (await hasUnattendedPolicy().catch(() => false)) {
    return {
      ok: false,
      error: "Unattended sourcing policy is enabled; negotiation runs through grouped supplier rounds.",
    };
  }
  const organizationId = await requireTenantId();
  const organization = await getCurrentOrganization();
  const client = input.client ?? db;

  const sourceQuote = await client.supplierQuote.findFirst({
    where: { id: input.sourceQuoteId },
    include: { supplier: true, items: true, enquiryItem: { include: { enquiry: true } } },
  });
  if (!sourceQuote) return { ok: false, error: "Source supplier quote not found." };
  if (sourceQuote.organizationId !== organizationId) return { ok: false, error: "Source supplier quote not found." };
  if (!sourceQuote.enquiryItem) return { ok: false, error: "The source quote is not linked to a purchase line." };
  if (!sourceQuote.providerThreadId && !sourceQuote.providerMessageId) {
    return { ok: false, error: "A usable supplier email thread could not be confirmed for this quote." };
  }
  if (sourceQuote.status !== "RESPONDED" && sourceQuote.status !== "SENT") {
    return { ok: false, error: "Negotiation requires a sent or responded supplier quote." };
  }

  // One negotiation round per supplier per purchase, counted only when delivery
  // is confirmed. A draft that has not been sent does not consume a round.
  const deliveredRounds = await client.supplierQuote.count({
    where: {
      organizationId,
      kind: "NEGOTIATION_COUNTEROFFER",
      supplierId: sourceQuote.supplierId,
      enquiryItemId: sourceQuote.enquiryItemId,
      status: { in: ["SENT", "RESPONDED"] },
    },
  });
  if (deliveredRounds >= 1) {
    return { ok: false, error: "One negotiation round has already been completed for this supplier and purchase." };
  }

  const sourceOffer = sourceQuote.items[0]?.id
    ? await client.supplierOffer.findFirst({ where: { quoteItemId: sourceQuote.items[0].id } })
    : null;

  const crypto = await import("node:crypto");
  const token = crypto.randomBytes(24).toString("base64url");
  const correlationToken = crypto.randomBytes(8).toString("hex").toUpperCase();

  const concessionLines: string[] = [];
  if (input.concession === "PRICE" && input.targetPrice != null) {
    concessionLines.push(
      `- Price: please consider ${input.targetPrice} ${input.targetCurrency ?? sourceOffer?.currency ?? ""}`.trim(),
    );
  } else if (input.concession === "PRICE") {
    concessionLines.push("- Price: please review your unit price and confirm your best rate.");
  }
  if (input.concession === "DELIVERY" && input.targetDeliveryDays != null) {
    concessionLines.push(`- Delivery: please confirm delivery within ${input.targetDeliveryDays} day(s).`);
  } else if (input.concession === "DELIVERY") {
    concessionLines.push("- Delivery: please confirm the earliest achievable delivery date.");
  }
  if (input.concession === "PAYMENT_TERMS" && input.targetPaymentTerms) {
    concessionLines.push(`- Payment terms: please consider ${input.targetPaymentTerms}.`);
  } else if (input.concession === "PAYMENT_TERMS") {
    concessionLines.push("- Payment terms: please confirm your payment terms.");
  }

  const supplierName = sourceQuote.supplier.name;
  const enquiryRef = sourceQuote.enquiryItem.enquiry.publicRef;
  const buyerLine = sourceQuote.items[0]
    ? `${sourceQuote.items[0].description}${sourceQuote.items[0].quantity ? ` (${sourceQuote.items[0].quantity} ${sourceQuote.items[0].unit})` : ""}`
    : sourceQuote.enquiryItem.description;
  const currentPrice =
    sourceOffer?.unitPrice != null
      ? `${sourceOffer.unitPrice} ${sourceOffer.currency ?? ""}`.trim()
      : sourceQuote.items[0]?.unitPrice != null
        ? `${sourceQuote.items[0].unitPrice} ${sourceQuote.items[0].currency ?? ""}`.trim()
        : "your quoted price";

  const subject = `Re: ${sourceQuote.subject ?? `Quotation request — ${enquiryRef}`}`.slice(0, 180);
  const body = [
    `Dear ${supplierName},`,
    "",
    `Thank you for your quotation for ${enquiryRef}. We are reviewing your offer (${currentPrice}) and would like to request improved terms before making any purchase decision.`,
    `Buyer request on file: ${buyerLine}.`,
    "",
    ...concessionLines,
    "",
    "This message is a request for a revised quotation only. It is not an acceptance or a commitment to buy. No order will be placed without separate approval.",
    "",
    "Please reply with your revised offer and updated validity.",
    "",
    `Regards,`,
    organization?.name ?? "Procurement",
  ].join("\n");

  const problems = validateNegotiationDraft(subject, body);
  if (problems.length > 0) {
    return { ok: false, error: problems.join(" ") };
  }

  const quote = await client.supplierQuote.create({
    data: {
      kind: "NEGOTIATION_COUNTEROFFER",
      supplierId: sourceQuote.supplierId,
      enquiryItemId: sourceQuote.enquiryItemId,
      token,
      correlationToken,
      status: "DRAFT",
      expiresAt: sourceQuote.expiresAt ?? new Date(Date.now() + 14 * 24 * 60 * 60 * 1000),
      subject,
      messageBody: body,
      sentTo: sourceQuote.sentTo ?? sourceQuote.supplier.email ?? null,
      channel: sourceQuote.channel,
      providerThreadId: sourceQuote.providerThreadId,
      providerMessageId: sourceQuote.providerMessageId,
      sourceQuoteId: sourceQuote.id,
      sourceOfferId: sourceOffer?.id ?? null,
      concessionJson: stringifyJson({ concession: input.concession }),
      requestedTermsJson: stringifyJson({
        targetPrice: input.targetPrice ?? null,
        targetCurrency: input.targetCurrency ?? null,
        targetDeliveryDays: input.targetDeliveryDays ?? null,
        targetPaymentTerms: input.targetPaymentTerms ?? null,
      }),
      roundNumber: 1,
      items: {
        create: sourceQuote.items.map((item: any) => ({
          description: item.description,
          quantity: item.quantity,
          unit: item.unit,
          unitPrice: item.unitPrice,
          currency: item.currency,
          notes: item.notes,
        })),
      },
    },
  });

  await writeAudit({
    actorId: input.userId === "system" ? null : input.userId,
    actorLabel: input.actorLabel,
    action: "supplier_negotiation.drafted",
    entityType: "SupplierQuote",
    entityId: quote.id,
    meta: { sourceQuoteId: sourceQuote.id, concession: input.concession },
  });

  return { ok: true, quoteId: quote.id };
}
