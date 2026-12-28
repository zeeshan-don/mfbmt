import { expect, test } from "@playwright/test";

test("enquiry tabs only render their own content, including on a narrow screen", async ({ page }) => {
  test.setTimeout(180_000);
  await page.goto("/login");
  await page.locator("#email").fill("owner@mfbmt.local");
  await page.locator("#password").fill("ChangeMe123!");
  // The sample-owner fixture is intentionally not configured for live automation.
  await Promise.all([page.waitForURL(url => ["/", "/onboarding"].includes(url.pathname)), page.getByRole("button", { name: "Sign in" }).click()]);
  await page.goto("/demo");
  const href = await page.getByRole("link", { name: "Enquiry with 3 lines" }).getAttribute("href");
  expect(href).toMatch(/^\/enquiries\//);
  await page.goto(href!);

  const nav = page.getByRole("navigation", { name: "Enquiry workspace" });
  const labels = ["Overview", "Products", "Supplier quotes", "Selling price", "Activity"];
  const bodies = [
    page.getByRole("heading", { name: "Next step" }),
    page.getByRole("heading", { name: "Requested products" }),
    page.getByRole("heading", { name: "Compare suppliers", exact: true }),
    page.getByRole("heading", { name: "Selling price simulator" }),
    page.getByRole("heading", { name: "Source conversation" }),
  ];

  const attention = page.locator("#attention-details");
  await expect(attention.getByText("View details", { exact: true })).toBeVisible();
  await expect(attention.locator("ul")).toBeHidden();
  await attention.locator("summary").press("Enter");
  await expect(attention).toHaveAttribute("open", "");
  await expect(attention.getByText("Product details need checking", { exact: true })).toBeVisible();
  await attention.locator("summary").press("Enter");
  await expect(attention.locator("ul")).toBeHidden();

  await expect(nav.getByRole("link")).toHaveText(labels);
  for (const [index, label] of labels.entries()) {
    const tab = nav.getByRole("link", { name: label, exact: true });
    const tabHref = await tab.getAttribute("href");
    expect(tabHref).toMatch(/^\/enquiries\/[^/?#]+(?:\?tab=[a-z-]+)?$/);
    await Promise.all([
      page.waitForURL(tabHref!, { waitUntil: "domcontentloaded", timeout: 45_000 }),
      tab.click(),
    ]);
    await expect(nav.locator('[aria-current="page"]')).toHaveText(label);
    await expect(bodies[index]).toBeVisible({ timeout: 45_000 });
    for (const [otherIndex, body] of bodies.entries()) {
      if (otherIndex !== index) await expect(body).toHaveCount(0);
    }
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow, `${label} should not horizontally overflow the viewport`).toBeLessThanOrEqual(2);
  }

  await page.goto(`${href}?tab=compare`);
  await expect(nav.locator('[aria-current="page"]')).toHaveText("Supplier quotes");
  await expect(bodies[2]).toBeVisible();

  await page.goto(`${href}?previewOffer=nonexistent#compare-suppliers`);
  await expect(nav.locator('[aria-current="page"]')).toHaveText("Supplier quotes");
  await expect(page.getByRole("region", { name: "Offer selection preview" })).toBeVisible();
});
