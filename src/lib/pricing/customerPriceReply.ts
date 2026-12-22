import { db } from "../db";
import { getSettingJson } from "../settings";
import { normalizeUnit } from "../catalog/normalize";
import { availableQuantity, isStockStale } from "../inventory/matching";
import { getWhatsAppConnection } from "../integrations/whatsapp";
import { sendWhatsAppText } from "../intake/whatsapp";
import { isSenderExcluded } from "../workflow/enquiry";
import { parseJson } from "../json";
import { scopeRetainedCustomerEmail, type StoredHtmlReplyScope } from "../email/inboundBody";
import { sendOutboundOnce } from "../outbound/messages";
import { sha256 } from "../crypto";
import { writeAudit } from "../audit";
import { env } from "../env";
import { outboundRecipientDecision } from "../email/outbound-guard";
import { sendEmail } from "../email/send";
import { enqueueJob } from "../workflow/jobs";
import { JOB_TYPES } from "../constants";
import { governorEnabled } from "../ai/governor";
import { verifyOutboundDraft } from "../unattended/outboundGovernor";
import { procurementUnit } from "../catalog/procurementUnits";
export { getRelevantCustomerPriceHistory } from "./customerPriceHistory";
import { whatsappDigits, whatsappPeerKey } from "./whatsAppHistory";

export const PRICE_REPLY_SETTING = "pricing.whatsapp.replyMode";
type Mode = "OFF" | "DRAFT" | "AUTO";
export async function priceReplyMode(): Promise<Mode> {
  const mode = await getSettingJson<unknown>(PRICE_REPLY_SETTING, "DRAFT");
  if (mode === "OFF") return "OFF";
  if (mode === "AUTO") return "AUTO";
  return "DRAFT";
}
// An explicit WhatsApp AUTO opt-in predates procurement policies. Keep that
// legacy route only in a tenant without a policy or with LEGACY_STANDING.
// Check the inbound message's tenant again on delivery, including queued jobs.
async function permitsUnreviewedWhatsAppPrice(organizationId: string): Promise<boolean> {
  if (!organizationId) return false;
  const policy = await db.sourcingPolicy.findUnique({
    where: { organizationId }, select: { commercialWorkflow: true },
  });
  return policy === null || policy?.commercialWorkflow === "LEGACY_STANDING";
}

const OWNER_PRICE_APPROVAL = "The customer price reply is a final draft awaiting owner approval.";
const WINDOW_MS = 24 * 60 * 60 * 1_000;
const AUTO_WAIT_MS = 60_000;
const MAX_QUANTITY = 100_000;
const MAX_FILS = 100_000_000;
const units: Record<string, string> = { pcs: "pieces", kg: "kg", m: "m", l: "litres", box: "boxes", set: "sets", bag: "bags", drum: "drums", roll: "rolls", carton: "cartons", pair: "pairs" };

export function parseAedFils(value: string): number | null {
  if (!/^\d{1,7}(?:\.\d{1,2})?$/.test(value)) return null;
  const [whole, fraction = ""] = value.split(".");
  const fils = Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
  return fils > 0 && fils <= MAX_FILS ? fils : null;
}

export function validReplyQuantity(quantity: number): boolean {
  return Number.isInteger(quantity) && quantity > 0 && quantity <= MAX_QUANTITY;
}

