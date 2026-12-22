import { describe, expect, it, vi } from "vitest";
import { inventoryCoverage } from "../src/lib/inventory/coverage";
import { currentInventoryCoverage } from "../src/lib/inventory/currentCoverage";
import { parseFastenerSpec } from "../src/lib/fasteners/spec";

vi.mock("../src/lib/db", () => ({ db: {} }));
const now = new Date();
function line(id: string, description = "Hex bolt M12 x 40mm DIN 931 Grade 8.8 zinc plated") {
  return {
    id, description, category: "Industrial Fasteners", inventoryStatus: "AVAILABLE",
    inventoryCheckedAt: now, quantity: 25, quantityFromStock: 25, stockIsStale: false,
    matchedProductId: "cached-"+id, stockMatchStatus: "EXACT", unit: "pcs", missingFields: "[]",
    reviewStatus: "PENDING", retiredAt: null, fastenerSpecJson: JSON.stringify(parseFastenerSpec({description})),
    extractedJson: "{}",
  };
}

describe("inventory must not consume held source proof", () => {
  const missing = line("optional", "DIN 931 Hex Bolt M12 Grade 8.8 zinc plated");
  const conflict = {...line("conflict"), extractedJson: JSON.stringify({rowReview:{flags:["technical_conflict:length"],reviewed:false}})};
  const ready = line("ready");
  it.each([missing, conflict])("does not trust prior exact stock for $id", (held) => {
    expect(inventoryCoverage(held, now)).toEqual({ fromStock: 0, toSource: 25, covered: false, status: "CLARIFY" });
  });
  it.each([{...ready,unit:"?"},{...ready,reviewStatus:"REJECTED"},{...ready,retiredAt:now}])(
    "does not credit stock or quantity on invalid or retired demand", (held) => {
     expect(inventoryCoverage(held, now)).toEqual({ fromStock: 0, toSource: null, covered: false, status: "CLARIFY" });
    });
  it("rechecks only valid stock, without masking the next independent line", async () => {
    const inventoryStock = { findMany:vi.fn().mockResolvedValue([{
      productId:ready.matchedProductId,locationId:"loc",quantityOnHand:25,quantityReserved:0,lastUpdatedAt:now,product:{unit:"pcs"},
    }])};
    const stockReservation = { findMany:vi.fn().mockResolvedValue([]) };
    const checked=await currentInventoryCoverage([missing,conflict,ready], {inventoryStock,stockReservation} as never);
    expect(inventoryStock.findMany).toHaveBeenCalledWith(expect.objectContaining({where:{productId:{in:[ready.matchedProductId]}}}));
    for (const index of [0,1]) expect(checked[index]).toMatchObject({
      inventoryStatus:"CLARIFY",quantityFromStock:0,matchedProductId:null,stockMatchStatus:null,
    });
    expect(inventoryCoverage(checked[2],now)).toEqual({fromStock:25,toSource:0,covered:true,status:"AVAILABLE"});
  });
  it("does not claim a measured zero when current stock has an incompatible unit", async () => {
    const inventoryStock = { findMany:vi.fn().mockResolvedValue([{
      productId:ready.matchedProductId,locationId:"loc",quantityOnHand:50,quantityReserved:0,lastUpdatedAt:now,product:{unit:"kg"},
    }])};
    const stockReservation={findMany:vi.fn().mockResolvedValue([])};
    const [checked]=await currentInventoryCoverage([ready],{inventoryStock,stockReservation} as never);
    expect(inventoryCoverage(checked,now)).toEqual({fromStock:0,toSource:25,covered:false,status:"UNCHECKED"});
  });
});
