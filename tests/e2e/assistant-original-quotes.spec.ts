process.env.DEMO_MODE = process.env.DEMO_MODE ?? "true";
import { test, expect, type Page } from "@playwright/test";
import { applyE2eDatabaseTarget } from "./e2e-database";

let db: any;
let runWithTenant: any;
const stamp = Date.now();
const publicRef = `ENQ-ASSISTANT-QUOTES-${stamp}`;
const fixturePrefix = `assistant-quotes-e2e-${stamp}-`;

test.beforeAll(async () => {
  applyE2eDatabaseTarget();
  ({ db } = await import("../../src/lib/db"));
  ({ runWithTenant } = await import("../../src/lib/tenant"));

  await runWithTenant({ organizationId: "org_mfbmt", source: "test" }, async () => {
    const enquiry = await db.enquiry.create({
      data: {
        organizationId: "org_mfbmt",
        publicRef,
        channel: "MANUAL",
        rawText: "Assistant quotes and timeline regression",
        customerName: "Schedule Buyer",
        currency: "AED",
        status: "SOURCING",
      },
    });
    const item = await db.enquiryItem.create({
      data: {
        organizationId: "org_mfbmt",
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

    await db.buyerOffer.create({
      data: {
        organizationId: "org_mfbmt",
        enquiryId: enquiry.id,
        enquiryItemId: item.id,
        supplierName: "Buyer",
        scope: "Ball valve 2 inch SS316 Class 150",
        quantity: 10,
        quantityUnit: "pcs",
        price: 100,
        currency: "AED",
        source: "BUYER",
      },
    });

    const bodies = [
      "Original supplier reply body 120",
      "Revised supplier reply body 110",
      "Independent supplier reply body 105",
    ];
    const replyIds: string[] = [];
    const originalSupplier = await db.supplier.create({
      data: { organizationId: "org_mfbmt", name: `Original supplier ${stamp}`, email: `original-${stamp}@supplier.example`, status: "ACTIVE" },
    });
    const independentSupplier = await db.supplier.create({
      data: { organizationId: "org_mfbmt", name: `Independent supplier ${stamp}`, email: `independent-${stamp}@supplier.example`, status: "ACTIVE" },
    });
    const suppliers = [originalSupplier, originalSupplier, independentSupplier];
    for (let index = 0; index < bodies.length; index += 1) {
      const quote = await db.supplierQuote.create({
        data: {
          organizationId: "org_mfbmt",
          enquiryItemId: item.id,
          supplierId: suppliers[index].id,
          token: `${fixturePrefix}${index}`,
          expiresAt: new Date(stamp + 24 * 60 * 60 * 1000),
          status: "RESPONDED",
          subject: `RFQ source ${index + 1}`,
          sentTo: suppliers[index].email,
        },
      });
      const reply = await db.supplierEmailReply.create({
        data: {
          organizationId: "org_mfbmt",
          externalMessageId: `${fixturePrefix}${index}`,
          provider: "GMAIL",
          fromAddress: suppliers[index].email,
          subject: `Source reply ${index + 1}`,
          bodySummary: bodies[index],
          matchingStatus: "MATCHED",
          reviewStatus: "REVIEWED",
          supplierQuoteId: quote.id,
        },
      });
      replyIds.push(reply.id);
    }

    const original = await db.supplierOffer.create({
      data: {
        organizationId: "org_mfbmt",
        enquiryItemId: item.id,
        supplierName: "Original supplier",
        productTitle: "Ball valve 2 inch SS316 Class 150",
        matchStatus: "EXACT",
        unitPrice: 120,
        currency: "AED",
        status: "QUOTE_RECEIVED",
        sourceType: "SUPPLIER_QUOTE",
        offerSource: "INDEPENDENT",
        evidenceJson: JSON.stringify({ provenance: "INDEPENDENT_ALTERNATIVE", supplierReplyId: replyIds[0] }),
      },
    });

    await db.supplierOffer.create({
      data: {
        organizationId: "org_mfbmt",
        enquiryItemId: item.id,
        supplierName: "Original supplier",
        productTitle: "Ball valve 2 inch SS316 Class 150",
        matchStatus: "EXACT",
        unitPrice: 110,
        currency: "AED",
        status: "QUOTE_RECEIVED",
        sourceType: "SUPPLIER_QUOTE",
        offerSource: "NEGOTIATED",
        parentOfferId: original.id,
        evidenceJson: JSON.stringify({
          provenance: "SAME_SUPPLIER_REVISION",
          supplierReplyId: replyIds[1],
          revisedFromOfferId: original.id,
        }),
      },
    });

    const independent = await db.supplierOffer.create({
      data: {
        organizationId: "org_mfbmt",
        enquiryItemId: item.id,
        supplierName: "Independent supplier",
        productTitle: "Ball valve 2 inch SS316 Class 150",
        matchStatus: "EXACT",
        unitPrice: 105,
        currency: "AED",
        status: "QUOTE_RECEIVED",
        sourceType: "SUPPLIER_QUOTE",
        offerSource: "INDEPENDENT",
        evidenceJson: JSON.stringify({ provenance: "INDEPENDENT_ALTERNATIVE", supplierReplyId: replyIds[2] }),
      },
    });

    const buyerOffer = await db.buyerOffer.findFirst({ where: { enquiryId: enquiry.id } });
    const comparison = await db.priceComparison.create({
      data: {
        organizationId: "org_mfbmt",
        enquiryId: enquiry.id,
        enquiryItemId: item.id,
        buyerOfferId: buyerOffer?.id,
        independentOfferId: independent.id,
        status: "COMPARABLE",
      },
    });
    await db.decisionPackage.create({
      data: {
        organizationId: "org_mfbmt",
        enquiryId: enquiry.id,
        comparisonId: comparison.id,
        status: "PENDING",
      },
    });
  });
});

test.afterAll(async () => {
  if (!db) return;
  await runWithTenant({ organizationId: "org_mfbmt", source: "test" }, async () => {
    const enquiry = await db.enquiry.findUnique({ where: { organizationId_publicRef: { organizationId: "org_mfbmt", publicRef } } });
    if (!enquiry) return;
    const items = await db.enquiryItem.findMany({ where: { enquiryId: enquiry.id }, select: { id: true } });
    const itemIds = items.map((item: any) => item.id);
    await db.decisionPackage.deleteMany({ where: { enquiryId: enquiry.id } });
    await db.priceComparison.deleteMany({ where: { enquiryId: enquiry.id } });
    await db.supplierOffer.deleteMany({ where: { enquiryItemId: { in: itemIds } } });
    await db.buyerOffer.deleteMany({ where: { enquiryId: enquiry.id } });
    await db.supplierEmailReply.deleteMany({ where: { organizationId: "org_mfbmt", externalMessageId: { startsWith: fixturePrefix } } });
    await db.supplierQuote.deleteMany({ where: { enquiryItemId: { in: itemIds } } });
    await db.supplier.deleteMany({ where: { email: { in: [`original-${stamp}@supplier.example`, `independent-${stamp}@supplier.example`] } } });
    await db.enquiryItem.deleteMany({ where: { enquiryId: enquiry.id } });
    await db.enquiry.deleteMany({ where: { publicRef } });
  });
  await db.$disconnect();
});

async function login(page: Page) {
  await page.goto("/login");
  await page.fill("#email", "owner@mfbmt.local");
  await page.fill("#password", "ChangeMe123!");
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL("/");
}

test("Assistant original quotes link opens the evidence timeline with all source replies", async ({ page }) => {
  await login(page);
  await page.goto("/assistant");
  const card = page.locator("article").filter({ hasText: publicRef });
  await expect(card).toBeVisible();
  await card.getByRole("link", { name: "Original quotes and timeline" }).click();
  await expect(page).toHaveURL(/#evidence-timeline$/);
  const originalRow = page.locator("li").filter({ hasText: "Original supplier quote (original quote)" });
  await expect(originalRow).toContainText("AED 120.00");
  await expect(originalRow).toContainText("Original supplier reply body 120");
  const revisedRow = page.locator("li").filter({ hasText: "Revised supplier quote (revised quote)" });
  await expect(revisedRow).toContainText("AED 110.00");
  await expect(revisedRow).toContainText("Revised supplier reply body 110");
  const independentRow = page.locator("li").filter({ hasText: "Independent supplier quote (independent quote)" });
  await expect(independentRow).toContainText("AED 105.00");
  await expect(independentRow).toContainText("Independent supplier reply body 105");
  const buyerRow = page.locator("li").filter({ hasText: "Buyer target (buyer target price)" });
  await expect(buyerRow).toContainText("AED 100.00");
});
