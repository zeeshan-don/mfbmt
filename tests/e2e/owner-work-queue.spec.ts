import { test, expect, type Page } from "@playwright/test";
import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { db } from "../../src/lib/db";
import { requireE2eDatabaseUrl } from "./e2e-database";

/**
 * Part 3 of the live acceptance run: the owner's daily workflow.
 *
 * Proves through the browser that the overview shows one live, correctly
 * targeted next action per deal, that the commercial counts reconcile with the
 * database, and that each action opens its own record. Every assertion reads the
 * rendered page; `db` is used only to compute the independent expected values.
 */

const OWNER = { email: "owner@mfbmt.local", password: "ChangeMe123!" };
const STAFF = { email: "staff@mfbmt.local", password: "ChangeMe123!" };

const RUN_ID = process.env.E2E_RUN_ID ?? new Date().toISOString().replace(/[:.]/g, "-");
const EVIDENCE = process.env.E2E_EVIDENCE_DIR ?? path.join(process.cwd(), "tests", "e2e", "reports", RUN_ID);
fs.mkdirSync(EVIDENCE, { recursive: true });

type QueueItem = { title: string; priority: string; detail: string; action: string; href: string };

const QUEUE_SECTION = 'section[aria-labelledby="next-actions-heading"]';

test.beforeEach(({}, testInfo) => {
  // The queue is verified on the desktop project; the mobile project has its own
  // explicit viewport test below rather than re-running every case at 390px.
  test.skip(testInfo.project.name === "mobile", "owner queue is exercised in the desktop project");
});

