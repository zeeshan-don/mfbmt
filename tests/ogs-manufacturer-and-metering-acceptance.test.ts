import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { db, rawDb } from "../src/lib/db";
import { runWithTenant } from "../src/lib/tenant";
import { saveBodyDemand, extractEvidencedLineIdentity } from "../src/lib/procurement/responsesDemand";
import { rfqLineDescription } from "../src/lib/unattended/rfqSpecs";
import { groupLinesByManufacturer } from "../src/lib/unattended/planning";
import { solveDeliveredBasket, toMinor } from "../src/lib/unattended/solver";
import { recordBillableEnquiryUsage, countBillableEnquiries } from "../src/lib/billing/enquiryMeter";
import { parseIndustrialSpecJson } from "../src/lib/catalog/industrialSpec";

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

async function makeOgsOrg(suffix: string) {
  const slug = `ogs-accept-${suffix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  return rawDb.organization.create({
    data: {
      name: "OGS & Chemicals FZC " + suffix,
      slug,
      procurementProfile: "INDUSTRIAL",
    },
  });
}

describe("OGS manufacturer-aware capture, independent enquiries, and idempotent metering", () => {
  it("handles a single enquiry with >=3 manufacturers end-to-end without silent EQUIVALENT substitution", async () => {
    const org = await makeOgsOrg("mfr3");
    await runWithTenant({ organizationId: org.id, source: "test" }, async () => {
      const body = [
        "1. Ball Valve DN50 Manufacturer: AlfaValve P/N AV-100 - 10 pcs",
        "2. Mechanical Seal Kit Manufacturer: BetaSeal P/N BS-200 - 5 sets",
        "3. Centrifugal Impeller Manufacturer: GammaPump Model: GP-300 - 2 pcs",
        "4. Check Valve DN50 Manufacturer: AlfaValve P/N AV-101 - 6 pcs",
      ].join("\n");
      const sourceVersion = sha256(body);
      const conv = await db.conversation.create({
        data: { channel: "EMAIL", externalId: "ogs-mfr-" + Date.now() },
      });
      const enquiry = await db.enquiry.create({
        data: {
          publicRef: "ENQ-OGS-MFR-001",
          channel: "EMAIL",
          conversationId: conv.id,
          rawText: body,
          classification: "RFQ",
          status: "READY",
        },
      });
      const msg = await db.message.create({
        data: {
          conversationId: conv.id,
          enquiryId: enquiry.id,
          channel: "EMAIL",
          externalMessageId: "msg-ogs-" + Date.now(),
          direction: "INBOUND",
          fromAddress: "buyer@ogs-client.example",
          body,
          processingStatus: "PROCESSING",
        },
      });

      const stored = await db.$transaction((tx) =>
        saveBodyDemand(tx, org.id, enquiry.id, { sourceId: msg.id, sourceVersion, body }, {
          sourceId: msg.id,
          sourceVersion,
          rows: [
            { sourceLine: 1, description: "Ball Valve DN50 Manufacturer: AlfaValve P/N AV-100", quantityText: "10", unitText: "pcs" },
            { sourceLine: 2, description: "Mechanical Seal Kit Manufacturer: BetaSeal P/N BS-200", quantityText: "5", unitText: "sets" },
            { sourceLine: 3, description: "Centrifugal Impeller Manufacturer: GammaPump Model: GP-300", quantityText: "2", unitText: "pcs" },
            { sourceLine: 4, description: "Check Valve DN50 Manufacturer: AlfaValve P/N AV-101", quantityText: "6", unitText: "pcs" },
          ],
        }),
      );
      expect(stored.ok).toBe(true);
      expect(stored.recordIds).toHaveLength(4);

      const items = await db.enquiryItem.findMany({
        where: { enquiryId: enquiry.id },
        orderBy: { lineNo: "asc" },
      });
      expect(items).toHaveLength(4);
      expect(items.map((i) => i.brand)).toEqual(["AlfaValve", "BetaSeal", "GammaPump", "AlfaValve"]);
      expect(parseIndustrialSpecJson(items[0].industrialSpecJson)?.attributes).toMatchObject({
        manufacturer: "AlfaValve",
        partNumber: "AV-100",
      });
      expect(parseIndustrialSpecJson(items[1].industrialSpecJson)?.attributes).toMatchObject({
        manufacturer: "BetaSeal",
        partNumber: "BS-200",
      });
      expect(parseIndustrialSpecJson(items[2].industrialSpecJson)?.attributes).toMatchObject({
        manufacturer: "GammaPump",
        model: "GP-300",
      });

      const rfqText = rfqLineDescription({
        description: "Ball Valve DN50",
        brand: items[0].brand,
        industrialSpecJson: items[0].industrialSpecJson,
      });
      expect(rfqText).toContain("Manufacturer AlfaValve");
      expect(rfqText).toContain("P/N AV-100");

      const supMulti = await db.supplier.create({ data: { name: "Gulf Multi-OEM Trading", email: "sales@gulfmulti.example" } });
      const supGamma = await db.supplier.create({ data: { name: "Gamma Authorized Distributor", email: "sales@gammadist.example" } });

      const planLines = [
        { enquiryItemId: items[0].id, lineNo: 1, manufacturer: items[0].brand, supplierIds: [supMulti.id] },
        { enquiryItemId: items[1].id, lineNo: 2, manufacturer: items[1].brand, supplierIds: [supMulti.id] },
        { enquiryItemId: items[2].id, lineNo: 3, manufacturer: items[2].brand, supplierIds: [supGamma.id] },
        { enquiryItemId: items[3].id, lineNo: 4, manufacturer: items[3].brand, supplierIds: [supMulti.id] },
      ];
      const groups = groupLinesByManufacturer(planLines);
      expect(groups).toHaveLength(3);
      expect(groups.map((g) => g.manufacturer)).toEqual(["AlfaValve", "BetaSeal", "GammaPump"]);
      expect(groups.find((g) => g.manufacturer === "AlfaValve")?.lineNos).toEqual([1, 4]);

      const bySupplier = new Map<string, number[]>();
      for (const l of planLines) {
        for (const sid of l.supplierIds) {
          bySupplier.set(sid, [...(bySupplier.get(sid) ?? []), l.lineNo]);
        }
      }
      expect(bySupplier.get(supMulti.id)).toEqual([1, 2, 4]);
      expect(bySupplier.get(supGamma.id)).toEqual([3]);

      const now = new Date("2026-12-24T10:00:00Z");
      const solved = solveDeliveredBasket({
        lines: items.map((item) => ({
          enquiryItemId: item.id,
          lineNo: item.lineNo,
          quantity: item.quantity!,
          currency: "AED",
          mandatoryBrand: item.brand,
        })),
        offers: [
          {
            id: "off-l1-equiv",
            enquiryItemId: items[0].id,
            supplierId: supMulti.id,
            supplierName: supMulti.name,
            unitPriceMinor: toMinor(80),
            currency: "AED",
            priceBasis: "DELIVERED",
            leadTimeDays: 5,
            eligible: true,
            matchStatus: "EQUIVALENT",
          },
          {
            id: "off-l1-exact",
            enquiryItemId: items[0].id,
            supplierId: supMulti.id,
            supplierName: supMulti.name,
            unitPriceMinor: toMinor(120),
            currency: "AED",
            priceBasis: "DELIVERED",
            leadTimeDays: 5,
            eligible: true,
            matchStatus: "EXACT",
          },
          {
            id: "off-l2-exact",
            enquiryItemId: items[1].id,
            supplierId: supMulti.id,
            supplierName: supMulti.name,
            unitPriceMinor: toMinor(200),
            currency: "AED",
            priceBasis: "DELIVERED",
            leadTimeDays: 7,
            eligible: true,
            matchStatus: "EXACT",
          },
          {
            id: "off-l3-exact",
            enquiryItemId: items[2].id,
            supplierId: supGamma.id,
            supplierName: supGamma.name,
            unitPriceMinor: toMinor(500),
            currency: "AED",
            priceBasis: "DELIVERED",
            leadTimeDays: 10,
            eligible: true,
            matchStatus: "EXACT",
          },
          {
            id: "off-l4-exact",
            enquiryItemId: items[3].id,
            supplierId: supMulti.id,
            supplierName: supMulti.name,
            unitPriceMinor: toMinor(150),
            currency: "AED",
            priceBasis: "DELIVERED",
            leadTimeDays: 5,
            eligible: true,
            matchStatus: "EXACT",
          },
        ],
        policy: { currency: "AED", allowSplitFulfilment: true, allowSurplusPurchases: false },
        now,
      });

      expect(solved.feasible).toBe(true);
      expect(solved.lines.find((s) => s.enquiryItemId === items[0].id)?.offerId).toBe("off-l1-exact");
      expect(solved.totalMinor).toBe(toMinor(4100));

      // Verify EQUIVALENT-only offer for a mandatory-brand line is infeasible
      const equivOnly = solveDeliveredBasket({
        lines: [{ enquiryItemId: items[0].id, lineNo: 1, quantity: 10, currency: "AED", mandatoryBrand: "AlfaValve" }],
        offers: [{
          id: "off-l1-equiv",
          enquiryItemId: items[0].id,
          supplierId: supMulti.id,
          supplierName: supMulti.name,
          unitPriceMinor: toMinor(80),
          currency: "AED",
          priceBasis: "DELIVERED",
          leadTimeDays: 5,
          eligible: true,
          matchStatus: "EQUIVALENT",
        }],
        policy: { currency: "AED", allowSplitFulfilment: true, allowSurplusPurchases: false },
        now,
      });
      expect(equivOnly.feasible).toBe(false);
      expect(equivOnly.uncoveredLines[0]?.reason).toContain("Mandatory manufacturer/brand (AlfaValve)");

      const quote = await db.customerQuotation.create({
        data: {
          enquiryId: enquiry.id,
          quoteNumber: "QT-OGS-MFR-001",
          customerName: "OGS Buyer",
          currency: "AED",
          subtotal: 4100 * 1.15,
          total: 4100 * 1.15,
          status: "DRAFT",
        },
      });
      expect(quote.enquiryId).toBe(enquiry.id);
      expect(extractEvidencedLineIdentity("Generic bolt M10", "Generic bolt M10").brand).toBeNull();
    });
  });

  it("keeps OGS on LEGACY_ENQUIRY and never consolidates two separate enquiries", async () => {
    const org = await makeOgsOrg("indep");
    await runWithTenant({ organizationId: org.id, source: "test" }, async () => {
      const policy = await db.sourcingPolicy.create({ data: { organizationId: org.id } });
      expect(policy.sourcingMode).toBe("LEGACY_ENQUIRY");

      const [c1, c2] = await Promise.all([
        db.conversation.create({ data: { channel: "EMAIL", externalId: "enq-1-" + Date.now() } }),
        db.conversation.create({ data: { channel: "EMAIL", externalId: "enq-2-" + Date.now() } }),
      ]);
      const [e1, e2] = await Promise.all([
        db.enquiry.create({ data: { publicRef: "ENQ-IND-1", channel: "EMAIL", conversationId: c1.id, rawText: "Item A 5 pcs", classification: "RFQ", status: "READY" } }),
        db.enquiry.create({ data: { publicRef: "ENQ-IND-2", channel: "EMAIL", conversationId: c2.id, rawText: "Item A 5 pcs", classification: "RFQ", status: "READY" } }),
      ]);

      const [plan1, plan2] = await Promise.all([
        db.sourcingOutreachPlan.create({ data: { enquiryId: e1.id, version: 1, policyVersion: policy.version, status: "COLLECTING", planJson: "{}", hash: sha256("p1") } }),
        db.sourcingOutreachPlan.create({ data: { enquiryId: e2.id, version: 1, policyVersion: policy.version, status: "COLLECTING", planJson: "{}", hash: sha256("p2") } }),
      ]);
      const [q1, q2] = await Promise.all([
        db.customerQuotation.create({ data: { enquiryId: e1.id, quoteNumber: "QT-IND-1", customerName: "OGS Buyer", currency: "AED", subtotal: 500, total: 500, status: "DRAFT" } }),
        db.customerQuotation.create({ data: { enquiryId: e2.id, quoteNumber: "QT-IND-2", customerName: "OGS Buyer", currency: "AED", subtotal: 500, total: 500, status: "DRAFT" } }),
      ]);
      const [a1, a2] = await Promise.all([
        db.approval.create({ data: { enquiryId: e1.id, type: "CUSTOMER_QUOTATION", entityType: "CustomerQuotation", entityId: q1.id, status: "PENDING" } }),
        db.approval.create({ data: { enquiryId: e2.id, type: "CUSTOMER_QUOTATION", entityType: "CustomerQuotation", entityId: q2.id, status: "PENDING" } }),
      ]);

      expect(e1.id).not.toBe(e2.id);
      expect(e1.conversationId).not.toBe(e2.conversationId);
      expect(plan1.enquiryId).toBe(e1.id);
      expect(plan2.enquiryId).toBe(e2.id);
      expect(q1.enquiryId).toBe(e1.id);
      expect(q2.enquiryId).toBe(e2.id);
      expect(a1.enquiryId).toBe(e1.id);
      expect(a2.enquiryId).toBe(e2.id);
    });
  });

  it("meters only unique genuine DEMAND enquiries idempotently", async () => {
    const org = await makeOgsOrg("meter");
    await runWithTenant({ organizationId: org.id, source: "test" }, async () => {
      const e1 = await db.enquiry.create({
        data: { publicRef: "ENQ-MTR-1", channel: "EMAIL", rawText: "Demand 1", classification: "RFQ", status: "NEW" },
      });
      const e2 = await db.enquiry.create({
        data: { publicRef: "ENQ-MTR-2", channel: "EMAIL", rawText: "Demand 2", classification: "RFQ", status: "NEW" },
      });

      const first = await recordBillableEnquiryUsage({ enquiryId: e1.id, publicRef: e1.publicRef, channel: "EMAIL", classification: "DEMAND" });
      expect(first).toMatchObject({ billed: true, created: true });

      const repeat = await recordBillableEnquiryUsage({ enquiryId: e1.id, publicRef: e1.publicRef, channel: "EMAIL", classification: "DEMAND" });
      expect(repeat).toMatchObject({ billed: true, created: false });

      expect(await recordBillableEnquiryUsage({ enquiryId: e2.id, publicRef: e2.publicRef, channel: "EMAIL", isSupplierReply: true })).toMatchObject({ billed: false, reason: "SUPPLIER_REPLY" });
      expect(await recordBillableEnquiryUsage({ enquiryId: e2.id, publicRef: e2.publicRef, channel: "EMAIL", isDuplicate: true })).toMatchObject({ billed: false, reason: "DUPLICATE" });
      expect(await recordBillableEnquiryUsage({ enquiryId: e2.id, publicRef: e2.publicRef, channel: "EMAIL", isNegotiation: true })).toMatchObject({ billed: false, reason: "NEGOTIATION" });
      expect(await recordBillableEnquiryUsage({ enquiryId: e2.id, publicRef: e2.publicRef, channel: "EMAIL", isFollowUp: true })).toMatchObject({ billed: false, reason: "FOLLOW_UP" });
      expect(await recordBillableEnquiryUsage({ enquiryId: e2.id, publicRef: e2.publicRef, channel: "EMAIL", isClarification: true })).toMatchObject({ billed: false, reason: "CLARIFICATION" });
      expect(await recordBillableEnquiryUsage({ enquiryId: e2.id, publicRef: e2.publicRef, channel: "EMAIL", isRetry: true })).toMatchObject({ billed: false, reason: "RETRY" });
      expect(await recordBillableEnquiryUsage({ enquiryId: e2.id, publicRef: e2.publicRef, channel: "EMAIL", classification: "NON_DEMAND" })).toMatchObject({ billed: false });

      const now = new Date();
      const range = { gte: new Date(now.getTime() - 60_000), lt: new Date(now.getTime() + 60_000) };
      expect(await countBillableEnquiries(range)).toBe(1);

      const second = await recordBillableEnquiryUsage({ enquiryId: e2.id, publicRef: e2.publicRef, channel: "EMAIL", classification: "RFQ" });
      expect(second).toMatchObject({ billed: true, created: true });
      expect(await countBillableEnquiries(range)).toBe(2);
    });
  });
});
