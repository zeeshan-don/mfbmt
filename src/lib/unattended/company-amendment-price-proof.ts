import { db } from "../db";
import { parseJson } from "../json";
import { procurementUnit } from "../catalog/procurementUnits";
import type { SupplierReplyRow } from "./extract";

type Requirement = { id: string; sentAt: number; quantity: number; unit: string; rfc: string | null };
export type AmendmentPriceProof = { amendmentId: string; quantity: number; unit: string; sourceRef: string; capacity: number | null; kind: "QUOTED_QUANTITY" | "EXACT_REPLY_TO" };

/** Load the exact last price-changing amendment for each supplier line. No thread-only correlation. */
export async function inboundAmendmentRequirements(batchId: string) {
  const messages = await db.sourcingMessage.findMany({ where: { batchId, kind: "RFQ_AMENDMENT", status: "SENT" },
    select: { id: true, kind: true, operationKey: true, recipient: true, sentAt: true, providerMessageId: true, outboundMessageId: true, decisionJson: true },
    orderBy: [{ sentAt: "desc" }, { id: "desc" }] });
  const amendments = messages;
  const byLine = new Map<string,Requirement | null>();
  if (!amendments.length) return { byLine, unknown: false };
  const members = await db.sourcingBatchLineAllocation.findMany({ where: { batchLine:{batchId} }, select: { id:true, demandId:true,
    enquiryId:true,enquiryItemId:true,batchLineId:true,createdAt:true } });
  const liveById = new Map(members.map(a=>[a.id,a]));
  const ids = amendments.flatMap(m=>m.providerMessageId && /^<[^\s<>@]+@[^\s<>@]+>$/.test(m.providerMessageId) ? [m.providerMessageId] : []);
  const rfcUses = ids.length ? await db.sourcingMessage.findMany({where:{batchId,status:"SENT",
    kind:{in:["RFQ_INITIAL","RFQ_AMENDMENT"]},providerMessageId:{in:ids}},select:{providerMessageId:true}}) : [];
  const receipts = await db.outboundMessage.findMany({ where: { status: "SENT", id: { in: amendments.flatMap(m => m.outboundMessageId ? [m.outboundMessageId] : []) } },
    select: { id: true, operationKey: true, recipient: true, providerMessageId: true, sentAt: true } });
  for (const m of amendments) {
    const d = parseJson<Record<string,unknown>>(m.decisionJson,{});
    const rows = d.companyAmendmentV1;
    if (!Array.isArray(rows) || !rows.length || rows.some(row => typeof row?.id !== "string")) return {byLine,unknown:true};
    const declared = d.amendedAllocationIds;
    const mapped = new Set<string>();
    if (!Array.isArray(declared) || new Set(declared).size !== declared.length || new Set(rows.map(row => row.id)).size !== rows.length)
      return {byLine,unknown:true};
    for (const row of rows) {
      if (!Array.isArray(row.allocations) || !row.allocations.length) return {byLine,unknown:true};
      const lineIds = new Set<string>();
      for (const a of row.allocations) {
        const live = liveById.get(a?.id);
        if (!live || mapped.has(live.id) || live.batchLineId !== row.id || live.demandId !== a.demandId ||
            live.enquiryItemId !== a.enquiryItemId || live.enquiryId !== a.enquiryId) return {byLine,unknown:true};
        mapped.add(live.id); lineIds.add(live.id);
      }
      if (members.some(a => a.batchLineId === row.id && (!m.sentAt || a.createdAt <= m.sentAt) && !lineIds.has(a.id))) return {byLine,unknown:true};
    }
    if (declared.length !== mapped.size || declared.some(id => !mapped.has(id))) return {byLine,unknown:true};
    const receipt = receipts.find(r => r.id === m.outboundMessageId);
    const accepted = m.sentAt && receipt && m.sentAt.getTime() === receipt.sentAt?.getTime() && m.operationKey === receipt.operationKey &&
      m.recipient === receipt.recipient && m.providerMessageId === receipt.providerMessageId && d.companyAmendmentApplied === true && d.companyAmendmentProjectionHold !== true;
    const provenRfc = m.providerMessageId && /^<[^\s<>@]+@[^\s<>@]+>$/.test(m.providerMessageId) &&
      rfcUses.filter(r => r.providerMessageId === m.providerMessageId).length === 1 ? m.providerMessageId : null;
    for (const row of rows) {
      if (byLine.has(row.id)) continue;
      const unit = typeof row.unit === "string" ? procurementUnit(row.unit) : null;
      byLine.set(row.id, accepted && unit && Number.isFinite(row.quantity) && row.quantity > 0 ?
        {id:m.id, sentAt:m.sentAt!.getTime(),quantity:row.quantity,unit,rfc:provenRfc} : null);
    }
  }
  return { byLine, unknown: false };
}

export function proveAmendedPrice(requirement: Requirement | null | undefined, row: SupplierReplyRow | undefined, line: {lineNo:number;lineRef:string},
  receivedAt: Date, storedNative: unknown, inReplyTo: string | null, allowDecline = false): AmendmentPriceProof | null {
  if (!requirement || !row || row.ambiguous || (row.declined ? !allowDecline : !row.unitPrice || row.unitPrice <= 0) || !row.sourceRef ||
      (row.lineNo != null && row.lineNo !== line.lineNo) || (row.lineNo !== line.lineNo && row.sku !== line.lineRef) ||
      storedNative !== receivedAt.toISOString() || receivedAt.getTime() <= requirement.sentAt) return null;
  const evidence = row.quoteBasisEvidence;
  if (!evidence || evidence.contradictory !== false || !Array.isArray(evidence.stated) || evidence.stated.some(q => !q || q.quantity !== requirement.quantity || q.unit !== requirement.unit)) return null;
  const capacity = evidence.capacity?.unit === requirement.unit ? evidence.capacity.quantity : null;
  const packed = row.packSize && row.packSize > 0 ? Math.ceil(requirement.quantity / row.packSize - 1e-9) * row.packSize : requirement.quantity;
  if (!row.declined && (capacity == null || !Number.isFinite(capacity) || capacity < Math.max(packed,row.moq ?? 0) - 1e-9)) return null;
  const kind = evidence.quoted?.quantity === requirement.quantity && evidence.quoted.unit === requirement.unit ? "QUOTED_QUANTITY"
    : requirement.rfc && inReplyTo?.trim() === requirement.rfc ? "EXACT_REPLY_TO" : null;
  return kind ? { capacity, amendmentId: requirement.id, quantity: requirement.quantity, unit: requirement.unit, sourceRef: row.sourceRef, kind } : null;
}
