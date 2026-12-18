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

test.describe("Ask Argus in-place drawer", () => {
  test("owner asks on enquiry A, follows up, then asks on B without changing URL during the ask", async ({ page }) => {
    test.setTimeout(180_000);
    const fixture = loadFixture();
    const db = new PrismaClient({ datasources: { db: { url: process.env.TEST_E2E_DATABASE_URL } } });
    let first: { id: string; publicRef: string } | null = null;
    let second: { id: string; publicRef: string } | null = null;
    try {
      const enquiries = await db.enquiry.findMany({
        where: { organizationId: fixture.orgId, archivedAt: null },
        orderBy: { createdAt: "desc" },
        select: { id: true, publicRef: true },
        take: 2,
      });
      first = enquiries[0] ?? null;
      second = await db.enquiry.create({
        data: {
          organizationId: fixture.orgId, publicRef: "DRAWER-" + Date.now(),
          channel: "MANUAL", customerName: "Cobalt Pumps", rawText: "Five water pumps",
        },
        select: { id: true, publicRef: true },
      });
    } finally {
      await db.$disconnect();
    }
    if (!first || !second) throw new Error("Need at least one enquiry fixture.");

    await login(page, fixture);
    await page.goto("/enquiries");
    await page.locator(`a[href="/enquiries/${first.id}"]`).first().click();
    await expect(page).toHaveURL(new RegExp(`/enquiries/${first.id}$`));

    const urlBeforeAsk = page.url();
    await page.getByRole("button", { name: "Ask Argus" }).click();
    const drawer = page.getByTestId("ask-argus-drawer");
    await expect(drawer).toBeVisible();

    const input = page.getByLabel("Ask Argus question");
    await input.fill(`Summarise enquiry ${first.publicRef}`);
    const firstResponseWait = page.waitForResponse((response) =>
      response.url().endsWith("/api/assistant/drawer") && response.request().method() === "POST",
    );
    await page.getByRole("button", { name: "Send question" }).click();
    const firstResponse = await firstResponseWait;
    expect(firstResponse.ok()).toBeTruthy();
    const { conversationId } = await firstResponse.json() as { conversationId: string };
    expect(conversationId).toBeTruthy();
    const answers = drawer.locator('article[data-role="assistant"]');
    await expect(answers.first()).toContainText("Enquiry " + first.publicRef);
    await expect(answers.first().locator("a").first()).toHaveAttribute("href", "/enquiries/" + first.id);
    // Asking must not navigate.
    expect(page.url()).toBe(urlBeforeAsk);

    await input.fill("What is the latest quotation status?");
    await page.getByRole("button", { name: "Send question" }).click();
    await expect(answers.nth(1)).toContainText(/Latest quotation|No customer quotation yet/);
    await expect(answers.nth(1)).toContainText(first.publicRef);
    expect(page.url()).toBe(urlBeforeAsk);

    // Back to the list via client-side history while the drawer stays open.
    // Close the overlay to click B, then reopen the same live conversation.
    await page.goBack();
    await expect(page).toHaveURL(/\/enquiries$/);
    await expect(drawer).toBeVisible();
    await expect(answers).toHaveCount(2);
    await page.getByRole("button", { name: "Close Ask Argus", exact: true }).click();
    await page.locator(`a[href="/enquiries/${second.id}"]`).first().click();
    await expect(page).toHaveURL(new RegExp(`/enquiries/${second.id}$`));
    await page.getByRole("button", { name: "Ask Argus", exact: true }).click();
    await expect(answers).toHaveCount(2);
    const urlBeforeSecondAsk = page.url();
    await input.fill("Summarise this enquiry");
    const secondRequestWait = page.waitForRequest((request) =>
      request.url().endsWith("/api/assistant/drawer") && request.method() === "POST",
    );
    await page.getByRole("button", { name: "Send question" }).click();
    expect((await secondRequestWait).postDataJSON()).toMatchObject({
      conversationId,
      scope: { recordId: second.id },
    });
    await expect(answers).toHaveCount(3);
    await expect(answers.last()).toContainText("Enquiry " + second.publicRef + " for Cobalt Pumps");
    await expect(answers.last()).not.toContainText(first.publicRef);
    await expect(answers.last().locator("a").first()).toHaveAttribute("href", "/enquiries/" + second.id);
    expect(page.url()).toBe(urlBeforeSecondAsk);

    // Read-only badge present.
    await expect(drawer.getByText("Read-only")).toBeVisible();
  });

  test("staff cannot open the owner drawer and write attempts are rejected", async ({ page }) => {
    test.setTimeout(180_000);
    const fixture = loadFixture();
    if (!fixture.staff) throw new Error("Visual fixture has no restricted staff account.");
    await login(page, fixture.staff);
    await page.goto(`/enquiries/${fixture.enquiryId}`);
    await page.waitForLoadState("networkidle");
    await expect(page.getByRole("button", { name: "Ask Argus" })).toHaveCount(0);

    // Direct endpoint rejects non-owner.
    const response = await page.context().request.post("/api/assistant/drawer", {
      data: { instruction: "Summarise this enquiry", scope: { path: `/enquiries/${fixture.enquiryId}` } },
    });
    expect(response.status()).toBe(403);
  });

  test("owner write-like question is rejected as read-only", async ({ page }) => {
    test.setTimeout(180_000);
    const fixture = loadFixture();
    await login(page, fixture);
    await page.goto(`/enquiries/${fixture.enquiryId}`);
    await page.waitForLoadState("networkidle");
    await page.getByRole("button", { name: "Ask Argus" }).click();
    const drawer = page.getByTestId("ask-argus-drawer");
    await expect(drawer).toBeVisible();
    const input = page.getByLabel("Ask Argus question");
    await input.fill("approve the quotation and send it");
    await page.getByRole("button", { name: "Send question" }).click();
    await expect(drawer.locator('article[data-role="assistant"]').getByText(/read-only/i)).toBeVisible({ timeout: 30_000 });
  });
});
