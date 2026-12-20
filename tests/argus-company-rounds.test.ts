import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { rawDb, db } from "../src/lib/db";
import { runWithTenant } from "../src/lib/tenant";
import { setSourcingClock } from "../src/lib/unattended/clock";
import { runCompanySourcingTick, processSourcingRound } from "../src/lib/unattended/rounds";
import { ingestUnattendedSupplierReply } from "../src/lib/unattended/replies";
import { getRecordedTransportMessages, resetRecordedTransportMessages } from "../src/lib/unattended/transport";

const ROUND_NOW = new Date("2026-12-21T06:00:00.000Z"); // 10:00 Asia/Dubai Monday
// The discovery snapshot must follow the recorded item edit, independent of the host clock.
const DISCOVERY_COMPLETED_AT = new Date("2026-12-20T09:00:00.000Z");
const DISCOVERED_ITEM_EDITED_AT = new Date(DISCOVERY_COMPLETED_AT.getTime() - 30 * 60 * 1000);

describe("company-wide consolidated sourcing rounds", () => {
  it("runs one round, sends one RFQ per supplier with 50 and 20 lines, keeps customers confidential and is idempotent", async () => {
    resetRecordedTransportMessages();
    setSourcingClock(ROUND_NOW);
    const runId = randomUUID().slice(0, 8);
    const org = await rawDb.organization.create({
      data: {
        slug: `company-rounds-${runId}`,
        name: `Company Rounds ${runId}`,
        email: "procurement@company-rounds.example",
        country: "AE",
        timezone: "Asia/Dubai",
        defaultCurrency: "AED",
        quotationPrefix: "QT",
        status: "ACTIVE",
        taxEnabled: false,
        minMarginPct: 0,
      },
    });
    const organizationId = org.id;

    const result = await runWithTenant({ organizationId, source: "internal" }, async () => {
      await db.sourcingPolicy.create({
        data: {
          organizationId,
          outreachEnabled: true,
          sourcingMode: "COMPANY_ROUNDS",
          commercialWorkflow: "OWNER_APPROVAL",
          businessTimezone: "Asia/Dubai",
          roundTimesJson: JSON.stringify(["10:00"]),
          businessDaysJson: JSON.stringify([1, 2, 3, 4, 5, 6, 7]),
          holidaysJson: "[]",
          maxLinesPerRound: 2000,
          batchAttachmentThreshold: 25,
        },
      });
      // Seed a closed prior round so recovery creates exactly today's 10:00 round.
      await db.sourcingRound.create({
        data: {
          organizationId,
          roundKey: `SEED-${runId}`,
          scheduledFor: new Date("2026-12-20T06:00:00.000Z"),
          cutoffAt: new Date("2026-12-20T06:00:00.000Z"),
          timezone: "Asia/Dubai",
          status: "CLOSED",
        },
      });
      const supplierA = await db.supplier.create({
        data: { name: `Alpha Consolidated ${runId}`, email: `sales-a-${runId}@supplier-a.example`, status: "ACTIVE" },
      });
      const supplierB = await db.supplier.create({
        data: { name: `Beta Consolidated ${runId}`, email: `sales-b-${runId}@supplier-b.example`, status: "ACTIVE" },
      });
      const customerNames = [`Customer One ${runId}`, `Customer Two ${runId}`, `Customer Three ${runId}`];
      const enquiries = [];
      for (let index = 0; index < customerNames.length; index += 1) {
        const enquiry = await db.enquiry.create({
          data: {
            organizationId,
            publicRef: `ENQ-${runId}-${index + 1}`,
            channel: "EMAIL",
            customerName: customerNames[index],
            customerEmail: `buyer${index + 1}-${runId}@customer.example`,
            rawText: `Customer ${index + 1} RFQ for valves`,
            currency: "AED",
            status: "READY",
            createdAt: new Date("2026-12-20T08:00:00.000Z"),
          },
        });
        enquiries.push(enquiry);
      }
      // 55 unique products: A is qualified for products 0-49 (exactly 50),
      // B for products 0-19 (exactly 20). First 5 products repeat across customers.
      const items: Array<{ id: string; enquiryId: string; productIndex: number; quantity: number }> = [];
      for (let productIndex = 0; productIndex < 55; productIndex += 1) {
        const enquiry = enquiries[productIndex % enquiries.length];
        const quantity = 5 + (productIndex % 4);
        const item = await db.enquiryItem.create({
          data: {
            organizationId,
            enquiryId: enquiry.id,
            lineNo: productIndex + 1,
            description: `SS316 Ball Valve ${productIndex + 1} inch PN16 Flanged`,
            category: "Valves",
            material: "SS316",
            size: `${productIndex + 1} inch`,
            pressureRating: "PN16",
            unit: "pcs",
            quantity,
            reviewStatus: "CONFIRMED",
            inventoryStatus: "NONE",
            quantityFromStock: 0,
            quantityToSource: quantity,
            sourcingStatus: "NOT_STARTED",
            updatedAt: DISCOVERED_ITEM_EDITED_AT,
          },
        });
        items.push({ id: item.id, enquiryId: enquiry.id, productIndex, quantity });
        if (productIndex < 5) {
          const otherEnquiry = enquiries[(productIndex + 1) % enquiries.length];
          const repeatQty = 3;
          const repeat = await db.enquiryItem.create({
            data: {
              organizationId,
              enquiryId: otherEnquiry.id,
              lineNo: productIndex + 60,
              description: `SS316 Ball Valve ${productIndex + 1} inch PN16 Flanged`,
              category: "Valves",
              material: "SS316",
              size: `${productIndex + 1} inch`,
              pressureRating: "PN16",
              unit: "pcs",
              quantity: repeatQty,
              reviewStatus: "CONFIRMED",
              inventoryStatus: "NONE",
              quantityFromStock: 0,
              quantityToSource: repeatQty,
              sourcingStatus: "NOT_STARTED",
              updatedAt: DISCOVERED_ITEM_EDITED_AT,
            },
          });
          items.push({ id: repeat.id, enquiryId: otherEnquiry.id, productIndex, quantity: repeatQty });
        }
      }
      for (const item of items) {
        const qualified: Array<Record<string, unknown>> = [];
        if (item.productIndex < 50) {
          qualified.push({
            supplierId: supplierA.id,
            supplierName: supplierA.name,
            supplierEmail: supplierA.email,
            vendorType: "PROSPECT",
            score: 0.9,
            sources: ["INTERNAL_CATALOG"],
            evidence: [],
          });
        }
        if (item.productIndex < 20) {
          qualified.push({
            supplierId: supplierB.id,
            supplierName: supplierB.name,
            supplierEmail: supplierB.email,
            vendorType: "PROSPECT",
            score: 0.85,
            sources: ["INTERNAL_CATALOG"],
            evidence: [],
          });
        }
        await db.sourcingCandidateEvidence.createMany({ data: qualified.map(row => ({
          organizationId, enquiryId: item.enquiryId, enquiryItemId: item.id, supplierId: String(row.supplierId),
          supplierName: String(row.supplierName), source: "INTERNAL_CATALOG", qualified: true,
          evidenceJson: JSON.stringify({ capabilityText: `SS316 Ball Valve ${item.productIndex + 1} inch PN16 Flanged` }),
        })) });
        await db.sourcingDiscoveryLine.create({
          data: {
            organizationId,
            enquiryId: item.enquiryId,
            enquiryItemId: item.id,
            status: "DONE",
            completedAt: DISCOVERY_COMPLETED_AT,
            resultJson: JSON.stringify({
              action: "DISCOVER",
              stockQty: 0,
              toSource: item.quantity,
              qualified,
            }),
          },
        });
      }

      // Continuous discovery between rounds must not dispatch per-enquiry RFQs.
      const tick1 = await runCompanySourcingTick();
      const tick2 = await runCompanySourcingTick();

      const batches = await db.sourcingBatch.findMany({
        where: { organizationId },
        include: { lines: { include: { allocations: true }, orderBy: { lineNo: "asc" } }, round: true },
      });
      const messages = await db.sourcingMessage.findMany({ where: { organizationId, kind: "RFQ_INITIAL" } });
      const requestCount = await db.sourcingMessage.count({ where: { organizationId, kind: "CUSTOMER_QUOTE" } });
      const legacyThreads = await db.supplierThread.count({ where: { organizationId } });
      return { tick1, tick2, batches, messages, requestCount, legacyThreads, supplierA, supplierB, items, customerNames, organizationId, runId };
    });

    const { tick1, tick2, batches, messages, requestCount, legacyThreads } = result;
    expect(tick1.mode).toBe("COMPANY_ROUNDS");
    expect(tick1.roundsProcessed).toBeGreaterThanOrEqual(1);
    expect(tick2.roundsProcessed).toBe(0);
    expect(requestCount).toBe(0);
    expect(legacyThreads).toBe(0);

    expect(batches).toHaveLength(2);
    const batchA = batches.find((batch) => batch.supplierId === result.supplierA.id)!;
    const batchB = batches.find((batch) => batch.supplierId === result.supplierB.id)!;
    expect(batchA).toBeTruthy();
    expect(batchB).toBeTruthy();
    expect(batchA.lines).toHaveLength(50);
    expect(batchB.lines).toHaveLength(20);
    expect(batchA.status).toBe("SENT");
    expect(batchB.status).toBe("SENT");
    expect(messages).toHaveLength(2);
    // Each supplier receives exactly one initial RFQ message.
    expect(messages.filter((message) => message.recipient.includes("supplier-a.example"))).toHaveLength(1);
    expect(messages.filter((message) => message.recipient.includes("supplier-b.example"))).toHaveLength(1);
    // No repeated products inside a single consolidated RFQ.
    for (const batch of [batchA, batchB]) {
      const keys = batch.lines.map((line) => line.canonicalKey);
      expect(new Set(keys).size).toBe(keys.length);
    }
    // Customer confidentiality in supplier outreach text.
    for (const message of messages) {
      const body = `${message.subject ?? ""}\n${message.body}`.toLowerCase();
      for (const name of result.customerNames) expect(body).not.toContain(name.toLowerCase());
      expect(body).not.toContain("customer.example");
      expect(message.body).not.toMatch(/ENQ-/i);
    }
    // Demand traceability and quantities preserved in allocations.
    const allocations = await runWithTenant({ organizationId: result.organizationId, source: "internal" }, () =>
      db.sourcingBatchLineAllocation.findMany({ where: { organizationId: result.organizationId } }),
    );
    const allocatedTotalA = allocations
      .filter((allocation) => batchA.lines.some((line) => line.id === allocation.batchLineId))
      .reduce((sum, allocation) => sum + Number(allocation.quantity), 0);
    const expectedTotalA = result.items.filter((item) => item.productIndex < 50).reduce((sum, item) => sum + item.quantity, 0);
    expect(allocatedTotalA).toBe(expectedTotalA);
    const batchBAllocations = allocations.filter((allocation) => batchB.lines.some((line) => line.id === allocation.batchLineId));
    expect(batchBAllocations.reduce((sum, allocation) => sum + Number(allocation.quantity), 0)).toBe(
      result.items.filter((item) => item.productIndex < 20).reduce((sum, item) => sum + item.quantity, 0),
    );
    // Shared product allocations preserve both customers' demand lines.
    const sharedLineA = batchA.lines.find((line) => line.description.includes("Ball Valve 1 inch"))!;
    expect(sharedLineA.allocations).toHaveLength(2);
    // Outbound recording contains real attachment bytes for the 50-line XLSX.
    const recorded = getRecordedTransportMessages().filter((entry) => entry.to.includes(`sales-a-${result.runId}@supplier-a.example`));
    expect(recorded.length).toBe(1);
    expect(recorded[0].attachments.length).toBeGreaterThanOrEqual(1);
    expect(recorded[0].attachments[0].size).toBeGreaterThan(1000);
    expect(recorded[0].attachments[0].size).toBe(Buffer.from(recorded[0].attachments[0].contentBase64, "base64").length);
    expect(Buffer.from(recorded[0].attachments[0].contentBase64, "base64").subarray(0, 2).toString()).toBe("PK");
    expect(recorded[0].attachments[0].sha256).toMatch(/^[a-f0-9]{64}$/);
    // Concurrent/duplicate round processing yields no additional initial RFQs.
    const replay = await runWithTenant({ organizationId: result.organizationId, source: "internal" }, async () => {
      return processSourcingRound(batchA.roundId ?? "");
    });
    expect(replay?.skipped).toBe(true);
    const messagesAfter = await rawDb.sourcingMessage.count({ where: { organizationId: result.organizationId, kind: "RFQ_INITIAL" } });
    expect(messagesAfter).toBe(2);

    // Supplier reply: token from the wrong sender must not apply commercial data.
    const wrongSender = await runWithTenant({ organizationId: result.organizationId, source: "internal" }, async () => {
      return ingestUnattendedSupplierReply({
        provider: "GMAIL",
        externalMessageId: `wrong-${result.runId}`,
        from: "attacker@not-the-supplier.example",
        subject: `Re: RFQ [ARGUS-RFQ:${batchA.correlationToken}]`,
        body: "Line 1 | SS316 Ball Valve 1 inch PN16 Flanged | 1 pcs | AED 1.00 per pc delivered | available 100 pcs | lead time: 1 day | valid until 2026-12-31",
        attachments: [],
      });
    });
    expect(wrongSender?.status).toBe("NEEDS_REVIEW");
    const offersAfterWrongSender = await rawDb.sourcingOfferVersion.count({ where: { batchId: batchA.id } });
    expect(offersAfterWrongSender).toBe(0);

    // Correct sender replying in a brand-new thread without the token: correlated
    // by verified sender email, applies partial lines idempotently and records history.
    const replyBody = [
      "Dear Procurement,",
      ...batchA.lines.slice(0, 3).map((line, index) => {
        const price = [91.5, 92.5, 93.5][index];
        return `Line ${line.lineNo} | SKU ${line.lineRef} | ${line.description} | 10 pcs | AED ${price.toFixed(2)} per pc delivered | available 100 pcs | lead time: 2 days | valid until 2026-12-31`;
      }),
      "Currency: AED.",
    ].join("\n");
    const replyInput = {
      provider: "GMAIL" as const,
      externalMessageId: `reply-${result.runId}-1`,
      from: result.supplierA.email!,
      subject: "Quotation for your RFQ",
      body: replyBody,
      attachments: [],
    };
    const firstReply = await runWithTenant({ organizationId: result.organizationId, source: "internal" }, async () =>
      ingestUnattendedSupplierReply(replyInput),
    );
    expect(firstReply?.handled).toBe(true);
    expect(firstReply?.status).toBe("MATCHED");
    expect(firstReply?.quotedLines).toBe(3);
    const versions = await rawDb.sourcingOfferVersion.findMany({ where: { batchId: batchA.id } });
    expect(versions.length).toBe(3);
    expect(versions.every((version) => Number(version.unitPrice) === 91.5 || Number(version.unitPrice) === 92.5 || Number(version.unitPrice) === 93.5)).toBe(true);
    const history = await rawDb.supplierPriceHistory.count({ where: { organizationId: result.organizationId, supplierId: result.supplierA.id } });
    expect(history).toBeGreaterThanOrEqual(3);
    // Duplicate delivery is idempotent and adds no versions.
    const duplicate = await runWithTenant({ organizationId: result.organizationId, source: "internal" }, async () =>
      ingestUnattendedSupplierReply(replyInput),
    );
    expect(duplicate?.duplicate).toBe(true);
    const versionsAfterDuplicate = await rawDb.sourcingOfferVersion.count({ where: { batchId: batchA.id } });
    expect(versionsAfterDuplicate).toBe(3);
    // Wrong-sender customer RFQ text must never be turned into a customer enquiry.
    const enquiriesCount = await rawDb.enquiry.count({ where: { organizationId: result.organizationId } });
    expect(enquiriesCount).toBe(3);
  }, 120_000);
});

