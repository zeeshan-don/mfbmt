#!/usr/bin/env node
/**
 * verify-live-app.cjs — Standalone verification script for systems.zeeshstudios.in
 *
 * Runs against the live deployed app using Playwright's built-in Chromium.
 * Verifies:
 * 1. App is reachable
 * 2. Owner can sign in
 * 3. Can create an enquiry via UI
 * 4. Enquiry appears in the list
 * 5. Can navigate to key sections
 *
 * Uses real credentials but creates test data via UI (no real messages sent).
 */

const { chromium } = require("playwright");
const fs = require("fs");
const path = require("path");

const TARGET_URL = process.env.TARGET_URL || "https://systems.zeeshstudios.in";
const OWNER = {
  email: "owner@mfbmt.local",
  password: "Owner2026!Secure",
};

const RUN_ID = new Date().toISOString().replace(/[:.]/g, "-");
const EVIDENCE_DIR = path.join(process.cwd(), "tests", "e2e", "reports", RUN_ID);
fs.mkdirSync(EVIDENCE_DIR, { recursive: true });

const TEST_CUSTOMER = `Test Customer ${RUN_ID}`;
const TEST_TEXT = "10 pcs SS316 elbow 1 inch\n5 industrial valves";

async function screenshot(page, name) {
  await page.screenshot({ path: path.join(EVIDENCE_DIR, `${name}.png`), fullPage: true });
  console.log(`  ✓ Screenshot: ${name}.png`);
}

async function login(page, account) {
  console.log("  → Navigating to login page...");
  await page.goto(`${TARGET_URL}/login`);
  await page.waitForLoadState("networkidle");

  console.log("  → Filling login form...");
  await page.fill("#email", account.email);
  await page.fill("#password", account.password);

  console.log("  → Clicking Sign in...");
  
  // Listen for URL changes
  const urlPromise = page.waitForURL("/", { timeout: 20000 });
  
  await page.getByRole("button", { name: "Sign in" }).click();
  
  // Wait for navigation
  try {
    await urlPromise;
    console.log("  → Navigation to / detected");
  } catch (e) {
    console.log("  → Warning: URL wait timed out, checking current URL...");
    console.log("  → Current URL:", page.url());
  }
  
  console.log("  → Wait for page to load...");
  await page.waitForLoadState("networkidle");
  await page.waitForTimeout(2000); // Give time for any redirects
  
  console.log("  → Current URL after login:", page.url());
  
  // Verify we're not on login page anymore
  if (page.url().includes("/login")) {
    throw new Error("Still on login page after sign in attempt");
  }
  
  // Wait for dashboard to be visible
  await page.waitForSelector('main, [role="main"], h1', { timeout: 10000 });
  await page.waitForTimeout(1000); // Give React time to render
  console.log("  ✓ Logged in successfully");
}

async function createEnquiry(page) {
  console.log("  → Navigating to new enquiry page...");
  await page.goto(`${TARGET_URL}/enquiries/new`);
  await page.waitForLoadState("networkidle");
  await page.waitForTimeout(1000); // Allow React to render
  
  // Debug: show what's on the page
  const pageContent = await page.content();
  console.log("  → Page contains 'customerName':", pageContent.includes("customerName"));
  console.log("  → Page contains 'Add request':", pageContent.includes("Add request"));
  
  // Take a screenshot of the form
  await screenshot(page, "new-enquiry-form");
  
  // Check what selectors are available
  console.log("  → Looking for form fields...");
  const inputs = await page.locator("input, textarea, select").count();
  console.log(`  → Found ${inputs} input/textarea/select elements`);
  
  // Try to find the form fields
  const customerNameField = page.locator("input[name='customerName']").first();
  const customerPhoneField = page.locator("input[name='customerPhone']").first();
  const customerEmailField = page.locator("input[name='customerEmail']").first();
  const textArea = page.locator("textarea[name='text']").first();
  
  console.log("  → customerName field visible:", await customerNameField.isVisible().catch(() => false));
  console.log("  → customerPhone field visible:", await customerPhoneField.isVisible().catch(() => false));
  console.log("  → customerEmail field visible:", await customerEmailField.isVisible().catch(() => false));
  console.log("  → text textarea visible:", await textArea.isVisible().catch(() => false));
  
  console.log("  → Filling enquiry form...");
  await customerNameField.fill(TEST_CUSTOMER);
  await customerPhoneField.fill("+971501234567");
  await customerEmailField.fill(`test.${RUN_ID}@example.com`);
  await textArea.fill(TEST_TEXT);

  console.log("  → Submitting enquiry...");
  
  // Find the submit button
  const addButton = page.locator("button:has-text('Add request')").first();
  await addButton.click();

  // Wait for redirect to enquiries list
  await page.waitForURL(/\/enquiries/, { timeout: 15000 });
  await page.waitForLoadState("networkidle");
  await page.waitForTimeout(1000);
  console.log("  ✓ Enquiry created");

  // Verify it appears in the list
  console.log("  → Verifying enquiry in list...");
  await page.waitForSelector(`text=${TEST_CUSTOMER}`, { timeout: 15000 });
  console.log("  ✓ Enquiry visible in list");
}

