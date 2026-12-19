import { proveAmendedPrice } from "../src/lib/unattended/company-amendment-price-proof";
import { parseSupplierReply } from "../src/lib/unattended/extract";
import { tableQuoteBasis, textQuoteBasis } from "../src/lib/unattended/quoted-quantity-basis";
import { companyQuantityOfferFence } from "../src/lib/unattended/company-quantity-offer-fence";
import { computeAllocationCandidate, releaseAllocationPlan } from "../src/lib/unattended/allocation";
import { runUnattendedForEnquiry } from "../src/lib/unattended/orchestrator";
import { verifiedMailboxReceiptTime } from "../src/lib/email/verified-receipt-time";
import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { db, rawDb } from "../src/lib/db";
import { runWithTenant } from "../src/lib/tenant";
import { saveMailboxConnection } from "../src/lib/email/mailboxes";
import { setSourcingClock } from "../src/lib/unattended/clock";
import { getSourcingPolicy } from "../src/lib/unattended/policy";
import { ingestUnattendedSupplierReply } from "../src/lib/unattended/replies";
import {
  companyEnquirySettlementReadiness,
  processCompanyNegotiationsForEnquiry,
  verifyBatchNegotiationDispatch,
} from "../src/lib/unattended/batchNegotiation";
import { getRecordedTransportMessages, resetRecordedTransportMessages } from "../src/lib/unattended/transport";

const initial = new Date("2026-12-21T06:00:00Z");
const atMinute = (minute: number) => new Date(initial.getTime() + minute * 60_000);


it("does not treat availability, pack, MOQ or an implied unit as the quoted volume", () => {
  expect(textQuoteBasis("Line 1 | available 11 pcs | MOQ 11 pcs | pack 11 pcs | AED 4").quoted).toBeNull();
  expect(textQuoteBasis("Line 1 | Quoted quantity: 11 pcs | AED 4").quoted).toEqual({ quantity: 11, unit: "pcs" });
  expect(textQuoteBasis("Line 1 | Quoted quantity: 11 pcs | 10 pcs | AED 4").contradictory).toBe(true);
  expect(tableQuoteBasis(["Line","Stock Qty","UOM"],["1","11","pcs"]).quoted).toBeNull();
  expect(tableQuoteBasis(["Line","Quoted quantity","UOM"],["1","11","pcs"]).quoted).toEqual({ quantity:11,unit:"pcs" });
  expect(tableQuoteBasis(["Line","Quoted quantity"],["1","11"]).contradictory).toBe(true);
});

it("rejects a delayed 11-piece original when the revised aggregate is 10, even with 11 still available", async () => {
  const when = new Date("2026-01-03T00:00:00Z");
  const {rows:[original]} = await parseSupplierReply({ now:when,body:"Line 1 | SKU L1 | Widget | 11 pcs | AED 4 per pc delivered | available 11 pcs" });
  const changed = {id:"amend-2",quantity:10,unit:"pcs",sentAt:when.getTime()-60000,rfc:"<amend-2@fixture.example>"};
  expect(proveAmendedPrice(changed,original,{lineNo:1,lineRef:"L1"},when,when.toISOString(),null)).toBeNull();
  expect(proveAmendedPrice(changed,original,{lineNo:1,lineRef:"L1"},when,when.toISOString(),changed.rfc)).toBeNull();
  for (const [basis, quantity, expected] of [
    ["Quoted quantity: 1,250 pcs",1250,null], ["Quoted quantity:11 pcs",10,null],
    ["Quoted quantity:??",10,null], ["Quoted quantity:10 pcs",10,"QUOTED_QUANTITY"], ["",10,"EXACT_REPLY_TO"],
  ] as const) {
    const {rows:[row]} = await parseSupplierReply({ now:when, body:"Line 1 | SKU L1 | Widget | "+basis+" | AED 4 per pc delivered | available 2000 pcs" });
    expect(proveAmendedPrice({...changed,quantity},row,{lineNo:1,lineRef:"L1"},when,when.toISOString(),changed.rfc)?.kind ?? null,basis).toBe(expected);
  }
  expect(tableQuoteBasis(["Quoted quantity","UOM"],["1,250","pcs"]).contradictory).toBe(true);
  expect(tableQuoteBasis(["Available quantity","UOM"],["11","pcs"]).capacity).toEqual({quantity:11,unit:"pcs"});
  expect(tableQuoteBasis(["Available quantity","UOM"],["11",""]).capacity).toBeNull();
});