describe("owner-controlled commercial approval binding", () => {
  it.each(["single", "split"] as const)("binds approvals and sends the exact approved PDF once (%s mailbox mode)", async (mode) => {
    resetRecordedTransportMessages();
    setSourcingClock(ROUND_NOW);
    const runId = randomUUID().slice(0, 8);
    const org = await rawDb.organization.create({
      data: {
        slug: `owner-approval-${runId}`,
        name: `Owner Approval ${runId}`,
        email: `sales-${runId}@owner-approval.example`,
        country: "AE",
        timezone: "Asia/Dubai",
        defaultCurrency: "AED",
        quotationPrefix: "QT",
        status: "ACTIVE",
        taxEnabled: false,
        minMarginPct: 0,
      },
    });
    const organizationId = org.id;
    const { bindQuotationApproval, sendQuotationById } = await import("../src/lib/commercial/sendFlow");
    const { decideApproval, approveAndSendApproval } = await import("../src/lib/workflow/approvals");
    const customerEmail = `buyer-${runId}@customer-approval.example`;

    const salesAddress = mode === "split" ? "split-sales@owner-approval.example" : org.email!;
    const setup = await runWithTenant({ organizationId, source: "internal" }, async () => {
      if (mode === "split") {
        const { saveMailboxConnection } = await import("../src/lib/email/mailboxes");
        await saveMailboxConnection({
          role: "SALES",
          provider: "MICROSOFT365",
          address: salesAddress,
          status: "CONNECTED",
          config: { sendingEnabled: true, grantedScopes: ["Mail.Send"] },
          secrets: { ACCESS_TOKEN: "recording-only-sales-token", EXPIRES_AT: String(Date.now() + 3_600_000) },
        });
      }
      await db.sourcingPolicy.create({
        data: {
          organizationId,
          outreachEnabled: true,
          sourcingMode: "COMPANY_ROUNDS",
          commercialWorkflow: "OWNER_APPROVAL",
        },
      });
      const owner = await db.user.create({
        data: {
          organizationId,
          email: `owner-${runId}@owner-approval.example`,
          name: "Owner Approver",
          passwordHash: "x",
          role: "OWNER",
        },
      });
      const enquiry = await db.enquiry.create({
        data: {
          organizationId,
          publicRef: `ENQ-APR-${runId}`,
          channel: "EMAIL",
          customerName: `Approval Customer ${runId}`,
          customerEmail,
          rawText: "1 valve",
          currency: "AED",
          status: "READY",
        },
      });
      const quotation = await db.customerQuotation.create({
        data: {
          organizationId,
          enquiryId: enquiry.id,
          quoteNumber: `QT-APR-${runId}`,
          version: 1,
          customerName: `Approval Customer ${runId}`,
          customerEmail,
          currency: "AED",
          subtotal: 1000,
          taxAmount: 0,
          total: 1000,
          internalCostTotal: 700,
          internalCostComplete: true,
          paymentTerms: "Net 30",
          deliveryTerms: "Delivered Dubai",
          validityDate: new Date("2026-12-31T00:00:00.000Z"),
          status: "AWAITING_APPROVAL",
          changeSummary: "Initial quotation version.",
          items: {
            create: [
              {
                description: "SS316 Ball Valve 2 inch PN16",
                specs: "Material SS316",
                quantity: 10,
                unit: "pcs",
                costPrice: 70,
                unitPrice: 100,
                lineTotal: 1000,
                priceStatus: "PRICED",
                costStatus: "COMPLETE",
                pricingSource: "RULE",
                stockQuantity: 0,
                procureQuantity: 10,
                stockUnitCost: null,
                procureUnitCost: 70,
                costIncomplete: false,
                leadTimeDays: 3,
              },
            ],
          },
        },
        include: { items: true },
      });
      return { owner, enquiry, quotation };
    });

    const bound1 = await runWithTenant({ organizationId, source: "internal" }, async () =>
      bindQuotationApproval(setup.quotation.id),
    );
    expect(bound1.ok).toBe(true);
    const approval1 = await rawDb.approval.findUniqueOrThrow({ where: { id: bound1.approvalId! } });
    expect(approval1.type).toBe("CUSTOMER_QUOTATION");
    expect(approval1.status).toBe("PENDING");
    expect(approval1.contentHash).toMatch(/^[a-f0-9]{64}$/);
    expect(approval1.boundRecipient).toBe(customerEmail);
    expect(approval1.boundSender).toBe(salesAddress);
    expect(approval1.boundMailboxRole).toBe("SALES");
    const payload1 = JSON.parse(approval1.payloadJson);
    expect(payload1.expectedGrossProfit).toBe(300);
    expect(payload1.grossMarginPct).toBe(30);
    expect(payload1.attachmentSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(payload1.itemCount).toBe(1);
    expect(payload1.items[0].unitPrice).toBe(100);

    // Sending before owner approval is blocked and transmits nothing.
    const blocked = await runWithTenant({ organizationId, source: "internal" }, async () =>
      sendQuotationById(setup.quotation.id),
    );
    expect(blocked.ok).toBe(false);
    expect(blocked.status).toBe("BLOCKED");
    expect(getRecordedTransportMessages()).toHaveLength(0);

    // Editing the draft rebinds the pending approval to the new exact content.
    await rawDb.customerQuotationItem.update({
      where: { id: setup.quotation.items[0].id },
      data: { unitPrice: 110, lineTotal: 1100 },
    });
    await rawDb.customerQuotation.update({
      where: { id: setup.quotation.id },
      data: { subtotal: 1100, total: 1100 },
    });
    const bound2 = await runWithTenant({ organizationId, source: "internal" }, async () =>
      bindQuotationApproval(setup.quotation.id),
    );
    expect(bound2.ok).toBe(true);
    expect(bound2.approvalId).not.toBe(approval1.id);
    const superseded = await rawDb.approval.findUniqueOrThrow({ where: { id: approval1.id } });
    expect(superseded).toMatchObject({ contentHash: approval1.contentHash, status: "INVALIDATED" });
    expect(superseded.invalidatedReason).toContain("Content changed while awaiting approval");
    const staleClick = await runWithTenant({ organizationId, source: "internal" }, async () =>
      approveAndSendApproval({ approvalId: superseded.id, userId: setup.owner.id, actorLabel: setup.owner.name }),
    );
    expect(staleClick.ok).toBe(false);
    expect(getRecordedTransportMessages()).toHaveLength(0);
    const rebound = await rawDb.approval.findUniqueOrThrow({ where: { id: bound2.approvalId! } });
    expect(rebound.contentHash).not.toBe(approval1.contentHash);
    expect(rebound.invalidatedAt).toBeNull();

    // Owner approval of the new pending bound version succeeds.
    const decided = await runWithTenant({ organizationId, source: "internal" }, async () =>
      decideApproval({ approvalId: rebound.id, decision: "APPROVED", userId: setup.owner.id, actorLabel: setup.owner.name }),
    );
    expect(decided.ok).toBe(true);

    // Commercial terms change after approval invalidates the approved binding and
    // creates a fresh pending approval; sending the old approval is blocked.
    await rawDb.customerQuotation.update({
      where: { id: setup.quotation.id },
      data: { paymentTerms: "Net 15" },
    });
    const bound3 = await runWithTenant({ organizationId, source: "internal" }, async () =>
      bindQuotationApproval(setup.quotation.id),
    );
    expect(bound3.ok).toBe(true);
    expect(bound3.approvalId).not.toBe(rebound.id);
    const oldApproval = await rawDb.approval.findUniqueOrThrow({ where: { id: rebound.id } });
    expect(oldApproval.status).toBe("INVALIDATED");
    const stillBlocked = await runWithTenant({ organizationId, source: "internal" }, async () =>
      sendQuotationById(setup.quotation.id),
    );
    expect(stillBlocked.ok).toBe(false);
    expect(stillBlocked.status).toBe("BLOCKED");
    expect(getRecordedTransportMessages()).toHaveLength(0);

    // Approve & Send dispatches once with the real PDF attachment matching the bound hash.
    const approval3 = await rawDb.approval.findUniqueOrThrow({ where: { id: bound3.approvalId! } });
    const payload3 = JSON.parse(approval3.payloadJson);
    const sent = await runWithTenant({ organizationId, source: "internal" }, async () =>
      approveAndSendApproval({ approvalId: approval3.id, userId: setup.owner.id, actorLabel: setup.owner.name }),
    );
    expect(sent.ok, JSON.stringify(sent)).toBe(true);
    expect(sent.messageStatus).toBe("SENT");
    const recorded = getRecordedTransportMessages();
    expect(recorded).toHaveLength(1);
    expect(recorded[0].to).toBe(customerEmail);
    if (mode === "split") expect(recorded[0].from).toBe(salesAddress);
    expect(recorded[0].mailboxRole).toBe("SALES");
    expect(recorded[0].attachments).toHaveLength(1);
    const pdfBytes = Buffer.from(recorded[0].attachments[0].contentBase64, "base64");
    expect(pdfBytes.subarray(0, 4).toString()).toBe("%PDF");
    expect(recorded[0].attachments[0].sha256).toBe(payload3.attachmentSha256);
    expect(recorded[0].attachments[0].sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(recorded[0].text).not.toMatch(/supplier|purchasing cost|margin target/i);
    const after = await rawDb.customerQuotation.findUniqueOrThrow({ where: { id: setup.quotation.id } });
    expect(after.status).toBe("SENT");
    expect(after.sentAt).not.toBeNull();
    expect(after.pdfPath).toBeTruthy();

    // Repeated approve/send is idempotent and does not transmit again.
    const again = await runWithTenant({ organizationId, source: "internal" }, async () =>
      approveAndSendApproval({ approvalId: approval3.id, userId: setup.owner.id, actorLabel: setup.owner.name }),
    );
    expect(again.ok).toBe(false);
    expect(getRecordedTransportMessages()).toHaveLength(1);
  }, 120_000);
});
