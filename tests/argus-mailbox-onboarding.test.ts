import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MailboxRow } from "../src/lib/email/mailboxes";

const mocks = vi.hoisted(() => ({
  integration: vi.fn(),
  products: vi.fn(),
  rules: vi.fn(),
  whatsapp: vi.fn(),
  organization: vi.fn(),
  worker: vi.fn(),
  mailboxes: vi.fn<() => Promise<MailboxRow[]>>(),
}));

vi.mock("../src/lib/db", () => ({
  db: {
    integration: { findFirst: mocks.integration },
    product: { count: mocks.products },
    pricingRule: { count: mocks.rules },
  },
}));
vi.mock("../src/lib/integrations/whatsapp", () => ({ getWhatsAppConnection: mocks.whatsapp }));
vi.mock("../src/lib/organization", () => ({ getCurrentOrganization: mocks.organization }));
vi.mock("../src/lib/workflow/jobs", () => ({ workerLiveness: mocks.worker }));
vi.mock("../src/lib/email/mailboxes", () => ({
  MAILBOX_ROLES: ["SALES", "PROCUREMENT"],
  listMailboxConnections: mocks.mailboxes,
  getMailboxConfig: async (row: MailboxRow) => JSON.parse(row.configJson),
  readMailboxSecrets: async (row: MailboxRow) => JSON.parse(row.secretsJson),
}));

import { getOnboardingReadiness } from "../src/lib/onboarding/readiness";

function row(role: string, address: string, scopes = ["Mail.Read", "Mail.Send"]): MailboxRow {
  return {
    id: role,
    role,
    organizationId: "org-1",
    provider: "MICROSOFT365",
    address,
    displayName: null,
    status: "CONNECTED",
    configJson: JSON.stringify({ accountEmail: address, sendingEnabled: true, grantedScopes: scopes }),
    secretsJson: JSON.stringify({ REFRESH_TOKEN: "stub-only" }),
    lastError: null,
    lastSyncAt: null,
    lastSuccessAt: null,
    updatedAt: new Date(0),
  };
}

const gmailRead = "https://www.googleapis.com/auth/gmail.readonly";
const gmailSend = "https://www.googleapis.com/auth/gmail.send";
function gmailRow(role: string, address: string, scopes: string[], verified = true): MailboxRow {
  return {
    ...row(role, address),
    provider: "GMAIL",
    configJson: JSON.stringify({
      accountEmail: address,
      googleSubject: verified ? "google-verified-" + role : "",
      grantedScopes: scopes,
      sendingEnabled: true,
    }),
  };
}

