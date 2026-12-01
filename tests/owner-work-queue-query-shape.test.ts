import { describe, expect, it, vi } from "vitest";

/**
 * Regression test for digest 1169727209.
 *
 * The owner dashboard reads failed research runs as part of its next-action
 * queue. When that query selected every scalar column, production threw
 * Prisma P2022 (`ResearchRun.reservedAt` does not exist) because the
 * deployment's code was newer than the migrated schema, and `/` rendered the
 * Next.js application-error page. Selecting only the rendered fields keeps the
 * dashboard working while a pending migration is applied.
 */

const { researchRunFindMany } = vi.hoisted(() => ({
  researchRunFindMany: vi.fn((_args?: Record<string, unknown>) => Promise.resolve([] as unknown[])),
}));

vi.mock("../src/lib/db", () => {
  const model = () => ({ findMany: vi.fn(async () => []) });
  return {
    db: {
      enquiry: model(),
      approval: model(),
      supplierOffer: model(),
      customerAcceptanceReview: model(),
      purchaseOrder: model(),
      supplierAcknowledgement: model(),
      orderDiscrepancy: model(),
      customerInvoice: model(),
      supplierBill: model(),
      customerQuotation: model(),
      supplierQuote: model(),
      salesOrder: model(),
      researchRun: { findMany: researchRunFindMany },
    },
  };
});

import { getOwnerWorkQueue } from "../src/lib/workflow/ownerWorkQueue";

describe("owner work queue: failed research query", () => {
  it("selects explicit fields and never reads whole ResearchRun rows", async () => {
    await expect(getOwnerWorkQueue({ limit: 5 })).resolves.toEqual({ items: [], total: 0 });

    expect(researchRunFindMany).toHaveBeenCalledTimes(1);
    const args = researchRunFindMany.mock.calls[0]?.[0] as Record<string, unknown>;

    expect(args.select).toBeTruthy();
    expect(args).not.toHaveProperty("include");
    expect(Object.keys(args)).not.toContain("reservedAt");
    // A column added by a newer migration must not leak into this query.
    expect(JSON.stringify(args)).not.toContain("reservedAt");
    expect(JSON.stringify(args)).not.toContain("policySnapshotJson");
  });
});
