import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { db, rawDb } from "../src/lib/db";
import { runWithTenant } from "../src/lib/tenant";
import { claimExpiredRoundProofRefreshes, ROUND_STALE_PROOF_BACKOFF_MS } from "../src/lib/unattended/roundProofRefresh";
import { getRecordedTransportMessages, resetRecordedTransportMessages } from "../src/lib/unattended/transport";

const now = new Date("2026-12-21T09:00:00Z");
const hour = 3600_000;
const before = (hours: number) => new Date(now.getTime() - hours * hour);
const tenant = async <T,>(run: (organizationId: string) => Promise<T>) => {
  const organizationId = "stale-round-refresh-" + randomUUID();
  await rawDb.organization.create({ data: { id: organizationId, slug: organizationId, name: "No-send fixture" } });
  try {
    return await runWithTenant({ organizationId, source: "test" }, () => run(organizationId));
  } finally {
    await rawDb.organization.delete({ where: { id: organizationId } });
  }
};
afterEach(() => { resetRecordedTransportMessages(); vi.restoreAllMocks(); });

async function fixture(options: {
  checkedAt?: Date; cancelledAt?: Date; sourceStatus?: string; ledgerStatus?: string; marker?: boolean;
  acceptedId?: string; batchStatus?: string; demandStatus?: string; itemUpdatedAt?: Date;
} = {}) {
  const description = "Gate valve DN25 SS316 API 600";
  const email = "rfq@fixture.example";
  const key = randomUUID();
  const enquiry = await db.enquiry.create({ data: { publicRef: key, rawText: description, channel: "MANUAL", status: "READY" } });
  const item = await db.enquiryItem.create({ data: { enquiryId: enquiry.id, description, lineNo: 1, quantity: 3, unit: "pcs",
    updatedAt: options.itemUpdatedAt ?? before(2) } });
  await db.sourcingDiscoveryLine.create({ data: { enquiryId: enquiry.id, enquiryItemId: item.id, status: "DONE",
    completedAt: before(1), resultJson: JSON.stringify({ action: "DISCOVER", toSource: 3, qualified: [] }) } });
  const demand = await db.sourcingDemand.create({ data: { enquiryId: enquiry.id, enquiryItemId: item.id, description,
    quantity: 3, toSource: 3, unit: "pcs", canonicalKey: "fixture", status: options.demandStatus ?? "UNRESOLVED" } });
  const proof = await db.sourcingCandidateEvidence.create({ data: { enquiryId: enquiry.id, enquiryItemId: item.id,
    supplierId: key, supplierName: "Vendor", source: "SEARCH", qualified: true, createdAt: options.checkedAt ?? before(49),
    evidenceJson: JSON.stringify({ observedProductPage: true, sourceUrl: "https://fixture.example/product", capabilityText: description }) } });
  const batch = await db.sourcingBatch.create({ data: { supplierId: key, supplierName: "Vendor", supplierEmail: email,
    operationKey: key, correlationToken: key, lineCount: 1, status: options.batchStatus ?? "CANCELLED" } });
  const line = await db.sourcingBatchLine.create({ data: { batchId: batch.id, lineNo: 1, lineRef: key, canonicalKey: "fixture",
    description, quantity: 3, unit: "pcs", specsJson: JSON.stringify({ outreachProof: {
      supplierId: key, enquiryItemId: item.id, email, evidenceIds: [proof.id] } }) } });
  await db.sourcingBatchLineAllocation.create({ data: { batchLineId: line.id, demandId: demand.id, enquiryId: enquiry.id,
    enquiryItemId: item.id, quantity: 3, unit: "pcs" } });
  const ledger = await db.outboundMessage.create({ data: { operationKey: key, recipient: email, body: description,
    kind: "SUPPLIER_RFQ", channel: "EMAIL", status: options.ledgerStatus ?? "CANCELLED", providerMessageId: options.acceptedId } });
  const message = await db.sourcingMessage.create({ data: { enquiryId: enquiry.id, batchId: batch.id, outboundMessageId: ledger.id,
    status: options.sourceStatus ?? "CANCELLED", kind: "RFQ_INITIAL", operationKey: key, recipient: email, body: description,
    decisionJson: JSON.stringify({ rfqRoundEvidenceHold: options.marker !== false }), updatedAt: options.cancelledAt ?? before(1) } });
  return { enquiryId: enquiry.id, itemId: item.id, messageId: message.id, outboundId: ledger.id };
}

it("claims exactly one bounded discovery attempt for a truly expired canceled proof, with no resend state", async () => {
  const network = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("No network in proof refresh fixture"));
  await tenant(async (organizationId) => {
    const x = await fixture();
    const input = { organizationId, enquiryId: x.enquiryId, unchangedIds: [x.itemId], now, limit: 1 };
    const concurrent = await Promise.all([claimExpiredRoundProofRefreshes(input), claimExpiredRoundProofRefreshes(input)]);
    expect(concurrent.flat()).toEqual([x.itemId]);
    await expect(claimExpiredRoundProofRefreshes({ ...input, now: new Date(now.getTime() + 24 * hour) })).resolves.toEqual([]);
    expect(await db.sourcingEvent.count({ where: { enquiryId: x.enquiryId, type: "discovery.expired_company_web_proof_refresh" } })).toBe(1);
    expect(await db.sourcingMessage.findUnique({ where: { id: x.messageId } })).toMatchObject({ status: "CANCELLED" });
    expect(await db.outboundMessage.findUnique({ where: { id: x.outboundId } })).toMatchObject({ status: "CANCELLED", attempts: 0 });
    expect(getRecordedTransportMessages()).toHaveLength(0);
    expect(network).not.toHaveBeenCalled();
  });
}, 120_000);

it("waits for backoff and skips fresh, non-proof, updated, accepted or uncertain sources", async () => {
  await tenant(async (organizationId) => {
    const variants = [
      { checkedAt: before(47) },
      { cancelledAt: new Date(now.getTime() - ROUND_STALE_PROOF_BACKOFF_MS + 1) },
      { marker: false },
      { sourceStatus: "UNCERTAIN" },
      { ledgerStatus: "UNKNOWN" },
      { ledgerStatus: "SENT" },
      { acceptedId: "fixture-provider-accepted" },
      { batchStatus: "SENT" },
      { demandStatus: "BATCHED" },
      { itemUpdatedAt: now },
    ];
    for (const option of variants) {
      const x = await fixture(option);
      await expect(claimExpiredRoundProofRefreshes({
        organizationId, enquiryId: x.enquiryId, unchangedIds: [x.itemId], now, limit: 3,
      }), JSON.stringify(option)).resolves.toEqual([]);
    }
    expect(await db.sourcingEvent.count({ where: { type: "discovery.expired_company_web_proof_refresh" } })).toBe(0);
  });
}, 120_000);