describe("Argus mailbox onboarding readiness", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.organization.mockResolvedValue({
      address: "Dubai",
      email: "team@test.example",
      legalName: "Argus Test",
      inventoryMode: "SOURCING_FIRST",
    });
    mocks.products.mockResolvedValue(0);
    mocks.rules.mockResolvedValue(1);
    mocks.worker.mockResolvedValue({ status: "HEALTHY" });
    mocks.whatsapp.mockResolvedValue(null);
    mocks.integration.mockResolvedValue(null);
    mocks.mailboxes.mockResolvedValue([]);
  });

  it("completes with two distinct authenticated split mailboxes and no legacy integration", async () => {
    mocks.mailboxes.mockResolvedValue([row("SALES", "sales@test.example"), row("PROCUREMENT", "buy@test.example")]);
    const readiness = await getOnboardingReadiness();
    expect(readiness.mailbox).toBeUndefined();
    expect(readiness.splitEmail).toMatchObject({ intakeReady: true, sendingReady: true, distinctIdentities: true });
    expect(readiness.canComplete).toBe(true);
  });

  it("distinguishes a read-only role from sending consent", async () => {
    mocks.mailboxes.mockResolvedValue([row("SALES", "sales@test.example"), row("PROCUREMENT", "buy@test.example", ["Mail.Read"])]);
    const readiness = await getOnboardingReadiness();
    expect(readiness.splitEmail).toMatchObject({ intakeReady: true, sendingReady: false, distinctIdentities: true });
    expect(readiness.splitEmail?.roles[1]).toMatchObject({ role: "PROCUREMENT", connected: true, sendingEnabled: false });
    expect(readiness.canComplete).toBe(false);
  });

  it("does not let WhatsApp or a legacy mailbox hide a missing or unauthenticated split role", async () => {
    mocks.integration.mockResolvedValue({ key: "GMAIL", status: "CONNECTED" });
    mocks.whatsapp.mockResolvedValue({ connected: true });
    mocks.mailboxes.mockResolvedValue([{ ...row("SALES", "sales@test.example"), secretsJson: "{}" }]);
    const readiness = await getOnboardingReadiness();
    expect(readiness.mailbox).toBeUndefined();
    expect(readiness.splitEmail).toMatchObject({ intakeReady: false, sendingReady: false, distinctIdentities: false });
    expect(readiness.canComplete).toBe(false);
  });

  it("rejects the same mailbox address for both roles", async () => {
    mocks.mailboxes.mockResolvedValue([row("SALES", "shared@test.example"), row("PROCUREMENT", "SHARED@test.example")]);
    const readiness = await getOnboardingReadiness();
    expect(readiness.splitEmail?.distinctIdentities).toBe(false);
    expect(readiness.canComplete).toBe(false);
  });

  it("supports distinct verified Gmail roles while requiring separate Gmail sending consent", async () => {
    const sales = gmailRow("SALES", "sales@test.example", [gmailRead, gmailSend]);
    const procurementRead = gmailRow("PROCUREMENT", "buy@test.example", [gmailRead]);
    mocks.mailboxes.mockResolvedValue([sales, procurementRead]);
    expect(await getOnboardingReadiness()).toMatchObject({
      splitEmail: { intakeReady: true, sendingReady: false, distinctIdentities: true }, canComplete: false,
    });

    const procurementReady = gmailRow("PROCUREMENT", "buy@test.example", [gmailRead, gmailSend]);
    mocks.mailboxes.mockResolvedValue([sales, procurementReady]);
    expect(await getOnboardingReadiness()).toMatchObject({
      splitEmail: { intakeReady: true, sendingReady: true, distinctIdentities: true }, canComplete: true,
    });
  });

  it("does not mark a Gmail binding ready without a verified identity and a read grant", async () => {
    const sales = gmailRow("SALES", "sales@test.example", [gmailRead, gmailSend]);
    mocks.mailboxes.mockResolvedValue([sales, gmailRow("PROCUREMENT", "buy@test.example", [gmailRead, gmailSend], false)]);
    expect(await getOnboardingReadiness()).toMatchObject({ splitEmail: { intakeReady: false }, canComplete: false });

    mocks.mailboxes.mockResolvedValue([sales, gmailRow("PROCUREMENT", "buy@test.example", [gmailSend])]);
    expect(await getOnboardingReadiness()).toMatchObject({ splitEmail: { intakeReady: false }, canComplete: false });
  });

  it("rejects different address aliases of the same Google account", async () => {
    const rows = [gmailRow("SALES", "alias-a@example.test", [gmailRead, gmailSend]), gmailRow("PROCUREMENT", "alias-b@example.test", [gmailRead, gmailSend])];
    for (const entry of rows) entry.configJson = JSON.stringify({ ...JSON.parse(entry.configJson), googleSubject: "one-verified-subject" });
    mocks.mailboxes.mockResolvedValue(rows);
    expect(await getOnboardingReadiness()).toMatchObject({ splitEmail: { distinctIdentities: false }, canComplete: false });
  });

  it.each([
    ["same-tenant", "same-tenant", false],
    ["same-tenant", undefined, false],
    ["tenant-one", "tenant-two", true],
  ])("checks mailbox role identity for Outlook aliases (%s/%s)", async (a, b, distinct) => {
    const rows = [row("SALES", "alias-a@example.test"), row("PROCUREMENT", "alias-b@example.test")];
    for (const [i, entry] of rows.entries()) entry.configJson = JSON.stringify({ ...JSON.parse(entry.configJson), graphUserId: "same-graph-account", tenantId: i === 0 ? a : b });
    mocks.mailboxes.mockResolvedValue(rows);
    expect(await getOnboardingReadiness()).toMatchObject({ splitEmail: { distinctIdentities: distinct }, canComplete: distinct });
  });

  it("preserves the legacy or WhatsApp alternate path before split mode is configured", async () => {
    mocks.integration.mockResolvedValue({ key: "GMAIL", status: "CONNECTED" });
    expect(await getOnboardingReadiness()).toMatchObject({ splitEmail: null, canComplete: true });
    mocks.integration.mockResolvedValue(null);
    mocks.whatsapp.mockResolvedValue({ connected: true });
    expect(await getOnboardingReadiness()).toMatchObject({ splitEmail: null, canComplete: true });
  });
});
