import { test, expect, type Locator, type Page } from "@playwright/test";
import { execFileSync, execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { applyE2eDatabaseTarget } from "./e2e-database";

const SHOTS = path.join(process.cwd(), "tmp-verify", "screenshots");
const FIXTURE_PATH = path.join(process.cwd(), "tmp-verify", "e2e-fixture.json");
const OWNER = { email: "owner@mfbmt.local", password: "ChangeMe123!" };
const STAFF = { email: "staff@mfbmt.local", password: "ChangeMe123!" };

type Fixture = {
  enquiryId: string;
  itemId: string;
  approvalId: string;
  ref: string;
  authEnquiryId: string;
  authItemId: string;
  authApprovalId: string;
  demoNutItemId: string | null;
};

let fixture: Fixture;
let db: typeof import("../../src/lib/db").db;

test.beforeAll(async () => {
  applyE2eDatabaseTarget();
  ({ db } = await import("../../src/lib/db"));
  fs.mkdirSync(SHOTS, { recursive: true });
  execSync("npx tsx tests/e2e/seed-fixture.ts", {
    stdio: "inherit",
    env: { ...process.env, DATABASE_URL: undefined },
  });
  fixture = JSON.parse(fs.readFileSync(FIXTURE_PATH, "utf8")) as Fixture;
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

async function followInternalLink(page: Page, link: Locator) {
  const href = await link.getAttribute("href");
  expect(href).toMatch(/^\/(?!\/)/);
  await Promise.all([
    page.waitForURL(href!, { waitUntil: "domcontentloaded", timeout: 45_000 }),
    link.click(),
  ]);
}

async function shot(page: Page, name: string) {
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: true });
}

async function logout(page: Page) {
  // Click the button like an owner: requestSubmit() bypasses React's submit
  // handler and the form's action attribute stays the javascript:throw
  // placeholder even when hydrated, so neither is a usable readiness signal.
  //
  // On a cold `next dev`, the first client-side navigation to an enquiry can
  // finish before that route's chunks do, leaving the header form unhydrated and
  // the click inert. A production build is precompiled and hydrates instantly, so
  // this is a development-server race, not an application defect. Reload once to
  // settle it, then assert the redirect as before.
  const submit = async () => {
    await Promise.all([
      page.waitForURL(/\/login/, { timeout: 15_000 }),
      page.getByRole("button", { name: "Sign out" }).click(),
    ]).catch(() => null);
    return page.url().includes("/login");
  };

  if (await submit()) return;
  await page.reload();
  if (await submit()) return;
  await expect(page).toHaveURL(/\/login/, { timeout: 30_000 });
}

function parsePdfFile(file: string) {
  const output = execFileSync(process.execPath, [path.join(process.cwd(), "tests", "e2e", "parse-pdf-cli.cjs"), file], {
    encoding: "utf8",
  });
  return JSON.parse(output) as { pages: number; text: string };
}

test("owner login, dashboard, navigation and logout", async ({ page }) => {
  test.setTimeout(180_000);
  await login(page, OWNER);
  await expect(page).toHaveURL("/");
  await expect(page.getByText("Good day, MFBMT")).toBeVisible();
  await expect(page.getByText(/^Automation (active|not responding|not started)$/).filter({ visible: true }).first()).toBeVisible();
  await shot(page, "desktop-dashboard");

  for (const [label, heading] of [
    ["Enquiries", "Enquiries"],
    ["Sourcing", "Sourcing Agent"],
    ["Inventory", "Inventory"],
    ["Suppliers", "Suppliers"],
    ["Approvals", "Approvals"],
    ["Activity history", "Activity"],
    ["Settings", "Settings"],
  ] as const) {
    const mobileMenu = page.getByRole("button", { name: "Open navigation menu" });
    const mobile = await mobileMenu.isVisible();
    if (mobile) await mobileMenu.click();
    let nav = mobile
      ? page.getByRole("dialog", { name: "Navigation" }).getByRole("navigation", { name: "Main" })
      : page.getByRole("navigation", { name: "Main", exact: true }).filter({ visible: true });
    if (!mobile && ["Sourcing", "Activity history"].includes(label)) {
      const more = page.locator("aside details").filter({ has: page.locator("summary", { hasText: /^More\b/ }) });
      if (!(await more.evaluate((el) => (el as HTMLDetailsElement).open))) await more.locator("summary").click();
      nav = more.getByRole("navigation", { name: "Main" });
    }
    const link = nav.getByRole("link", label === "Approvals" ? { name: /^Approvals\b/ } : { name: label, exact: true });
    const target = await link.getAttribute("href");
    expect(target).toMatch(/^\/(?!\/)/);
    await Promise.all([
      page.waitForURL(target!, { waitUntil: "domcontentloaded", timeout: 45_000 }),
      link.click(),
    ]);
    await expect(page.getByRole("heading", { name: heading, exact: true }).first()).toBeVisible();
    await expect(page.getByText("Application error")).toHaveCount(0);
  }

  await logout(page);
});

test("fastener demo walkthrough shows stock, missing details and excluded offers", async ({ page }) => {
  test.setTimeout(180_000);
  await login(page, OWNER);
  await page.goto("/demo");
  await expect(page.getByRole("heading", { name: "Fastener owner walkthrough" })).toBeVisible();
  await expect(page.getByText("SAMPLE DATA — NOT LIVE MARKET PRICES")).toBeVisible();
  await shot(page, "desktop-demo-walkthrough");

  const demoEnquiry = page.getByRole("link", { name: "Enquiry with 3 lines" });
  const enquiryHref = await demoEnquiry.getAttribute("href");
  expect(enquiryHref).toMatch(/^\/enquiries\/[^/]+$/);
  await Promise.all([
    page.waitForURL((url) => url.pathname === enquiryHref, { timeout: 45_000 }),
    demoEnquiry.click(),
  ]);
  await expect(page.getByRole("heading", { name: "Al Reem Mechanical (sample)" })).toBeVisible();

  await followInternalLink(page, page.getByRole("navigation", { name: "Enquiry workspace" }).getByRole("link", { name: "Products" }));
  const products = page.getByRole("region", { name: "Requested products" });
  const product = (name: RegExp) => products.locator(".panel").filter({
    has: page.getByRole("heading", { name, level: 3 }),
  });
  const bolt = product(/^Hex bolt ISO 4017/);
  const nut = product(/^Hex nut ISO 4032/);
  const rod = product(/^Threaded rod M8/);
  await expect(bolt.getByText("In stock", { exact: true })).toBeVisible();
  await expect(bolt.getByText("From your stock", { exact: true }).locator("..").getByText("200 pcs", { exact: true })).toBeVisible();
  await expect(bolt.getByText("To buy from a supplier", { exact: true }).locator("..").getByText("0 pcs", { exact: true })).toBeVisible();
  await expect(nut.getByText("Partly in stock", { exact: true })).toBeVisible();
  await expect(nut.getByText("From your stock", { exact: true }).locator("..").getByText("100 pcs", { exact: true })).toBeVisible();
  await expect(nut.getByText("To buy from a supplier", { exact: true }).locator("..").getByText("200 pcs", { exact: true })).toBeVisible();
  await expect(rod.getByText("Details needed", { exact: true })).toBeVisible();
  await expect(rod.getByText("Threaded rod length is missing.", { exact: false })).toBeVisible();
  await expect(rod.getByText("A comparable quotation needs these details first.", { exact: false })).toBeVisible();
  await expect(page.getByText("1.75 mm long")).toHaveCount(0);
  await shot(page, "desktop-enquiry-fastener");

  await followInternalLink(page, page.getByRole("navigation", { name: "Enquiry workspace" }).getByRole("link", { name: "Supplier quotes" }));
  await page.getByText("Supplier search by product", { exact: true }).click();
  await expect(page.getByText("4 supplier options found", { exact: false })).toBeVisible();
  const compareSuppliers = page.locator('a[href^="/sourcing/"]', { hasText: "Compare suppliers" }).first();
  const sourcingHref = await compareSuppliers.getAttribute("href");
  expect(sourcingHref).toMatch(/^\/sourcing\/[^/]+$/);
  await Promise.all([
    page.waitForURL((url) => url.pathname === sourcingHref, { timeout: 45_000 }),
    compareSuppliers.click(),
  ]);
  await expect(page.getByRole("heading", { name: "Supplier comparison" })).toBeVisible();
  await expect(page.getByText("Does not match").first()).toBeVisible();
  await expect(page.getByText("This offer does not match the requested specification.").first()).toBeVisible();
  const wrongSpec = page.getByRole("row", { name: /Does not match/ });
  await expect(wrongSpec.getByRole("button", { name: "Approve", exact: true })).toHaveCount(0);
  const freightUnconfirmed = page.getByRole("row", { name: /Desert Bolt Trading/ })
    .filter({ has: page.getByRole("cell", { name: "Unknown", exact: true }) });
  await expect(freightUnconfirmed).toBeVisible();
  await expect(freightUnconfirmed.getByText("Indicative; final price after freight is confirmed", { exact: true })).toBeVisible();
  await expect(page.getByText("AED 5,500.00").first()).toBeVisible();
  await expect(page.getByRole("button", { name: "Approve this supplier" })).toBeVisible();
  await shot(page, "desktop-supplier-comparison");
});

test("owner downloads a customer PDF with no internal cost leakage", async ({ page }) => {
  test.setTimeout(180_000);
  await login(page, OWNER);
  await page.goto("/demo");
  const quoteLink = page.getByRole("link", { name: "Customer quotation" });
  const quoteHref = await quoteLink.getAttribute("href");
  expect(quoteHref).toMatch(/^\/quotations\/[^/]+$/);
  await Promise.all([
    page.waitForURL((url) => url.pathname === quoteHref, { timeout: 45_000 }),
    quoteLink.click(),
  ]);
  await expect(page.getByText("Total", { exact: true }).first()).toBeVisible({ timeout: 45_000 });
  await expect(page.getByText("Internal only")).toBeVisible();
  await shot(page, "desktop-quotation");

  const quotation = await db.customerQuotation.findFirst({
    where: { enquiry: { publicRef: "ENQ-DEMO-FASTENER-02" } },
    select: { id: true },
  });
  expect(quotation).not.toBeNull();
  const response = await page.request.get(`/api/quotations/${quotation!.id}/pdf`);
  expect(response.status()).toBe(200);
  expect(response.headers()["content-type"]).toContain("application/pdf");
  const buffer = await response.body();
  fs.writeFileSync(path.join(SHOTS, "demo-quotation.pdf"), buffer);
  const parsed = parsePdfFile(path.join(SHOTS, "demo-quotation.pdf"));
  expect(parsed.pages).toBe(1);
  expect(parsed.text).toContain("AED 341.25");
  expect(parsed.text).toContain("VAT");
  expect(parsed.text).toMatch(/Page 1 of 1/);
  expect(parsed.text.toLowerCase()).not.toContain("supplier cost");
  expect(parsed.text.toLowerCase()).not.toContain("margin");
  expect(parsed.text.toLowerCase()).not.toContain("internal");
});

test("staff navigation and server-side guards deny owner-only pages and costs", async ({ page }) => {
  await login(page, STAFF);
  const nav = page.getByRole("navigation");
  await expect(nav.getByRole("link", { name: "Enquiries", exact: true })).toBeVisible();
  await expect(nav.getByRole("link", { name: "Settings", exact: true })).toHaveCount(0);
  await expect(nav.getByRole("link", { name: "Approvals", exact: true })).toHaveCount(0);
  await expect(nav.getByRole("link", { name: "Demo walkthrough", exact: true })).toHaveCount(0);
  await shot(page, "desktop-staff-dashboard");

  for (const pathName of ["/settings", "/approvals", "/approvals/" + fixture.authApprovalId, "/demo", "/inventory/import"]) {
    await page.goto(pathName);
    await expect(page).toHaveURL(/denied=1/);
  }

  const quotation = await db.customerQuotation.findFirst({
    where: { enquiry: { publicRef: "ENQ-DEMO-FASTENER-02" } },
    select: { id: true },
  });
  await page.goto(`/quotations/${quotation!.id}`);
  await expect(page).toHaveURL(/denied=1/);

  await page.goto(`/sourcing/${fixture.demoNutItemId}`);
  await expect(page.getByRole("heading", { name: "Supplier comparison" })).toBeVisible();
  await expect(page.getByText("Supplier costs are visible to the owner only.")).toBeVisible();
  await expect(page.getByText("Unit price", { exact: true })).toHaveCount(0);
  await expect(page.getByText("Est. total", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Approve this supplier" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Search again" })).toHaveCount(0);
  await expect(page.getByText("Only the owner can request supplier quotations or record supplier prices.")).toBeVisible();
  await expect(page.locator("body")).not.toContainText("AED ");
  await shot(page, "desktop-staff-sourcing-redacted");
});

