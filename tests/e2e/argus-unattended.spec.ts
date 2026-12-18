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
  if (!fs.existsSync(FIXTURE_PATH)) {
    throw new Error("Run the Argus unattended fixture suite first so visual-fixture.json exists.");
  }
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

function shotPath(testInfo: { project: { name: string } }, name: string) {
  return path.join(SHOTS_DIR, `argus-${name}-${testInfo.project.name}.png`);
}

test.describe("Argus real enquiry screens", () => {
  test("owner sees grouped supplier threads, evidence and cost breakdown", async ({ page }, testInfo) => {
    const fixture = loadFixture();
    await login(page, fixture);
    await page.goto(`/enquiries/${fixture.enquiryId}`);
    await page.waitForLoadState("networkidle");

    await page.getByRole("navigation", { name: "Enquiry workspace" }).getByRole("link", { name: "Supplier quotes" }).click();
    const panel = page.getByRole("region", { name: "Argus sourcing" });
    await expect(panel).toBeVisible();
    await expect(panel.getByRole("heading", { name: "Sourced and released" })).toBeVisible();
    await expect(panel).toContainText("50 / 50 lines");
    await expect(panel).toContainText("AED 78,400.00");
    await expect(panel).toContainText("AED 79,300.00");
    await expect(panel).toContainText("AED 83,200.00");
    await expect(panel).toContainText("AED 4,800.00");
    await expect(panel).toContainText("Nothing needs intervention");
    await page.screenshot({ path: shotPath(testInfo, "overview"), fullPage: true });
    await panel.screenshot({ path: shotPath(testInfo, "panel-overview") });
    await panel.scrollIntoViewIfNeeded();
    await page.screenshot({ path: shotPath(testInfo, "view-overview") });

    await panel.getByRole("button", { name: "Supplier emails" }).click();
    await expect(panel.getByText("Exact grouped thread").first()).toBeVisible();
    await expect(panel.getByText("Alpha Valves Trading LLC").first()).toBeVisible();
    await expect(panel.getByText("Bravo Flow Supplies FZE").first()).toBeVisible();
    await expect(panel.getByText("Charlie Industrial Valves LLC").first()).toBeVisible();
    await expect(panel.getByText("Original and revised evidence").first()).toBeVisible();
    // The first supplier thread opens by default; expand its first message.
    const firstSupplier = panel.getByRole("button", { name: /Alpha Valves Trading LLC/ }).first();
    if ((await firstSupplier.getAttribute("aria-expanded")) === "false") await firstSupplier.click();
    await expect(panel.getByText("Exact grouped thread").first()).toBeVisible();
    const messageButton = panel.getByRole("button", { name: /Initial RFQ|Negotiation RFQ|Clarification/ }).first();
    await messageButton.click();
    await expect(panel.getByText("No target price stated").first()).toBeVisible();
    await page.screenshot({ path: shotPath(testInfo, "supplier-emails"), fullPage: true });
    await panel.screenshot({ path: shotPath(testInfo, "panel-supplier-emails") });
    await panel.scrollIntoViewIfNeeded();
    await page.screenshot({ path: shotPath(testInfo, "view-supplier-emails") });

    await panel.getByRole("button", { name: "Cost breakdown" }).click();
    await expect(panel.getByText("Compare delivery options")).toBeVisible();
    await expect(panel.getByText("Nothing is sent or committed").first()).toBeVisible();
    await page.screenshot({ path: shotPath(testInfo, "cost-breakdown-standard"), fullPage: true });
    await panel.screenshot({ path: shotPath(testInfo, "panel-cost-standard") });
    await panel.scrollIntoViewIfNeeded();
    await page.screenshot({ path: shotPath(testInfo, "view-cost-standard") });

    const db = new PrismaClient({ datasources: { db: { url: process.env.TEST_E2E_DATABASE_URL } } });
    try {
      const outboundBefore = await db.outboundMessage.count({ where: { organizationId: fixture.orgId } });
      const sourcingBefore = await db.sourcingMessage.count({ where: { organizationId: fixture.orgId } });
      await panel.getByRole("button", { name: /Faster/ }).click();
      await expect(panel.getByText("Faster option").first()).toBeVisible();
      await expect(panel).toContainText("AED 79,300.00");
      await page.screenshot({ path: shotPath(testInfo, "cost-breakdown-faster"), fullPage: true });
      await panel.screenshot({ path: shotPath(testInfo, "panel-cost-faster") });
      await panel.scrollIntoViewIfNeeded();
      await page.screenshot({ path: shotPath(testInfo, "view-cost-faster") });
      const outboundAfter = await db.outboundMessage.count({ where: { organizationId: fixture.orgId } });
      const sourcingAfter = await db.sourcingMessage.count({ where: { organizationId: fixture.orgId } });
      expect(outboundAfter).toBe(outboundBefore);
      expect(sourcingAfter).toBe(sourcingBefore);
    } finally {
      await db.$disconnect();
    }
  });

  test("restricted staff role cannot see supplier costs or policy controls", async ({ page }, testInfo) => {
    const fixture = loadFixture();
    if (!fixture.staff) throw new Error("Visual fixture has no restricted staff account.");
    await login(page, fixture.staff);
    await page.goto(`/enquiries/${fixture.enquiryId}`);
    await page.waitForLoadState("networkidle");

    await page.getByRole("navigation", { name: "Enquiry workspace" }).getByRole("link", { name: "Supplier quotes" }).click();
    const panel = page.getByRole("region", { name: "Argus sourcing" });
    await expect(panel).toBeVisible();
    await expect(panel).toContainText("50 / 50 lines");
    await expect(panel).not.toContainText("78,400");
    await expect(panel).not.toContainText("17,600");
    await expect(panel).not.toContainText("36,000");
    await panel.getByRole("button", { name: "Cost breakdown" }).click();
    await expect(panel.getByText("Cost details are restricted for your role")).toBeVisible();
    await expect(panel).not.toContainText("AED");
    await expect(panel).not.toContainText("78,400");
    await expect(panel.getByRole("button", { name: /Edit standing permissions/i })).toHaveCount(0);
    await page.screenshot({ path: shotPath(testInfo, "restricted-costs"), fullPage: true });
    await panel.screenshot({ path: shotPath(testInfo, "panel-restricted-costs") });
    await panel.scrollIntoViewIfNeeded();
    await page.screenshot({ path: shotPath(testInfo, "view-restricted-costs") });
  });
});
