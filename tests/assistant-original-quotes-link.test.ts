import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";

let db: any;
let rawDb: any;
let runWithTenant: any;

const suffix = randomUUID().replace(/-/g, "").slice(0, 8).toUpperCase();
const publicRef = `ENQ-SENT-SCHEDULE-${suffix}`;
const orgId = "org_mfbmt";
let enquiryId = "";
let itemId = "";
const replyIds: string[] = [];

beforeAll(async () => {
  ({ db } = await import("../src/lib/db"));
  ({ rawDb } = await import("../src/lib/db-base"));
  ({ runWithTenant } = await import("../src/lib/tenant"));

  await runWithTenant({ organizationId: orgId, source: "test" }, async () => {
    const enquiry = await db.enquiry.create({
      data: {
        organizationId: orgId,
        publicRef,
        channel: "MANUAL",
        rawText: "Original quotes and timeline regression",
        customerName: "Schedule Buyer",
        currency: "AED",
        status: "SOURCING",
      },
    });
    enquiryId = enquiry.id;
    const item = await db.enquiryItem.create({
      data: {
        organizationId: orgId,
        enquiryId: enquiry.id,
        description: "Ball valve 2 inch SS316 Class 150",
        category: "Valves",
        quantity: 10,
        unit: "pcs",
        quantityToSource: 10,
        missingFields: "[]",
        reviewStatus: "CONFIRMED",
      },
    });
    itemId = item.id;

    await db.buyerOffer.create({
      data: {
        organizationId: orgId,
        enquiryId: enquiry.id,
        enquiryItemId: item.id,
        supplierName: "Buyer",
        scope: "Ball valve 2 inch SS316 Class 150",
        quantity: 10,
        quantityUnit: "pcs",
        price: 10000,
        currency: "AED",
        source: "BUYER",
      },
    });

    const provenances = ["FIRST_SUPPLIER_QUOTE", "SAME_SUPPLIER_REVISION", "INDEPENDENT_ALTERNATIVE"] as const;
    const labels = ["Original supplier", "Revised supplier", "Independent supplier"] as const;
    for (let index = 0; index < provenances.length; index += 1) {
      const reply = await db.supplierEmailReply.create({
        data: {
          organizationId: orgId,
          externalMessageId: `assistant-quotes-reply-${suffix}-${index}`,
          provider: "GMAIL",
          fromAddress: `supplier${index}@supplier.example`,
          subject: `Source reply ${index + 1}`,
          bodySummary: `Source reply body ${index + 1}`,
          matchingStatus: "MATCHED",
          reviewStatus: "REVIEWED",
        },
      });
      replyIds.push(reply.id);
      await db.supplierOffer.create({
        data: {
          organizationId: orgId,
          enquiryItemId: item.id,
          supplierId: null,
          supplierName: labels[index],
          productTitle: "Ball valve 2 inch SS316 Class 150",
          matchStatus: "EXACT",
          unitPrice: 9000 + index * 500,
          currency: "AED",
          status: "QUOTE_RECEIVED",
          sourceType: "SUPPLIER_QUOTE",
          offerSource: index === 1 ? "NEGOTIATED" : "INDEPENDENT",
          evidenceJson: JSON.stringify({ provenance: provenances[index], supplierReplyId: reply.id }),
        },
      });
    }
  });
});

afterAll(async () => {
  if (!db) return;
  await runWithTenant({ organizationId: orgId, source: "test" }, async () => {
    await db.supplierOffer.deleteMany({ where: { enquiryItemId: itemId } });
    await db.buyerOffer.deleteMany({ where: { enquiryId } });
    await db.supplierEmailReply.deleteMany({ where: { organizationId: orgId, id: { in: replyIds } } });
    await db.enquiryItem.deleteMany({ where: { enquiryId } });
    await db.enquiry.deleteMany({ where: { publicRef } });
  });
  await rawDb.$disconnect();
});

describe("Assistant original quotes and timeline link", () => {
  it("points at the selected purchase evidence timeline", async () => {
    const { buildProcurementBrief } = await import("../src/lib/assistant/procurementBrief");
    const brief = await runWithTenant({ organizationId: orgId, source: "test" }, () =>
      buildProcurementBrief(orgId),
    );
    const item = [...brief.attention, ...brief.progress].find((row: any) => row.enquiryId === enquiryId);
    expect(item).toBeTruthy();
    expect(item.links.quotes).toBe(`/enquiries/${enquiryId}#evidence-timeline`);

    const replies = await runWithTenant({ organizationId: orgId, source: "test" }, () =>
      db.supplierEmailReply.findMany({ where: { id: { in: replyIds }, organizationId: orgId } }),
    );
    expect(replies).toHaveLength(3);
  });
});
