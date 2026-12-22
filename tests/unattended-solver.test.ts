import { describe, expect, it } from "vitest";
import { solveDeliveredBasket, verifyByEnumeration, type SolverLine, type SolverOffer, type SolverPolicy } from "../src/lib/unattended/solver";

const NOW = new Date("2026-12-14T09:00:00.000Z");
const THURSDAY = new Date("2026-12-17T23:59:59.000Z");
const WEDNESDAY = new Date("2026-12-16T23:59:59.000Z");

function line(id: string, lineNo: number, quantity = 10): SolverLine {
  return { enquiryItemId: id, lineNo, quantity, currency: "AED" };
}

function offer(partial: Partial<SolverOffer> & Pick<SolverOffer, "id" | "enquiryItemId" | "supplierId" | "unitPriceMinor">): SolverOffer {
  return {
    supplierName: partial.supplierId,
    currency: "AED",
    priceBasis: "DELIVERED",
    leadTimeDays: 2,
    validityDate: new Date("2026-12-31T23:59:59.000Z"),
    eligible: true,
    ...partial,
  };
}

function policy(overrides: Partial<SolverPolicy> = {}): SolverPolicy {
  return {
    currency: "AED",
    requiredDate: THURSDAY,
    allowSplitFulfilment: true,
    allowSurplusPurchases: false,
    ...overrides,
  };
}