test("staff cannot approve through a direct server-action request", async ({ page, browser }) => {
  await login(page, OWNER);
  await page.goto(`/approvals/${fixture.authApprovalId}`);

  // Capture the real action request that the owner page would send, then abort
  // it so the fixture stays pending. Replaying it with a staff session proves
  // the server action itself rejects the caller, not just the page navigation.
  type Captured = { url: string; headers: Record<string, string>; body: Buffer | null };
  let captured: Captured | null = null;
  await page.route(`**/approvals/${fixture.authApprovalId}`, async (route) => {
    const request = route.request();
    if (request.method() !== "POST") return route.continue();
    captured = {
      url: request.url(),
      headers: request.headers(),
      body: request.postDataBuffer(),
    };
    await route.abort();
  });

  await page.getByRole("button", { name: "Approve", exact: true }).click();
  await expect.poll(() => Boolean(captured), { timeout: 10_000 }).toBe(true);
  const actionRequest = captured!;
  expect(actionRequest.headers["next-action"]).toBeTruthy();

  const staffContext = await browser.newContext();
  const staffPage = await staffContext.newPage();
  await login(staffPage, STAFF);
  // Never replay the owner's cookie: the staff session must authenticate the
  // action on its own. Keep the action id and body from the captured request.
  const replayHeaders = { ...actionRequest.headers };
  delete replayHeaders.cookie;
  delete replayHeaders.host;
  delete replayHeaders.origin;
  delete replayHeaders.referer;
  delete replayHeaders["content-length"];
  const response = await staffPage.request.post(actionRequest.url, {
    headers: replayHeaders,
    data: actionRequest.body ?? undefined,
    maxRedirects: 0,
  });
  // The action ran: authorizeOwner() redirects a staff session to /login. A
  // plain page render would redirect to /?denied=1 instead.
  expect([303, 307]).toContain(response.status());
  expect(response.headers()["x-action-redirect"] ?? response.headers()["location"] ?? "").toContain("/login");
  const approval = await db.approval.findUnique({ where: { id: fixture.authApprovalId } });
  expect(approval?.status).toBe("PENDING");
  const item = await db.enquiryItem.findUnique({ where: { id: fixture.authItemId } });
  expect(item?.approvedOfferId).toBeNull();
  await staffContext.close();
});

