import { describe, expect, it } from "vitest";
import { runSourcingAcceptance, type SourcingAcceptanceSummary } from "./acceptance/argus-flow";
import { rawDb } from "../src/lib/db";

describe("Argus unattended sourcing acceptance fixture", () => {
  let summary: SourcingAcceptanceSummary;

  it(
    "runs the 50-line fixture from workbook intake through grouped RFQs, negotiation, clarification and released allocation",
    async () => {
      summary = await runSourcingAcceptance({ historicalCheckpoint: "precutover-classified", logPrefix: "acceptance" });
      expect(summary.plan).not.toBeNull();
      const plan = summary.plan!;
      expect(plan.status).toBe("RELEASED");
      expect(plan.standardTotal).toBe(78400);
      expect(plan.fasterTotal).toBe(79300);
      expect(plan.firstComparableTotal).toBe(83200);
      expect(plan.quotedReduction).toBe(4800);
      expect(plan.realizedSavings).toBe(0);
      type SupplierTotal = { supplierName: string; lineCount: number; total: number };
      const byName = new Map<string, SupplierTotal>(
        plan.supplierTotals.map((entry: SupplierTotal) => [entry.supplierName, entry] as const),
      );
      expect(plan.supplierTotals).toHaveLength(3);
      expect([...byName.values()].map((entry) => ({ lines: entry.lineCount, total: entry.total })).sort((a, b) => a.total - b.total)).toEqual([
        { lines: 10, total: 17600 },
        { lines: 15, total: 24800 },
        { lines: 25, total: 36000 },
      ]);
      expect(summary.counts.initial).toBe(3);
      expect(summary.counts.clarification).toBe(1);
      expect(summary.counts.negotiation).toBe(3);
      expect(summary.threads).toHaveLength(3);
    },
    240_000,
  );

  it("records the released plan evidence without duplicate supplier threads or outbound sends", async () => {
    const plan = await rawDb.sourcingAllocationPlan.findFirstOrThrow({
      where: { enquiryId: summary.enquiryId },
      orderBy: { version: "desc" },
    });
    expect(plan.status).toBe("RELEASED");
    expect(summary.digestSecondCallCreated).toBe(false);
    const threads = await rawDb.supplierThread.findMany({ where: { enquiryId: summary.enquiryId } });
    expect(threads).toHaveLength(3);
    const messages = await rawDb.sourcingMessage.findMany({ where: { enquiryId: summary.enquiryId } });
    expect(messages.filter((m) => m.kind === "NEGOTIATION").every((m) => !/target\s*price/i.test(m.body) && m.decisionJson.includes('"targetPriceStated":false'))).toBe(true);
    const wrongGrade = await rawDb.sourcingOfferVersion.findFirst({
      where: { enquiryId: summary.enquiryId, supplierName: { contains: "Bravo" }, offeredMaterial: "SS304" },
      orderBy: { version: "desc" },
    });
    expect(wrongGrade).not.toBeNull();
    expect(wrongGrade?.eligible).toBe(false);
    expect(`${wrongGrade?.exclusionReason ?? ""}`).toMatch(/SS304|SS316/);
  });
});

describe("Argus unattended resale fixture", () => {
  let resale: SourcingAcceptanceSummary;

  it(
    "produces one customer quote and PDF, zero POs before acceptance, then one sales order and three supplier POs after exact acceptance",
    async () => {
      resale = await runSourcingAcceptance({
      historicalCheckpoint: "precutover-classified",
        logPrefix: "resale",
        resale: true,
        ownerEmail: `argus-visual-${Date.now()}@example.test`,
        ownerPassword: `ArgusVisual-${Date.now()}!`,
      });
      const info = resale.resale as Record<string, any>;
      expect(info.quotations ?? info.quotation).toBeTruthy();
      expect(info.quotation.status).toBe("SENT");
      expect(info.quotation.pdfPath).toBeTruthy();
      expect(info.quotation.messageStatus).toBe("SENT");
      expect(info.customerQuoteCount).toBe(1);
      expect(info.purchaseOrdersBeforeAcceptance).toBe(0);
      expect(info.salesOrdersBeforeAcceptance).toBe(0);
      expect(info.quotationSafeText).not.toMatch(/alpha valves|bravo flow|charlie industrial|ss304|supplier offer/);
      expect(info.acceptance.ok).toBe(true);
      expect(info.acceptance.blocking).toBe(0);
      expect(info.salesOrderCount).toBe(1);
      expect(info.purchaseOrderCount).toBe(3);
      expect(info.purchaseOrders).toHaveLength(3);
      expect(info.purchaseOrders.every((po: { status: string }) => po.status === "SENT" || po.status === "ACKNOWLEDGED")).toBe(true);
      expect(info.purchaseOrders.map((po: { lineCount: number; total: number }) => ({ lines: po.lineCount, total: po.total })).sort((a: { total: number }, b: { total: number }) => a.total - b.total)).toEqual([
        { lines: 10, total: 17600 },
        { lines: 15, total: 24800 },
        { lines: 25, total: 36000 },
      ]);
      expect(info.acknowledgements.every((ack: { ok: boolean }) => ack.ok)).toBe(true);
      const receiptCreates = info.receipts.filter((receipt: { ok?: boolean }) => receipt.ok !== undefined);
      const receiptReplays = info.receipts.filter((receipt: { replay?: unknown }) => receipt.replay !== undefined);
      expect(receiptCreates).toHaveLength(3);
      expect(receiptCreates.every((receipt: { ok: boolean }) => receipt.ok)).toBe(true);
      expect(receiptReplays).toHaveLength(3);
      expect(receiptReplays.every((receipt: { replay: { ok: boolean; duplicate: boolean } }) => receipt.replay.ok && receipt.replay.duplicate)).toBe(true);
      expect(info.delivery.dispatched.ok).toBe(true);
      expect(info.delivery.delivered?.ok).toBe(true);
      expect(info.duplicateAcceptance.duplicate).toBe(true);
      expect(info.replayPurchaseOrderCount).toBe(3);
      expect(info.replaySalesOrderCount).toBe(1);
      expect(info.replayCustomerQuoteCount).toBe(1);
      expect(info.realizedSavingsAfterPurchase).toBe(4800);
      expect(resale.digest?.created).toBe(true);
      expect(resale.digestSecondCallCreated).toBe(false);
    },
    300_000,
  );
});