describe("delivered-cost solver", () => {
  it("chooses a higher unit price when the lower unit price loses on shared freight", () => {
    const lines = [line("l1", 1)];
    const offers = [
      offer({ id: "cheap", enquiryItemId: "l1", supplierId: "A", unitPriceMinor: 1000, priceBasis: "EX_WORKS", freightPerShipmentMinor: 50000 }),
      offer({ id: "delivered", enquiryItemId: "l1", supplierId: "B", unitPriceMinor: 4000 }),
    ];
    const result = solveDeliveredBasket({
      lines,
      offers,
      policy: policy(),
      now: NOW,
    });
    expect(result.feasible).toBe(true);
    if (!result.feasible) return;
    expect(result.status).toBe("OPTIMAL");
    expect(result.lines[0].offerId).toBe("delivered");
    expect(result.totalMinor).toBe(40000);
    expect(result.supplierTotals.find((entry) => entry.supplierId === "A")).toBeUndefined();
  });

  it("compares only valid price, stock, delivery and specification, preferring exact/faster on equal delivered cost", () => {
    const subset=[line("l1",1)];
    const sample=(id:string,extra:Partial<SolverOffer>)=>offer({id,enquiryItemId:"l1",supplierId:id,unitPriceMinor:1000,
      matchStatus:"EXACT",quantityAvailable:20,...extra});
    const compare = [
      sample("a-order", {leadTimeDays:3}),
      sample("b-fast-equivalent", {leadTimeDays:0, matchStatus:"EQUIVALENT"}),
      sample("z-fast-exact", {leadTimeDays:1}),
      sample("missing-currency", {unitPriceMinor:500,currency:""}),
      sample("out-of-stock", {unitPriceMinor:500,quantityAvailable:0}),
      sample("missing-lead", {unitPriceMinor:500,leadTimeDays:null}),
      sample("spec-not-verified", {unitPriceMinor:500, matchStatus:"POSSIBLE"}),
    ];
    const result=solveDeliveredBasket({lines:subset,offers:compare,now:NOW,policy:policy()});
    expect(result.feasible).toBe(true);
    expect(result.lines[0]?.offerId).toBe("z-fast-exact");
    expect(result.lines[0]?.leadTimeDays).toBe(1);
    expect(result.totalMinor).toBe(10000);
  });

  it("charges shared freight once per supplier shipment across lines and applies a conditional discount once", () => {
    const lines = [line("l1", 1), line("l2", 2)];
    const offers = [
      offer({ id: "a1", enquiryItemId: "l1", supplierId: "A", unitPriceMinor: 1000 }),
      offer({ id: "a2", enquiryItemId: "l2", supplierId: "A", unitPriceMinor: 1000 }),
      offer({ id: "b1", enquiryItemId: "l1", supplierId: "B", unitPriceMinor: 2000 }),
      offer({ id: "b2", enquiryItemId: "l2", supplierId: "B", unitPriceMinor: 2000 }),
    ];
    const result = solveDeliveredBasket({
      lines,
      offers,
      policy: policy({
        shipmentFreightMinor: 10000,
        basketDiscounts: { A: [{ minValueMinor: 20000, discountMinor: 5000 }] },
      }),
      now: NOW,
    });
    expect(result.feasible).toBe(true);
    if (!result.feasible) return;
    const a = result.supplierTotals.find((entry) => entry.supplierId === "A")!;
    expect(a.freightMinor).toBe(10000);
    expect(a.discountMinor).toBe(5000);
    expect(a.totalMinor).toBe(10000 + 10000 + 10000 - 5000);
    expect(result.totalMinor).toBe(25000);
  });

  it("charges the express surcharge once per express shipment, not per line", () => {
    const lines = [line("l1", 1), line("l2", 2)];
    const offers = [
      offer({
        id: "c1",
        enquiryItemId: "l1",
        supplierId: "C",
        unitPriceMinor: 15000,
        leadTimeDays: 3,
        expressLeadTimeDays: 2,
        expressSurchargeMinor: 90000,
      }),
      offer({
        id: "c2",
        enquiryItemId: "l2",
        supplierId: "C",
        unitPriceMinor: 15000,
        leadTimeDays: 3,
        expressLeadTimeDays: 2,
        expressSurchargeMinor: 90000,
      }),
    ];
    const standard = solveDeliveredBasket({ lines, offers, policy: policy({ requiredDate: THURSDAY }), now: NOW });
    expect(standard.feasible).toBe(true);
    if (standard.feasible) {
      expect(standard.lines.every((entry) => entry.option === "STANDARD")).toBe(true);
      expect(standard.totalMinor).toBe(300000);
    }
    const faster = solveDeliveredBasket({ lines, offers, policy: policy({ requiredDate: WEDNESDAY }), now: NOW });
    expect(faster.feasible).toBe(true);
    if (!faster.feasible) return;
    expect(faster.lines.every((entry) => entry.option === "EXPRESS")).toBe(true);
    const group = faster.supplierTotals[0];
    expect(group.expressSurchargeMinor).toBe(90000);
    expect(group.totalMinor).toBe(300000 + 90000);
  });

  it("treats ex-works freight as a required per-shipment charge and excludes missing freight", () => {
    const lines = [line("l1", 1), line("l2", 2)];
    const offers = [
      offer({ id: "x1", enquiryItemId: "l1", supplierId: "X", unitPriceMinor: 9000, priceBasis: "EX_WORKS", freightPerShipmentMinor: 5000 }),
      offer({ id: "x2", enquiryItemId: "l2", supplierId: "X", unitPriceMinor: 9000, priceBasis: "EX_WORKS", freightPerShipmentMinor: 5000 }),
      offer({ id: "y1", enquiryItemId: "l1", supplierId: "Y", unitPriceMinor: 10000, priceBasis: "EX_WORKS" }),
      offer({ id: "y2", enquiryItemId: "l2", supplierId: "Y", unitPriceMinor: 10000, priceBasis: "EX_WORKS" }),
    ];
    const result = solveDeliveredBasket({ lines, offers, policy: policy(), now: NOW });
    expect(result.feasible).toBe(true);
    if (!result.feasible) return;
    expect(result.totalMinor).toBe(180000 + 5000);
    expect(result.lines.every((entry) => entry.supplierId === "X")).toBe(true);
  });

  it("enforces MOQ, pack multiples, quantity available and surplus permission", () => {
    const lines = [line("l1", 1, 10)];
    const offers = [
      offer({ id: "moq", enquiryItemId: "l1", supplierId: "A", unitPriceMinor: 1000, packSize: 4 }),
      offer({ id: "moq2", enquiryItemId: "l1", supplierId: "B", unitPriceMinor: 1000, moq: 12 }),
      offer({ id: "short", enquiryItemId: "l1", supplierId: "C", unitPriceMinor: 500, quantityAvailable: 9 }),
      offer({ id: "expensive", enquiryItemId: "l1", supplierId: "D", unitPriceMinor: 3000 }),
    ];
    const noSurplus = solveDeliveredBasket({ lines, offers, policy: policy(), now: NOW });
    expect(noSurplus.feasible).toBe(true);
    if (noSurplus.feasible) {
      expect(noSurplus.totalMinor).toBe(30000);
      expect(noSurplus.lines[0].supplierId).toBe("D");
    }
    const withSurplus = solveDeliveredBasket({ lines, offers, policy: policy({ allowSurplusPurchases: true }), now: NOW });
    expect(withSurplus.feasible).toBe(true);
    if (!withSurplus.feasible) return;
    expect(withSurplus.totalMinor).toBe(12000);
    expect(withSurplus.lines[0].supplierId).toBe("A");
    expect(withSurplus.lines[0].surplusQty).toBe(2);
  });

  it("excludes ineligible wrong-grade offers, expired offers and missing FX", () => {
    const lines = [line("l1", 1)];
    const offers = [
      offer({
        id: "wrong-grade",
        enquiryItemId: "l1",
        supplierId: "A",
        unitPriceMinor: 9000,
        eligible: false,
        exclusionReason: "Body material differs: requested SS316, offered SS304",
      }),
      offer({
        id: "expired",
        enquiryItemId: "l1",
        supplierId: "B",
        unitPriceMinor: 9500,
        validityDate: new Date("2026-12-13T00:00:00.000Z"),
      }),
      offer({ id: "usd", enquiryItemId: "l1", supplierId: "C", unitPriceMinor: 1000, currency: "USD" }),
      offer({ id: "good", enquiryItemId: "l1", supplierId: "D", unitPriceMinor: 11000 }),
    ];
    const noFx = solveDeliveredBasket({ lines, offers, policy: policy(), now: NOW });
    expect(noFx.feasible).toBe(true);
    if (noFx.feasible) {
      expect(noFx.totalMinor).toBe(110000);
      expect(noFx.lines[0].supplierId).toBe("D");
    }
    const withFx = solveDeliveredBasket({
      lines,
      offers,
      policy: policy({ fxRates: { USD: 3.6725 } }),
      now: NOW,
    });
    expect(withFx.feasible).toBe(true);
    if (withFx.feasible) {
      expect(withFx.lines[0].supplierId).toBe("C");
      expect(withFx.totalMinor).toBe(Math.round(1000 * 3.6725) * 10);
    }
  });

  it("reports infeasible honestly when the deadline cannot be met", () => {
    const lines = [line("l1", 1)];
    const offers = [
      offer({ id: "late", enquiryItemId: "l1", supplierId: "A", unitPriceMinor: 1000, leadTimeDays: 5 }),
    ];
    const result = solveDeliveredBasket({ lines, offers, policy: policy({ requiredDeadline: THURSDAY }), now: NOW });
    expect(result.feasible).toBe(false);
    if (result.feasible) return;
    expect(result.status).toBe("INFEASIBLE");
    expect(result.totalMinor).toBeNull();
    expect(result.uncoveredLines.length).toBe(1);
  });

  it("matches independent exhaustive enumeration on small multi-line instances", () => {
    const lines = [line("l1", 1), line("l2", 2), line("l3", 3)];
    const offers = [
      offer({ id: "a1", enquiryItemId: "l1", supplierId: "A", unitPriceMinor: 1000 }),
      offer({ id: "a2", enquiryItemId: "l2", supplierId: "A", unitPriceMinor: 1100 }),
      offer({ id: "b1", enquiryItemId: "l1", supplierId: "B", unitPriceMinor: 950 }),
      offer({ id: "b2", enquiryItemId: "l2", supplierId: "B", unitPriceMinor: 1400 }),
      offer({ id: "b3", enquiryItemId: "l3", supplierId: "B", unitPriceMinor: 1200 }),
      offer({ id: "c3", enquiryItemId: "l3", supplierId: "C", unitPriceMinor: 1000 }),
    ];
    const testPolicy = policy({
      shipmentFreightMinor: 3000,
      basketDiscounts: { B: [{ minValueMinor: 30000, discountMinor: 2000 }] },
    });
    const result = solveDeliveredBasket({ lines, offers, policy: testPolicy, now: NOW });
    const exhaustive = verifyByEnumeration({ lines, offers, policy: testPolicy, now: NOW });
    expect(result.feasible).toBe(true);
    expect(exhaustive.totalMinor).not.toBeNull();
    if (!result.feasible) return;
    expect(result.totalMinor).toBe(exhaustive.totalMinor);
    expect(result.status).toBe("OPTIMAL");
  });
});
