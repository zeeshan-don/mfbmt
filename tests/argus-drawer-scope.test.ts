import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionUser } from "../src/lib/auth";

const mocks = vi.hoisted(() => ({
  findMany: vi.fn(),
  findFirst: vi.fn(async () => ({ id: "conversation" })),
  createMessage: vi.fn(async () => ({ id: "message" })),
  updateConversation: vi.fn(async () => ({})),
}));

vi.mock("../src/lib/auth", () => ({ canSeeSupplierCosts: () => true }));
vi.mock("../src/lib/db", () => ({
  db: {
    enquiry: { findMany: mocks.findMany },
    assistantConversation: { findFirst: mocks.findFirst, update: mocks.updateConversation },
    assistantMessage: { create: mocks.createMessage },
  },
}));

import { answerDrawerQuestion, type DrawerScopeInput } from "../src/lib/assistant/drawer";

const user = { id: "owner", organizationId: "tenant-a", role: "OWNER" } as SessionUser;
const ask = (scope: DrawerScopeInput) =>
  answerDrawerQuestion({ user, conversationId: "conversation", scope, instruction: "What enquiries are on this page?" });

describe("Ask Argus enquiry list scope", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findMany.mockResolvedValue([{ id: "match", publicRef: "ENQ-1", customerName: "Test", status: "READY" }]);
  });

  it.each([
    ["sourcing", { status: { in: ["NEW", "EXTRACTING", "READY", "SOURCING", "AWAITING_APPROVAL", "APPROVED"] } }],
    ["negotiating", { items: { some: { supplierQuotes: { some: { OR: [{ status: "RESPONDED" }, { sourceQuoteId: { not: null } }] } } } } }],
    ["quoted", { OR: [{ status: "QUOTED" }, { quotations: { some: { status: { in: ["APPROVED", "SENT"] } } } }] }],
    ["confirmed", { salesOrders: { some: { status: { notIn: ["CANCELLED"] } } } }],
    ["attention", { OR: [{ status: "NEEDS_REVIEW" }, { items: { some: { retiredAt: null, OR: expect.any(Array) } } }] }],
    ["completed", { status: { in: ["CLOSED", "IGNORED", "REJECTED"] } }],
    ["clarify", { items: { some: { retiredAt: null, OR: expect.arrayContaining([{ reviewStatus: "NEEDS_CLARIFICATION" }, { quantity: null }, { unit: null }, { missingFields: { not: "[]" } }]) } } }],
  ])("scopes %s to the canonical stage query and current tenant", async (filter, predicate) => {
    await expect(ask({ path: "/enquiries", filter })).resolves.toMatchObject({
      ok: true,
      answer: expect.stringContaining("ENQ-1"),
      evidence: expect.arrayContaining([{ label: "Enquiries", href: "/enquiries?filter=" + filter }]),
    });
    expect(mocks.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { organizationId: "tenant-a", archivedAt: null, ...predicate },
    }));
  });

  it("keeps raw status separate from stage filters", async () => {
    await expect(ask({ path: "/enquiries", status: "SOURCING" })).resolves.toMatchObject({
      ok: true,
      evidence: expect.arrayContaining([{ label: "Enquiries", href: "/enquiries?status=SOURCING" }]),
    });
    expect(mocks.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { organizationId: "tenant-a", archivedAt: null, status: "SOURCING" },
    }));
  });

  it("rejects unsupported filters without reading enquiry data", async () => {
    await expect(ask({ path: "/enquiries", filter: "invalid" })).resolves.toMatchObject({ ok: false, status: 400 });
    expect(mocks.findMany).not.toHaveBeenCalled();
  });
});
