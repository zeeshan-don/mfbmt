import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { expect, test } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import { requireE2eDatabaseUrl } from "./e2e-database";

test("a new client owner can accept an invitation and reach their setup checklist", async ({ page, baseURL }) => {
  const slug = "client-" + randomUUID().slice(0, 8);
  const email = slug + "@example.com";
  const company = "Client " + slug;
  const password = "TestOwner-Pass-2026";
  const databaseUrl = requireE2eDatabaseUrl();
  const output = execFileSync(process.execPath, [
    "node_modules/tsx/dist/cli.mjs", "src/scripts/operator.ts", "create-org",
    "--name", company, "--slug", slug, "--owner-email", email, "--owner-name", "Test Client Owner",
  ], {
    env: { ...process.env, DATABASE_URL: databaseUrl, APP_URL: baseURL },
    encoding: "utf8",
  });
  const inviteUrl = output.split(/\r?\n/).find((line) => line.startsWith(baseURL + "/accept-invite?"));
  if (!inviteUrl) throw new Error("The provisioning command did not return a local invitation.");

  await page.goto(inviteUrl);
  await expect(page.getByText(email, { exact: true })).toBeVisible();
  await page.getByLabel("Choose a password").fill(password);
  await page.getByLabel("Confirm password").fill(password);
  await page.getByRole("button", { name: "Create owner account" }).click();
  await expect(page.getByText("Owner account created.", { exact: false })).toBeVisible();
  await expect(page.getByLabel("Workspace")).toHaveValue(slug);

  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByLabel("Password", { exact: true }).fill("Incorrect-Password-2026");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByText("Email or password is incorrect.")).toBeVisible();
  await expect(page.getByLabel("Workspace")).toHaveValue(slug);
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/onboarding$/);
  await expect(page.getByRole("heading", { name: "Setup checklist" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Mark setup complete" })).toBeDisabled();

  await page.getByRole("link", { name: "Edit company details" }).click();
  const companyForm = page.locator("#company form");
  await companyForm.locator("[name=legalName]").fill(company);
  await companyForm.locator("[name=email]").fill(email);
  await companyForm.locator("[name=address]").fill("123 Test Street");
  await companyForm.locator("[name=inventoryMode]").selectOption("SOURCING_FIRST");
  await companyForm.getByRole("button", { name: "Save company details" }).click();
  await expect(page).toHaveURL(/\/settings\?saved=1(?:#company)?$/);

  // Simulate recorded provider and worker state on the disposable database.
  const db = new PrismaClient({ datasourceUrl: databaseUrl });
  try {
    const organization = await db.organization.findUniqueOrThrow({ where: { slug } });
    const organizationId = organization.id;
    await db.pricingRule.create({ data: { organizationId, type: "MANUAL" } });
    await db.integration.update({
      where: { organizationId_key: { organizationId, key: "GMAIL" } },
      data: { status: "CONNECTED", lastSuccessAt: new Date() },
    });
    await db.workerHeartbeat.create({ data: { workerId: slug } });
    await page.getByRole("link", { name: "Setup checklist" }).click();
    // A generic provider status alone is not native owner authorization.
    await expect(page.getByText("One permission for the automatic procurement assistant, not a workflow or developer switch.", { exact:true })).toBeVisible();
    await expect(page.getByText("Automatic supplier email permission", { exact:true })).toBeVisible();
    await expect(page.getByText("Prepare customer quotations and purchase drafts", { exact:true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Mark setup complete" })).toBeDisabled();
    const incomplete = await db.organization.findUniqueOrThrow({ where: { slug } });
    expect(incomplete.onboardingCompletedAt).toBeNull();
  } finally {
    await db.$disconnect();
  }

  await page.goto(inviteUrl);
  await expect(page.getByText("This invitation was already used")).toBeVisible();
});

