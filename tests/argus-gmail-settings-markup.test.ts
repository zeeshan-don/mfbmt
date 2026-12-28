import { renderToPipeableStream } from "react-dom/server";
import { PassThrough } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  env: {
    GMAIL_CLIENT_ID: "",
    GMAIL_CLIENT_SECRET: "",
    APP_URL: "http://argus.test",
    EMAIL_POLL_INTERVAL_MS: 60_000,
    OCR_PROVIDER: "none",
  },
  connections: vi.fn(),
  mailboxStatus: vi.fn(),
  outlookConfigured: vi.fn(),
}));
// Ordinary workspace-owner settings never imply deployment-managed platform cost access.
vi.mock("@/lib/auth", () => ({ requireOwner: async () => ({ id:"fixture-owner",organizationId:"fixture-tenant",role:"OWNER",organizationTimezone: "Asia/Dubai" }),canViewPlatformCosts:()=>false }));
vi.mock("@/lib/procurement/durableOutreachOwner",()=>({nativeSupplierOutreachSetup:async()=>({status:"NEEDS_AUTHORIZATION"})}));
vi.mock("@/lib/procurement/buyerClarificationPermission",async(importOriginal)=>({...(await importOriginal<typeof import("@/lib/procurement/buyerClarificationPermission")>()),buyerClarificationPreview:async()=>null}));
vi.mock("@/lib/db", () => ({
  db: new Proxy({}, { get: () => ({ findFirst: async () => null, findUnique: async () => null, findMany: async () => [], count: async () => 0 }) }),
}));
vi.mock("@/lib/organization", () => ({ getCurrentOrganization: async () => null }));
vi.mock("@/lib/env", () => ({
  env: state.env,
  integrationEnv: { webSearch: () => false, exchangeRate: () => false, gmailPush: () => false, graphPush: () => false },
  whatsAppSignupConfig: () => ({ configured: false, missing: [] }),
  MAX_UPLOAD_MB: 10,
}));
vi.mock("@/lib/integrations/whatsapp", () => ({ getWhatsAppConnection: async () => null }));
vi.mock("@/lib/email/sync", () => ({ emailSyncState: () => ({}) }));
vi.mock("@/lib/email/oauth", () => ({
  microsoftConfigured: state.outlookConfigured,
  microsoftConnectionState: () => ({ connected: false, sendingEnabled: false }),
}));
vi.mock("@/lib/integrations/store", () => ({ ensureIntegrations: async () => {} }));
vi.mock("@/lib/email/mailboxes", () => ({ listMailboxConnections: state.connections }));
vi.mock("@/lib/onboarding/readiness", () => ({ readMailboxSetupState: state.mailboxStatus }));
vi.mock("@/lib/integrations/health", () => ({ getIntegrationHealthByKey: async () => new Map() }));
vi.mock("@/lib/storage", () => ({ storageDriver: "local" }));
vi.mock("@/lib/limits", () => ({ getOrgLimits: async () => ({}) }));
vi.mock("@/lib/procurement/automation", () => ({ getProcurementAutomationPolicy: async () => ({}) }));
vi.mock("@/components/whatsapp-connect", () => ({ WhatsAppConnect: () => null }));
vi.mock("@/components/profiles-section", () => ({ ProfilesSection: () => null }));
vi.mock("@/components/forwarding-credential", () => ({ ForwardingCredentialManager: () => null }));
vi.mock("@/app/actions/settings", () => Object.fromEntries([
  "testIntegrationAction", "processPreviewJobsAction", "syncEmailNowAction", "saveOutlookPreferencesAction",
  "disconnectEmailAction", "saveOrganizationAction", "addExcludedContactAction", "removeExcludedContactAction",
  "savePricingRuleAction", "togglePricingRuleAction", "deletePricingRuleAction", "saveLimitsAction",
  "saveProcurementAutomationAction", "saveResearchBudgetPolicyAction", "saveProviderRateCardAction",
  "toggleProviderRateCardAction", "createUserAction", "toggleUserAction", "disconnectMailboxConnectionAction",
].map((name) => [name, () => {}])));

import SettingsPage from "../src/app/(app)/settings/page";

async function settingsMarkup() {
  const page=await SettingsPage({ searchParams: Promise.resolve({}) });
  // Settings includes an async Server Component for independent buyer consent.
  // Render completion, not a synchronous Suspense fallback or mocked section.
  return new Promise<string>((resolve,reject)=>{
    const stream=new PassThrough();const chunks:Buffer[]=[];
    stream.on("data",chunk=>chunks.push(Buffer.from(chunk)));
    stream.once("error",reject);stream.once("end",()=>resolve(Buffer.concat(chunks).toString("utf8").replace(/<!-- -->/g,""))); // React text separators do not change visible labels.
    const render=renderToPipeableStream(page,{onAllReady(){render.pipe(stream);},onError:reject,onShellError:reject});
  });
}