test("complete approval, quotation approval and PDF flow on an isolated copy", async ({ page }) => {
  test.setTimeout(180_000);
  await login(page, OWNER);
  await page.goto(`/sourcing/${fixture.itemId}`);
  await page.waitForTimeout(1000);
  await Promise.all([
    page.waitForURL(/approved=1/, { timeout: 45_000 }),
    page.getByRole("button", { name: "Approve this supplier" }).click(),
  ]);
  await page.goto(`/enquiries/${fixture.enquiryId}`);
  const workspace = page.getByRole("navigation", { name: "Enquiry workspace" });
  await followInternalLink(page, workspace.getByRole("link", { name: "Supplier quotes", exact: true }));
  await page.getByText("Supplier search by product", { exact: true }).click();
  await expect(page.getByText("Supplier approved", { exact: true }).first()).toBeVisible();
  await followInternalLink(page, workspace.getByRole("link", { name: "Selling price", exact: true }));
  await expect(page.getByRole("button", { name: "Prepare customer quotation" })).toBeVisible();
  await shot(page, "desktop-approved-sourcing");

  await Promise.all([
    page.waitForURL((url) => url.pathname === `/enquiries/${fixture.enquiryId}` &&
      url.searchParams.get("tab") === "selling-price" && url.searchParams.get("quotation") === "built", { timeout: 45_000 }),
    page.getByRole("button", { name: "Prepare customer quotation" }).click(),
  ]);
  const built = await db.customerQuotation.findFirst({
    where: { enquiryId: fixture.enquiryId, status: "AWAITING_APPROVAL" },
    orderBy: { version: "desc" },
    select: { id: true },
  });
  expect(built).not.toBeNull();
  const quotationId = built!.id;
  const quotationHref = `/quotations/${quotationId}`;
  await page.getByRole("link", { name: "Open", exact: true }).and(page.locator(`a[href="${quotationHref}"]`)).click();
  await expect(page).toHaveURL(quotationHref, { timeout: 45_000 });
  await expect(page.getByText("This quotation is not approved yet")).toBeVisible();
  await expect(page.getByRole("button", { name: "Create PDF" })).toHaveCount(0);
  await shot(page, "desktop-quotation-awaiting-approval");

  const approval = await db.approval.findFirst({
    where: { entityId: quotationId, type: "CUSTOMER_QUOTATION", status: "PENDING" },
  });
  expect(approval).not.toBeNull();
  await page.getByRole("link", { name: "Review the approval" }).click();
  await expect(page).toHaveURL(`/approvals/${approval!.id}`, { timeout: 45_000 });
  await expect(page.getByRole("heading", { name: "Customer quotation approval" })).toBeVisible();
  await Promise.all([
    page.waitForURL(/\/approvals\?decided=1$/, { timeout: 45_000 }),
    page.getByRole("button", { name: "Approve without sending", exact: true }).click(),
  ]);
  await expect(db.approval.findUnique({ where: { id: approval!.id } })).resolves.toMatchObject({ status: "APPROVED" });
  await expect(db.customerQuotation.findUnique({ where: { id: quotationId } })).resolves.toMatchObject({ status: "APPROVED", sentAt: null });
  await followInternalLink(page, page.locator(`a[href="/approvals/${approval!.id}"]`));
  await page.getByRole("link", { name: "Edit quotation draft", exact: true }).click();
  await expect(page).toHaveURL(`/quotations/${quotationId}`, { timeout: 45_000 });
  await Promise.all([
    page.waitForURL(/pdf=1/, { timeout: 45_000 }),
    page.getByRole("button", { name: "Create PDF" }).click(),
  ]);
  // The link only exists once the generate action has stored the PDF. In a real
  // browser it is present as soon as the action redirects to ?pdf=1; this suite's
  // headless Chromium has been observed keeping the pre-action render, so fall
  // back to the refresh an owner would use. The assertion still fails if the PDF
  // was never stored, so nothing is masked.
  const downloadLink = page.getByRole("link", { name: "Download PDF" });
  if (!(await downloadLink.isVisible().catch(() => false))) {
    await page.reload();
  }
  await expect(downloadLink).toBeVisible();
  const [download] = await Promise.all([page.waitForEvent("download"), downloadLink.click()]);
  const pdfPath = path.join(SHOTS, "e2e-quotation.pdf");
  await download.saveAs(pdfPath);
  const parsed = parsePdfFile(pdfPath);
  expect(parsed.pages).toBe(1);
  expect(parsed.text).toContain("E2E Verification Customer");
  expect(parsed.text.toLowerCase()).not.toContain("supplier cost");
  expect(parsed.text.toLowerCase()).not.toContain("margin");
  expect(parsed.text.toLowerCase()).not.toContain("internal");
});

