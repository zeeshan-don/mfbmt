import { test, expect, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { PrismaClient } from "@prisma/client";

const FIXTURE_PATH = path.join(process.cwd(), "tmp-verify", "argus-overnight", "visual-fixture.json");
const SHOTS_DIR = path.join(process.cwd(), "tmp-verify", "argus-overnight", "screenshots");
fs.mkdirSync(SHOTS_DIR, { recursive: true });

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

function shot(testInfo: { project: { name: string } }, name: string) {
  return path.join(SHOTS_DIR, `argus-redesign-${name}-${testInfo.project.name}.png`);
}

async function capture(page: Page, testInfo: { project: { name: string } }, name: string) {
  await page.waitForLoadState("networkidle");
  // No unintended horizontal overflow on any redesigned surface.
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow, `${name} must not scroll horizontally`).toBeLessThanOrEqual(2);
  await page.screenshot({ path: shot(testInfo, name), fullPage: true });
}

test.describe("Argus redesigned surfaces", () => {
  test("owner sees the redesigned homepage, inbox, workspace, suppliers, orders, inventory, assistant and settings", async ({ page }, testInfo) => {
    test.setTimeout(300000);
    const fixture = loadFixture();
    const db = new PrismaClient({ datasources: { db: { url: process.env.TEST_E2E_DATABASE_URL } } });
    let supplierId: string | null = null;
    let salesOrderId: string | null = null;
    try {
      supplierId = (await db.supplier.findFirst({ where: { organizationId: fixture.orgId }, select: { id: true }, orderBy: { createdAt: "asc" } }))?.id ?? null;
      salesOrderId = (await db.salesOrder.findFirst({ where: { organizationId: fixture.orgId }, select: { id: true }, orderBy: { createdAt: "desc" } }))?.id ?? null;
    } finally {
      await db.$disconnect();
    }

    await login(page, fixture);

    await page.goto("/");
    await expect(page.getByText("Business overview").first()).toBeVisible();
    await expect(page.getByText(/Expected gross profit/i).first()).toBeVisible();
    await capture(page, testInfo, "home");

    await page.goto("/enquiries");
    await expect(page.getByRole("heading", { name: "Enquiries" })).toBeVisible();
    await capture(page, testInfo, "enquiries");

    await page.goto(`/enquiries/${fixture.enquiryId}`);
    await expect(page.getByRole("heading", { name: "Next step" })).toBeVisible();
    await expect(page.getByRole("region", { name: "Argus sourcing" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Ask Argus" })).toBeVisible();
    await capture(page, testInfo, "enquiry-overview");

    await page.getByRole("navigation", { name: "Enquiry workspace" }).getByRole("link", { name: "Supplier quotes" }).click();
    await expect(page).toHaveURL(/tab=supplier-quotes/);
    await expect(page.getByText("Compare suppliers").first()).toBeVisible();
    await capture(page, testInfo, "enquiry-compare-suppliers");

    await page.goto(`/enquiries/${fixture.enquiryId}`);
    await page.getByRole("link", { name: "Selling price" }).click();
    await expect(page).toHaveURL(/tab=selling-price/);
    await expect(page.getByText("Selling price simulator")).toBeVisible();
    await capture(page, testInfo, "selling-price");

    await page.goto(`/enquiries/${fixture.enquiryId}?tab=selling-price`);
    await page.reload();
    await expect(page).toHaveURL(/tab=selling-price/);
    await expect(page.getByText("Selling price simulator")).toBeVisible();

    const discount = page.getByLabel("Proposed discount %");
    await discount.fill("5");
    await expect(page.getByText("AED 93,100").first()).toBeVisible();
    await expect(page.getByText("AED 14,700").first()).toBeVisible();
    await expect(page.getByText(/Within policy/i).first()).toBeVisible();

    if (supplierId) {
      await page.goto(`/suppliers/${supplierId}`);
      await capture(page, testInfo, "supplier-profile");
    } else {
      await page.goto("/suppliers");
      await capture(page, testInfo, "supplier-profile");
    }

    if (salesOrderId) {
      await page.goto(`/orders/${salesOrderId}`);
      await capture(page, testInfo, "sales-order");
    } else {
      await page.goto("/orders");
      await capture(page, testInfo, "sales-order");
    }

    await page.goto("/inventory");
    await capture(page, testInfo, "inventory");

    await page.goto("/assistant");
    await capture(page, testInfo, "ask-argus");

    await page.goto("/settings");
    await capture(page, testInfo, "settings");
  });

  test("restricted staff experience stays legible and hides commercial costs", async ({ page }, testInfo) => {
    const fixture = loadFixture();
    if (!fixture.staff) throw new Error("Visual fixture has no restricted staff account.");
    await login(page, fixture.staff);
    await page.goto(`/enquiries/${fixture.enquiryId}`);
    await page.getByRole("navigation", { name: "Enquiry workspace" }).getByRole("link", { name: "Supplier quotes" }).click();
    const panel = page.getByRole("region", { name: "Argus sourcing" });
    await expect(panel).toBeVisible();
    await expect(panel).not.toContainText("78,400");
    await page.getByRole("navigation", { name: "Enquiry workspace" }).getByRole("link", { name: "Selling price" }).click();
    await expect(page.getByText("Selling price simulation is not available.")).toBeVisible();
    await capture(page, testInfo, "restricted-enquiry");
  });
});