test.beforeAll(() => {
  fs.mkdirSync(EVIDENCE, { recursive: true });
  // Dedicated, isolated fixture data for this browser run. The database is
  // resolved here, not inherited: a missing TEST_E2E_DATABASE_URL fails before
  // the child process can touch whatever `.env` DATABASE_URL points at.
  const e2eDatabaseUrl = requireE2eDatabaseUrl();
  execSync("npx tsx tests/e2e/seed-fixture.ts", {
    stdio: "inherit",
    shell: true,
    env: { ...process.env, DATABASE_URL: e2eDatabaseUrl },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any);
});

test.afterAll(async () => {
  await db.$disconnect();
});

async function login(page: Page, account: { email: string; password: string }) {
  await page.goto("/login");
  await page.fill("#email", account.email);
  await page.fill("#password", account.password);
  await Promise.all([page.waitForURL("/"), page.getByRole("button", { name: "Sign in" }).click()]);
}

async function shot(page: Page, name: string) {
  await page.screenshot({ path: path.join(EVIDENCE, `${name}.png`), fullPage: true });
}

/** Reads the rendered queue exactly as the owner sees it. */
async function readQueue(page: Page): Promise<QueueItem[]> {
  const section = page.locator(QUEUE_SECTION);
  await expect(section).toBeVisible();
  const rows = section.locator("ul > li");
  const count = await rows.count();
  const items: QueueItem[] = [];
  for (let index = 0; index < count; index += 1) {
    const row = rows.nth(index);
    const href = (await row.locator("a[href]").first().getAttribute("href")) ?? "";
    const action = (await row.locator("a[href]").first().innerText()).replace(/→/g, "").replace(/\s+/g, " ").trim();
    const lines = (await row.innerText())
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    const priority = lines.find((line) => /^(Urgent|Needs attention|Ready)$/.test(line)) ?? "";
    const title = lines[0] ?? "";
    const detail = lines.find((line) => line !== title && line !== priority && !line.includes("→")) ?? "";
    items.push({ title, priority, detail, action, href });
  }
  return items;
}

/** Record references appear in the detail line, e.g. ENQ-…, SO-…, PO-…, QT-…. */
function referencesIn(text: string): string[] {
  return [...text.matchAll(/\b[A-Z]{2,4}-[A-Z0-9][A-Z0-9-]{2,}\b/g)].map((match) => match[0]);
}

test("owner dashboard shows one live next action per deal", async ({ page }) => {
  await login(page, OWNER);
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Your next actions" })).toBeVisible();
  await expect(page.getByText("Application error")).toHaveCount(0);

  const items = await readQueue(page);
  expect(items.length, "seeded staging data must produce owner work").toBeGreaterThan(0);

  for (const item of items) {
    expect(item.title, "every action needs a plain-language title").not.toBe("");
    expect(item.href, "every action needs a destination").toMatch(/^\//);
    expect(["Urgent", "Needs attention", "Ready"], `unexpected priority ${item.priority}`).toContain(item.priority);
    expect(item.action, "every action needs a button label").not.toBe("");
  }

  // The same deal must not appear as two independent rows.
  const references = items.flatMap((item) => referencesIn(item.detail));
  const duplicates = references.filter((reference, index) => references.indexOf(reference) !== index);
  expect(duplicates, `deal shown more than once: ${duplicates.join(", ")}`).toEqual([]);

  // Footer arithmetic must describe the list that is actually rendered.
  const footer = page.getByText(/Showing \d+ of \d+ active deals?\./);
  await expect(footer).toBeVisible();
  const [, shown, total] = (await footer.innerText()).match(/Showing (\d+) of (\d+)/) ?? [];
  expect(Number(shown)).toBe(items.length);
  expect(Number(total)).toBeGreaterThanOrEqual(Number(shown));
  expect(items.length).toBeLessThanOrEqual(12);

  await shot(page, "owner-dashboard-next-actions");
});

test("commercial counts reconcile with the database", async ({ page }) => {
  await login(page, OWNER);
  await page.goto("/");

  // Independent expected values, read from records rather than the UI.
  const [openSalesOrders, quotationsOutstanding] = await Promise.all([
    db.salesOrder.count({ where: { status: { notIn: ["CLOSED", "CANCELLED"] } } }),
    db.customerQuotation.count({ where: { status: "SENT", outcome: null } }),
  ]);

  await expect(page.getByText(`${openSalesOrders} open sales orders`)).toBeVisible();
  await expect(page.getByText(`${quotationsOutstanding} quotations outstanding`)).toBeVisible();
});

test("each next action opens a working page for its own record", async ({ page }) => {
  await login(page, OWNER);
  await page.goto("/");
  const items = (await readQueue(page)).slice(0, 4);
  expect(items.length).toBeGreaterThan(0);

  for (const [index, item] of items.entries()) {
    const response = await page.goto(item.href);
    expect(response?.status() ?? 200, `${item.href} responded with an error`).toBeLessThan(400);
    await expect(page.getByText("Application error")).toHaveCount(0);
    await expect(page.locator("main, h1, h2").first()).toBeVisible();

    const reference = referencesIn(item.detail)[0];
    const isRecordRoute = /^\/[a-z][a-z-]*\/[^/?]+/.test(item.href) && !item.href.startsWith("/sourcing?");
    if (reference && isRecordRoute) {
      // The destination must belong to the deal the action described.
      await expect(page.locator("body")).toContainText(reference);
    }

    await shot(page, `owner-action-${index}`);
    await page.goto("/");
  }
});

test("queue does not change on refresh", async ({ page }) => {
  await login(page, OWNER);
  await page.goto("/");
  const before = await readQueue(page);
  await page.reload();
  const after = await readQueue(page);
  expect(after.map((item) => `${item.title}|${item.href}`)).toEqual(before.map((item) => `${item.title}|${item.href}`));
});

test("staff sees the team attention list, not the owner queue", async ({ page }) => {
  await login(page, STAFF);
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Your next actions" })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Needs your attention" })).toBeVisible();
  await expect(page.getByText("Application error")).toHaveCount(0);
  await shot(page, "staff-dashboard-attention");
});

test("owner queue stays usable at 390x844", async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  await login(page, OWNER);
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Your next actions" })).toBeVisible();

  const items = await readQueue(page);
  if (items.length > 0) {
    const link = page.locator(`${QUEUE_SECTION} ul > li a[href]`).first();
    await expect(link).toBeVisible();
    const box = await link.boundingBox();
    expect(box?.width ?? 0).toBeGreaterThan(24);
    expect(box?.height ?? 0).toBeGreaterThan(24);
  }

  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow, "the dashboard must not scroll sideways on a phone").toBeLessThanOrEqual(2);

  await page.screenshot({ path: path.join(EVIDENCE, "owner-dashboard-mobile.png"), fullPage: true });
  await context.close();
});