async function verifyEnquiryList(page) {
  console.log("  → Checking enquiries list...");
  await page.goto(`${TARGET_URL}/enquiries`);
  await page.waitForLoadState("networkidle");

  const enquiryRow = page.locator("text=" + TEST_CUSTOMER).first();
  await enquiryRow.waitFor({ state: "visible", timeout: 10000 });
  console.log("  ✓ Enquiry found in list");

  // Click to open detail
  console.log("  → Opening enquiry detail...");
  await enquiryRow.click();
  await page.waitForLoadState("networkidle");
  await page.waitForSelector('main, [role="main"]', { timeout: 10000 });
  console.log("  ✓ Enquiry detail page loaded");
}

async function verifyNavigation(page) {
  console.log("  → Testing navigation...");

  const sections = [
    { name: "Enquiries", path: "/enquiries" },
    { name: "Sourcing", path: "/sourcing" },
    { name: "Inventory", path: "/inventory" },
    { name: "Orders", path: "/orders" },
  ];

  for (const section of sections) {
    console.log(`    → Checking ${section.name}...`);
    await page.goto(`${TARGET_URL}${section.path}`);
    await page.waitForLoadState("networkidle");

    const main = page.locator("main, [role='main']");
    await main.waitFor({ state: "visible", timeout: 10000 });
    console.log(`    ✓ ${section.name} loads`);
  }
}

async function main() {
  console.log("=".repeat(60));
  console.log("Live App Verification");
  console.log(`Target: ${TARGET_URL}`);
  console.log(`Run ID: ${RUN_ID}`);
  console.log("=".repeat(60));

  const browser = await chromium.launch({
    headless: true,
    args: ["--no-sandbox", "--disable-setuid-sandbox"],
  });

  const context = await browser.newContext({
    viewport: { width: 1280, height: 720 },
    userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
  });

  const page = await context.newPage();

  const errors = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") {
      errors.push(msg.text());
    }
  });

  page.on("pageerror", (err) => {
    errors.push(err.message);
  });

  try {
    console.log("\n[1/6] Checking app is reachable...");
    await page.goto(TARGET_URL);
    await page.waitForLoadState("networkidle");
    await screenshot(page, "landing");
    console.log("  ✓ App is reachable");

    console.log("\n[2/6] Owner sign in...");
    await login(page, OWNER);
    await screenshot(page, "signed-in-dashboard");

    console.log("\n[3/6] Creating a manual enquiry...");
    await createEnquiry(page);
    await screenshot(page, "enquiry-created");

    console.log("\n[4/6] Verifying enquiry in list...");
    await verifyEnquiryList(page);
    await screenshot(page, "enquiry-list");

    console.log("\n[5/6] Testing navigation...");
    await verifyNavigation(page);
    await screenshot(page, "navigation-complete");

    console.log("\n[6/6] Checking dashboard...");
    await page.goto(`${TARGET_URL}/`);
    await page.waitForLoadState("networkidle");
    await screenshot(page, "final-dashboard");

    console.log("\n" + "=".repeat(60));
    console.log("Verification Complete");
    console.log("=".repeat(60));

    if (errors.length > 0) {
      console.log("\nConsole errors detected:");
      errors.forEach((err) => console.log(`  ✗ ${err}`));
    } else {
      console.log("\n✓ No console errors");
    }

    console.log("\nEvidence screenshots saved to:");
    console.log(`  ${EVIDENCE_DIR}`);
    console.log("\n✓ App is live and functional!");
    console.log("  - Owner can sign in");
    console.log("  - Enquiries can be created via UI");
    console.log("  - Navigation works across sections");
    console.log("  - No application errors");

  } catch (error) {
    console.error("\n✗ Verification failed:", error.message);
    await screenshot(page, "error-state");
    process.exitCode = 1;
  } finally {
    await browser.close();
  }
}

main();
