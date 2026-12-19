import { afterEach, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { rawDb, db } from "../src/lib/db";
import { runWithTenant } from "../src/lib/tenant";
import { processSourcingRound } from "../src/lib/unattended/rounds";
import { enquiryRfqSendAttention } from "../src/lib/enquiries/overview-send-attention";
import { enquiryOverviewAttention } from "../src/lib/enquiries/overview-attention";
import { applyAcceptedCompanyAmendment } from "../src/lib/unattended/company-amendment-snapshot";
import { dispatchPendingForEnquiry } from "../src/lib/unattended/planning";
import { configureRecordingTransport, getRecordedTransportMessages, resetRecordedTransportMessages } from "../src/lib/unattended/transport";

// All mail stays in-process; no provider, external credentials or client records.
afterEach(() => { configureRecordingTransport(null); resetRecordedTransportMessages(); });

async function fixture(merged: boolean, test: (ctx: {
  organizationId: string; firstItem: string; secondItem?: string; tick: () => ReturnType<typeof processSourcingRound>;
  currentLine: () => Promise<{ quantity: number; allocations: { quantity: number }[] }>;
  amendments: () => ReturnType<typeof db.sourcingMessage.findMany>;
}) => Promise<void>) {
  const key = randomUUID().slice(0, 10);
  const { id: organizationId } = await rawDb.organization.create({ data: { slug: "qty-" + key, name: "Synthetic Qty" } });
  return runWithTenant({ organizationId, source: "internal" }, async () => {
    await db.sourcingPolicy.create({ data: { organizationId, outreachEnabled: true, sourcingMode: "COMPANY_ROUNDS", commercialWorkflow: "OWNER_APPROVAL" } });
    const supplier = await db.supplier.create({ data: { name: "Synthetic Metals", email: "quotes-" + key + "@supplier.example", status: "ACTIVE" } });
    const description = "SS316 Ball Valve 2 inch PN16 Flanged";
    const product = await db.product.create({ data: { organizationId, sku: "TEST-" + key, name: description, category: "Valves", unit: "pcs" } });
    const location = await db.inventoryLocation.create({ data: { organizationId, code: "W", name: "Synthetic warehouse" } });
    await db.inventoryStock.create({ data: { organizationId, productId: product.id, locationId: location.id, quantityOnHand: 4, source: "IMPORT", lastUpdatedAt: new Date() } });
    const ids = [];
    for (let i = 0; i < (merged ? 2 : 1); ++i) {
      const quantity = i === 0 ? 10 : 4, stock = i === 0 ? 4 : 0;
      const enquiry = await db.enquiry.create({ data: { organizationId, publicRef: "Q-" + key + "-" + i, channel: "EMAIL",
        customerName: "Example Buyer " + i, rawText: description, status: "READY", currency: "AED",
        // These emails arrived before the scheduled round; don't race database and JS clock precision at the cutoff.
        createdAt: new Date(Date.now() - 60_000) } });
      const item = await db.enquiryItem.create({ data: { organizationId, enquiryId: enquiry.id, lineNo: 1, description,
        category: "Valves", brand: "Synthetic/Brand", material: "SS316", size: "2 inch", pressureRating: "PN16", quantity, unit: "pcs", reviewStatus: "CONFIRMED",
        inventoryCheckedAt: new Date(), quantityFromStock: stock, quantityToSource: quantity - stock,
        ...(stock ? { inventoryStatus: "PARTIAL", stockMatchStatus: "EXACT", matchedProductId: product.id } : { inventoryStatus: "NONE" }) } });
      ids.push(item.id);
      await db.sourcingCandidateEvidence.create({ data: { organizationId, enquiryId: enquiry.id, enquiryItemId: item.id,
        supplierId: supplier.id, supplierName: supplier.name, qualified: true, score: 0.99, source: "INTERNAL_CATALOG",
        evidenceJson: JSON.stringify({ capabilityText: description }) } });
      await db.sourcingDiscoveryLine.create({ data: { organizationId, enquiryId: enquiry.id, enquiryItemId: item.id,
        status: "DONE", completedAt: new Date(), resultJson: JSON.stringify({ action: "DISCOVER", stockQty: stock, toSource: quantity - stock,
          qualified: [{ supplierId: supplier.id, supplierName: supplier.name, supplierEmail: supplier.email, score: 0.99, sources: ["INTERNAL_CATALOG"] }] }) } });
    }
    let n = 0;
    const tick = async () => {
      const now = new Date();
      const round = await db.sourcingRound.create({ data: { organizationId, roundKey: "QTY-TEST-" + ++n, scheduledFor: now, cutoffAt: now, timezone: "UTC" } });
      return processSourcingRound(round.id);
    };
    const currentLine = () => db.sourcingBatchLine.findFirstOrThrow({ where: { organizationId }, include: { allocations: true } });
    const amendments = () => db.sourcingMessage.findMany({ where: { organizationId, kind: "RFQ_AMENDMENT" } });
    expect((await tick())?.batches.dispatched).toBe(1);
    const initial = await currentLine();
    expect(initial.allocations).toHaveLength(merged ? 2 : 1);
    expect(initial.quantity).toBe(merged ? 10 : 6);
    await test({ organizationId, firstItem: ids[0], secondItem: ids[1], tick, currentLine, amendments });
  });
}

it("10 required and 4 verified in stock asks for six only, including later rounds", async () => {
  await fixture(false, async ({ tick, currentLine, amendments }) => {
    expect((await currentLine()).quantity).toBe(6);
    expect((await tick())?.amendments).toBe(0);
    expect(await amendments()).toHaveLength(0);
    expect(getRecordedTransportMessages()).toHaveLength(1);
  });
});

it("amends the entire consolidated 6+4 line to 7+4, advancing snapshots only after acceptance; overlapping rounds send once", async () => {
  await fixture(true, async ({ firstItem, tick, currentLine, amendments }) => {
    expect((await currentLine()).quantity).toBe(10);
    // Deliberately leave the old discovery result at six. Quantity changed, verified stock did not.
    await db.enquiryItem.update({ where: { id: firstItem }, data: { quantity: 11 } });
    await Promise.all([tick(), tick()]);
    const messages = await amendments();
    expect(messages).toHaveLength(1);
    expect(messages[0].status, messages[0].error ?? "").toBe("SENT");
    expect(messages[0].body.match(/Updated Qty/g)).toHaveLength(1);
    expect(messages[0].body).toContain("Updated Qty 11 pcs");
    expect(getRecordedTransportMessages().filter(m => m.text.includes("Updated Qty 11 pcs"))).toHaveLength(1);
    const accepted = await currentLine();
    expect(accepted.quantity).toBe(11);
    expect(accepted.allocations.map(a => a.quantity).sort()).toEqual([4, 7]);
    await tick();
    expect(await amendments()).toHaveLength(1);
  });
});

it("reconciles a postponed, then accepted amendment before preparing any later transition", async () => {
  await fixture(true, async ({ firstItem, tick, currentLine, amendments }) => {
    await db.enquiryItem.update({ where: { id: firstItem }, data: { quantity: 11 } });
    configureRecordingTransport({ mode: "fail" });
    await tick();
    const [attempt] = await amendments();
    expect(attempt.status).toBe("FAILED_SAFE");
    expect((await currentLine()).quantity).toBe(10);
    await db.outboundMessage.update({ where: { id: attempt.outboundMessageId! }, data: { nextAttemptAt: new Date(0) } });
    configureRecordingTransport(null);
    expect((await dispatchPendingForEnquiry(attempt.enquiryId, { exactRfqMessageIds: [attempt.id] })).sent).toBe(1);
    await db.enquiryItem.update({ where: { id: firstItem }, data: { quantity: 12 } });
    await tick();
    const accepted = (await amendments()).filter(m => m.status === "SENT");
    expect(accepted).toHaveLength(2);
    expect(accepted.map(m => m.body.match(/Updated Qty (\d+) pcs/)?.[1]).sort()).toEqual(["11", "12"]);
    expect((await currentLine()).quantity).toBe(12);
    expect((await currentLine()).allocations.map(a => a.quantity).sort()).toEqual([4, 8]);
  });
});

it("does not amend on a batch status flag if the original provider receipt is unresolved", async () => {
  await fixture(true, async ({ firstItem, tick, amendments }) => {
    const initial = await db.sourcingMessage.findFirstOrThrow({ where: { kind: "RFQ_INITIAL" } });
    await db.outboundMessage.update({ where: { id: initial.outboundMessageId! }, data: { status: "UNKNOWN" } });
    await db.enquiryItem.update({ where: { id: firstItem }, data: { quantity: 11 } });
    await tick();
    expect(await amendments()).toHaveLength(0);
    expect(getRecordedTransportMessages()).toHaveLength(1);
  });
});

it("flags a conflicting accepted snapshot exactly once without resending or overwriting it", async () => {
  await fixture(true, async ({ firstItem, tick, amendments, currentLine }) => {
    await db.enquiryItem.update({ where: { id: firstItem }, data: { quantity: 11 } });
    await tick();
    const [message] = await amendments();
    expect(message.status).toBe("SENT");
    const decision = JSON.parse(message.decisionJson);
    delete decision.companyAmendmentApplied; // Simulate a legacy receipt that never projected cleanly.
    await db.sourcingMessage.update({ where: { id: message.id }, data: { decisionJson: JSON.stringify(decision) } });
    const row = await db.sourcingBatchLine.findFirstOrThrow();
    await db.sourcingBatchLine.update({ where: { id: row.id }, data: { quantity: 999 } });
    for (let i = 0; i < 2; i++) expect(await db.$transaction(tx => applyAcceptedCompanyAmendment(tx, message))).toBe(false);
    const [preserved] = await amendments();
    expect(preserved.status).toBe("SENT");
    expect(preserved.error).toContain("No replacement");
    const items = await db.enquiryItem.findMany({ select: { id: true, enquiryId: true, lineNo: true } });
    const view = async (item: typeof items[number]) => enquiryOverviewAttention({
      lines: [{ ...item, covered: false, needsProductReview: false }], discovery: [], evidence: [],
      sends: await enquiryRfqSendAttention(preserved.organizationId, item.enquiryId),
    });
    for (const item of items) {
      const recorded = await view(item);
      expect(recorded.groups.find(g => g.key === "AMENDMENT_TEST_RECONCILE")?.lineNumbers).toEqual([1]);
      expect(recorded.summary).toContain("No external email was sent");
    }
    // Present a synthetic provider receipt to the read model only. No transport call occurs.
    const proof = { ...JSON.parse(preserved.decisionJson), providerSimulated: false };
    await db.sourcingMessage.update({ where: { id: preserved.id }, data: { providerMessageId: "fixture-external-id", decisionJson: JSON.stringify(proof) } });
    await db.outboundMessage.update({ where: { id: preserved.outboundMessageId! }, data: { providerMessageId: "fixture-external-id" } });
    for (const item of items) {
      const owner = await view(item);
      expect(owner.groups.find(g => g.key === "AMENDMENT_SENT_RECONCILE")?.lineNumbers).toEqual([1]);
      expect(owner.summary).toBe("A supplier amendment was sent, but its quantities need reconciliation. Do not resend.");
      expect(owner.groups.some(g => g.key === "FAILED_SAFE" || g.key === "UNCERTAIN")).toBe(false);
    }
    // A local SENT flag does not prove external delivery when the linked transport ledger differs.
    await db.outboundMessage.update({ where: { id: preserved.outboundMessageId! }, data: { status: "UNKNOWN" } });
    for (const item of items) {
      const conflict = await view(item);
      expect(conflict.groups.find(g => g.key === "AMENDMENT_RECEIPT_RECONCILE")?.lineNumbers).toEqual([1]);
      expect(conflict.summary).toBe("Amendment delivery and quantities need reconciliation. Do not resend.");
      expect(conflict.groups.some(g => ["AMENDMENT_SENT_RECONCILE", "AMENDMENT_TEST_RECONCILE"].includes(g.key))).toBe(false);
    }
    await db.outboundMessage.update({ where: { id: preserved.outboundMessageId! }, data: { status: "SENT" } });
    expect(await enquiryRfqSendAttention("org_mfbmt", items[0].enquiryId)).toEqual([]);
    // A later allocation in the same batch is not an affected member of the already-sent amendment.
    const other = await db.enquiry.create({ data: { organizationId: preserved.organizationId, publicRef: "OTHER-" + randomUUID(), channel: "EMAIL", rawText: "Unrelated synthetic request" } });
    const otherItem = await db.enquiryItem.create({ data: { enquiryId: other.id, lineNo: 9, description: "Unrelated fixture" } });
    const otherDemand = await db.sourcingDemand.create({ data: { organizationId: preserved.organizationId, enquiryId: other.id, enquiryItemId: otherItem.id,
      canonicalKey: row.canonicalKey, description: otherItem.description, quantity: 1, unit: "pcs" } });
    await db.sourcingBatchLineAllocation.create({ data: { organizationId: preserved.organizationId, enquiryId: other.id, enquiryItemId: otherItem.id,
      demandId: otherDemand.id, batchLineId: row.id, unit: "pcs", quantity: 1 } });
    expect(await enquiryRfqSendAttention(preserved.organizationId, other.id)).toEqual([]);

    expect((await currentLine()).quantity).toBe(999);
    expect(await db.sourcingEvent.count({ where: { type: "company.amendment_reconciliation_hold" } })).toBe(1);
    expect(getRecordedTransportMessages()).toHaveLength(2);
  });
});

it.each(["unit", "grade", "brand"] as const)("holds the whole merged line if a member's %s no longer matches", async field => {
  await fixture(true, async ({ firstItem, secondItem, tick, amendments, currentLine }) => {
    await db.enquiryItem.update({ where: { id: firstItem }, data: { quantity: 11 } });
    await db.enquiryItem.update({ where: { id: secondItem! }, data: field === "unit" ? { unit: "kg" } : field === "grade" ? { grade: "304" } : { brand: "Synthetic-Brand" } });
    await tick();
    expect(await amendments()).toHaveLength(0);
    expect((await currentLine()).quantity).toBe(10);
    expect(getRecordedTransportMessages()).toHaveLength(1);
  });
});

it.each(["fail", "uncertain"] as const)("preserves last confirmed quantities after %s and never opens a replacement operation", async mode => {
  await fixture(true, async ({ firstItem, tick, currentLine, amendments }) => {
    await db.enquiryItem.update({ where: { id: firstItem }, data: { quantity: 11 } });
    configureRecordingTransport({ mode });
    await tick();
    const [attempt] = await amendments();
    expect(["FAILED_SAFE", "UNCERTAIN", "UNKNOWN"]).toContain(attempt.status);
    expect((await currentLine()).quantity).toBe(10);
    expect((await currentLine()).allocations.map(a => a.quantity).sort()).toEqual([4, 6]);
    await tick();
    expect(await amendments()).toHaveLength(1);
    expect((await currentLine()).quantity).toBe(10);
    if (mode === "fail") {
      // The sibling demand changed unit while queued. Even a forced safe retry must not transmit a stale merge.
      const allocation = await db.sourcingBatchLineAllocation.findFirstOrThrow({ where: { enquiryItemId: { not: firstItem } } });
      await db.enquiryItem.update({ where: { id: allocation.enquiryItemId }, data: { unit: "kg" } });
      await db.outboundMessage.update({ where: { id: attempt.outboundMessageId! }, data: { nextAttemptAt: new Date(0) } });
      configureRecordingTransport(null);
      const result = await dispatchPendingForEnquiry(attempt.enquiryId, { exactRfqMessageIds: [attempt.id] });
      expect(result.sent).toBe(0);
      expect(getRecordedTransportMessages().filter(m => m.text.includes("Updated Qty") && m.outcome === "SENT")).toHaveLength(0);
    }
  });
});
