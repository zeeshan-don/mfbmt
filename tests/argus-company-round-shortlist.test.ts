import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { rawDb, db } from "../src/lib/db";
import { runWithTenant } from "../src/lib/tenant";
import { setSourcingClock } from "../src/lib/unattended/clock";
import * as planning from "../src/lib/unattended/planning";
import * as ledger from "../src/lib/unattended/rfqDispatchLedger";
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


it("cancels stale or missing proof before claim and sends only batches with live frozen proof", async () => {
  const network = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("No external requests in recording test"));
  const now = new Date("2026-12-22T06:00:00Z");
  const organizationId = "round-frozen-" + randomUUID();
  setSourcingClock(now);
  resetRecordedTransportMessages();
  await rawDb.organization.create({ data: { id: organizationId, slug: organizationId, name: "Synthetic proof pilot", status: "ACTIVE" } });
  await runWithTenant({ organizationId, source: "test" }, async () => {
    await db.sourcingPolicy.create({ data: { organizationId, sourcingMode: "COMPANY_ROUNDS", outreachEnabled: true, commercialWorkflow: "OWNER_APPROVAL" } });
    const recipient = (name: string) => "rfq@" + name + ".proof.example";
    const alias = await db.supplier.create({ data: { organizationId, name: "Synthetic Alternate Record", email: recipient("alias").toUpperCase(), status: "ACTIVE" } });
    const sources: Record<string, { supplierId: string; itemId: string; evidenceId: string }> = {};
    for (const [index, name] of ["good", "alias", "alias-source", "stale", "legacy", "revoked", "edited", "repeat", "unknown", "canonical", "net", "sum"].entries()) {
      const mailbox = recipient(name === "alias-source" ? "alias" : name === "repeat" ? "good" : name);
      const isOverlap = name.startsWith("alias") || name === "repeat";
      const existing = name === "repeat" ? sources.good : null;
      const supplier = name === "alias-source" ? alias : existing ? await db.supplier.findUniqueOrThrow({ where: { id: existing.supplierId } }) :
        await db.supplier.create({ data: { organizationId, name: "Synthetic " + name, status: "ACTIVE", email: mailbox, website: "https://" + mailbox.split("@")[1] } });
      const enq = await db.enquiry.create({ data: { organizationId, publicRef: organizationId + "-" + name, channel: "EMAIL", rawText: "Synthetic RFQ",
        customerName: "Synthetic buyer " + index, customerEmail: "buyer-" + index + "@customer.example", status: "READY", currency: "AED",
        createdAt: new Date(now.getTime() - 3600000) } });
      const size = name === "repeat" ? "1 inch" : (index + 1) + " inch";
      const description = "SS316 Ball Valve " + size + " PN16 Flanged";
      const item = await db.enquiryItem.create({ data: { organizationId, enquiryId: enq.id, lineNo: 1, description,
        material: "SS316", size, pressureRating: "PN16", category: "Valves", reviewStatus: "CONFIRMED", unit: "pcs", quantity: 4,
        inventoryStatus: "NONE", quantityFromStock: 0, quantityToSource: 4 } });
      const source = name === "stale" ? "SEARCH" : "INTERNAL_CATALOG";
      const url = "https://" + mailbox.split("@")[1];
      const proof = source === "SEARCH" ? { capabilityText: description, sourceUrl: url + "/products/valve", observedProductPage: true,
        contactProvenance: { hasPublicEmail: true, contactCheckStatus: "CHECKED", verificationStatus: "VERIFIED_PUBLIC_EMAIL",
          officialContactUrl: url + "/contact", verifiedEmail: mailbox, pages: [{ status: "PUBLIC_PAGE", sourceUrl: url + "/contact", emails: [mailbox] }] } } :
        { capabilityText: description };
      const evidence = await db.sourcingCandidateEvidence.create({ data: { organizationId, enquiryId: enq.id, enquiryItemId: item.id,
        supplierId: supplier.id, supplierName: supplier.name, qualified: true, source, evidenceJson: JSON.stringify(proof),
        createdAt: new Date(now.getTime() - 3600000) } });
      sources[name] = { supplierId: supplier.id, itemId: item.id, evidenceId: evidence.id };
      await db.sourcingDiscoveryLine.create({ data: { organizationId, enquiryId: enq.id, enquiryItemId: item.id, status: "DONE", completedAt: now,
        resultJson: JSON.stringify({ action: "DISCOVER", stockQty: 0, toSource: 4,
          qualified: [{ supplierId: supplier.id, supplierEmail: mailbox, sources: [source], score: name === "alias" ? 1 : isOverlap ? 0.7 : 0.9 }] }) } });
    }
    const dispatch = planning.dispatchPendingForEnquiry;
    vi.spyOn(planning, "dispatchPendingForEnquiry").mockImplementation(async (enquiryId, options) => {
      const row = options?.batchId ? await db.sourcingBatch.findUnique({ where: { id: options.batchId } }) : null;
      if (row?.supplierEmail === recipient("canonical")) {
        // Old mailbox still appears on the record, but it no longer is the actual primary.
        await db.supplierContact.create({ data: { organizationId, supplierId: row.supplierId, name: "Former primary", email: row.supplierEmail } });
        await db.supplier.update({ where: { id: row.supplierId }, data: { email: "new@canonical.proof.example" } });
      }
      return dispatch(enquiryId, options);
    });
    const originalClaim = ledger.claimLinkedRfqDispatch;
    const attempted = new Set<string>();
    vi.spyOn(ledger, "claimLinkedRfqDispatch").mockImplementation(async message => {
      attempted.add(message.recipient);
      if (message.recipient === recipient("alias")) {
        // Canonical recipient stays valid; the other product's qualifying alias became invalid.
        await db.supplier.update({ where: { id: alias.id }, data: { doNotContact: true } });
      }
      if (message.recipient === recipient("stale")) {
        // Time expires between planning and send; don't mutate the proof.
        setSourcingClock(new Date(now.getTime() + 49 * 3600000));
        try { return await originalClaim(message); } finally { setSourcingClock(now); }
      }
      if (message.recipient === recipient("legacy")) {
        const row = await db.sourcingBatchLine.findFirstOrThrow({ where: { batchId: message.batchId! } });
        const { outreachProof: _removed, ...legacy } = JSON.parse(row.specsJson);
        await db.sourcingBatchLine.update({ where: { id: row.id }, data: { specsJson: JSON.stringify(legacy) } });
      }
      if (message.recipient === recipient("revoked")) {
        const old = await db.sourcingCandidateEvidence.update({ where: { id: sources.revoked.evidenceId }, data: { qualified: false } });
        const { id: _notPinned, ...replacement } = old;
        await db.sourcingCandidateEvidence.create({ data: { ...replacement, qualified: true } });
      }
      if (message.recipient === recipient("unknown")) {
        await db.sourcingCandidateEvidence.update({ where: { id: sources.unknown.evidenceId }, data: { qualified: false } });
        await db.outboundMessage.update({ where: { id: message.outboundMessageId! }, data: { status: "UNKNOWN", attempts: 1 } });
      }
      if (message.recipient === recipient("edited")) {
        // Same free-text description, different structured material; old read was not a sufficient comparison.
        await db.enquiryItem.update({ where: { id: sources.edited.itemId }, data: { material: "SS304" } });
      }
      if (message.recipient === recipient("net")) {
        // Unchanged gross source quantity, but newer stock information reduced the net shortage.
        await db.sourcingDemand.updateMany({ where: { enquiryItemId: sources.net.itemId }, data: { toSource: 2 } });
      }
      if (message.recipient === recipient("sum")) {
        await db.sourcingBatchLine.updateMany({ where: { batchId: message.batchId! }, data: { quantity: 9 } });
      }
      return originalClaim(message);
    });
    const round = await db.sourcingRound.create({ data: { organizationId, roundKey: "frozen-proof-round", scheduledFor: now, cutoffAt: now,
      timezone: "Asia/Dubai", status: "OPEN" } });
    await processSourcingRound(round.id);
    expect([...attempted].sort()).toEqual(["good", "alias", "stale", "legacy", "revoked", "edited", "unknown", "net", "sum"].map(recipient).sort());
    expect(getRecordedTransportMessages().map(m => m.to)).toEqual([recipient("good")]);
    const sent = await db.sourcingBatch.findFirstOrThrow({ where: { supplierEmail: recipient("good") },
      include: { lines: { include: { allocations: true } } } });
    expect(sent).toMatchObject({ status: "SENT", lines: [{ quantity: 8, allocations: expect.arrayContaining([
      expect.objectContaining({ enquiryItemId: sources.good.itemId }), expect.objectContaining({ enquiryItemId: sources.repeat.itemId }),
    ]) }] });
    for (const name of ["alias", "stale", "legacy", "revoked", "edited", "canonical", "net", "sum"]) {
      const row = await db.sourcingMessage.findFirstOrThrow({ where: { recipient: recipient(name) } });
      const batch = await db.sourcingBatch.findUniqueOrThrow({ where: { id: row.batchId! } });
      const outbound = await db.outboundMessage.findUniqueOrThrow({ where: { id: row.outboundMessageId! } });
      const flag = name === "canonical" ? "rfqRoundRecipientHold" : "rfqRoundEvidenceHold";
      expect(JSON.parse(row.decisionJson)[flag]).toBe(true);
      expect(row).toMatchObject({ status: "CANCELLED", sentAt: null, error: expect.stringContaining(name === "canonical" ? "recipient" : "evidence") });
      expect(outbound).toMatchObject({ status: "CANCELLED", attempts: 0, sentAt: null, lastError: row.error });
      expect(batch.status).toBe("CANCELLED");
      expect(await db.sourcingDemand.findFirst({ where: { enquiryItemId: sources[name].itemId } })).toMatchObject({ status: "UNRESOLVED" });
    }
    const accepted = await db.sourcingMessage.findFirstOrThrow({ where: { recipient: recipient("good") } });
    await db.sourcingCandidateEvidence.update({ where: { id: sources.good.evidenceId }, data: { qualified: false } });
    // A worker with a stale source snapshot cannot undo real acceptance.
    expect(await originalClaim({ ...accepted, status: "QUEUED" })).toBeNull();
    expect(await db.sourcingMessage.findUniqueOrThrow({ where: { id: accepted.id } })).toMatchObject({ status: "SENT", sentAt: accepted.sentAt });
    const unknown = await db.sourcingMessage.findFirstOrThrow({ where: { recipient: recipient("unknown") } });
    expect(await ledger.recoverLinkedRfqDispatch(unknown)).toBe("UNCERTAIN");
    expect(await db.outboundMessage.findUniqueOrThrow({ where: { id: unknown.outboundMessageId! } })).toMatchObject({ status: "UNKNOWN", attempts: 1 });
    expect(getRecordedTransportMessages().map(m => m.to)).toEqual([recipient("good")]);
    expect(network).not.toHaveBeenCalled();
  });
}, 120000);
