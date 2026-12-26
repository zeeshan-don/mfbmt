import { test, expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { applyE2eDatabaseTarget } from "./e2e-database";
import type { PrismaClient } from "@prisma/client";

// The manual owner counteroffer workflow has been retired. The current page
// is an owner-only historical evidence view. Current agent negotiation is
// tested through native recording cases rather than an obsolete UI action.
const suffix = randomUUID().slice(0, 10);
const account = { email: `historical-owner-${suffix}@fixture.test`, password: "HistoricalFixture123!" };
const foreign = { email: `historical-foreign-${suffix}@fixture.test`, password: "HistoricalFixture123!" };
const org = "org_mfbmt", otherOrg = "org_ogs";
const supplierName = `Historical supplier ${suffix}`, publicRef = `ENQ-HISTORY-${suffix}`;
const threadRef = `historical-thread-${suffix}`, providerRef = `historical-message-${suffix}`;
const description = `Historical hex nut ${suffix}`;
let db: PrismaClient;
let fixture: { ownerId: string; foreignId: string; supplierId: string; enquiryId: string; itemId: string; quoteId: string };

test.beforeAll(async () => {
  applyE2eDatabaseTarget();
  ({ rawDb: db } = await import("../../src/lib/db-base"));
  const bcrypt = await import("bcryptjs");
  const passwordHash = await bcrypt.hash(account.password, 12);
  fixture = await db.$transaction(async tx => {
    // Only create standalone synthetic records in the disposable E2E DB. Never
    // modify demo users, phone/email connections, or hold/authorization policy.
    const owner = await tx.user.create({ data: { organizationId: org, email: account.email, name: "Historical test owner", passwordHash, role: "OWNER", isActive: true } });
    const outsider = await tx.user.create({ data: { organizationId: otherOrg, email: foreign.email, name: "Foreign test owner", passwordHash, role: "OWNER", isActive: true } });
    const supplier = await tx.supplier.create({ data: { organizationId: org, name: supplierName, email: `supplier-${suffix}@fixture.test`, status: "ACTIVE", identityStatus: "VERIFIED" } });
    const enquiry = await tx.enquiry.create({ data: { organizationId: org, publicRef, channel: "EMAIL", rawText: description, currency: "AED", status: "SOURCING", customerName: "Historical test customer" } });
    const item = await tx.enquiryItem.create({ data: { organizationId: org, enquiryId: enquiry.id, description, quantity: 10, unit: "pcs", reviewStatus: "CONFIRMED" } });
    const quote = await tx.supplierQuote.create({ data: {
      organizationId: org, kind: "RFQ", supplierId: supplier.id, enquiryItemId: item.id, token: randomUUID(), correlationToken: randomUUID(), status: "SENT", expiresAt: new Date(Date.now() + 86400000), subject: "Historical quotation request", messageBody: "Historical quotation request", sentTo: supplier.email, channel: "email", providerThreadId: threadRef, providerMessageId: providerRef, sentAt: new Date(),
      items: { create: [{ organizationId: org, description, quantity: 10, unit: "pcs", unitPrice: 1, currency: "AED" }] },
    } });
    return { ownerId: owner.id, foreignId: outsider.id, supplierId: supplier.id, enquiryId: enquiry.id, itemId: item.id, quoteId: quote.id };
  });
});

test.afterAll(async () => {
  if (!db || !fixture) return;
  await db.$transaction(async tx => {
    await tx.supplierQuote.deleteMany({ where: { organizationId: org, id: fixture.quoteId } });
    await tx.enquiryItem.deleteMany({ where: { organizationId: org, id: fixture.itemId } });
    await tx.enquiry.deleteMany({ where: { organizationId: org, id: fixture.enquiryId } });
    await tx.supplier.deleteMany({ where: { organizationId: org, id: fixture.supplierId } });
    await tx.session.deleteMany({ where: { userId: { in: [fixture.ownerId, fixture.foreignId] } } });
    await tx.user.deleteMany({ where: { OR: [{ id: fixture.ownerId, organizationId: org }, { id: fixture.foreignId, organizationId: otherOrg }] } });
  });
  await db.$disconnect();
});

async function login(page: Page, credentials: { email: string; password: string }) {
  await page.goto("/login");
  await page.fill("#email", credentials.email);
  await page.fill("#password", credentials.password);
  await Promise.all([page.waitForURL("/"), page.getByRole("button", { name: "Sign in" }).click()]);
  await page.waitForLoadState("networkidle");
}

test("owner sees exact historical quotation and thread without any counteroffer action or duplicate delivery", async ({ page }) => {
  const before = await db.supplierQuote.findUniqueOrThrow({ where: { id: fixture.quoteId } });
  const sends = await db.outboundMessage.count({ where: { organizationId: org, relatedId: fixture.quoteId } });
  await login(page, account);
  await page.goto("/suppliers/negotiations");
  await expect(page.getByText("Historical negotiation correspondence", { exact: true })).toBeVisible();
  const quote = page.locator("li").filter({ hasText: supplierName });
  await expect(quote).toContainText(description);
  await expect(quote.locator(`a[href="/enquiries/${fixture.enquiryId}"]`)).toBeVisible();
  await quote.getByText("Thread reference", { exact: true }).click();
  await expect(quote.getByText(threadRef, { exact: true })).toBeVisible();
  await expect(quote.getByText(/no manual counteroffer can be sent/i)).toBeVisible();
  await expect(quote.getByRole("button", { name: /approve|send|counteroffer/i })).toHaveCount(0);
  await page.reload();
  await expect(page.getByText(supplierName, { exact: true })).toBeVisible();
  expect(await db.supplierQuote.findUniqueOrThrow({ where: { id: fixture.quoteId } })).toEqual(before);
  expect(await db.outboundMessage.count({ where: { organizationId: org, relatedId: fixture.quoteId } })).toBe(sends);
});

test("foreign tenant owner sees neither historical supplier nor original thread evidence", async ({ page }) => {
  await login(page, foreign);
  await page.goto("/suppliers/negotiations");
  await expect(page.getByText("Historical negotiation correspondence", { exact: true })).toBeVisible();
  await expect(page.getByText(supplierName, { exact: true })).toHaveCount(0);
  await expect(page.getByText(description, { exact: false })).toHaveCount(0);
  await expect(page.getByText(threadRef, { exact: true })).toHaveCount(0);
  await expect(page.locator(`a[href="/enquiries/${fixture.enquiryId}"]`)).toHaveCount(0);
});
