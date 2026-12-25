import type { Prisma } from "@prisma/client";
import { db } from "../db";
import { parseJson, stringifyJson } from "../json";
import { procurementUnit } from "../catalog/procurementUnits";

const KIND = "CustomerOrderConfirmationDraft";
const key = (quotationId: string, version: number) => "customer-order-confirmation:" + quotationId + ":v" + version;
const address = (value: string | null | undefined) => {
  const result = value?.trim().toLowerCase() ?? "";
  return /^[^\s@<>;,]+@[^\s@<>;,]+\.[^\s@<>;,]+$/.test(result) ? result : null;
};
const headerText = (value: string) => value.replace(/[\r\n\u0000-\u001f]+/g, " ").trim();

export type NativeOrderConfirmationProof = {
  version: 1; provider: "GMAIL" | "MICROSOFT365"; providerReceivedAt: string;
  externalMessageId: string; quotationId: string; quotationVersion: number; quotationProviderMessageId: string;
  buyer: string; mailboxAddress: string;
};

type Draft = {
  version: 1; orderId: string; reviewId: string; quotationId: string; quotationVersion: number;
  salesMailboxId: string; from: string; to: string; subject: string; body: string;
};

/** Durable text only. This record is not an approval or a mail queue entry. */
export async function recordCustomerOrderConfirmationDraft(
  tx: Prisma.TransactionClient,
  input: { orderId: string; reviewId: string },
): Promise<void> {
  const order = await tx.salesOrder.findUnique({
    where: { id: input.orderId },
    include: { lines: { orderBy: { lineNo: "asc" } }, quotation: { include: { items: true } } },
  });
  const review = await tx.customerAcceptanceReview.findUnique({ where: { id: input.reviewId } });
  if (!order || !review || order.organizationId !== review.organizationId || order.status === "CANCELLED" ||
      order.status === "CLOSED" || order.idempotencyKey !== "acceptance-review:" + review.id ||
      review.status !== "CONVERTED" || review.salesOrderId !== order.id || review.source !== "EMAIL" ||
      review.mailboxRole !== "SALES" || order.acceptanceSource !== "CUSTOMER_PO") return;
  const p = parseJson<{ confirmationReceipt?: NativeOrderConfirmationProof }>(review.comparisonJson, {})?.confirmationReceipt;
  const q = order.quotation;
  const buyer = address(q.sentTo);
  const simulated = process.env.NODE_ENV === "test" && process.env.ARGUS_TRANSPORT === "recording" &&
    /^postgres(?:ql)?:\/\/[^\/]*@127[.]0[.]0[.]1(?=[:\/])/.test(process.env.DATABASE_URL ?? "") && q.sentChannel === "DEMO";
  if (!p || p.version !== 1 || !buyer || buyer !== address(order.customerEmail) || buyer !== address(review.fromAddress) ||
      buyer !== p.buyer || !["GMAIL", "MICROSOFT365"].includes(p.provider) || review.provider !== p.provider ||
      address(review.mailboxAddress) !== p.mailboxAddress || p.externalMessageId !== review.externalMessageId ||
      !review.externalMessageId || p.providerReceivedAt !== review.receivedAt.toISOString() ||
      p.quotationId !== q.id || q.id !== review.quotationId || order.quotationVersion !== q.version ||
      p.quotationVersion !== q.version || review.quotationVersion !== q.version ||
      !q.providerMessageId || q.providerMessageId !== p.quotationProviderMessageId ||
      !q.sentAt || review.receivedAt <= q.sentAt || review.receivedAt.getTime() > Date.now() ||
      (q.validityDate && review.receivedAt > q.validityDate) ||
      q.status !== "SENT" || (!simulated && q.sentChannel !== "EMAIL") || !review.customerPoNumber ||
      review.customerPoNumber !== order.customerPoNumber || order.currency !== q.currency) return;

  const [policy, box, sent] = await Promise.all([
    tx.sourcingPolicy.findFirst({ where: { organizationId: order.organizationId }, select: { commercialWorkflow: true, pausedAt: true } }),
    tx.mailboxConnection.findFirst({ where: { organizationId: order.organizationId, role: "SALES" } }),
    tx.sourcingMessage.findFirst({
      where: { organizationId: order.organizationId, enquiryId: q.enquiryId, operationKey: "customer-quote:" + q.id + ":v" + q.version,
        kind: "CUSTOMER_QUOTE", status: "SENT", mailboxRole: "SALES" },
    }),
  ]);
  const from = address(box?.address);
  if (policy?.commercialWorkflow !== "OWNER_APPROVAL" || policy.pausedAt || !box || !from || from === buyer ||
      box.status !== "CONNECTED" || box.provider !== p.provider || from !== p.mailboxAddress ||
      !sent?.outboundMessageId || address(sent.senderAddress) !== from || address(sent.recipient) !== buyer ||
      sent.providerMessageId !== q.providerMessageId || sent.sentAt?.getTime() !== q.sentAt.getTime() ||
      parseJson<{providerSimulated?: boolean}>(sent.decisionJson, {})?.providerSimulated !== simulated) return;
  const receipt = await tx.outboundMessage.findFirst({
    where: { organizationId: order.organizationId, id: sent.outboundMessageId, operationKey: sent.operationKey,
      status: "SENT", kind: "CUSTOMER_QUOTATION", providerMessageId: q.providerMessageId },
    select: { recipient: true, sentAt: true },
  });
  // Use the quote and linked sourcing receipt as the time anchors. The raw SQL outbox
  // mirror stores a legacy timestamp without timezone; its unique message and operation
  // IDs plus SENT status are the receipt evidence, not its wall-clock value.
  if (!receipt?.sentAt || address(receipt.recipient) !== buyer) return;

  const original = new Map(q.items.map(item => [item.id, item]));
  const ids = new Set(order.lines.map(line => line.customerQuotationItemId));
  if (!order.lines.length || ids.size !== order.lines.length || order.lines.length !== original.size) return;
  for (const line of order.lines) {
    const item = line.customerQuotationItemId && original.get(line.customerQuotationItemId);
    if (!item || !procurementUnit(item.unit) || procurementUnit(line.unit) !== procurementUnit(item.unit) ||
        !line.quantity.gt(0) || !line.quantity.eq(item.quantity) || item.unitPrice == null || !line.unitPrice.eq(item.unitPrice) ||
        headerText(line.description) !== headerText(item.description)) return;
  }
  const subject = headerText("Order confirmation " + order.orderNumber + " | Customer PO " + review.customerPoNumber);
  const body = [
    "Hello,", "", "We confirm receipt and acceptance of your purchase order " + headerText(review.customerPoNumber) + ".",
    "Sales order: " + order.orderNumber, "Quotation: " + q.quoteNumber + " (version " + q.version + ")", "",
    ...order.lines.map((line) => line.lineNo + ". " + headerText(line.description) + " | " + line.quantity.toString() + " " + headerText(line.unit)),
    "", "This confirms the order only. It does not confirm stock, dispatch, or a delivery date.", "", "Sales team",
  ].join("\n");
  const draft: Draft = {
    version: 1, orderId: order.id, reviewId: review.id, quotationId: q.id, quotationVersion: q.version,
    salesMailboxId: box.id, from, to: buyer, subject, body,
  };
  await tx.orderStatusEvent.createMany({
    data: [{ id: key(order.quotationId, order.quotationVersion), organizationId: order.organizationId, salesOrderId: order.id, entityType: KIND,
      entityId: order.id, toStatus: "DRAFT", reason: "Customer order confirmation prepared; no email sent.", metaJson: stringifyJson(draft) }],
    skipDuplicates: true,
  });
}

export async function readCustomerOrderConfirmationDraft(order: {
  id: string; organizationId: string; quotationId: string; quotationVersion: number; customerEmail: string | null; status: string;
}): Promise<Draft | null> {
  if (["CANCELLED", "CLOSED"].includes(order.status)) return null;
  const row = await db.orderStatusEvent.findFirst({
    where: { id: key(order.quotationId, order.quotationVersion), organizationId: order.organizationId, entityType: KIND, entityId: order.id,
      salesOrderId: order.id, toStatus: "DRAFT" },
    select: { metaJson: true },
  });
  const draft = parseJson<Draft | null>(row?.metaJson, null);
  if (!draft || draft.version !== 1 || draft.orderId !== order.id || draft.quotationId !== order.quotationId ||
      draft.quotationVersion !== order.quotationVersion || draft.to !== address(order.customerEmail) ||
      !draft.subject || !draft.body) return null;
  const box = await db.mailboxConnection.findFirst({ where: {
    organizationId: order.organizationId, role: "SALES", id: draft.salesMailboxId, status: "CONNECTED",
  } });
  return box && address(box.address) === draft.from ? draft : null;
}
