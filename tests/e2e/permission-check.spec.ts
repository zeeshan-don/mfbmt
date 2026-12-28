process.env.DEMO_MODE = process.env.DEMO_MODE ?? "true";
import { test, expect, type Page } from "@playwright/test";
import { applyE2eDatabaseTarget } from "./e2e-database";

test.beforeAll(async () => {
  applyE2eDatabaseTarget();
  const { db } = await import("../../src/lib/db");
  const bcrypt = await import("bcryptjs");
  const hash = await bcrypt.hash("ChangeMe123!", 12);
  const existing = await db.user.findFirst({ where: { organizationId: "org_mfbmt", email: "staff@mfbmt.local" } });
  const permissions = JSON.stringify(["enquiries.view", "enquiries.review", "sourcing.view", "inventory.view", "suppliers.view"]);
  if (existing) await db.user.update({ where: { id: existing.id }, data: { passwordHash: hash, role: "STAFF", permissions, isActive: true } });
  else await db.user.create({ data: { organizationId: "org_mfbmt", email: "staff@mfbmt.local", name: "Staff User", role: "STAFF", permissions, passwordHash: hash, isActive: true } });
});

async function login(page: Page, email: string) {
  await page.goto("/login");
  await page.fill("#email", email);
  await page.fill("#password", "ChangeMe123!");
  await Promise.all([page.waitForURL(url => url.pathname === "/" || (email === "owner@mfbmt.local" && url.pathname === "/onboarding")), page.getByRole("button", { name: "Sign in" }).click()]);
  await page.waitForLoadState("networkidle");
}

test("staff direct access to restricted pages", async ({ page }) => {
  await login(page, "staff@mfbmt.local");
  for (const path of ["/price-review", "/anti-commission", "/reporting", "/settings"]) {
    await page.goto(path);
    await page.waitForURL(/\?denied=1$/);
    expect(page.url()).not.toContain(path);
  }
  await page.goto("/quote-tracking");
  await page.waitForLoadState("networkidle");
  expect(page.url()).toContain("/quote-tracking");
});

test("owner sees the procurement setup section", async ({ page }) => {
  await login(page, "owner@mfbmt.local");
  await page.goto("/settings");
  await expect(page.getByRole("heading", { name: "Procurement setup" })).toBeVisible();
  await expect(page.getByText("Company mailbox and sender")).toBeVisible();
  await expect(page.getByText("What still needs setup")).toBeVisible();
  await expect(page.getByText("Verified supplier outreach authorization", { exact:true })).toBeVisible();
  await expect(page.getByRole("link", { name: "Automation Controls", exact:true }).first()).toBeVisible();
  await expect(page.getByRole("button", { name: "Save procurement setup" })).toHaveCount(0);
});
