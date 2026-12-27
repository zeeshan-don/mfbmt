import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { expect, test } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import { requireE2eDatabaseUrl } from "./e2e-database";
import {encryptSecret} from "../../src/lib/crypto";

test("a new client owner can accept an invitation and reach their setup checklist", async ({ page, baseURL, isMobile }) => {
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
  // Finish through an ordinary owner sign-in, independent of the invitation query state.
  await page.goto("/login?workspace="+encodeURIComponent(slug));
  await expect(page.getByLabel("Workspace")).toHaveValue(slug);
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/onboarding$/);
  await expect(page.getByRole("heading", { name: "Setup checklist" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Mark setup complete" })).toBeDisabled();

  const companyForm = page.locator("#company form");
  await companyForm.locator("[name=legalName]").fill(company);
  await companyForm.locator("[name=email]").fill(email);
  await companyForm.locator("[name=address]").fill("123 Test Street");
  await companyForm.locator("[name=inventoryMode]").selectOption("SOURCING_FIRST");
  await companyForm.getByRole("button", { name: "Save company details" }).click();
  await expect(page).toHaveURL(/\/onboarding\?saved=company$/);

  // Simulate recorded provider and worker state on the disposable database.
  const db = new PrismaClient({ datasourceUrl: databaseUrl });
  try {
    const organization = await db.organization.findUniqueOrThrow({ where: { slug } });
    const organizationId = organization.id;
    await db.pricingRule.create({ data: { organizationId, type: "MANUAL" } });
    await db.integration.upsert({
      where: { organizationId_key: { organizationId, key: "GMAIL" } },
      create: { organizationId, key: "GMAIL", name: "Fixture Gmail", status: "CONNECTED", lastSuccessAt: new Date() },
      update: { status: "CONNECTED", lastSuccessAt: new Date() },
    });
    await db.workerHeartbeat.create({ data: { workerId: slug } });
    await page.reload();
    // A generic provider status alone is not native owner authorization.
    await expect(page.getByText("Allow Argus to understand new customer enquiries and supplier replies.", { exact:true })).toBeVisible();
    await expect(page.getByText("4. Let Argus contact suppliers automatically", { exact:true })).toBeVisible();
    await expect(page.getByText("Prepare customer quotations and purchase drafts", { exact:true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Mark setup complete" })).toBeDisabled();
    const incomplete = await db.organization.findUniqueOrThrow({ where: { slug } });
    expect(incomplete.onboardingCompletedAt).toBeNull();

    // Both mailbox receipts are synthetic, tied to a disposable isolated database.
    // No provider OAuth, outbound mail, or paid AI is invoked by this test.
    if(process.env.ARGUS_TRANSPORT==="recording"&&process.env.NODE_OPTIONS?.includes("integration-net-fence")){
      for(const role of ["SALES","PROCUREMENT"] as const){
        const address=role.toLowerCase()+"-"+slug+"@example.test";
        await db.mailboxConnection.create({data:{organizationId,role,provider:"GMAIL",address,status:"CONNECTED",configJson:JSON.stringify({accountEmail:address,googleSubject:role+"-"+slug,grantedScopes:["https://www.googleapis.com/auth/gmail.readonly","https://www.googleapis.com/auth/gmail.send"],sendingEnabled:true}),secretsJson:JSON.stringify({REFRESH_TOKEN:encryptSecret("recording-fixture-only")})}});
      }
      await page.reload();
      await page.locator("#pricing form [name=value]").fill("12");
      await page.getByRole("button",{name:"Save pricing rule"}).click();
      await expect(page).toHaveURL(/\/onboarding\?saved=pricing$/);
      await page.getByRole("button",{name:"Allow business enquiry reading"}).click();
      await expect(page).toHaveURL(/\/onboarding\?reading=ready$/);
      const terms=page.locator("#commercial-draft-preparation form");
      for(const [name,value] of Object.entries({receivingLocation:"Fixture receiving warehouse",supplierPayments:"NET 30",customerPayment:"NET 30",customerDelivery:"Deliver to customer",customerLocation:"Fixture delivery point",customerExtraDays:"2",customerValidityDays:"14"}))
        await terms.locator('[name="'+name+'"]').fill(value);
      await terms.locator('[name="negotiationTiming"]').selectOption("yes");
      await terms.getByRole("button",{name:"Authorize preparation using these terms"}).click();
      await expect(page).toHaveURL(/\/onboarding\?commercial=ready$/);
      const supplier=page.locator("#supplier-sending-permission form");
      await supplier.locator('[name="duration"]').selectOption("until-revoked");
      await supplier.locator('[name="confirm"]').check();
      await supplier.getByRole("button",{name:"Start automatic supplier communication"}).click();
      await expect(page).toHaveURL(/\/onboarding\?saved=verified-outreach-authorized$/);
      await expect(page.getByRole("button",{name:"Mark setup complete"})).toBeEnabled();
      await page.getByRole("button",{name:"Mark setup complete"}).click();
      await expect(page).toHaveURL(/\/$/);
      // The normal owner has nine business destinations, not a developer menu.
      const expectedNav=["/","/enquiries","/approvals","/orders","/inventory","/suppliers","/customers","/reports","/settings"];
      if(isMobile){
        const tabs=page.getByRole("navigation",{name:"Primary"});
        await expect(tabs).toBeVisible();
        expect(await tabs.locator("a").evaluateAll(links=>links.map(l=>l.getAttribute("href")))).toEqual(["/","/enquiries","/approvals","/orders"]);
        await page.getByRole("button",{name:"Open navigation menu"}).click();
      }
      const nav=page.getByRole("navigation",{name:"Main"});
      await expect(nav).toBeVisible();
      expect(await nav.locator("a").evaluateAll(links=>links.map(l=>l.getAttribute("href")))).toEqual(expectedNav);
      if(isMobile)await page.getByRole("button",{name:"Close navigation"}).click();
      expect((await db.organization.findUniqueOrThrow({where:{slug}})).onboardingCompletedAt).not.toBeNull();
      expect(await db.sourcingPolicy.findFirst({where:{organizationId}})).toMatchObject({outreachEnabled:true,followUpEnabled:true,negotiationEnabled:true,purchasingEnabled:false,customerQuotingEnabled:false});
      expect(await db.outboundMessage.count({where:{organizationId}})).toBe(0);
      expect(await db.approval.count({where:{organizationId}})).toBe(0);
      expect(await db.pricingRule.count({where:{organizationId}})).toBe(2);
      for(const action of ["organization.updated","pricing_rule.created","procurement.native_reading_authorized","procurement.native_commercial_authorized","procurement.verified_outreach_authorized","onboarding.completed"])
        expect(await db.auditLog.count({where:{organizationId,action}})).toBe(1);

    }

  } finally {
    await db.$disconnect();
  }

  await page.goto(inviteUrl);
  await expect(page.getByText("This invitation was already used")).toBeVisible();
});