function gmailForms(markup: string) {
  return Array.from(markup.matchAll(/<form\b[^>]*action="\/api\/integrations\/gmail\/start"[^>]*>[\s\S]*?<\/form>/g), ([form]) => form);
}

describe("Settings: separate Gmail mailbox controls", () => {
  beforeEach(() => {
    state.env.GMAIL_CLIENT_ID = "";
    state.env.GMAIL_CLIENT_SECRET = "";
    state.connections.mockResolvedValue([]);
    state.mailboxStatus.mockResolvedValue({ connected: false, sendingEnabled: false });
    state.outlookConfigured.mockReturnValue(false);
  });

  it("renders the distinct Sales and Procurement forms with required addresses when Gmail is configured", async () => {
    state.env.GMAIL_CLIENT_ID = "dummy-config-only";
    state.env.GMAIL_CLIENT_SECRET = "dummy-config-only";
    state.outlookConfigured.mockReturnValue(true);
    const markup = await settingsMarkup();
    const forms = gmailForms(markup);
    expect(forms).toHaveLength(2);
    for (const [index, role, label] of [[0, "SALES", "Sales"], [1, "PROCUREMENT", "Procurement"]] as const) {
      const form = forms[index];
      expect(form).toMatch(/method="get"/i);
      expect(form).toMatch(new RegExp('name="mailbox"[^>]+value="' + role + '"'));
      expect(form).toContain('name="expected_email"');
      expect(form).toMatch(/<input\b(?=[^>]*name="expected_email")(?=[^>]*required)(?=[^>]*type="email")[^>]*>/);
      expect(form).not.toContain('disabled=""');
      expect(form).toContain("Add " + label + " Gmail");
      expect(markup).toContain("Add " + label + " Outlook");
    }
    expect(markup).toContain("One mailbox is not enough");
    expect(markup).not.toContain("Platform diagnostics");
    expect(markup).toContain("Automatic buyer clarification is off.");
  });

  it("shows both Gmail controls disabled until the Gmail OAuth configuration is complete", async () => {
    state.env.GMAIL_CLIENT_ID = "missing-secret";
    const markup = await settingsMarkup();
    const forms = gmailForms(markup);
    expect(forms).toHaveLength(2);
    for (const [index, label] of ["Sales", "Procurement"].entries()) {
      expect(forms[index]).toMatch(/<input\b(?=[^>]*name="expected_email")(?=[^>]*disabled="")[^>]*>/);
      expect(forms[index]).toMatch(new RegExp('<button\\b[^>]*disabled=""[^>]*>Add ' + label + ' Gmail'));
    }
    expect(markup).toContain("sign-in are unavailable");
  });

  it("does not present stored sending permission as proof a supplier email was delivered", async () => {
    state.connections.mockResolvedValue([{ role: "PROCUREMENT", status: "CONNECTED", provider: "MICROSOFT365", address: "procurement@example.test" }]);
    state.mailboxStatus.mockResolvedValue({ connected: true, sendingEnabled: true });
    const markup = await settingsMarkup();
    expect(markup).toContain("Sending configured");
    expect(markup).toContain("This confirms setup only, not provider acceptance or delivery.");
    expect(markup).not.toContain("Ready to send");
  });

  it("keeps one connected role bound to its address and does not send through it for the other role", async () => {
    state.env.GMAIL_CLIENT_ID = "dummy-config-only";
    state.env.GMAIL_CLIENT_SECRET = "dummy-config-only";
    state.connections.mockResolvedValue([{ role: "SALES", status: "CONNECTED", provider: "GMAIL", address: "sales@example.test" }]);
    state.mailboxStatus.mockResolvedValue({ connected: true, sendingEnabled: false });
    const markup = await settingsMarkup();
    const forms = gmailForms(markup);
    expect(forms).toHaveLength(1);
    expect(forms[0]).toContain('value="PROCUREMENT"');
    expect(markup).toContain('mailbox=SALES&amp;expected_email=sales%40example.test');
    expect(markup).toContain('mailbox=SALES&amp;intent=send&amp;login_hint=sales%40example.test&amp;expected_email=sales%40example.test');
    expect(markup).toContain("Enable Sales sending");
    expect(markup).not.toContain("Enable Procurement sending");
  });
});