/** Only an unambiguous, single-product price request can trigger auto-send. */
function parseExplicitPriceRequest(text: string): { product: string; quantity: number; unit: string; skuOnly: boolean } | null {
  if (/[\r\n]/.test(text) || text.length > 450) return null;
  const match = text.trim().match(/^(?:hello[!, ]+|hi[!, ]+)?(?:please\s+)?(?:price(?:\s+for|\s+of)?|how\s+much\s+for)\s*[:\-]?\s*(\d{1,6})(?:\s+(pcs|pieces?|kg|m|litres?|l|boxes?|sets?|bags?|drums?|rolls?|cartons?|pairs?)\s+(?:of\s+)?|\s*[x×]\s*)\s*(?:(sku)\s*[:#]?\s+)?(.+?)[?!]?$/i);
  if (!match) {
    // A price check without an explicit quantity ("What is the price of X?")
    // is still an unambiguous single-product request; quote one piece.
    const priceOf = text.trim().match(/^(?:hello[!, ]+|hi[!, ]+)?(?:what(?:'s| is)?\s+the\s+)?price\s+of\s+(.+?)[?!]?$/i);
    if (priceOf) {
      const product = priceOf[1].trim();
      if (product && product.length <= 200) {
        return { quantity: 1, unit: "pcs", product, skuOnly: /^sku(?:\s|[:#])/i.test(product) };
      }
    }
    return null;
  }
  const quantity = Number(match[1]);
  if (!validReplyQuantity(quantity)) return null;
  return { quantity, unit: normalizeUnit(match[2]), product: match[4].trim(), skuOnly: Boolean(match[3]) };
}

export function explicitPriceRequest(text: string): { product: string; quantity: number; unit: string } | null {
  const parsed = parseExplicitPriceRequest(text);
  return parsed ? { product: parsed.product, quantity: parsed.quantity, unit: parsed.unit } : null;
}

export function renderPriceReply(input: {
  product: string; quantity: number; unit: string; amountFils: number; taxTreatment: string;
}): string {
  const name = input.product.replace(/[\r\n\x00-\x1f\u202a-\u202e\u2066-\u2069]/g, " ").trim();
  const unitPrice = new Intl.NumberFormat("en-AE", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(input.amountFils / 100);
  const total = new Intl.NumberFormat("en-AE", { maximumFractionDigits: 2 }).format(input.amountFils * input.quantity / 100);
  return [
    "Hello! Thank you for your enquiry.",
    "",
    `We have identified the requested ${name}.`,
    "",
    `- Quantity: ${input.quantity.toLocaleString("en-AE")} ${units[input.unit] ?? input.unit}`,
    `- Unit price: AED ${unitPrice}`,
    `- Total: AED ${total}`,
    "",
    `Prices ${input.taxTreatment === "INCLUDED" ? "include" : "exclude"} VAT. Availability and applicable delivery charges will be confirmed before order placement.`,
    "",
    "Would you like us to prepare a formal quotation?",
  ].join("\n");
}

/**
 * Match the two typography forms of a written dimensional separator only.
 * Preserve every other character, plus spacing, numbers, units and all specs.
 * A unit-marked standalone dimension prevents normalizing model/SKU letters.
 */
function dimensionNameVariants(value: string): string[] {
  const separators = [...value.matchAll(/(?<![\p{L}\p{N}_/-])m?\d+(?:[.,]\d+)?[ \t]*[x×](?=[ \t]*\d+(?:[.,]\d+)?[ \t]*(?:mm|cm|inch(?:es)?)(?![\p{L}\p{N}_/-]))/giu)]
    .map(match => match.index + match[0].length - 1);
  if (!separators.length || separators.length > 4) return [value];
  return separators.reduce<string[]>((variants, index) => variants.flatMap(name =>
    ["x", "×"].map(separator => name.slice(0, index) + separator + name.slice(index + 1))), [value]);
}

// Similarity is useful for RFQ discovery, never as identity for a customer price.
async function matchingProduct(value: string, allowDimensionNameVariants = false) {
  const names = allowDimensionNameVariants ? dimensionNameVariants(value) : [value];
  const matches = await db.product.findMany({
    where: { isDemo: false, OR: [
      { sku: { equals: value, mode: "insensitive" } },
      ...names.map(name => ({ name: { equals: name, mode: "insensitive" as const } })),
    ] },
    select: { id: true }, take: 2,
  });
  return matches.length === 1 ? matches[0] : null;
}

const lastQuoteReference = /^(?:(?:the )?same (?:item|product) (?:as|from|in)|(?:the )?same as|(?:the )?(?:item|product) (?:from|in)) (?:your|the) (?:last|previous) (?:quote|quotation)$/i;

// Resolve identity only, from a single product on the last quotation actually sent
// to this customer before their request. Never import its price, quantity or terms.
async function lastQuotedProduct(customerId: string, organizationId: string, receivedAt: Date, unit: string) {
  const quotes = await db.customerQuotation.findMany({
    where: { organizationId, customerId, isDemo: false, status: "SENT", sentAt: { lt: receivedAt } },
    orderBy: [{ sentAt: "desc" }, { id: "desc" }], take: 2,
    select: { id: true, sentAt: true, items: { take: 2, select: {
      description: true, specs: true, technicalNotes: true, certification: true, countryOfOrigin: true, unit: true,
    } } },
  });
  const q = quotes[0];
  if (!q?.sentAt || q.sentAt.getTime() === quotes[1]?.sentAt?.getTime() || q.items.length !== 1) return null;
  const item = q.items[0];
  if (item.specs?.trim() || item.technicalNotes?.trim() || item.certification?.trim() || item.countryOfOrigin?.trim() ||
      !unit || procurementUnit(item.unit) !== unit || !item.description.trim()) return null;
  const product = await matchingProduct(item.description.trim());
  return product ? { product, quotationId: q.id } : null;
}

async function approvedPrice(productId: string, unit: string, quantity: number) {
  if (!validReplyQuantity(quantity) || !units[unit]) return null;
  const product = await db.product.findFirst({
    where: { id: productId, isDemo: false },
    include: { approvedSellingPrice: true, stocks: true },
  });
  const price = product?.approvedSellingPrice;
  const now = new Date();
  if (!product || !price?.active || price.organizationId !== product.organizationId || price.unit !== unit ||
      normalizeUnit(product.unit) !== unit || price.validUntil <= now ||
      (price.quantityLimit != null && quantity > price.quantityLimit) ||
      price.amountFils <= 0 || price.amountFils > MAX_FILS ||
      !["INCLUDED", "EXCLUDED"].includes(price.taxTreatment)) return null;
  const stock = product.stocks.reduce((sum, row) => sum +
    (row.organizationId === product.organizationId && !isStockStale(row.lastUpdatedAt, now)
      ? availableQuantity(row.quantityOnHand, row.quantityReserved)
      : 0), 0);
  if (stock < quantity) return null;
  return { price, productName: product.name, body: renderPriceReply({ product: product.name, quantity, unit, amountFils: price.amountFils, taxTreatment: price.taxTreatment }) };
}

function isRecentMessage(receivedAt: Date): boolean {
  const age = Date.now() - receivedAt.getTime();
  return age >= 0 && age < WINDOW_MS;
}

export async function prepareCustomerPriceReply(enquiryId: string, refresh = false): Promise<string | null> {
  const mode = await priceReplyMode();
  if (mode === "OFF") return null;
  const message = await db.message.findUnique({
    where: { enquiryId },
    include: { enquiry: { include: { items: true } }, _count: { select: { attachments: true } } },
  });
  const isWhatsApp = message?.channel === "WHATSAPP";
  const isEmail = message?.channel === "EMAIL";
  if (!message?.enquiry || message.enquiry.isDemo || message.enquiry.archivedAt || (!isWhatsApp && !isEmail) ||
      message.direction !== "INBOUND" || message.classification !== "RFQ" ||
      !message.bodyRetained || !message.body || message._count.attachments > 0 ||
      !isRecentMessage(message.receivedAt)) return null;
  if (isWhatsApp && (!message.toPhoneNumberId || !parseJson<{ whatsappPriceEligible?: boolean }>(message.rawMeta, {}).whatsappPriceEligible)) return null;
  if (isEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(message.fromAddress)) return null;

  // The shortcut below may queue supplier sourcing on an inventory miss.
  // For an email thread with quoted history, use the normal scoped enquiry
  // path instead of the shortcut's full-body/legacy single-line fallback.
  if (isEmail && scopeRetainedCustomerEmail(message.body,message.subject,
    parseJson<{htmlReplyScope?:StoredHtmlReplyScope}>(message.rawMeta,{}).htmlReplyScope).hasHistoricalBody) return null;
  const exact = parseExplicitPriceRequest(message.body);
  const items = message.enquiry.items;
  const item = items.length === 1 ? items[0] : undefined;
  // Extracted product details can suggest a draft. Only the original, anchored
  // text is eligible for automatic sending.
  const request = exact ?? (item && item.reviewStatus !== "NEEDS_CLARIFICATION" && item.reviewStatus !== "REJECTED"
    ? { product: item.description, quantity: item.quantity, unit: normalizeUnit(item.unit) }
    : null);
  if (!request || request.quantity == null || request.quantity <= 0 || (!exact && items.length !== 1)) return null;

  // Keep the buyer-authored request immutable. A unique fuzzy match, unrelated
  // historical SKU or ambiguous previous quote is not a reason to interrupt either
  // person or fabricate a price. Fall back to the regular procurement worker.
  const referential = Boolean(exact && lastQuoteReference.test(exact.product));
  const prior = referential && message.enquiry.customerId
    ? await lastQuotedProduct(message.enquiry.customerId, message.organizationId, message.receivedAt, request.unit)
    : null;
  const product = referential ? prior?.product : await matchingProduct(request.product, Boolean(exact && !exact.skuOnly));
  if (!product) return null;

  // If the item isn't available, don't quote a price. Instead kick off
  // sourcing so supplier options can be gathered and a quotation sent later.
  try {
    const fullProduct = await db.product.findFirst({ where: { id: product.id }, include: { stocks: true } });
    const now = new Date();
    const stock = (fullProduct?.stocks ?? []).reduce((sum, row) => sum +
      (row.organizationId === fullProduct?.organizationId && !isStockStale(row.lastUpdatedAt, now)
        ? availableQuantity(row.quantityOnHand, row.quantityReserved)
        : 0), 0);
    if (stock < request.quantity) {
      const enquiryItem = items.length === 1 ? items[0] : null;
      if (enquiryItem && ["NOT_STARTED", "FAILED", "NO_RESULTS"].includes(enquiryItem.sourcingStatus)) {
        await enqueueJob({
          type: JOB_TYPES.RUN_SOURCING,
          payload: { enquiryItemId: enquiryItem.id },
          idempotencyKey: `price-reply-sourcing:${enquiryItem.id}:${enquiryItem.updatedAt.toISOString()}`,
          maxAttempts: 4,
        });
      }
      await writeAudit({
        action: "whatsapp.price_reply_no_stock",
        entityType: "CustomerPriceReply",
        entityId: message.id,
        meta: { productId: product.id, quantity: request.quantity, unit: request.unit, stock, sourcingQueued: !!enquiryItem },
      });
      return null;
    }
  } catch { /* best-effort */ }

  const snapshot = await approvedPrice(product.id, request.unit, request.quantity);
  // Historical quote amounts are context, never a substitute for a currently
  // applicable approved price in this shortcut. The full RFQ route may source a fresh offer.
  if (!snapshot) return null;
  const priceVersion = snapshot.price.updatedAt;
  const priceBody = snapshot.body;
  const autoReply = snapshot.price.autoReply && !prior;

  await writeAudit({
    action: "whatsapp.price_reply_prepared",
    entityType: "CustomerPriceReply",
    entityId: message.id,
    meta: {
      productId: product.id,
      quantity: request.quantity,
      unit: request.unit,
      priceSource: "APPROVED_SELLING_PRICE",
      identitySource: prior ? "CUSTOMER_LAST_SENT_QUOTATION" : "EXACT_CATALOGUE",
      quotationRef: prior?.quotationId ?? null,
      authoredProduct: request.product,
      sourceMessageId: message.id,
      sourceBodyHash: sha256(message.body),
    },
  });
  const data = {
    productId: product.id, quantity: request.quantity, unit: request.unit,
    priceVersion, body: priceBody, exactTextMatch: Boolean(exact) && !prior, lastDetail: null,
  };
  await db.customerPriceReply.createMany({ data: [{ messageId: message.id, ...data }], skipDuplicates: true });
  if (refresh) await db.customerPriceReply.updateMany({
    where: { messageId: message.id, status: "DRAFT" },
    data: { ...data, exactTextMatch: false },
  });
  const draft = await db.customerPriceReply.findFirst({ where: { messageId: message.id } });
  if (isWhatsApp && draft?.status === "DRAFT" && mode === "AUTO" && draft.exactTextMatch && autoReply && !refresh &&
      await permitsUnreviewedWhatsAppPrice(message.organizationId)) {
    await enqueueJob({
      type: JOB_TYPES.WHATSAPP_PRICE_REPLY, payload: { replyId: draft.id, enquiryId },
      idempotencyKey: `whatsapp-price:${draft.id}`, runAfter: new Date(Date.now() + AUTO_WAIT_MS), maxAttempts: 2,
    });
  }
  return draft?.id ?? null;
}

export function priceReplyReviewKey(draft: { id: string; body: string; priceVersion: Date }) {
  return sha256(JSON.stringify([draft.id, draft.body, draft.priceVersion.toISOString()]));
}

async function checkSend(id: string, expectedReview: string | null) {
  const draft = await db.customerPriceReply.findFirst({
    where: { id },
    include: { message: { include: { enquiry: true, conversation: { include: { contact: true } } } } },
  });
  const mode = await priceReplyMode();
  if (!draft || draft.status !== "DRAFT" || mode === "OFF" ||
      (expectedReview === null && (mode !== "AUTO" || !draft.exactTextMatch || env.VERCEL_ENV === "preview")) ||
      (expectedReview !== null && priceReplyReviewKey(draft) !== expectedReview)) {
    return { ok: false as const, detail: "The draft changed or sending is disabled." };
  }
  const { message } = draft;
  if (expectedReview === null && !await permitsUnreviewedWhatsAppPrice(message.organizationId)) {
    return { ok: false as const, detail: OWNER_PRICE_APPROVAL };
  }
  const recipient = whatsappDigits(message.fromAddress);
  const [connection, excluded, snapshot] = await Promise.all([
    getWhatsAppConnection(),
    isSenderExcluded({ channel: "WHATSAPP", from: recipient }),
    approvedPrice(draft.productId, draft.unit, draft.quantity),
  ]);
  if (!message.enquiry || message.enquiry.archivedAt || message.enquiry.isDemo ||
      message.channel !== "WHATSAPP" || message.direction !== "INBOUND" || message.classification !== "RFQ" ||
      !message.bodyRetained || !parseJson<{ whatsappPriceEligible?: boolean }>(message.rawMeta, {}).whatsappPriceEligible ||
      excluded.excluded || message.conversation.contact?.kind === "SUPPLIER" || !/^\d{8,15}$/.test(recipient) ||
      !isRecentMessage(message.receivedAt) || !connection?.connected || connection.phoneNumberId !== message.toPhoneNumberId ||
      (expectedReview === null && Date.now() - message.receivedAt.getTime() < AUTO_WAIT_MS)) {
    return { ok: false as const, detail: "The originating message, recipient or WhatsApp reply window is no longer eligible." };
  }
  if (!snapshot || snapshot.body !== draft.body || snapshot.price.updatedAt.getTime() !== draft.priceVersion.getTime() ||
      (expectedReview === null && (!snapshot.price.autoReply || snapshot.price.quantityLimit == null))) {
    return { ok: false as const, detail: "The approved price or available stock changed. Review and refresh the draft." };
  }
  const [newerMessage, staffEcho, observedEcho] = await Promise.all([
    db.message.findFirst({
      where: { conversationId: message.conversationId, OR: [{ receivedAt: { gt: message.receivedAt } }, {
        receivedAt: message.receivedAt, createdAt: { gt: message.createdAt },
      }] },
      select: { id: true },
    }),
    db.whatsAppPriceMessage.findFirst({
      where: { businessPhoneId: connection.phoneNumberId!, peerKey: whatsappPeerKey(recipient), origin: "APP_ECHO", occurredAt: { gte: message.receivedAt } },
      select: { id: true },
    }),
    expectedReview === null && connection.coexistence ? db.whatsAppPriceMessage.findFirst({
      where: { businessPhoneId: connection.phoneNumberId!, origin: "APP_ECHO", occurredAt: { gte: new Date(Date.now() - 7 * WINDOW_MS) } },
      select: { id: true },
    }) : Promise.resolve(true),
  ]);
  if (newerMessage || staffEcho) return { ok: false as const, detail: "A newer customer or staff message needs review before replying." };
  if (!observedEcho) return { ok: false as const, detail: "Automatic replies are waiting for a verified WhatsApp Business app message echo." };
  const guard = outboundRecipientDecision(recipient, env.E2E_OUTBOUND_MODE, env.E2E_OUTBOUND_ALLOWLIST);
  if (!guard.allowed) return { ok: false as const, detail: "This environment restricts outbound recipients." };
  return { ok: true as const, draft, recipient, snapshot };
}

export async function sendCustomerPriceReply(id: string, expectedReview: string | null) {
  const ready = await checkSend(id, expectedReview);
  if (!ready.ok) {
    await db.customerPriceReply.updateMany({ where: { id, status: "DRAFT" }, data: { lastDetail: ready.detail } });
    return ready;
  }
  if (governorEnabled() && expectedReview === null) {
    const source = ready.draft.message.body;
    const decision = await verifyOutboundDraft({
      enquiryId: ready.draft.message.enquiry?.id ?? ready.draft.messageId,
      kind: "CUSTOMER_PRICE_REPLY", subject: "Customer price reply", body: ready.draft.body,
      html: null, attachmentHashes: [],
      evidence: source?.trim() ? {
        buyerRequest: source, product: ready.snapshot.productName, quantity: ready.draft.quantity,
        unit: ready.draft.unit, unitPrice: ready.snapshot.price.amountFils / 100, currency: "AED",
        total: ready.snapshot.price.amountFils * ready.draft.quantity / 100,
        taxTreatment: ready.snapshot.price.taxTreatment,
      } : null,
    });
    if (!decision.ok) {
      await db.customerPriceReply.updateMany({ where: { id, status: "DRAFT" }, data: { lastDetail: decision.reason } });
      return { ok: false as const, detail: decision.reason };
    }
  }
  const operationKey = `whatsapp-price:${ready.draft.messageId}`;
  let withheldBeforeProvider = false;
  const result = await sendOutboundOnce({
    operationKey, kind: "CUSTOMER_PRICE_REPLY",
    channel: "WHATSAPP", recipient: ready.recipient, body: ready.draft.body,
    relatedType: "CustomerPriceReply", relatedId: id, maxAttempts: 1,
  }, async () => {
    const latest = await checkSend(id, expectedReview);
    if (!latest.ok || latest.draft.body !== ready.draft.body || latest.recipient !== ready.recipient) {
      withheldBeforeProvider = !latest.ok && latest.detail === OWNER_PRICE_APPROVAL;
      return { outcome: "FAILED_SAFE", error: latest.ok ? "The reply changed before sending." : latest.detail };
    }
    const sent = await sendWhatsAppText(latest.recipient, latest.draft.body, {
      expectedPhoneNumberId: latest.draft.message.toPhoneNumberId!,
      replyToMessageId: latest.draft.message.externalMessageId,
    });
    if (sent.ok && (sent.messageId || sent.simulated)) {
      return { outcome: "SENT", providerMessageId: sent.messageId, simulated: sent.simulated, detail: sent.detail };
    }
    return sent.uncertain || sent.ok
      ? { outcome: "UNKNOWN", error: "Meta did not return a confirmed message ID. Check the conversation before resending." }
      : { outcome: "FAILED_SAFE", error: "Meta refused the price reply. Review the conversation before retrying manually." };
  });
  // The tenant can enable owner approvals after the outbox claim but before
  // delivery. Only unwind this operation's own definite BEFORE-provider veto,
  // never a provider response, uncertain/accepted delivery, or another claim.
  if (withheldBeforeProvider && result.messageId && result.detail === OWNER_PRICE_APPROVAL &&
      (result.status === "FAILED_SAFE" || result.status === "EXHAUSTED")) {
    await db.outboundMessage.updateMany({
      where: { id: result.messageId, organizationId: ready.draft.message.organizationId,
        operationKey, kind: "CUSTOMER_PRICE_REPLY", relatedId: id, status: "FAILED_SAFE",
        lastError: OWNER_PRICE_APPROVAL, providerMessageId: null, sentAt: null, claimToken: null },
      data: { status: "PENDING", attempts: 0, nextAttemptAt: null },
    });
    await db.customerPriceReply.updateMany({ where: { id, status: "DRAFT" }, data: { lastDetail: OWNER_PRICE_APPROVAL } });
    return { ok: false as const, detail: OWNER_PRICE_APPROVAL };
  }
  const sent = result.status === "SENT" || result.status === "ALREADY_SENT";
  if (result.status !== "IN_PROGRESS") {
    await db.customerPriceReply.updateMany({
      where: { id, status: "DRAFT" },
      data: { status: sent ? "SENT" : result.status === "UNCERTAIN" ? "NEEDS_RECONCILIATION" : "BLOCKED", lastDetail: result.detail },
    });
  }
  return { ok: sent, detail: result.detail };
}

/** Sends an approved price reply by email (draft -> sent). Safe: DRAFT mode only, human review required. */
export async function sendCustomerPriceReplyEmail(id: string, expectedReview: string | null) {
  const draft = await db.customerPriceReply.findFirst({
    where: { id },
    include: { message: { include: { enquiry: true, conversation: { include: { contact: true } } } } },
  });
  if (!draft || draft.status !== "DRAFT") return { ok: false, detail: "The draft is no longer available." };
  const mode = await priceReplyMode();
  if (mode === "OFF") return { ok: false, detail: "Price replies are disabled." };
  if (!expectedReview || priceReplyReviewKey(draft) !== expectedReview) {
    return { ok: false, detail: "The draft changed. Review and refresh it before sending." };
  }
  const { message } = draft;
  if (message.channel !== "EMAIL" || message.direction !== "INBOUND" || message.classification !== "RFQ") {
    return { ok: false, detail: "This draft is not an email price reply." };
  }
  if (message.enquiry?.archivedAt || message.enquiry?.isDemo) {
    return { ok: false, detail: "The enquiry is no longer eligible." };
  }
  const recipient = message.fromAddress;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipient)) {
    return { ok: false, detail: "The recipient email address is not valid." };
  }
  const snapshot = await approvedPrice(draft.productId, draft.unit, draft.quantity);
  if (!snapshot || snapshot.body !== draft.body || snapshot.price.updatedAt.getTime() !== draft.priceVersion.getTime()) {
    return { ok: false, detail: "The approved price changed. Review and refresh the draft." };
  }
  const subject = message.subject ? `Re: ${message.subject}` : "Price reply";
  const result = await sendEmail({ to: recipient, subject, text: draft.body, mailboxRole: "SALES" });
  if (result.ok) {
    await db.customerPriceReply.updateMany({ where: { id, status: "DRAFT" }, data: { status: "SENT", lastDetail: "Sent by email." } });
    await writeAudit({ action: "email.price_reply_sent", entityType: "CustomerPriceReply", entityId: id, meta: { recipient } });
    return { ok: true, detail: "Price reply sent by email." };
  }
  await db.customerPriceReply.updateMany({ where: { id, status: "DRAFT" }, data: { lastDetail: result.error } });
  return { ok: false, detail: result.error };
}

/** The affirmative reply requests staff follow-up, with no new outbound send. */
export async function recordFormalQuotationRequest(message: {
  direction: string; fromAddress: string; toPhoneNumberId: string | null; conversationId: string; receivedAt: Date;
}, providerReplyToId: string): Promise<boolean> {
  if (message.direction !== "INBOUND" || !message.toPhoneNumberId || !isRecentMessage(message.receivedAt)) return false;
  const sent = await db.outboundMessage.findFirst({
    where: { providerMessageId: providerReplyToId, status: "SENT", channel: "WHATSAPP", kind: "CUSTOMER_PRICE_REPLY" },
    select: { relatedId: true, recipient: true },
  });
  if (!sent?.relatedId || sent.recipient !== whatsappDigits(message.fromAddress)) return false;
  const relatedId = sent.relatedId;
  return db.$transaction(async (tx) => {
    const draft = await tx.customerPriceReply.findFirst({
      where: { id: relatedId, status: "SENT" },
      include: { message: { include: { enquiry: true } } },
    });
    if (!draft?.message.enquiry || draft.message.enquiry.archivedAt ||
        draft.message.conversationId !== message.conversationId || draft.message.toPhoneNumberId !== message.toPhoneNumberId ||
        message.receivedAt < draft.message.receivedAt) return false;
    const updated = await tx.customerPriceReply.updateMany({
      where: { id: draft.id, quotationRequestedAt: null }, data: { quotationRequestedAt: message.receivedAt },
    });
    if (updated.count) await tx.notification.create({
      data: {
        type: "PRICE_REPLY_QUOTATION_REQUEST", title: "Customer requested a formal quotation",
        body: "Review the WhatsApp enquiry and prepare the formal quotation.",
        link: `/enquiries/${draft.message.enquiry.id}`,
      },
    });
    return true;
  });
}