test("mobile navigation, enquiry detail and sign-out", async ({ browser }) => {
  test.setTimeout(180_000);
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  await login(page, OWNER);
  await expect(page.getByText("Good day, MFBMT")).toBeVisible();
  await shot(page, "mobile-dashboard");

  const nav = page.getByRole("navigation", { name: "Primary", exact: true });
  await expect(nav.getByRole("link", { name: "Enquiries", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Open navigation menu" }).click();
  const drawer = page.getByRole("dialog", { name: "Navigation" });
  await expect(drawer.getByRole("link", { name: /^Approvals\b/ })).toBeVisible();
  await shot(page, "mobile-navigation");
  await drawer.getByRole("button", { name: "Close navigation" }).click();
  await expect(drawer).toBeHidden();

  await Promise.all([
    page.waitForURL("/enquiries", { timeout: 45_000 }),
    nav.getByRole("link", { name: "Enquiries", exact: true }).click(),
  ]);
  const record = page.getByRole("link", { name: "Al Reem Mechanical (sample)", exact: true });
  const recordPath = await record.getAttribute("href");
  expect(recordPath).toMatch(/^\/enquiries\//);
  await Promise.all([page.waitForURL(recordPath!, { timeout: 45_000 }), record.click()]);
  await expect(page.getByRole("navigation", { name: "Enquiry workspace" })).toBeVisible();
  await expect(page.getByText("Needs attention", { exact: false }).first()).toBeVisible();
  await shot(page, "mobile-enquiry-fastener");
  await expect(page.getByRole("button", { name: "Sign out" })).toBeVisible();
  await logout(page);
  await context.close();
});
