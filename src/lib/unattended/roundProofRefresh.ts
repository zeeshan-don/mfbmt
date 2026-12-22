import { createHash } from "node:crypto";
import { db } from "../db";
import { parseJson, stringifyJson } from "../json";
import { VERIFIED_WEB_EVIDENCE_MAX_AGE_MS } from "./officialEvidenceFreshness";

export const ROUND_STALE_PROOF_BACKOFF_MS = 30 * 60 * 1000;
export const MAX_ROUND_STALE_PROOF_REFRESHES = 3;
const refreshEvent = "discovery.expired_company_web_proof_refresh";

type FrozenIds = { evidenceIds?: unknown; supplierId?: unknown; enquiryItemId?: unknown };
function frozenProof(specsJson: string) {
  const p = parseJson<{ outreachProof?: FrozenIds } | null>(specsJson, null)?.outreachProof;
  if (!p || typeof p.supplierId !== "string" || !p.supplierId || typeof p.enquiryItemId !== "string" || !p.enquiryItemId ||
      !Array.isArray(p.evidenceIds) || !p.evidenceIds.length ||
      !p.evidenceIds.every((id): id is string => typeof id === "string" && id.length > 0) ||
      new Set(p.evidenceIds).size !== p.evidenceIds.length) return null;
  return { supplierId: p.supplierId, enquiryItemId: p.enquiryItemId, ids: p.evidenceIds as string[] };
}

/** Permit a single budgeted lookup, not a send or retry. The canceled draft,
 * ledger and allocations are left unchanged. Failed lookups do not replenish
 * the event permit or pick an older canceled batch on a later tick. */
export async function claimExpiredRoundProofRefreshes(input: {
  organizationId: string; enquiryId: string; unchangedIds: string[]; now: Date; limit: number;
}): Promise<string[]> {
  const limit = Math.min(input.limit, MAX_ROUND_STALE_PROOF_REFRESHES);
  if (limit <= 0 || !input.unchangedIds.length) return [];
  const tenant = { organizationId: input.organizationId };
  const demands = await db.sourcingDemand.findMany({
    where: { ...tenant, enquiryId: input.enquiryId, status: "UNRESOLVED", toSource: { gt: 0 },
      enquiryItemId: { in: input.unchangedIds }, allocations: {
        some: { ...tenant, batchLine: { ...tenant, batch: { ...tenant, status: "CANCELLED", sentAt: null } } },
        none: { ...tenant, batchLine: { ...tenant, batch: { ...tenant, status: { not: "CANCELLED" } } } },
      } },
    select: { enquiryItemId: true, allocations: {
      where: tenant, orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: { batchLine: { select: { batchId: true, specsJson: true } } },
    } },
    orderBy: { enquiryItemId: "asc" },
  });
  const allocationIds = [...new Set(demands.flatMap(({ allocations }) => allocations.map(({ batchLine }) => batchLine.batchId)))];
  if (!allocationIds.length) return [];
  const messages = await db.sourcingMessage.findMany({
    where: { ...tenant, batchId: { in: allocationIds }, kind: { in: ["RFQ_INITIAL", "RFQ_AMENDMENT"] } },
    select: { batchId: true, id: true, status: true, kind: true, decisionJson: true, updatedAt: true, outboundMessageId: true, sentAt: true, providerMessageId: true, providerThreadId: true },
  });
  const ledgerIds = [...new Set(messages.flatMap(({ outboundMessageId }) => outboundMessageId ?? []))];
  const ledger = await db.outboundMessage.findMany({
    where: { ...tenant, id: { in: ledgerIds } },
    select: { id: true, status: true, sentAt: true, providerMessageId: true, providerThreadId: true },
  });
  const ledgerById = new Map(ledger.map((row) => [row.id, row]));
  const claimed: string[] = [];
  for (const demand of demands) {
    if (claimed.length >= limit) break;
    const batchIds = new Set(demand.allocations.map(({ batchLine }) => batchLine.batchId));
    const history = messages.filter(({ batchId }) => batchId !== null && batchIds.has(batchId));
    // Unknown or accepted delivery anywhere in history is not a reason to
    // scout a replacement. Missing ledger links also fail closed.
    if (!history.length || history.some((row) => {
      const linked = row.outboundMessageId ? ledgerById.get(row.outboundMessageId) : null;
      return row.status !== "CANCELLED" || row.sentAt != null || row.providerMessageId != null || row.providerThreadId != null ||
        !linked || linked.status !== "CANCELLED" ||
        linked.sentAt != null || linked.providerMessageId != null || linked.providerThreadId != null;
    })) continue;
    const latestInitial = history.filter((row) => row.kind === "RFQ_INITIAL").sort((a, b) =>
      b.updatedAt.getTime() - a.updatedAt.getTime() || a.id.localeCompare(b.id))[0];
    if (!latestInitial?.batchId ||
        input.now.getTime() - latestInitial.updatedAt.getTime() < ROUND_STALE_PROOF_BACKOFF_MS ||
        parseJson<{ rfqRoundEvidenceHold?: boolean } | null>(latestInitial.decisionJson, null)?.rfqRoundEvidenceHold !== true) continue;

    const line = demand.allocations.find(({ batchLine }) => batchLine.batchId === latestInitial.batchId)?.batchLine;
    const pinned = line && frozenProof(line.specsJson);
    if (!pinned) continue;
    const proofs = await db.sourcingCandidateEvidence.findMany({
      where: { ...tenant, id: { in: pinned.ids }, enquiryItemId: pinned.enquiryItemId, supplierId: pinned.supplierId },
      select: { source: true, qualified: true, createdAt: true, evidenceJson: true },
    });
    if (proofs.length !== pinned.ids.length || proofs.some((row) => !row.qualified || row.source !== "SEARCH" ||
       parseJson<{ observedProductPage?: boolean } | null>(row.evidenceJson, null)?.observedProductPage !== true ||
       input.now.getTime() - row.createdAt.getTime() < VERIFIED_WEB_EVIDENCE_MAX_AGE_MS)) continue;

    const current = await db.sourcingDiscoveryLine.findFirst({
      where: { ...tenant, enquiryId: input.enquiryId, enquiryItemId: demand.enquiryItemId, status: "DONE" },
      select: { completedAt: true, resultJson: true },
    });
    const currentResult = current && parseJson<{ action?: string; toSource?: number } | null>(current.resultJson, null);
    if (!current?.completedAt || currentResult?.action !== "DISCOVER" || !(Number(currentResult.toSource) > 0)) continue;
    const item = await db.enquiryItem.findFirst({
      where: { ...tenant, id: demand.enquiryItemId, enquiryId: input.enquiryId, retiredAt: null },
      select: { updatedAt: true },
    });
    if (!item || item.updatedAt.getTime() > current.completedAt.getTime() + 1000) continue;

    const eventId = "webproof_refresh_" + createHash("sha256").update(JSON.stringify([
      input.organizationId, input.enquiryId, demand.enquiryItemId, [...pinned.ids].sort(),
    ])).digest("hex");
    const permit = await db.sourcingEvent.createMany({ skipDuplicates: true, data: [{
      ...tenant, id: eventId, enquiryId: input.enquiryId, type: refreshEvent,
      payloadJson: stringifyJson({ enquiryItemId: demand.enquiryItemId, priorCancelledMessageId: latestInitial.id }),
    }] });
    if (permit.count === 1) claimed.push(demand.enquiryItemId);
  }
  return claimed;
}
