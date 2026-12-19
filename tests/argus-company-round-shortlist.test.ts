import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { rawDb, db } from "../src/lib/db";
import { runWithTenant } from "../src/lib/tenant";
import { setSourcingClock } from "../src/lib/unattended/clock";
import { processSourcingRound } from "../src/lib/unattended/rounds";
import { getRecordedTransportMessages, resetRecordedTransportMessages } from "../src/lib/unattended/transport";

afterEach(() => { setSourcingClock(null); resetRecordedTransportMessages(); vi.restoreAllMocks(); });

it("caps a merged product at three vetted mailboxes; keeps variants separate and never substitutes a changed recipient", async () => {
  const network = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("No external requests in recording test"));
  const now = new Date("2026-12-22T06:00:00Z");
  setSourcingClock(now); resetRecordedTransportMessages();
  const organizationId = "round-shortlist-" + randomUUID();
  await rawDb.organization.create({ data: { id: organizationId, slug: organizationId, name: "Synthetic Pilot", status: "ACTIVE" } });
  await runWithTenant({ organizationId, source: "test" }, async () => {
    await db.sourcingPolicy.create({ data: { organizationId, sourcingMode: "COMPANY_ROUNDS", outreachEnabled: true, commercialWorkflow: "OWNER_APPROVAL",
      escalationJson: JSON.stringify({ maxContactsPerLine: 9 }) } });
    const contacts: Record<string, { id: string; name: string; email: string }> = {};
    for (const [label, address] of Object.entries({ a: "alpha@alpha.example", alias: "ALPHA@ALPHA.EXAMPLE", b: "b@beta.example",
      c: "c@gamma.example", d: "d@delta.example", stale: "new@rotated.example", unproven: "sales@directory.example" })) {
      contacts[label] = { id: label + "-" + organizationId, name: "Synthetic Vendor " + label, email: address };
      await db.supplier.create({ data: { organizationId, ...contacts[label], status: "ACTIVE", website: "https://" + address.split("@")[1].toLowerCase() } });
    }
    const full = "SS316 Ball Valve 2 inch PN16 Flanged";
    const variant = "SS316 Ball Valve 3 inch PN16 Flanged";
    const stale = "SS316 Ball Valve 4 inch PN16 Flanged";
    const unsupported = "SS316 Ball Valve 5 inch PN16 Flanged";
    type Entry = { id: string; score: number; source?: string; pinned?: string; capability?: string };
    const items: Record<string, { id: string; enquiryId: string }> = {};
    async function source(label: string, desc: string, qty: number, choices: Entry[], missingFields = "[]") {
      const enquiry = await db.enquiry.create({ data: { organizationId, publicRef: organizationId + "-" + label, rawText: "Synthetic quote request",
        channel: "EMAIL", customerName: "Synthetic Buyer " + label, customerEmail: label + "@buyers.example", currency: "AED", status: "READY",
        createdAt: new Date(now.getTime() - 3600000) } });
      const item = await db.enquiryItem.create({ data: { organizationId, enquiryId: enquiry.id, lineNo: 1, description: desc, category: "Valves",
        material: "SS316", size: desc.match(/\d inch/)![0], pressureRating: "PN16", unit: "pcs", quantity: qty,
        reviewStatus: "CONFIRMED", inventoryStatus: "NONE", quantityFromStock: 0, quantityToSource: qty, missingFields } });
      items[label] = item;
      const qualified = choices.map(e => ({ supplierId: contacts[e.id].id, supplierName: contacts[e.id].name, supplierEmail: e.pinned ?? contacts[e.id].email,
        score: e.score, sources: [e.source ?? "INTERNAL_CATALOG"] }));
      await db.sourcingDiscoveryLine.create({ data: { organizationId, enquiryId: enquiry.id, enquiryItemId: item.id, status: "DONE", completedAt: now,
        resultJson: JSON.stringify({ action: "DISCOVER", stockQty: 0, toSource: qty, qualified }) } });
      for (const e of choices) {
        await db.sourcingCandidateEvidence.create({ data: { organizationId, enquiryId: enquiry.id, enquiryItemId: item.id, supplierId: contacts[e.id].id,
          supplierName: contacts[e.id].name, source: e.source ?? "INTERNAL_CATALOG", qualified: true,
          evidenceJson: JSON.stringify({ capabilityText: e.capability ?? desc }), createdAt: new Date(now.getTime() - 1800000) } });
      }
    }
    // Each discovery snapshot has three or fewer candidates. The combined product has four distinct current addresses.
    await source("first", full, 5, [{ id: "a", score: 0.8 }, { id: "b", score: 0.7 }, { id: "d", score: 1, capability: "Ball Valve" }]);
    await source("repeat", full, 3, [{ id: "alias", score: 0.6 }, { id: "c", score: 0.9 }]);
    await source("variant", variant, 9, [{ id: "alias", score: 0.95 }]);
    await source("stale", stale, 4, [{ id: "stale", score: 1, pinned: "old@rotated.example" }]);
    await source("unproven", unsupported, 2, [{ id: "unproven", score: 1, source: "SEARCH" }]);
    const round = async (slot: string) => {
      const row = await db.sourcingRound.create({ data: { organizationId, roundKey: slot, scheduledFor: now, cutoffAt: now, timezone: "Asia/Dubai", status: "OPEN" } });
      return processSourcingRound(row.id);
    };
    await round("first-synthetic-round");
    const mails = getRecordedTransportMessages();
    expect(mails.map(m => m.to).sort()).toEqual(["alpha@alpha.example", "b@beta.example", "c@gamma.example"]);
    expect(mails.every(m => m.simulated && m.kind === "RFQ_INITIAL")).toBe(true);
    const batches = await db.sourcingBatch.findMany({ include: { lines: { include: { allocations: true } } } });
    expect(batches.flatMap(b => b.lines.filter(l => l.description === full))).toHaveLength(3);
    const alpha = batches.find(b => b.supplierEmail === "alpha@alpha.example")!;
    expect(alpha.lines).toHaveLength(2);
    expect(alpha.lines.find(l => l.description === full)).toMatchObject({ quantity: 8, allocations: expect.arrayContaining([
      expect.objectContaining({ enquiryItemId: items.first.id }), expect.objectContaining({ enquiryItemId: items.repeat.id })]) });
    expect(alpha.lines.find(l => l.description === variant)).toMatchObject({ quantity: 9 });
    expect(JSON.parse(alpha.lines.find(l => l.description === full)!.specsJson).outreachProof).toMatchObject({
      email: "alpha@alpha.example", enquiryItemId: items.first.id, supplierId: contacts.a.id, evidenceIds: [expect.any(String)] });
    for (const item of [items.stale, items.unproven]) expect(await db.sourcingDemand.findFirst({ where: { enquiryItemId: item.id } })).toMatchObject({ status: "UNRESOLVED" });
    // Independently sourced contact + new snapshot explicitly bind the changed address.
    const s = contacts.stale;
    const url = "https://rotated.example/contact", product = "https://rotated.example/products/valves";
    await db.sourcingCandidateEvidence.create({ data: { organizationId, enquiryId: items.stale.enquiryId, enquiryItemId: items.stale.id, supplierId: s.id,
      supplierName: s.name, qualified: true, source: "SEARCH", createdAt: now,
      evidenceJson: JSON.stringify({ capabilityText: stale, sourceUrl: product, observedProductPage: true, contactProvenance: {
        hasPublicEmail: true, contactCheckStatus: "CHECKED", verificationStatus: "VERIFIED_PUBLIC_EMAIL", officialContactUrl: url,
        verifiedEmail: s.email, pages: [{ status: "PUBLIC_PAGE", sourceUrl: url, emails: [s.email] }] } }) } });
    await db.sourcingDiscoveryLine.updateMany({ where: { enquiryItemId: items.stale.id }, data: { resultJson: JSON.stringify({
      action: "DISCOVER", stockQty: 0, toSource: 4, qualified: [{ supplierId: s.id, supplierEmail: s.email, sources: ["SEARCH"], score: 1 }] }) } });
    await round("followup-synthetic-round");
    expect(getRecordedTransportMessages().map(m => m.to).sort()).toEqual(["alpha@alpha.example", "b@beta.example", "c@gamma.example", "new@rotated.example"]);
    expect(network).not.toHaveBeenCalled();
  });
}, 120000);
