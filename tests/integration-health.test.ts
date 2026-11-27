import { describe, expect, it } from "vitest";
import { INTEGRATION_HEALTH_LABELS, integrationHealthState } from "../src/lib/integrations/health";
import type { IntegrationDiagnostic } from "../src/lib/integrations/diagnostics";

function diagnostic(overrides: Partial<IntegrationDiagnostic>): IntegrationDiagnostic {
  return {
    key: "MICROSOFT365",
    label: "Microsoft 365 / Outlook",
    configured: true,
    connected: false,
    authenticated: null,
    usable: false,
    status: "NOT_VERIFIED",
    lastCheckedAt: null,
    lastSuccessAt: null,
    lastSyncAt: null,
    lastError: null,
    detail: "",
    remediation: null,
    ...overrides,
  };
}

describe("integration health", () => {
  it("reports NOT_CONFIGURED when the credentials are absent, even if a stale row says connected", () => {
    expect(
      integrationHealthState(
        diagnostic({ configured: false, connected: true, status: "CONNECTED", lastSuccessAt: "2026-11-01T00:00:00Z" }),
      ),
    ).toBe("NOT_CONFIGURED");
  });

  it("reports CONFIGURED when credentials exist but nothing has been verified", () => {
    expect(integrationHealthState(diagnostic({ status: "NOT_VERIFIED" }))).toBe("CONFIGURED");
  });

  it("reports VERIFIED only after a real successful check", () => {
    expect(
      integrationHealthState(
        diagnostic({ connected: true, authenticated: true, status: "CONNECTED", lastSuccessAt: "2026-11-27T00:00:00Z" }),
      ),
    ).toBe("VERIFIED");
  });

  it("distinguishes an expired authorisation from a plain failure", () => {
    expect(
      integrationHealthState(
        diagnostic({
          status: "NEEDS_ATTENTION",
          lastError: "Mailbox authorisation expired. Reconnect the mailbox in Settings.",
        }),
      ),
    ).toBe("EXPIRED");
    expect(
      integrationHealthState(diagnostic({ status: "NEEDS_ATTENTION", lastError: "Provider returned HTTP 500." })),
    ).toBe("FAILED");
  });

  it("treats a connected provider with a recorded error as not verified", () => {
    expect(
      integrationHealthState(
        diagnostic({
          connected: true,
          authenticated: true,
          status: "CONNECTED",
          lastSuccessAt: "2026-11-27T00:00:00Z",
          lastError: "Quota exceeded.",
        }),
      ),
    ).toBe("FAILED");
  });

  it("gives every state a human label", () => {
    for (const state of ["NOT_CONFIGURED", "CONFIGURED", "VERIFIED", "FAILED", "EXPIRED"] as const) {
      expect(INTEGRATION_HEALTH_LABELS[state]).toBeTruthy();
    }
  });
});
