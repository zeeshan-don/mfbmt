import { beforeEach, describe, expect, it, vi } from "vitest";
import { recordSupplierBill } from "../src/lib/orders/payments";

const mocks = vi.hoisted(() => ({
  lookupSupplier: vi.fn(),
  lookupBill: vi.fn(),
  createBill: vi.fn(),
  auditBill: vi.fn(),
  transaction: vi.fn(),
  nextNumber: vi.fn(),
}));
vi.mock("../src/lib/db", () => ({
  db: {
    supplier: { findUnique: mocks.lookupSupplier },
    supplierBill: { findUnique: mocks.lookupBill },
    $transaction: mocks.transaction,
  },
}));
vi.mock("../src/lib/workflow/sequences", () => ({ nextNumber: mocks.nextNumber }));
vi.mock("../src/lib/tenant", () => ({ requireTenantId: () => "org" }));
vi.mock("../src/lib/audit", () => ({ writeAudit: vi.fn(), notifyOwner: vi.fn() }));
vi.mock("../src/lib/orders/state", () => ({ refreshSalesOrderStatus: vi.fn() }));

const baseInput = { supplierId: "supplier", amount: "100", userId: "owner", actorLabel: "Owner" };

beforeEach(() => {
  vi.resetAllMocks();
  mocks.lookupSupplier.mockResolvedValue({ id: "supplier" });
  mocks.lookupBill.mockResolvedValue(null);
  mocks.nextNumber.mockResolvedValue("SB-001");
  mocks.createBill.mockResolvedValue({ id: "bill", billNumber: "SB-001" });
  mocks.transaction.mockImplementation((fn) => fn({
    supplierBill: { create: mocks.createBill },
    auditLog: { create: mocks.auditBill },
  }));
});

describe("recordSupplierBill tax validation", () => {
  it.each(["-150", "-10", "-0.00001"])("rejects negative tax %s without creating a bill", async (taxAmount) => {
    expect(await recordSupplierBill({ ...baseInput, taxAmount })).toEqual({
      ok: false,
      error: "Supplier bill tax cannot be negative.",
    });
    expect(mocks.nextNumber).not.toHaveBeenCalled();
    expect(mocks.createBill).not.toHaveBeenCalled();
  });

  it.each([[null, "100.0000"], ["0", "100.0000"], ["5.2500", "105.2500"]])(
    "accepts normal supplier bills with tax %s",
    async (taxAmount, total) => {
      expect(await recordSupplierBill({ ...baseInput, taxAmount })).toMatchObject({
        ok: true, billId: "bill", duplicate: false,
      });
      const data = mocks.createBill.mock.calls[0][0].data;
      expect(data.status).toBe("OPEN");
      expect(data.total.toFixed(4)).toBe(total);
    },
  );
});
