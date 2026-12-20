import { beforeEach, describe, expect, it, vi } from "vitest";
import { checkInventoryForItem } from "../src/lib/inventory/check";
import { inventoryCoverage } from "../src/lib/inventory/coverage";

const canRequest = vi.hoisted(() => ({ value: true }));
const db = vi.hoisted(() => ({
  enquiryItem: { findUnique: vi.fn() },
  product: { count: vi.fn(), findMany: vi.fn() },
  inventoryStock: { count: vi.fn() },
  organization: { findUnique: vi.fn() },
  materialEquivalence: { findMany: vi.fn() },
}));
vi.mock("../src/lib/db", () => ({ db }));
vi.mock("../src/lib/tenant", () => ({ requireTenantId: () => "inventory-org" }));
vi.mock("../src/lib/workflow/procurementReadiness", () => ({
  procurementReadiness: () => ({ canRequest: canRequest.value }),
}));

const description = "Precision polymer spacer";
function product(id: string, unit: string, available: number, material = "Nylon") {
  return {
    id,
    sku: id,
    name: description,
    unit,
    material,
    specs: "{}",
    stocks: [{ quantityOnHand: available, quantityReserved: 0, lastUpdatedAt: new Date() }],
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  canRequest.value = true;
  db.enquiryItem.findUnique.mockResolvedValue({ description, material: "Nylon", quantity: 10, unit: "pcs" });
  db.product.count.mockResolvedValue(2);
  db.inventoryStock.count.mockResolvedValue(2);
  db.organization.findUnique.mockResolvedValue({ inventoryMode: "INVENTORY_FIRST" });
  db.materialEquivalence.findMany.mockResolvedValue([]);
});

describe("stock selection in the requested unit", () => {
  it("does not let a weight-based SKU obscure confirmed stock in pieces", async () => {
    db.product.findMany.mockResolvedValue([product("weight", "kg", 500), product("pieces", "pcs", 12)]);
    expect(await checkInventoryForItem("item")).toMatchObject({
      status: "AVAILABLE", matchedProductId: "pieces", matchStatus: "EXACT", fromStock: 10, toSource: 0,
    });
  });

  it("can use an approved equivalent when the exact SKU has no available stock", async () => {
    db.materialEquivalence.findMany.mockResolvedValue([
      { requestedMaterial: "Nylon", offeredMaterial: "Polymer B", reason: "Owner approved" },
    ]);
    db.product.findMany.mockResolvedValue([product("exact", "pcs", 0), product("equiv", "pcs", 4, "Polymer B")]);
    expect(await checkInventoryForItem("item")).toMatchObject({
      status: "PARTIAL", matchedProductId: "equiv", matchStatus: "EQUIVALENT", fromStock: 4, toSource: 6,
    });
  });

  it("compares convertible quantities in the same unit", async () => {
    db.enquiryItem.findUnique.mockResolvedValue({ description, material: "Nylon", quantity: 1, unit: "m" });
    db.product.findMany.mockResolvedValue([product("millimetres", "mm", 500), product("metres", "m", 2)]);
    expect(await checkInventoryForItem("item")).toMatchObject({
      status: "AVAILABLE", matchedProductId: "metres", fromStock: 1, toSource: 0,
    });
  });

  it("does not count incompatible units without a compatible alternative", async () => {
    db.product.findMany.mockResolvedValue([product("weight", "kg", 500)]);
    expect(await checkInventoryForItem("item")).toMatchObject({
      status: "UNCHECKED", matchStatus: "EXACT", fromStock: 0, toSource: 10,
      note: "The matching stock uses an incompatible unit; availability is unverified.",
    });
  });
});

describe("stock for a gasket with a technical appendix", () => {
  const item = {
    description: "Synthetic 1/2 in gasket", category: "Gaskets", quantity: 4, unit: "pcs",
    inventoryStatus: "AVAILABLE", inventoryCheckedAt: new Date("2026-07-01T10:00:00Z"), stockIsStale: false,
    quantityFromStock: 4, matchedProductId: "generic", stockMatchStatus: "EXACT",
    extractedJson: JSON.stringify({rowReview:{reviewed:true, flags:["requisition_appendix_rfq_handoff_missing"]}}),
  };
  it.each(["EXACT", "EQUIVALENT"])("does not credit previous generic %s stock", (stockMatchStatus) => {
    const now = new Date("2026-07-01T11:00:00Z");
    expect(inventoryCoverage({...item, stockMatchStatus}, now)).toEqual({fromStock:0,toSource:4,covered:false,status:"CLARIFY"});
    expect(inventoryCoverage({...item, stockMatchStatus, extractedJson:"{}"}, now)).toEqual({fromStock:4,toSource:0,covered:true,status:"AVAILABLE"});
  });
  it("returns no speculative stock details and does not look at inventory on direct checks",async() => {
    db.enquiryItem.findUnique.mockResolvedValue(item);
    expect(await checkInventoryForItem("protected-line")).toMatchObject({
      status:"CLARIFY",fromStock:0,toSource:4,matchedProductId:null,candidates:[],
    });
    expect(db.product.findMany).not.toHaveBeenCalled();
    expect(db.product.count).not.toHaveBeenCalled();
    expect(db.inventoryStock.count).not.toHaveBeenCalled();
  });
});

describe("unverified stock is not a stock shortage", () => {
  it("does not search or report numbers from fuzzy old stock when the line itself is held", async () => {
    canRequest.value = false;
    db.enquiryItem.findUnique.mockResolvedValue({
      description: "Exact wording with unresolved spec", material: "Nylon", quantity: 25, unit: "pcs",
      clarificationQuestion: "Please ask the buyer again",
    });
    db.product.findMany.mockResolvedValue([product("unrelated-weight-sku", "kg", 800)]);
    expect(await checkInventoryForItem("item")).toEqual({
      status: "CLARIFY", fromStock: 0, toSource: 25, matchedProductId: null, matchStatus: null, stale: false,
      note: "Stock is unverified for this line; no stock was counted.", candidates: [],
    });
    expect(db.product.findMany).not.toHaveBeenCalled();
  });

  it("does not report an exact but stale stock record as a measured zero", async () => {
    const p = product("stale", "pcs", 500);
    p.stocks[0].lastUpdatedAt = new Date("2020-01-01");
    db.product.findMany.mockResolvedValue([p]);
    expect(await checkInventoryForItem("item")).toMatchObject({
      status: "UNCHECKED", fromStock: 0, toSource: 10, stale: true, matchStatus: "EXACT",
    });
  });

  it("still recognizes a fresh compatible measured zero ahead of an incompatible record", async () => {
    db.product.findMany.mockResolvedValue([product("weight", "kg", 500), product("actual-zero", "pcs", 0)]);
    expect(await checkInventoryForItem("item")).toMatchObject({
      status: "NONE", fromStock: 0, toSource: 10, matchedProductId: "actual-zero", stale: false,
    });
  });
});
