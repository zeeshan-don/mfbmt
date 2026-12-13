process.env.DEMO_MODE = process.env.DEMO_MODE ?? "true";
import { test, expect, type Page } from "@playwright/test";
import { applyE2eDatabaseTarget } from "./e2e-database";

let db: any;
const stamp = Date.now();
const ref = `ENQ-BRIEF-${stamp}`;
let readyEnquiryId = "";
let readyPackageId = "";
let progressEnquiryId = "";
let negotiationEnquiryId = "";
let missingEnquiryId = "";

test.beforeAll(async () => {
  applyE2eDatabaseTarget();
  ({ db } = await import("../../src/lib/db"));
  const { runWithTenant } = await import("../../src/lib/tenant");
  await runWithTenant({ organizationId: "org_mfbmt", source: "test" }, async () => {
    const supplier = await db.supplier.create({
      data: { name: "Brief Supplier", email: `brief-${stamp}@supplier.example`, status: "ACTIVE" },
    });

    const ready = await db.enquiry.create({
      data: {
        organizationId: "org_mfbmt",
        publicRef: ref,
        channel: "MANUAL",
        rawText: "Valve package for owner brief",
        customerName: "Brief Buyer",
        currency: "AED",
        status: "SOURCING",
      },
    });
    readyEnquiryId = ready.id;
    const readyItem = await db.enquiryItem.create({
      data: {
        organizationId: "org_mfbmt",
        enquiryId: ready.id,
        description: "Valve package",
        quantity: 10,
        unit: "pcs",
        quantityToSource: 10,
      },
    });
    const buyer = await db.buyerOffer.create({
      data: {
        organizationId: "org_mfbmt",
        enquiryId: ready.id,
        enquiryItemId: readyItem.id,
        supplierName: "Buyer benchmark",
        price: 100000,
        currency: "AED",
        quantity: 10,
        quantityUnit: "pcs",
        scope: "Valve package",
        termsJson: JSON.stringify({ priceBasis: "DELIVERED" }),
      },
    });
    const independent = await db.supplierOffer.create({
      data: {
        organizationId: "org_mfbmt",
        enquiryItemId: readyItem.id,
        supplierId: supplier.id,
        supplierName: supplier.name,
        productTitle: "Valve package",
        unitPrice: 75000,
        currency: "AED",
        procurementQuantity: 10,
        offerSource: "INDEPENDENT",
        sourceType: "SUPPLIER_QUOTE",
        isEligible: true,
        verificationStatus: "VERIFIED",
        evidenceJson: JSON.stringify({ priceBasis: "DELIVERED" }),
      },
    });
    const comparison = await db.priceComparison.create({
      data: {
        organizationId: "org_mfbmt",
        enquiryId: ready.id,
        enquiryItemId: readyItem.id,
        buyerOfferId: buyer.id,
        independentOfferId: independent.id,
        status: "COMPARABLE",
        differenceJson: JSON.stringify({ difference: -25000, currency: "AED" }),
        missingJson: "[]",
        differencesJson: "[]",
      },
    });
    const pkg = await db.decisionPackage.create({
      data: {
        organizationId: "org_mfbmt",
        enquiryId: ready.id,
        comparisonId: comparison.id,
        status: "PENDING",
        snapshotJson: JSON.stringify({
          buyerOfferId: buyer.id,
          buyerOfferVersion: buyer.version,
          independentOfferId: independent.id,
          independentOfferVersion: independent.version,
          comparisonUpdatedAt: comparison.updatedAt.toISOString(),
        }),
      },
    });
    readyPackageId = pkg.id;

    const progress = await db.enquiry.create({
      data: {
        organizationId: "org_mfbmt",
        publicRef: `${ref}-P`,
        channel: "MANUAL",
        rawText: "Waiting purchase",
        customerName: "Waiting Buyer",
        currency: "AED",
        status: "SOURCING",
      },
    });
    progressEnquiryId = progress.id;
    const progressItem = await db.enquiryItem.create({
      data: { organizationId: "org_mfbmt", enquiryId: progress.id, description: "Gate valve", quantity: 2, unit: "pcs" },
    });
    await db.supplierQuote.create({
      data: {
        organizationId: "org_mfbmt",
        supplierId: supplier.id,
        enquiryItemId: progressItem.id,
        token: `brief-${stamp}-quote`,
        status: "SENT",
        expiresAt: new Date(Date.now() + 86400000),
        subject: `Quotation request ${progress.publicRef}`,
        messageBody: "Please quote.",
        sentTo: supplier.email,
        channel: "email",
        sentAt: new Date(),
        providerThreadId: `thread-brief-${stamp}`,
        items: { create: [{ organizationId: "org_mfbmt", description: "Gate valve", quantity: 2, unit: "pcs" }] },
      },
    });

    const negotiation = await db.enquiry.create({
      data: {
        organizationId: "org_mfbmt",
        publicRef: `${ref}-N`,
        channel: "MANUAL",
        rawText: "Negotiated purchase",
        customerName: "Negotiation Buyer",
        currency: "AED",
        status: "SOURCING",
      },
    });
    negotiationEnquiryId = negotiation.id;
    const negotiationItem = await db.enquiryItem.create({
      data: { organizationId: "org_mfbmt", enquiryId: negotiation.id, description: "Butterfly valve", quantity: 4, unit: "pcs" },
    });
    const sourceQuote = await db.supplierQuote.create({
      data: {
        organizationId: "org_mfbmt",
        supplierId: supplier.id,
        enquiryItemId: negotiationItem.id,
        token: `brief-${stamp}-source`,
        status: "SENT",
        expiresAt: new Date(Date.now() + 86400000),
        subject: `Quotation request ${negotiation.publicRef}`,
        messageBody: "Please quote.",
        sentTo: supplier.email,
        channel: "email",
        sentAt: new Date(),
        providerThreadId: `thread-brief-${stamp}-n`,
        items: {
          create: [{ organizationId: "org_mfbmt", description: "Butterfly valve", quantity: 4, unit: "pcs", unitPrice: 12000, currency: "AED" }],
        },
      },
      include: { items: true },
    });
    const negotiationQuote = await db.supplierQuote.create({
      data: {
        organizationId: "org_mfbmt",
        kind: "NEGOTIATION_COUNTEROFFER",
        supplierId: supplier.id,
        enquiryItemId: negotiationItem.id,
        sourceQuoteId: sourceQuote.id,
        token: `brief-${stamp}-neg`,
        status: "RESPONDED",
        expiresAt: new Date(Date.now() + 86400000),
        subject: `Re: Quotation request ${negotiation.publicRef}`,
        messageBody: "Please improve.",
        sentTo: supplier.email,
        channel: "email",
        sentAt: new Date(),
        respondedAt: new Date(),
        providerThreadId: `thread-brief-${stamp}-n`,
        items: {
          create: [{ organizationId: "org_mfbmt", description: "Butterfly valve", quantity: 4, unit: "pcs", unitPrice: 11000, currency: "AED" }],
        },
      },
      include: { items: true },
    });
    await db.supplierOffer.create({
      data: {
        organizationId: "org_mfbmt",
        enquiryItemId: negotiationItem.id,
        supplierId: supplier.id,
        supplierName: supplier.name,
        productTitle: "Butterfly valve",
        unitPrice: 11000,
        currency: "AED",
        quantityAvailable: 4,
        offerSource: "INDEPENDENT",
        sourceType: "SUPPLIER_QUOTE",
        isEligible: true,
        verificationStatus: "VERIFIED",
        quoteItemId: negotiationQuote.items[0].id,
        evidenceJson: JSON.stringify({ priceBasis: "DELIVERED" }),
      },
    });

    const missing = await db.enquiry.create({
      data: {
        organizationId: "org_mfbmt",
        publicRef: `${ref}-M`,
        channel: "MANUAL",
        rawText: "Missing basis purchase",
        customerName: "Missing Buyer",
        currency: "AED",
        status: "SOURCING",
      },
    });
    missingEnquiryId = missing.id;
    const missingItem = await db.enquiryItem.create({
      data: { organizationId: "org_mfbmt", enquiryId: missing.id, description: "Ball valve", quantity: 3, unit: "pcs" },
    });
    const missingBuyer = await db.buyerOffer.create({
      data: {
        organizationId: "org_mfbmt",
        enquiryId: missing.id,
        enquiryItemId: missingItem.id,
        supplierName: "Buyer",
        price: 9000,
        currency: "AED",
        quantity: 3,
        quantityUnit: "pcs",
        scope: "Ball valve",
        termsJson: "{}",
      },
    });
    const missingIndependent = await db.supplierOffer.create({
      data: {
        organizationId: "org_mfbmt",
        enquiryItemId: missingItem.id,
        supplierId: supplier.id,
        supplierName: supplier.name,
        productTitle: "Ball valve",
        unitPrice: 8000,
        currency: "AED",
        procurementQuantity: 3,
        offerSource: "INDEPENDENT",
        sourceType: "SUPPLIER_QUOTE",
        isEligible: true,
        verificationStatus: "VERIFIED",
        evidenceJson: JSON.stringify({ priceBasis: "DELIVERED" }),
      },
    });
    const missingComparison = await db.priceComparison.create({
      data: {
        organizationId: "org_mfbmt",
        enquiryId: missing.id,
        enquiryItemId: missingItem.id,
        buyerOfferId: missingBuyer.id,
        independentOfferId: missingIndependent.id,
        status: "INSUFFICIENT",
        differenceJson: JSON.stringify({ difference: null, currency: "AED" }),
        missingJson: JSON.stringify(["Buyer offer price basis"]),
        differencesJson: "[]",
      },
    });
    await db.decisionPackage.create({
      data: {
        organizationId: "org_mfbmt",
        enquiryId: missing.id,
        comparisonId: missingComparison.id,
        status: "PENDING",
        snapshotJson: JSON.stringify({
          buyerOfferId: missingBuyer.id,
          buyerOfferVersion: missingBuyer.version,
          independentOfferId: missingIndependent.id,
          independentOfferVersion: missingIndependent.version,
          comparisonUpdatedAt: missingComparison.updatedAt.toISOString(),
        }),
      },
    });
  });
});