it("uses only bounded native provider receipt timestamps, never a sender Date or a local fallback", () => {
  const observed = new Date("2026-12-21T10:00:00Z");
  const valid = new Date("2026-12-21T09:59:00Z");
  expect(verifiedMailboxReceiptTime("GMAIL", String(valid.getTime()), observed)).toEqual(valid);
  expect(verifiedMailboxReceiptTime("MICROSOFT365", "2026-12-21T09:59:00.0000000Z", observed)).toEqual(valid);
  for (const value of [undefined, "Mon, 21 Dec 2026 09:59:00 GMT", "2026-02-30T01:00:00Z", "2026-12-22T01:00:00Z"])
    expect(verifiedMailboxReceiptTime("MICROSOFT365", value, observed)).toBeUndefined();
  for (const value of [undefined, "NaN", String(valid.getTime()/1000), String(observed.getTime()+1)])
    expect(verifiedMailboxReceiptTime("GMAIL", value, observed)).toBeUndefined();
});

describe("grouped negotiations with separate inboxes", () => {
  it("negotiates one verified batch at a time from Procurement, bounds rounds, and settles only after revision", async () => {
    resetRecordedTransportMessages();
    setSourcingClock(initial);
    const nonce = randomUUID().slice(0, 8);
    const org = await rawDb.organization.create({
      data: { slug: `group-negotiation-${nonce}`, name: "Grouped Negotiation Test", country: "AE", defaultCurrency: "AED" },
    });
    const organizationId = org.id;

    await runWithTenant({ organizationId, source: "test" }, async () => {
      const policyRow = await db.sourcingPolicy.create({
        data: {
          organizationId, sourcingMode: "COMPANY_ROUNDS", commercialWorkflow: "OWNER_APPROVAL",
          outreachEnabled: true, followUpEnabled: true, negotiationEnabled: true, maxNegotiationRounds: 2, planningDeadlineHours: 4,
        },
      });
      const policy = (await getSourcingPolicy())!;
      const sales = "sales@argus-negotiation.example";
      const procurement = "procurement@argus-negotiation.example";
      for (const [role, address] of [["SALES", sales], ["PROCUREMENT", procurement]] as const) {
        await saveMailboxConnection({
          role, address, status: "CONNECTED",
          config: { sendingEnabled: true, grantedScopes: ["Mail.Read", "Mail.Send"] },
          secrets: { ACCESS_TOKEN: `mock-${role}`, EXPIRES_AT: String(Date.now() + 600_000) },
        });
      }
      const supplier = await db.supplier.create({
        data: { name: "Verified test supplier", email: `supplier-${nonce}@argus-supplier.example`, status: "ACTIVE" },
      });
      const token = randomUUID().replaceAll("-", "");
      const batch = await db.sourcingBatch.create({
        data: {
          organizationId, supplierId: supplier.id, supplierName: supplier.name, supplierEmail: supplier.email!,
          correlationToken: token, operationKey: `batch-fixture-${nonce}`, sentAt: initial, status: "SENT", lineCount: 1,
        },
      });
      const canonicalKey = "ss316-ball-valve-1inch-pn16";
      const description = "SS316 Ball Valve 1 inch PN16 Flanged";
      const line = await db.sourcingBatchLine.create({
        data: { organizationId, batchId: batch.id, lineNo: 1, lineRef: "L1", canonicalKey, description, quantity: 10 },
      });
      const enquiryIds: string[] = [];
      for (const [index, quantity] of [4, 6].entries()) {
        const enquiry = await db.enquiry.create({
          data: {
            organizationId, publicRef: `ENQ-${nonce}-${index}`, channel: "EMAIL",
            customerName: `Confidential Buyer ${index}`, customerEmail: `buyer${index}@argus-buyer.example`,
            rawText: "Customer identification must stay private.", currency: "AED", status: "READY",
          },
        });
        enquiryIds.push(enquiry.id);
        const item = await db.enquiryItem.create({
          data: {
            organizationId, enquiryId: enquiry.id, description, category: "Valves", material: "SS316", size: "1 inch",
            pressureRating: "PN16", unit: "pcs", quantity, reviewStatus: "PENDING", quantityToSource: quantity,
            sourceRef: `Email body line ${index + 1}`, extractedJson: '{"rowReview":{"flags":[]}}',
          },
        });
        const demand = await db.sourcingDemand.create({
          data: { organizationId, enquiryId: enquiry.id, enquiryItemId: item.id, description, canonicalKey, quantity, toSource: quantity, status: "BATCHED" },
        });
        await db.sourcingBatchLineAllocation.create({
          data: { organizationId, batchLineId: line.id, demandId: demand.id, enquiryId: enquiry.id, enquiryItemId: item.id, quantity },
        });
      }
      const reply = (label: string, price: number, minute: number, role: "SALES" | "PROCUREMENT" = "PROCUREMENT") => ({
        externalMessageId: `${label}-${nonce}`,
        internetMessageId: `<${label}-${nonce}@argus-supplier.example>`,
        provider: "MICROSOFT365" as const,
        from: supplier.email!,
        subject: `Re: RFQ [ARGUS-RFQ:${token}]`,
        body: `Line 1 | SKU L1 | ${description} | 10 pcs | AED ${price.toFixed(2)} per pc delivered | available 100 pcs | lead time: 2 days | valid until 2026-12-31`,
        receivedAt: atMinute(minute),
        mailboxRole: role,
        mailboxAddress: role === "SALES" ? sales : procurement,
      });
      const recordings = () => getRecordedTransportMessages().filter(({ kind }) => kind === "NEGOTIATION");
      const run = async (minute: number) => {
        setSourcingClock(atMinute(minute));
        for (const enquiryId of enquiryIds) await processCompanyNegotiationsForEnquiry(enquiryId, policy);
      };

      await expect(ingestUnattendedSupplierReply(reply("wrong", 1, 1, "SALES"))).resolves.toMatchObject({ status: "NEEDS_REVIEW" });
      await run(2);
      expect(recordings()).toHaveLength(0);
      expect((await companyEnquirySettlementReadiness(enquiryIds[0], policy)).ready).toBe(false);

      const first = reply("verified", 100, 3);
      await expect(ingestUnattendedSupplierReply(first)).resolves.toMatchObject({ status: "MATCHED", quotedLines: 1 });
      await expect(ingestUnattendedSupplierReply(first)).resolves.toMatchObject({ duplicate: true });
      setSourcingClock(atMinute(4));
      await processCompanyNegotiationsForEnquiry(enquiryIds[0], { ...policy, negotiationEnabled: false });
      expect(recordings()).toHaveLength(0);
      await run(5);
      expect(recordings()).toHaveLength(1);
      expect(recordings()[0]).toMatchObject({
        to: supplier.email, from: procurement, mailboxRole: "PROCUREMENT", inReplyTo: first.internetMessageId,
      });
      expect(recordings()[0].text).toContain("not an order");
      expect(recordings()[0].text).not.toMatch(/confidential buyer|argus-buyer|ENQ-|competing offer/i);
      expect((await companyEnquirySettlementReadiness(enquiryIds[1], policy)).ready).toBe(false);
      await run(6);
      expect(recordings()).toHaveLength(1);

      const second = reply("revised", 96, 7);
      await expect(ingestUnattendedSupplierReply(second)).resolves.toMatchObject({ status: "MATCHED", quotedLines: 1 });
      await run(8);
      await run(9);
      expect(recordings()).toHaveLength(2);
      expect(recordings()[1].inReplyTo).toBe(second.internetMessageId);
      expect((await companyEnquirySettlementReadiness(enquiryIds[0], policy)).ready).toBe(false);

      await saveMailboxConnection({
        role: "PROCUREMENT", address: procurement, provider: "GMAIL", status: "CONNECTED",
        config: { sendingEnabled: true, grantedScopes: ["gmail.readonly", "gmail.send"] },
        secrets: { ACCESS_TOKEN: "mock-procurement-gmail", EXPIRES_AT: String(Date.now() + 600_000) },
      });
      await expect(ingestUnattendedSupplierReply(reply("old-provider", 1, 10))).resolves.toMatchObject({ status: "NEEDS_REVIEW" });
      const gmailReply = (label: string, price: number, minute: number) => ({ ...reply(label, price, minute), provider: "GMAIL" as const });
      await expect(ingestUnattendedSupplierReply({ ...gmailReply("wrong-gmail-address", 1, 10), mailboxAddress: sales })).resolves.toMatchObject({ status: "NEEDS_REVIEW" });
      await expect(ingestUnattendedSupplierReply(gmailReply("final", 94, 11))).resolves.toMatchObject({ status: "MATCHED", quotedLines: 1 });
      await expect(ingestUnattendedSupplierReply(gmailReply("late-old", 5, 4))).resolves.toMatchObject({ quotedLines: 0 });
      await expect(ingestUnattendedSupplierReply({ ...gmailReply("late-wrong-inbox", 1, 12), mailboxRole: "SALES", mailboxAddress: sales })).resolves.toMatchObject({ status: "NEEDS_REVIEW" });
      await run(13);
      expect(recordings()).toHaveLength(2);
      const current = await db.sourcingOfferVersion.findMany({ where: { batchId: batch.id, status: "VALID" } });
      expect(current).toHaveLength(2);
      expect(current.every((offer) => Number(offer.unitPrice) === 94)).toBe(true);
      expect((await companyEnquirySettlementReadiness(enquiryIds[0], policy)).ready).toBe(true);
      expect((await companyEnquirySettlementReadiness(enquiryIds[1], policy)).ready).toBe(true);
      const pending = await db.enquiryItem.findFirstOrThrow({ where: { enquiryId: enquiryIds[1] } });
      expect(pending.reviewStatus).toBe("PENDING");
      await db.enquiryItem.update({ where: { id: pending.id }, data: { sourceRef: null } });
      expect((await companyEnquirySettlementReadiness(enquiryIds[1], policy)).ready).toBe(false);
      await db.enquiryItem.update({
        where: { id: pending.id },
        data: { sourceRef: pending.sourceRef, extractedJson: '{"rowReview":{"flags":["CHECK_SOURCE"]}}' },
      });
      expect((await companyEnquirySettlementReadiness(enquiryIds[1], policy)).ready).toBe(false);
      await db.enquiryItem.update({
        where: { id: pending.id },
        data: { extractedJson: pending.extractedJson, reviewStatus: "NEEDS_CLARIFICATION" },
      });
      expect((await companyEnquirySettlementReadiness(enquiryIds[1], policy)).ready).toBe(false);
      expect(await db.customerQuotation.count()).toBe(0);
      expect(await db.purchaseOrder.count()).toBe(0);

      const oldSend = await db.sourcingMessage.findFirstOrThrow({ where: { batchId: batch.id, kind: "NEGOTIATION", round: 2 } });
      await expect(verifyBatchNegotiationDispatch(oldSend, policy)).resolves.toMatchObject({ ok: false });
      await expect(verifyBatchNegotiationDispatch(oldSend, { ...policy, maxNegotiationRounds: 1 })).resolves.toMatchObject({ ok: false });
      // A real SENT flag does not prove the internal quantities reconciled. Old VALID offers must not
      // be allocated or create a customer quote, including when the worker sees apparent stock coverage.
      const id = enquiryIds[0];
      await db.sourcingPolicy.update({ where: { id: policyRow.id }, data: { negotiationEnabled: false, resaleMode: true, customerQuotingEnabled: true } });
      await db.user.create({ data: { organizationId, email: "owner-" + nonce + "@fixture.example", name: "Fixture Owner", role: "OWNER", passwordHash: "not-for-login" } });
      await db.pricingRule.create({ data: { scope: "GLOBAL", type: "TARGET_MARGIN", value: 20, priority: 1, isActive: true } });
      const allocations = await db.sourcingBatchLineAllocation.findMany({ where: { batchLineId: line.id }, orderBy: { id: "asc" } });
      const firstItem = allocations.find(row => row.enquiryId === id)!.enquiryItemId;
      const mapping = allocations.map(a => ({ id: a.id, enquiryId: a.enquiryId, enquiryItemId: a.enquiryItemId, demandId: a.demandId,
        before: a.quantity, after: a.quantity + (a.enquiryId === id ? 1 : 0) }));
      const amendedAt = atMinute(14);
      setSourcingClock(atMinute(15));
      const decision = { companyRound: true, amendment: true, companyAmendmentProjectionHold: true,
        amendedAllocationIds: mapping.map(a => a.id), companyAmendmentV1: [{ id: line.id, before: 10, quantity: 11, unit: "pcs", allocations: mapping }] };
      const accepted = await db.outboundMessage.create({ data: { organizationId, operationKey: "recorded-quantity-change", kind: "SUPPLIER_RFQ", channel: "EMAIL",
        recipient: supplier.email!, body: "Test quantity amendment", status: "SENT", sentAt: amendedAt, providerMessageId: "<unique-amendment@fixture.example>" } });
      const am = await db.sourcingMessage.create({ data: { outboundMessageId: accepted.id, body: accepted.body, organizationId, enquiryId: id, kind: "RFQ_AMENDMENT", batchId: batch.id,
        operationKey: "recorded-quantity-change", status: "SENT", recipient: supplier.email!, sentAt: amendedAt, providerMessageId: "<unique-amendment@fixture.example>",
        decisionJson: JSON.stringify(decision) } });
      const workerPolicy = (await getSourcingPolicy())!;
      await db.enquiryItem.update({ where: { id: firstItem }, data: { quantity: 5, quantityToSource: 5 } });
      const held = await runUnattendedForEnquiry(id);
      expect(held.blockedReason).toMatch(/sent.*reconciliation.*do not resend/i);
      expect(held.allocation.planId).toBeNull();
      expect(held.customerQuote).toBeUndefined();
      expect(await db.customerQuotation.count()).toBe(0);
      expect(await db.sourcingAllocationPlan.count()).toBe(0);
      await db.enquiryItem.update({ where: { id: firstItem }, data: { quantityFromStock: 5, stockIsStale: false } });
      expect((await companyEnquirySettlementReadiness(id, workerPolicy)).ready).toBe(false);
      await db.enquiryItem.update({ where: { id: firstItem }, data: { quantityFromStock: 0 } });

      const applied = { ...decision, companyAmendmentProjectionHold: false, companyAmendmentApplied: true };
      for (const a of mapping) {
        await db.sourcingBatchLineAllocation.update({ where: { id: a.id }, data: { quantity: a.after } });
        await db.sourcingDemand.update({ where: { id: a.demandId }, data: { quantity: a.after, toSource: a.after } });
      }
      await db.sourcingBatchLine.update({ where: { id: line.id }, data: { quantity: 11 } });
      await db.sourcingMessage.update({ where: { id: am.id }, data: { decisionJson: JSON.stringify(applied) } });
      // A later offer.createdAt / manually attractive price is not a later provider receipt.
      await db.sourcingOfferVersion.updateMany({ where: { batchId: batch.id, status: "VALID" }, data: { receivedAt: atMinute(90) } });
      const stale = await runUnattendedForEnquiry(id);
      expect(stale.blockedReason).toMatch(/predates|verified reply/);
      expect(stale.allocation.released).toBe(false);
      expect(await db.customerQuotation.count()).toBe(0);
      await db.sourcingOfferVersion.updateMany({ where: { batchId: batch.id, status: "VALID" }, data: { receivedAt: atMinute(11) } });

      // Only this supplier's changed volume is fenced: a second verified supplier's independent, older offer remains eligible.
      const otherSupplier = await db.supplier.create({ data: { name: "Independent supplier", email: "alt-" + nonce + "@fixture.example", status: "ACTIVE" } });
      const otherToken = randomUUID().replaceAll("-", "");
      const otherBatch = await db.sourcingBatch.create({ data: { organizationId, supplierId: otherSupplier.id, supplierName: otherSupplier.name,
        supplierEmail: otherSupplier.email!, correlationToken: otherToken, operationKey: "other-" + nonce, sentAt: initial, status: "SENT", lineCount: 1 } });
      const otherLine = await db.sourcingBatchLine.create({ data: { organizationId, batchId: otherBatch.id, lineNo: 1, lineRef: "L1", canonicalKey, description, quantity: 5 } });
      const a = mapping.find(a => a.enquiryId === id)!;
      await db.sourcingBatchLineAllocation.create({ data: { organizationId, batchLineId: otherLine.id, demandId: a.demandId, enquiryId: id, enquiryItemId: firstItem, quantity: 5 } });
      const alternative = gmailReply("other", 130, 12);
      await expect(ingestUnattendedSupplierReply({ ...alternative, subject: "Re: RFQ [ARGUS-RFQ:" + otherToken + "]", from: otherSupplier.email!,
        body: alternative.body.replace("10 pcs", "5 pcs") })).resolves.toMatchObject({ quotedLines: 1 });
      const alternatePreview = await computeAllocationCandidate(id, { preview: true });
      expect(alternatePreview.preview?.standardTotal).toBe(650);
      expect((await companyEnquirySettlementReadiness(id, workerPolicy)).ready).toBe(true);
      // A post-amendment source with missing trusted metadata cannot replace the alternate at 130.
      setSourcingClock(atMinute(17));
      const missing = gmailReply("missing-native-time", 91, 16);
      await expect(ingestUnattendedSupplierReply({ ...missing, body: missing.body.replace("10 pcs", "Quoted quantity: 11 pcs") })).resolves.toMatchObject({ quotedLines: 0 });
      expect((await computeAllocationCandidate(id, { preview: true })).preview?.standardTotal).toBe(650);
      // A verified source for the revised 11-piece RFQ is now genuinely current.
      setSourcingClock(atMinute(19));
      const fresh = gmailReply("fresh-native-time", 92, 18);
      await expect(ingestUnattendedSupplierReply({ ...fresh, providerReceivedAt: fresh.receivedAt, body: fresh.body.replace("10 pcs", "Quoted quantity: 11 pcs") })).resolves.toMatchObject({ quotedLines: 1 });
      const proven = await db.sourcingOfferVersion.findFirstOrThrow({ where: { enquiryId: id, batchId: batch.id, status: "VALID", unitPrice: 92 } });
      expect(JSON.parse(proven.evidenceJson).amendmentPriceProof.kind).toBe("QUOTED_QUANTITY");
      // A delayed original price, even with enough available and a genuine new native receipt, cannot replace it.
      setSourcingClock(atMinute(25));
      const lateOriginal = gmailReply("original-price", 60, 20);
      await expect(ingestUnattendedSupplierReply({ ...lateOriginal, providerReceivedAt: lateOriginal.receivedAt,
        body: lateOriginal.body.replace("available 100 pcs", "available 11 pcs") })).resolves.toMatchObject({ quotedLines: 0 });
      // Neither a joined thread token nor References (which can contain ancestors) is exact In-Reply-To.
      const onlyStock = gmailReply("availability-only", 62, 21);
      await expect(ingestUnattendedSupplierReply({ ...onlyStock, providerReceivedAt: onlyStock.receivedAt,
        references: "<unique-amendment@fixture.example>", body: onlyStock.body.replace("10 pcs | ", "").replace("available 100 pcs", "available 11 pcs") })).resolves.toMatchObject({ quotedLines: 0 });
      const noTime = gmailReply("late-missing-time", 50, 22);
      await expect(ingestUnattendedSupplierReply({ ...noTime,
        body: noTime.body.replace("10 pcs", "Quoted quantity: 11 pcs") })).resolves.toMatchObject({ quotedLines: 0 });
      expect((await db.sourcingOfferVersion.findUniqueOrThrow({ where: { id: proven.id } })).status).toBe("VALID");
      expect((await computeAllocationCandidate(id, {preview:true})).preview?.standardTotal).toBe(460);
      // Even a direct amendment reply cannot evict the usable revised offer without allocatable stock.
      for (const [label, avail] of [["no-capacity",""], ["too-small","available 4 pcs"], ["dimension","Reel of 20 m cable"], ["unlabeled-quantity","11 pcs"], ["wrong-unit","available 600 kg"], ["unitless-stock","stock: 99"]]) {
        const incomplete = gmailReply(label, 40, 22);
        await expect(ingestUnattendedSupplierReply({ ...incomplete, providerReceivedAt: incomplete.receivedAt,
          inReplyTo: "<unique-amendment@fixture.example>", body: incomplete.body.replace("10 pcs | ", "").replace("available 100 pcs",avail)
        })).resolves.toMatchObject({ quotedLines: 0 });
        expect((await db.sourcingOfferVersion.findUniqueOrThrow({ where: { id: proven.id } })).status).toBe("VALID");
        expect((await computeAllocationCandidate(id, {preview:true})).preview?.standardTotal).toBe(460);
      }
      // An exact distinct RFC In-Reply-To binds a genuine reply to the amendment even if its price row omits quantity.
      const direct = gmailReply("exact-amendment", 92, 23);
      await expect(ingestUnattendedSupplierReply({ ...direct, providerReceivedAt: direct.receivedAt, inReplyTo: "<unique-amendment@fixture.example>",
        body: direct.body.replace("10 pcs | ", "") })).resolves.toMatchObject({ quotedLines: 1 });
      const rebound = await db.sourcingOfferVersion.findFirstOrThrow({ where: { enquiryId: id, batchId: batch.id, status: "VALID", unitPrice: 92 } });
      expect(JSON.parse(rebound.evidenceJson).amendmentPriceProof.kind).toBe("EXACT_REPLY_TO");
      const next = await runUnattendedForEnquiry(id);
      expect(next.allocation, next.blockedReason ?? next.allocation.releaseReason).toMatchObject({ coverageComplete: true, standardTotal: 460, released: true });
      expect(next.customerQuote).toMatchObject({ attempted: true, messageStatus: "AWAITING_APPROVAL" });
      expect(await db.customerQuotation.count()).toBe(1);
      expect(await db.purchaseOrder.count()).toBe(0);
      expect((await db.sourcingMessage.findUniqueOrThrow({ where: { id: am.id } })).status).toBe("SENT");
      // A genuinely scoped withdrawal still supersedes the price; a held unknown reply must not.
      const withdrawal = gmailReply("grounded-withdrawal", 91, 24);
      await expect(ingestUnattendedSupplierReply({ ...withdrawal, providerReceivedAt: withdrawal.receivedAt, inReplyTo: "<unique-amendment@fixture.example>",
        body: "Line 1 | SKU L1 | " + description + " | Quoted quantity: 11 pcs | declined, unable to supply" })).resolves.toMatchObject({ declinedLines: 1 });
      expect((await db.sourcingOfferVersion.findUniqueOrThrow({ where: { id: rebound.id } })).status).toBe("SUPERSEDED");
      // An inconsistent member ID must not permit re-release of an existing plan.
      await db.sourcingMessage.update({ where: { id: am.id }, data: { decisionJson: JSON.stringify({ ...applied, amendedAllocationIds: ["unknown"] }) } });
      expect((await companyQuantityOfferFence(id)).blocked).toBe(true);
      expect((await releaseAllocationPlan({ enquiryId: id, actorLabel: "test" })).released).toBe(false);
      const partial = mapping.filter(a => a.enquiryId !== id);
      await db.sourcingMessage.update({ where: { id: am.id }, data: { decisionJson: JSON.stringify({ ...applied,
        amendedAllocationIds: partial.map(a => a.id), companyAmendmentV1: [{ ...applied.companyAmendmentV1[0], allocations: partial }],
      }) } });
      expect((await companyQuantityOfferFence(id)).blocked).toBe(true);

      await db.sourcingBatch.update({ where: { id: batch.id }, data: { status: "CLOSED" } });
      await expect(ingestUnattendedSupplierReply(gmailReply("closed", 90, 14))).resolves.toMatchObject({ status: "NEEDS_REVIEW" });
      expect((await db.sourcingBatch.findUniqueOrThrow({ where: { id: batch.id } })).status).toBe("CLOSED");
      expect(policyRow.organizationId).toBe(organizationId);
    });
  }, 120_000);
});
