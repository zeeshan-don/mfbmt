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
      await db.sourcingBatch.update({ where: { id: batch.id }, data: { status: "CLOSED" } });
      await expect(ingestUnattendedSupplierReply(gmailReply("closed", 90, 14))).resolves.toMatchObject({ status: "NEEDS_REVIEW" });
      expect((await db.sourcingBatch.findUniqueOrThrow({ where: { id: batch.id } })).status).toBe("CLOSED");
      expect(policyRow.organizationId).toBe(organizationId);
    });
  }, 120_000);
});