test.afterAll(async () => {
  if (!db) return;
  const { runWithTenant } = await import("../../src/lib/tenant");
  await runWithTenant({ organizationId: "org_mfbmt", source: "test" }, async () => {
    await db.enquiry.deleteMany({ where: { publicRef: { startsWith: ref } } });
    await db.supplier.deleteMany({ where: { email: { startsWith: `brief-${stamp}` } } });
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

test("owner sees one procurement brief and can decide", async ({ page }) => {
  await login(page);
  await page.goto("/assistant");
  await expect(page.getByRole("heading", { name: "What needs your attention" })).toBeVisible();
  await expect(page.getByText("Ready for your approval.")).toBeVisible();
  await expect(page.getByText(/comparable offer for AED 25,000\.00 less/)).toBeVisible();
  await expect(page.getByText("One detail is missing.")).toBeVisible();
  await expect(page.getByText(/I need the price basis/)).toBeVisible();
  await expect(page.getByText("The supplier revised the quote.")).toBeVisible();
  await expect(page.getByText(/AED 11,000\.00/).first()).toBeVisible();
  await page.screenshot({ path: "orchestrator-owner-desktop.png", fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: "orchestrator-owner-mobile.png", fullPage: true });
  await page.setViewportSize({ width: 1280, height: 720 });

  const readyCard = page.locator("article").filter({ has: page.getByRole("heading", { name: "Ready for your approval." }) });
  await readyCard.getByRole("button", { name: "Approve" }).first().click();
  await expect(page.getByText("Decision approved.")).toBeVisible();

  const saved = await db.decisionPackage.findUnique({ where: { id: readyPackageId } });
  expect(saved.status).toBe("APPROVED");
});
