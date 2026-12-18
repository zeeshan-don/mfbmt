import { test, expect, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { PrismaClient } from "@prisma/client";

const FIXTURE_PATH = path.join(process.cwd(), "tmp-verify", "argus-overnight", "visual-fixture.json");
type VisualFixture = {
  email: string;
  password: string;
  staff: { email: string; password: string } | null;
  enquiryId: string;
  orgId: string;
  runId: string;
};

function loadFixture(): VisualFixture {
  if (!fs.existsSync(FIXTURE_PATH)) throw new Error("Run the Argus unattended fixture suite first.");
  return JSON.parse(fs.readFileSync(FIXTURE_PATH, "utf8")) as VisualFixture;
}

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
  test("owner sees primary Approvals nav with live count, sections, bulk selection, previews, detail, dashboard summary and staff is restricted", async ({ page, isMobile }) => {
    test.setTimeout(180_000);
    const fixture = loadFixture();
    const db = new PrismaClient({ datasources: { db: { url: process.env.TEST_E2E_DATABASE_URL } } });
    let approvalId = "";
    let excludedId = "";
    try {
      const quotation = await db.customerQuotation.findFirst({
        where: { organizationId: fixture.orgId },
        include: { items: true },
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
          contentHash: "e2e-bound-hash",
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
    await expect(page.getByRole("heading", { name: "Today at a glance" })).toBeVisible();
    await expect(page.getByText("Customer enquiries").first()).toBeVisible();
    await expect(page.getByText("Quotations awaiting approval").first()).toBeVisible();
    await expect(page.getByText("Genuine exceptions").first()).toBeVisible();

    const primaryNav = page.locator('nav[aria-label="Main"]').first();
    if (!isMobile) {
      const navLinks = primaryNav.locator("a");
      const hrefs = await navLinks.evaluateAll((elements) => elements.map((element) => element.getAttribute("href")));
      expect(hrefs.indexOf("/approvals")).toBeGreaterThan(hrefs.indexOf("/enquiries"));
      expect(hrefs.indexOf("/approvals")).toBeLessThan(hrefs.indexOf("/orders"));
      const approvalsLink = primaryNav.locator('a[href="/approvals"]');
      await expect(approvalsLink).toBeVisible();
      await expect(approvalsLink).toContainText("Approvals");
      await expect(approvalsLink.locator('[data-testid="approvals-pending-count"], span').filter({ hasText: /^\d+$/ }).first()).toBeVisible();
    }

    await page.goto("/approvals");
    await expect(page.getByRole("heading", { name: "Approvals", exact: true })).toBeVisible();
    for (const section of ["Customer quotations", "Supplier purchases", "Customer invoices", "Exceptions"]) {
      await expect(page.getByText(section, { exact: false }).first()).toBeVisible();
    }
    await expect(page.getByRole("heading", { name: "History" })).toBeVisible();
    await expect(page.getByText("Recommended selling price:").first()).toBeVisible();
    await expect(page.getByText("Expected gross profit:").first()).toBeVisible();
    await expect(page.getByText("Gross margin:").first()).toBeVisible();
    await expect(page.getByText("Excluded from bulk:").first()).toBeVisible();

    // Expand item price breakdown and previews.
    await page.getByText("Item prices, email and document preview").first().click();
    await expect(page.getByText("Email preview").first()).toBeVisible();
    await expect(page.getByRole("link", { name: "Open secure PDF preview" }).first()).toBeVisible();

    // Bulk selection shows aggregate summary and excludes blocked items.
    const eligibleCheckbox = page.locator(`input[type="checkbox"][aria-label="Select approval ${approvalId}"]`);
    const excludedCheckbox = page.locator(`input[type="checkbox"][aria-label="Select approval ${excludedId}"]`);
    await expect(excludedCheckbox).toBeDisabled();
    await eligibleCheckbox.check();
    await expect(page.getByText(/1 selected/).first()).toBeVisible();
    await expect(page.getByRole("button", { name: /Approve & Send selected \(1\)/ }).first()).toBeEnabled();
    await eligibleCheckbox.uncheck();

    // Secure PDF preview returns exact document bytes.
    const preview = await page.context().request.get(`/api/approvals/${approvalId}/preview`);
    expect(preview.status()).toBe(200);
    expect(preview.headers()["content-type"]).toContain("application/pdf");
    expect(Buffer.from(await preview.body()).subarray(0, 4).toString()).toBe("%PDF");
    const emailPreview = await page.context().request.get(`/api/approvals/${approvalId}/preview?format=email`);
    expect(emailPreview.status()).toBe(200);
    expect(await emailPreview.text()).toContain("To:");

    // Detail page shows commercial breakdown, evidence/preview links and Approve & Send.
    await page.goto(`/approvals/${approvalId}`);
    await expect(page.getByRole("heading", { name: "Customer quotation approval" })).toBeVisible();
    await expect(page.getByText("Expandable item prices").first()).toBeVisible();
    await expect(page.getByRole("button", { name: "Approve & Send" })).toBeVisible();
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
    }
  });
});
