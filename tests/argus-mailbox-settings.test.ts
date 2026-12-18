import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  authorizeOwner: vi.fn(),
  findMailbox: vi.fn(),
  updateMailbox: vi.fn(),
  writeAudit: vi.fn(),
  revalidateOrgPath: vi.fn(),
}));
vi.mock("@/lib/auth", () => ({ authorizeOwner: mocks.authorizeOwner }));
vi.mock("@/lib/db", () => ({
  db: { mailboxConnection: { findFirst: mocks.findMailbox, update: mocks.updateMailbox } },
}));
vi.mock("@/lib/audit", () => ({ writeAudit: mocks.writeAudit }));
vi.mock("@/lib/revalidate", () => ({ revalidateOrgPath: mocks.revalidateOrgPath }));
vi.mock("@/lib/email/mailboxes", async (importOriginal) => ({
  normalizeMailboxRole: (await importOriginal<typeof import("../src/lib/email/mailboxes")>()).normalizeMailboxRole,
}));
vi.mock("next/navigation", () => ({ redirect: (path: string) => { throw new Error(path); } }));

import { disconnectMailboxConnectionAction } from "../src/app/actions/settings";

function mailboxForm(role: string): FormData {
  const form = new FormData();
  form.set("role", role);
  // The client does not choose the target through a mailbox address, status, provider, or tenant.
  form.set("address", "other@elsewhere.example");
  form.set("status", "CONNECTED");
  form.set("organizationId", "not-the-owner");
  return form;
}

describe("split mailbox settings actions", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.authorizeOwner.mockResolvedValue({ id: "owner", name: "Owner", organizationId: "org-1" });
    mocks.findMailbox.mockResolvedValue({ id: "procurement-mailbox", address: "buy@our.example" });
  });

  it("clears only the authorized organization's requested role and keeps its split binding", async () => {
    await expect(disconnectMailboxConnectionAction(mailboxForm("PROCUREMENT")))
      .rejects.toThrow("/settings?saved=mailbox-disconnected#email");
    expect(mocks.findMailbox).toHaveBeenCalledOnce();
    expect(mocks.findMailbox).toHaveBeenCalledWith({
      where: { role: "PROCUREMENT", organizationId: "org-1" },
      select: { id: true, address: true },
    });
    expect(mocks.updateMailbox).toHaveBeenCalledOnce();
    expect(mocks.updateMailbox).toHaveBeenCalledWith({
      where: { id: "procurement-mailbox", organizationId: "org-1" },
      data: {
        status: "DISCONNECTED",
        configJson: "{}",
        secretsJson: "{}",
        lastSyncAt: null,
        lastSuccessAt: null,
        lastError: expect.stringContaining("Polling and sending"),
      },
    });
    expect(mocks.writeAudit).toHaveBeenCalledWith(expect.objectContaining({
      action: "integration.mailbox_disconnected",
      meta: { role: "PROCUREMENT", address: "buy@our.example" },
    }));
  });

  it("rejects invalid roles and non-owners before accessing a mailbox", async () => {
    await expect(disconnectMailboxConnectionAction(mailboxForm("legacy"))).rejects.toThrow("invalid-mailbox");
    mocks.authorizeOwner.mockResolvedValue(null);
    await expect(disconnectMailboxConnectionAction(mailboxForm("SALES"))).rejects.toThrow("/login");
    expect(mocks.findMailbox).not.toHaveBeenCalled();
    expect(mocks.updateMailbox).not.toHaveBeenCalled();
  });

  it("does not create or change a binding when that role was never connected", async () => {
    mocks.findMailbox.mockResolvedValue(null);
    await expect(disconnectMailboxConnectionAction(mailboxForm("SALES")))
      .rejects.toThrow("/settings?saved=mailbox-disconnected#email");
    expect(mocks.updateMailbox).not.toHaveBeenCalled();
    expect(mocks.writeAudit).not.toHaveBeenCalled();
  });
});
