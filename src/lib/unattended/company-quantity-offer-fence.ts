import type { Prisma } from "@prisma/client";
import { proveAmendedPrice } from "./company-amendment-price-proof";
import type { SupplierReplyRow } from "./extract";
import { procurementUnit } from "../catalog/procurementUnits";
import { getMailboxConnection, isSplitMailboxMode } from "../email/mailboxes";
import { db } from "../db";
import { parseJson } from "../json";

export const quantityHoldReason = "A supplier amendment was sent, but its quantities still need reconciliation. Do not resend.";
export const staleOfferReason = "A supplier quote predates the accepted quantity amendment or is not linked to a verified reply for the revised line.";

/** A supplier's volume pricing is tied to its own batch line, not to other
 * suppliers' RFQs or to the date printed in a quotation. Use provider receipt time. */
export async function companyQuantityOfferFence(enquiryId: string, client: Prisma.TransactionClient = db) {
  const reject = new Set<string>();
  const blocked = () => ({ blocked: true, reject });
  const complete = () => ({ blocked: false, reject });
  // Normal releases have no amended batches: do not load all allocations of a large consolidated RFQ on that fast path.
  const linked = await client.sourcingBatch.findMany({ where: { lines: { some: { allocations: { some: { enquiryId } } } } }, select: { id: true } });
  if (!linked.length) return complete();
  const messages = await client.sourcingMessage.findMany({ where: { batchId: { in: linked.map(b => b.id) }, kind: "RFQ_AMENDMENT", status: "SENT" },
    select: { id: true, batchId: true, sentAt: true, decisionJson: true, outboundMessageId: true, operationKey: true, providerMessageId: true, recipient: true } });
  if (!messages.length) return complete();
  const batches = await client.sourcingBatch.findMany({ where: { id: { in: messages.flatMap(m => m.batchId ? [m.batchId] : []) } },
    select: { id: true, supplierId: true, correlationToken: true, lines: { select: { id: true, lineNo: true, lineRef: true, allocations: {
      select: { id: true, enquiryId: true, enquiryItemId: true, demandId: true, createdAt: true },
    } } } } });
  const receipts = await client.outboundMessage.findMany({ where: { id: { in: messages.flatMap(m => m.outboundMessageId ? [m.outboundMessageId] : []) }, status: "SENT" },
    select: { id: true, sentAt: true, operationKey: true, providerMessageId: true, recipient: true } });
  const ledgerById = new Map(receipts.map(r => [r.id, r]));
  const rfcIds = messages.flatMap(m => m.providerMessageId && /^<[^\s<>@]+@[^\s<>@]+>$/.test(m.providerMessageId) ? [m.providerMessageId] : []);
  const rfcUses = rfcIds.length ? await client.sourcingMessage.findMany({ where: { status: "SENT", batchId: { in: linked.map(b => b.id) },
    kind: { in: ["RFQ_INITIAL","RFQ_AMENDMENT"] }, providerMessageId: { in: rfcIds } }, select: { providerMessageId:true } }) : [];
  const cutoffs = new Map<string, { amendmentId: string; lineId: string; lineNo: number; lineRef: string; rfc: string | null; quantity: number; unit: string; time: number; supplierId: string; token: string }>();
  const amendedSupplierItems = new Set<string>();
  const key = (first: string, second: string) => JSON.stringify([first, second]);
  const byId = new Map(batches.map(b => [b.id, b]));
  for (const msg of messages) {
    const batch = byId.get(msg.batchId!);
    if (!batch) return blocked();
    const byAllocation = new Map(batch.lines.flatMap(l => l.allocations.map(a => [a.id, { ...a, lineId: l.id }] as const)));
    const decision = parseJson<Record<string, unknown>>(msg.decisionJson, {});
    const ids = decision.amendedAllocationIds;
    if (!Array.isArray(ids) || !ids.length || new Set(ids).size !== ids.length || ids.some(id => typeof id !== "string" || !byAllocation.has(id))) return blocked();
    const frozen = decision.companyAmendmentV1;
    // Do not trust a partial ID list to exclude this enquiry. Validate the complete frozen map first.
    if (!Array.isArray(frozen) || !frozen.length) return blocked();
    if (new Set(frozen.map(line => line?.id)).size !== frozen.length) return blocked();
    const mapped: string[] = [];
    for (const line of frozen) {
      if (!line || typeof line.id !== "string" || !Number.isFinite(line.before) || !Number.isFinite(line.quantity) ||
          line.before === line.quantity || !Array.isArray(line.allocations) || !line.allocations.length) return blocked();
      const membersAtSend = batch.lines.find(l => l.id === line.id)?.allocations.filter(a => !msg.sentAt || a.createdAt <= msg.sentAt);
      const included = new Set(line.allocations.map((a: { id?: string }) => a?.id));
      if (!membersAtSend?.length || membersAtSend.some(a => !included.has(a.id))) return blocked();
      for (const a of line.allocations) {
        const live = byAllocation.get(a?.id);
        if (!live || live.lineId !== line.id || live.enquiryId !== a.enquiryId || live.enquiryItemId !== a.enquiryItemId || live.demandId !== a.demandId) return blocked();
        mapped.push(live.id);
      }
    }
    const members = new Set(mapped);
    if (mapped.length !== ids.length || members.size !== ids.length || ids.some(id => !members.has(id))) return blocked();
    const affected = mapped.map(id => byAllocation.get(id)!).filter(a => a.enquiryId === enquiryId);
    if (!affected.length) continue;
    const receipt = msg.outboundMessageId && ledgerById.get(msg.outboundMessageId);
    if (decision.companyAmendmentProjectionHold === true || decision.companyAmendmentApplied !== true || !msg.sentAt || !receipt ||
        !receipt.sentAt || receipt.sentAt.getTime() !== msg.sentAt.getTime() || receipt.operationKey !== msg.operationKey ||
        receipt.providerMessageId !== msg.providerMessageId || receipt.recipient !== msg.recipient) return blocked();
    for (const a of affected) {
      const k = key(batch.id, a.enquiryItemId);
      const old = cutoffs.get(k);
      if (old && old.lineId !== a.lineId) return blocked();
      const line = frozen.find(l => l.id === a.lineId);
      const unit = typeof line?.unit === "string" ? procurementUnit(line.unit) : null;
      if (!unit || (old?.time === msg.sentAt.getTime() && old.amendmentId !== msg.id)) return blocked();
      const supplierLine = batch.lines.find(l => l.id === a.lineId)!;
      const rfc = msg.providerMessageId && rfcUses.filter(r => r.providerMessageId === msg.providerMessageId).length === 1 ? msg.providerMessageId : null;
      if (!old || old.time < msg.sentAt.getTime()) cutoffs.set(k, { amendmentId: msg.id, lineNo: supplierLine.lineNo, lineRef:supplierLine.lineRef, rfc, quantity: line.quantity, unit, lineId: a.lineId, time: msg.sentAt.getTime(), supplierId: batch.supplierId, token: batch.correlationToken });
      amendedSupplierItems.add(key(batch.supplierId, a.enquiryItemId));
    }
  }
  if (!cutoffs.size) return complete();
  const offers = await client.sourcingOfferVersion.findMany({ where: { enquiryId },
    select: { id: true, batchId: true, batchLineId: true, enquiryItemId: true, supplierId: true, unitPrice:true, quantityAvailable:true, evidenceJson: true, sourceReplyId: true } });
  const split = await isSplitMailboxMode();
  const mailbox = split ? await getMailboxConnection("PROCUREMENT") : null;
  const replies = await client.supplierEmailReply.findMany({ where: { matchingStatus: "MATCHED", id: { in: offers.flatMap(o => o.sourceReplyId ? [o.sourceReplyId] : []) } },
    select: { id: true, receivedAt: true, supplierId: true, correlationJson: true, externalMessageId: true, provider: true, mailboxRole: true, mailboxAddress: true, inReplyTo:true, extractedJson:true } });
  const sources = new Map(replies.map(r => [r.id, r]));
  for (const offer of offers) {
    if (!offer.batchId) {
      if (amendedSupplierItems.has(key(offer.supplierId, offer.enquiryItemId))) reject.add(offer.id);
      continue;
    }
    const cutoff = cutoffs.get(key(offer.batchId, offer.enquiryItemId));
    if (!cutoff) continue;
    const reply = offer.sourceReplyId && sources.get(offer.sourceReplyId);
    const corr = reply && parseJson<Record<string, unknown>>(reply.correlationJson, {});
    const evidence = parseJson<Record<string, unknown>>(offer.evidenceJson, {});
    const proof = evidence.amendmentPriceProof as Record<string,unknown> | null;
    const rawRows = reply && parseJson<{rows?: SupplierReplyRow[]}>(reply.extractedJson, {}).rows;
    const rows = Array.isArray(rawRows) ? rawRows.filter(r => r && r.sourceRef === evidence.sourceRef) : [];
    const reconstructed = reply && corr && rows.length === 1 && rows[0].unitPrice === Number(offer.unitPrice) && proveAmendedPrice(
      { id:cutoff.amendmentId, quantity:cutoff.quantity, unit:cutoff.unit, sentAt:cutoff.time, rfc:cutoff.rfc }, rows[0], cutoff,
      reply.receivedAt, corr.providerReceivedAt, reply.inReplyTo);
    if (!reconstructed || reconstructed.capacity !== offer.quantityAvailable || !proof || proof.kind !== reconstructed.kind || proof.amendmentId !== cutoff.amendmentId || proof.quantity !== cutoff.quantity || proof.unit !== cutoff.unit ||
        proof.sourceRef !== evidence.sourceRef || !["QUOTED_QUANTITY","EXACT_REPLY_TO"].includes(String(proof.kind)) ||
        !reply || !corr || typeof corr.providerReceivedAt !== "string" || corr.providerReceivedAt !== reply.receivedAt.toISOString() ||
        (split && (!mailbox || mailbox.status !== "CONNECTED" || reply.provider !== mailbox.provider || reply.mailboxRole !== "PROCUREMENT" ||
          reply.mailboxAddress?.trim().toLowerCase() !== mailbox.address.trim().toLowerCase())) || corr.senderVerified !== true || corr.batchId !== offer.batchId || corr.correlationToken !== cutoff.token ||
        reply.supplierId !== cutoff.supplierId || offer.supplierId !== cutoff.supplierId || cutoff.lineId !== offer.batchLineId ||
        reply.receivedAt.getTime() <= cutoff.time || evidence.batchId !== offer.batchId || evidence.batchLineId !== offer.batchLineId ||
        typeof evidence.sourceRef !== "string" || !evidence.sourceRef.trim() || evidence.sourceRef === "No row" || evidence.provider !== reply.provider ||
        evidence.externalMessageId !== reply.externalMessageId) reject.add(offer.id);
  }
  return complete();
}
