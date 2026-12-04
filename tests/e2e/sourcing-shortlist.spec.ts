import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import { requireE2eDatabaseUrl } from "./e2e-database";

test("ranked shortlist renders with links and evidence details", async ({ page }) => {
  const id = "shortlist-" + randomUUID();
  const db = new PrismaClient({ datasourceUrl: requireE2eDatabaseUrl() });
  const organizationId = "org_mfbmt";
  const candidate = { id: id + "-supplier", canonicalName: "Verified Fittings Exporter", country: "AE", matchStatus: "EXACT" };
  try {
    await db.enquiry.create({ data: {
      id, organizationId, publicRef: id, channel: "MANUAL", rawText: "Carbon steel elbow",
      items: { create: { id, organizationId, description: "Carbon steel elbow", quantity: 10, quantityToSource: 10, unit: "pcs" } },
    } });
    await db.researchRun.create({ data: {
      id, organizationId, enquiryId: id, enquiryItemId: id, status: "COMPLETED",
      summaryJson: JSON.stringify({ candidates: 1, exact: 1, suppliersWithEvidence: 1 }),
      reportJson: JSON.stringify({ shortlist: [candidate], coverageTarget: { min: 15, max: 20, reached: false }, stopReason: "The configured search rounds finished." }),
      candidates: { create: { ...candidate, organizationId, candidateKey: id, domain: "example.com", confidence: 0.95, matchJson: JSON.stringify({ explanation: "Published technical data matched the requested diameter." }) } },
    } });
    await page.goto("/login?workspace=mfbmt");
    await page.getByLabel("Email", { exact: true }).fill("owner@mfbmt.local");
    await page.getByLabel("Password", { exact: true }).fill("ChangeMe123!");
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page).toHaveURL(/\/$/);
    await page.goto("/sourcing/" + id);
    await expect(page.getByText("Supplier shortlist below target")).toBeVisible();
    const shortlist = page.getByRole("list", { name: "Ranked supplier shortlist" });
    await expect(shortlist.getByRole("link", { name: candidate.canonicalName })).toBeVisible();
    const details = page.locator("#research-supplier-" + candidate.id);
    await details.locator("summary").click();
    await expect(details.getByText("Published technical data matched the requested diameter.")).toBeVisible();
  } finally {
    await db.enquiry.deleteMany({ where: { id, organizationId } });
    await db.$disconnect();
  }
});

