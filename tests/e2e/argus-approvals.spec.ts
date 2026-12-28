import { test, expect, type Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { PrismaClient } from "@prisma/client";
import { requireE2eDatabaseUrl } from "./e2e-database";

const fixture={orgId:"org_mfbmt",runId:"HISTORICAL-QA", email:"owner@mfbmt.local",password:"ChangeMe123!",staff:{email:"staff@mfbmt.local",password:"ChangeMe123!"}};

async function login(page: Page, account: { email: string; password: string }) {
  await page.goto("/login");
  await page.waitForLoadState("networkidle");
  await page.fill("#email", account.email);
  await page.fill("#password", account.password);
  await Promise.all([
    page.waitForURL((url) => !url.pathname.startsWith("/login"), { timeout: 30_000 }),
    page.getByRole("button", { name: "Sign in" }).click(),
  ]);
  await page.waitForLoadState("networkidle");
}

test.describe("Argus approvals experience", () => {
  test("owner sees separate commercial approval sections, historical previews and blocked historical bulk actions; staff is restricted", async ({ page, isMobile }) => {
    test.setTimeout(180_000);
    const db = new PrismaClient({ datasources: { db: { url: requireE2eDatabaseUrl() } } });
    let approvalId = "";
    let excludedId = "";
    let exactPdfHash = "";
    try {
      const quotation = await db.customerQuotation.findFirst({
        where: { organizationId: fixture.orgId },
        include: { items: { orderBy: { id: "asc" } } },
        orderBy: { createdAt: "desc" },
      });
      if (!quotation) throw new Error("Fixture quotation not found.");
      await db.approval.deleteMany({ where: { organizationId: fixture.orgId, type: "CUSTOMER_QUOTATION", entityId: { in: [quotation.id, `${quotation.id}-excluded`] } } });
      const customer = await db.customer.findFirst({ where: { organizationId: fixture.orgId } });
      const payload = {
        category: "CUSTOMER_QUOTATION",
        quotationId: quotation.id,
        quoteNumber: quotation.quoteNumber,
        version: quotation.version,
        customerName: quotation.customerName,
        enquiryRef: `ENQ-${fixture.runId}`,
        itemCount: quotation.items.length,
        recommendedSellingPrice: Number(quotation.total),
        internalPurchasingCost: quotation.internalCostTotal == null ? null : Number(quotation.internalCostTotal),
        expectedGrossProfit: quotation.internalCostTotal == null ? null : Number(quotation.total) - Number(quotation.internalCostTotal),
        grossMarginPct: 22.5,
        delivery: quotation.deliveryTerms ?? "Delivered",
        validity: quotation.validityDate?.toISOString() ?? null,
        currency: quotation.currency,
        recipient: quotation.customerEmail,
        sender: "sales@argus.example",
        attachmentFilename: `${quotation.quoteNumber}.pdf`,
        warnings: [],
        items: quotation.items.map((item) => ({
          description: item.description,
          quantity: item.quantity,
          unit: item.unit,
          unitPrice: Number(item.unitPrice ?? 0),
          costPrice: item.costPrice == null ? null : Number(item.costPrice),
          lineTotal: Number(item.lineTotal ?? 0),
          leadTimeDays: item.leadTimeDays,
        })),
      };
      // This is a genuinely version-bound preview of an old sample quotation,
      // not a native procurement decision. The missing active-case proof still
      // prohibits release, independently of this exact document hash.
      const proof = JSON.parse(execFileSync(process.execPath, ["node_modules/tsx/dist/cli.mjs", "tests/e2e/fixture-bound-preview.ts", quotation.id], { encoding: "utf8", env: { ...process.env, NODE_OPTIONS: (process.env.NODE_OPTIONS ?? "") + " --conditions=react-server" } })) as { pdfHash: string; contentHash: string };
      exactPdfHash = proof.pdfHash;
      const exactContentHash = proof.contentHash;
      const created = await db.approval.create({
        data: {
          organizationId: fixture.orgId,
          type: "CUSTOMER_QUOTATION",
          entityType: "CustomerQuotation",
          entityId: quotation.id,
          enquiryId: quotation.enquiryId,
          category: "CUSTOMER_QUOTATION",
          status: "PENDING",
          requestedBy: "SYSTEM",
          contentHash: exactContentHash,
          boundMailboxRole: "SALES",
          boundRecipient: quotation.customerEmail,
          boundSender: "sales@argus.example",
          documentVersion: `v${quotation.version}`,
          payloadJson: JSON.stringify(payload),
        },
      });
      approvalId = created.id;
      const blocked = await db.approval.create({
        data: {
          organizationId: fixture.orgId,
          type: "CUSTOMER_QUOTATION",
          entityType: "CustomerQuotation",
          entityId: `${quotation.id}-excluded`,
          enquiryId: quotation.enquiryId,
          category: "CUSTOMER_QUOTATION",
          status: "PENDING",
          requestedBy: "SYSTEM",
          contentHash: "e2e-excluded-hash",
          documentVersion: `v${quotation.version}`,
          boundMailboxRole: "SALES",
          boundRecipient: quotation.customerEmail,
          boundSender: "sales@argus.example",
          payloadJson: JSON.stringify({ ...payload, quoteNumber: `${quotation.quoteNumber}-B`, warnings: ["2 line(s) have no price."] }),
        },
      });
      excludedId = blocked.id;
      void customer;
    } finally {
      await db.$disconnect();
    }

    await login(page, fixture);
    await page.goto("/");
    const decisionStatus = page.getByRole("region", { name: "Procurement status" });
    await expect(decisionStatus.getByRole("heading", { name: "Needs your decision and current work" })).toBeVisible();
    await expect(decisionStatus.getByRole("link", { name: "Customer quotations awaiting approval 0" })).toBeVisible();
    await expect(decisionStatus.getByRole("link", { name: "Supplier purchases awaiting approval 0" })).toBeVisible();
    await expect(decisionStatus.getByRole("link", { name: /Active enquiries/ })).toBeVisible();
    await expect(decisionStatus.getByRole("link", { name: /Cases held for attention/ })).toBeVisible();
    await expect(decisionStatus.getByText("A waiting enquiry is not an owner problem.", { exact: false })).toBeVisible();

    const primaryNav = page.locator('nav[aria-label="Main"]').first();
    if (!isMobile) {
      const navLinks = primaryNav.locator("a");
      const hrefs = await navLinks.evaluateAll((elements) => elements.map((element) => element.getAttribute("href")));
      expect(hrefs.indexOf("/approvals")).toBeGreaterThan(hrefs.indexOf("/enquiries"));
      expect(hrefs.indexOf("/approvals")).toBeLessThan(hrefs.indexOf("/orders"));
      const approvalsLink = primaryNav.locator('a[href="/approvals"]');
      await expect(approvalsLink).toBeVisible();
      await expect(approvalsLink).toContainText("Approvals");
      // Historical records must not inflate the current pending decision count.
      await expect(approvalsLink.getByTestId("approvals-pending-count")).toHaveCount(0);
    }

    await page.goto("/approvals");
    await expect(page.getByRole("heading", { name: "Approvals", exact: true })).toBeVisible();
    for (const section of ["Customer quotations", "Supplier purchases"]) {
      await expect(page.getByRole("heading", { name: `${section} (0)`, exact: true })).toBeVisible();
    }
    await expect(page.getByText(/Approving a quotation never authorises a supplier purchase/)).toBeVisible();
    // Accounting and exception categories are intentionally collapsed by default.
    await page.getByText(/Other accounting and exceptional decisions/).click();
    for (const section of ["Customer invoices", "Exceptions"]) {
      await expect(page.getByRole("heading", { name: `${section} (0)`, exact: true })).toBeVisible();
    }
    await expect(page.getByRole("heading", { name: "History" })).toBeVisible();
    // Old approval rows without native source/version receipts are excluded
    // entirely from pending/bulk decisions but their linked evidence remains.
    await page.getByText("Held, expired or previous-workflow approval records", { exact: true }).click();
    const held = page.locator("details").filter({ has: page.getByText("Held, expired or previous-workflow approval records", { exact: true }) });
    await expect(held.locator(`a[href="/approvals/${approvalId}"]`)).toBeVisible();
    await expect(held.locator(`a[href="/approvals/${excludedId}"]`)).toBeVisible();
    await expect(page.locator(`input[type="checkbox"][aria-label="Select approval ${approvalId}"]`)).toHaveCount(0);
    await expect(page.locator(`input[type="checkbox"][aria-label="Select approval ${excludedId}"]`)).toHaveCount(0);
    await expect(held.getByText(/previous procurement workflow is retired/i).first()).toBeVisible();
    // Secure PDF preview returns exact document bytes.
    const preview = await page.context().request.get(`/api/approvals/${approvalId}/preview`);
    expect(preview.status()).toBe(200);
    expect(preview.headers()["content-type"]).toContain("application/pdf");
    const body = Buffer.from(await preview.body());
    expect(body.subarray(0, 4).toString()).toBe("%PDF");
    const { createHash } = await import("node:crypto");
    expect(createHash("sha256").update(body).digest("hex")).toBe(exactPdfHash.toLowerCase());
    for (const suffix of ["", "?format=email"]) {
      const stalePreview = await page.context().request.get(`/api/approvals/${excludedId}/preview${suffix}`);
      expect(stalePreview.status()).toBe(409);
    }
    const emailPreview = await page.context().request.get(`/api/approvals/${approvalId}/preview?format=email`);
    expect(emailPreview.status()).toBe(200);
    expect(await emailPreview.text()).toContain("To:");

    // Detail page shows commercial breakdown, evidence/preview links and Approve & Send.
    await page.goto(`/approvals/${approvalId}`);
    await expect(page.getByRole("heading", { name: "Customer quotation approval" })).toBeVisible();
    await expect(page.getByText("Recommended selling price:").first()).toBeVisible();
    await expect(page.getByText("Expected gross profit:").first()).toBeVisible();
    await expect(page.getByText("Gross margin:").first()).toBeVisible();
    await expect(page.getByText("Expandable item prices").first()).toBeVisible();
    await expect(page.getByRole("button", { name: "Approve & Send" })).toHaveCount(0);
    await expect(page.getByText(/previous procurement workflow is retired/i).first()).toBeVisible();
    await expect(page.getByRole("link", { name: "Open PDF preview" })).toBeVisible();
    await expect(page.getByRole("link", { name: "Open email preview" })).toBeVisible();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow).toBeLessThanOrEqual(2);

    if (fixture.staff) {
      await page.context().clearCookies();
      await login(page, fixture.staff);
      await page.goto("/approvals");
      await expect(page.getByRole("heading", { name: "Approvals", exact: true })).toHaveCount(0);
      await expect(page.locator('a[href="/approvals"]')).toHaveCount(0);
      const denied=await page.context().request.get(`/api/approvals/${approvalId}/preview`);
      expect(denied.status()).toBe(403);
    }
  });
});
