import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
const { findPolicy, findReplies } = vi.hoisted(() => ({ findPolicy: vi.fn(), findReplies: vi.fn() }));
vi.mock("../src/lib/db", () => ({ db: {
  sourcingPolicy: { findUnique: findPolicy }, supplierEmailReply: { findMany: findReplies },
} }));
vi.mock("../src/lib/auth", () => ({ requireOwner: async () => ({ organizationId: "sample-org", organizationTimezone: "UTC" }) }));
import Page from "../src/app/(app)/suppliers/replies/page";
beforeEach(() => { findPolicy.mockReset(); findReplies.mockReset(); });
describe("supplier correspondence landing page", () => {
  it("shows both grouped and unlinked messages in a read-only timeline without review prompts", async () => {
    findPolicy.mockResolvedValue({ commercialWorkflow: "OWNER_APPROVAL" });
    findReplies.mockResolvedValue([
      { id:"a", matchingStatus:"MATCHED", subject:"Re: grouped RFQ", fromAddress:"a@example.test", receivedAt:new Date("2025-01-02") },
      { id:"b", matchingStatus:"UNMATCHED", subject:"Unlinked quote", fromAddress:"b@example.test", receivedAt:new Date("2025-01-01") },
    ]);
    const html = renderToStaticMarkup(await Page({ searchParams:Promise.resolve({}) }));
    expect(findPolicy).toHaveBeenCalledWith({ where:{ organizationId:"sample-org" }, select:{ commercialWorkflow:true } });
    expect(findReplies.mock.calls[0][0].where).toEqual({ organizationId:"sample-org" });
    expect(html).toContain("Re: grouped RFQ"); expect(html).toContain("Unlinked quote");
    expect(html).toContain("Linked to request"); expect(html).toContain("Not linked");
    expect(html).not.toMatch(/<form|Replies to review|needs your approval|Verify offer/i);
    expect(html).toContain("/suppliers/replies?view=tools");
  });
  it("retains legacy notification and review UI defaults", async () => {
    findPolicy.mockResolvedValue(null); findReplies.mockResolvedValue([]);
    const html = renderToStaticMarkup(await Page({ searchParams:Promise.resolve({}) }));
    expect(findReplies.mock.calls[0][0].where).toEqual({ reviewStatus:"PENDING" });
    expect(html).toContain("Replies to review");
  });
});