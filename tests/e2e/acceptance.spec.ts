import { test, expect, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";

/**
 * Current local browser acceptance: static demo accounts and original evidence.
 * Never use real providers. Financial lifecycle is proved separately by native recording tests.
 */

const OWNER = {
  email: "owner@mfbmt.local",
  password: "ChangeMe123!",
};

const RUN_ID = process.env.E2E_RUN_ID ?? new Date().toISOString().replace(/[:.]/g, "-");
const EVIDENCE = process.env.E2E_EVIDENCE_DIR ?? path.join(process.cwd(), "tests", "e2e", "reports", RUN_ID);
fs.mkdirSync(EVIDENCE, { recursive: true });

const TEST_CUSTOMER = `Test Customer ${RUN_ID}`;
const TEST_TEXT = "10 pcs SS316 elbow 1 inch\n5 industrial valves";

test.beforeAll(() => {
  fs.mkdirSync(EVIDENCE, { recursive: true });
});

async function login(page: Page, account: { email: string; password: string }) {
  await page.goto("/login");
  await page.waitForLoadState("networkidle");

  // Fill login form
  await page.fill("#email", account.email);
  await page.fill("#password", account.password);

  // Click sign in
  await Promise.all([
    page.waitForURL(`/`),
    page.getByRole("button", { name: "Sign in" }).click(),
  ]);

  // Wait for dashboard to load
  await page.waitForLoadState("networkidle");
  await page.waitForSelector('main, [role="main"]', { timeout: 10000 });
}

async function screenshot(page: Page, name: string) {
  await page.screenshot({ path: path.join(EVIDENCE, `${name}.png`), fullPage: true });
}

test.describe("Live app acceptance", () => {
  test("app is reachable and responds", async ({ page }) => {
    await page.goto("/");
    await page.waitForLoadState("networkidle");

    // Should redirect to login or show login page
    const currentUrl = page.url();
    const reachedAuthPage = /\/(login|signin|auth)/.test(currentUrl);
    const shellRendered = await page.getByRole("heading").first().isVisible().catch(() => false);
    expect(reachedAuthPage || shellRendered).toBe(true);

    await screenshot(page, "landing");
  });

  test("owner can sign in", async ({ page }) => {
    await login(page, OWNER);

    // Should be on dashboard or main app page
    await expect(page).not.toHaveURL(/login/);
    await expect(page.getByText("Application error")).toHaveCount(0);

    await screenshot(page, "signed-in-dashboard");
  });

  test("retains a manual request as original evidence without starting unsupported native manual automation", async ({ page }) => {
    await login(page, OWNER);

    // Navigate to new enquiry page
    await page.goto("/enquiries/new");
    await page.waitForLoadState("networkidle");

    // Fill the form
    await page.getByLabel("Customer name").fill(TEST_CUSTOMER);
    await page.getByLabel("Phone").fill("+971501234567");
    await page.getByLabel("Email").fill(`test.${RUN_ID}@example.com`);
    await page.fill("textarea[name='text']", TEST_TEXT);

    // Submit
    await page.getByRole("button", { name: "Retain request" }).click();

    await page.waitForURL((url) => url.pathname === "/enquiries/new" && url.searchParams.has("retained"));
    await expect(page.getByText("Original request retained", { exact: true })).toBeVisible();
    await expect(page.getByText(/No enquiry automation, quotation, order or email was executed/)).toBeVisible();
    await page.getByRole("link",{name:"View retained evidence"}).click();
    const retained=page.locator("#retained-procurement-sources");
    await expect(retained).toBeVisible();
    const original=retained.locator("details").filter({hasText:TEST_CUSTOMER}).first();
    await original.locator("summary").click();
    await expect(original).toContainText(TEST_TEXT.split("\n")[0]);
    await page.goto("/enquiries");
    await expect(page.getByRole("link",{name:TEST_CUSTOMER,exact:true})).toHaveCount(0);

    await screenshot(page, "enquiry-created");
  });

  test("enquiry shows in list and can be opened", async ({ page }) => {
    await login(page, OWNER);

    await page.goto("/enquiries");
    await page.waitForLoadState("networkidle");

    // The separate static demo record is a genuine enquiry already in the list; a retained manual request is not.
    const enquiryRow = page.getByRole("link", { name: "Al Reem Mechanical (sample)", exact: true });
    await expect(enquiryRow).toBeVisible({ timeout: 10000 });
    await enquiryRow.click();
    await page.waitForLoadState("networkidle");

    // Should be on enquiry detail page
    await expect(page).not.toHaveURL(/enquiries$/);
    await expect(page.getByRole("heading", { name: "Al Reem Mechanical (sample)", exact: true })).toBeVisible();

    await screenshot(page, "enquiry-detail");
  });

  test("can navigate to sourcing/approval", async ({ page }) => {
    await login(page, OWNER);

    // Go to enquiries list and open the test enquiry
    await page.goto("/enquiries");
    await page.waitForLoadState("networkidle");

    const enquiryRow = page.getByRole("link", { name: "Al Reem Mechanical (sample)", exact: true });
    await enquiryRow.click();
    await page.waitForLoadState("networkidle");

    await page.getByRole("navigation", { name: "Enquiry workspace" }).getByRole("link", { name: "Products" }).click();
    await expect(page.getByRole("heading", { name: "Requested products" })).toBeVisible();
    // Navigation is available independently of historical execution authority.
    await page.goto("/sourcing");
    await expect(page).toHaveURL(/\/sourcing(?:\?|$)/);

    await screenshot(page, "enquiry-workflow");
  });

  test("dashboard shows meaningful content", async ({ page }) => {
    await login(page, OWNER);

    await page.goto("/");
    await page.waitForLoadState("networkidle");

    // Dashboard should have some content
    const mainContent = page.locator("main, [role='main']");
    await expect(mainContent).toBeVisible();

    // Should have headings
    const headings = page.locator("h1, h2, h3");
    const headingCount = await headings.count();
    expect(headingCount).toBeGreaterThan(0);

    await screenshot(page, "final-dashboard");
  });
});

test.describe("Functional verification", () => {
  test("navigation works across main sections", async ({ page }) => {
    await login(page, OWNER);

    // Test main navigation
    const sections = [
      { name: "Enquiries", path: "/enquiries" },
      { name: "Sourcing", path: "/sourcing" },
      { name: "Inventory", path: "/inventory" },
    ];

    for (const section of sections) {
      await page.goto(section.path);
      await page.waitForLoadState("networkidle");

      const mainContent = page.locator("main, [role='main']");
      await expect(mainContent).toBeVisible();

      await screenshot(page, `section-${section.name}`);
    }
  });

  test("no application errors on key pages", async ({ page }) => {
    await login(page, OWNER);

    const pages = ["/", "/enquiries", "/sourcing", "/inventory", "/orders"];

    for (const path of pages) {
      const response = await page.goto(path);
      await page.waitForLoadState("networkidle");
      expect(response?.ok()).toBe(true);

      await expect(page.getByText("Application error")).toHaveCount(0);
      await expect(page.getByText("Error")).toHaveCount(0);
    }
  });
});
