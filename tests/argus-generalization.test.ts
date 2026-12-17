import { describe, expect, it } from "vitest";
import { solveDeliveredBasket, type SolverLine, type SolverOffer, type SolverPolicy } from "../src/lib/unattended/solver";

const NOW = new Date("2026-12-14T08:00:00Z");
const THURSDAY = new Date("2026-12-17T23:59:59Z");
const WEDNESDAY = new Date("2026-12-16T23:59:59Z");

function policy(overrides: Partial<SolverPolicy> = {}): SolverPolicy {
  return {
    currency: "AED",
    requiredDate: THURSDAY,
    allowSplitFulfilment: true,
    allowSurplusPurchases: false,
    ...overrides,
  };
}

function line(id: string, quantity: number): SolverLine {
  return { enquiryItemId: id, lineNo: Number(id.replace(/\D/g, "")) || 1, quantity, currency: "AED" };
}

function offer(
  overrides: Partial<SolverOffer> & { id: string; enquiryItemId: string; supplierId: string; supplierName: string; unitPriceMinor: number },
): SolverOffer {
  return {
    currency: "AED",
    priceBasis: "DELIVERED",
    freightPerShipmentMinor: 0,
    moq: null,
    packSize: null,
    quantityAvailable: 1000,
    leadTimeDays: 2,
    validityDate: new Date("2026-12-31T00:00:00Z"),
    eligible: true,
    exclusionReason: null,
    ...overrides,
  };
}

describe("Argus second dataset generalization", () => {
  it("changes winners, supplier count and total when names, order, prices, quantities and deadline change", () => {
    const lines = [line("l1", 20), line("l2", 15), line("l3", 25)];
    const datasetOne = [
      offer({ id: "o1", enquiryItemId: "l1", supplierId: "alpha", supplierName: "Alpha Valves", unitPriceMinor: 1000 }),
      offer({ id: "o2", enquiryItemId: "l2", supplierId: "alpha", supplierName: "Alpha Valves", unitPriceMinor: 900 }),
      offer({ id: "o3", enquiryItemId: "l3", supplierId: "bravo", supplierName: "Bravo Flow", unitPriceMinor: 800 }),
    ];
    const first = solveDeliveredBasket({ lines, offers: datasetOne, policy: policy(), now: NOW });
    expect(first.feasible).toBe(true);
    expect(first.supplierTotals.length).toBe(2);
    expect(first.totalMinor).toBe(20 * 1000 + 15 * 900 + 25 * 800);
    expect(first.lines.find((entry) => entry.enquiryItemId === "l3")?.supplierId).toBe("bravo");

    // Second dataset: reversed/renamed suppliers, changed quantities and prices,
    // changed order positions and an earlier requested deadline. The winner and
    // arrival option must change; the solver must not rely on fixture names.
    const changedLines = [line("l3", 30), line("l1", 5), line("l2", 40)];
    const datasetTwo = [
      offer({ id: "n1", enquiryItemId: "l1", supplierId: "zulu", supplierName: "Zulu Industrial", unitPriceMinor: 1200, leadTimeDays: 1 }),
      offer({ id: "n2", enquiryItemId: "l2", supplierId: "zulu", supplierName: "Zulu Industrial", unitPriceMinor: 700, leadTimeDays: 2 }),
      offer({
        id: "n3",
        enquiryItemId: "l3",
        supplierId: "yankee",
        supplierName: "Yankee Trading",
        unitPriceMinor: 950,
        leadTimeDays: 3,
        expressLeadTimeDays: 2,
        expressSurchargeMinor: 5000,
      }),
      // Expensive alternate for every line, plus an ineligible cheaper row.
      offer({ id: "x1", enquiryItemId: "l1", supplierId: "xray", supplierName: "Xray Supplies", unitPriceMinor: 3000 }),
      offer({ id: "x2", enquiryItemId: "l2", supplierId: "xray", supplierName: "Xray Supplies", unitPriceMinor: 3000 }),
      offer({ id: "x3", enquiryItemId: "l3", supplierId: "xray", supplierName: "Xray Supplies", unitPriceMinor: 3000 }),
      offer({
        id: "bad",
        enquiryItemId: "l3",
        supplierId: "yankee",
        supplierName: "Yankee Trading",
        unitPriceMinor: 1,
        eligible: false,
        exclusionReason: "Wrong grade SS304",
      }),
    ];
    const second = solveDeliveredBasket({
      lines: changedLines,
      offers: datasetTwo,
      policy: policy({ requiredDate: WEDNESDAY }),
      now: NOW,
    });
    expect(second.feasible).toBe(true);
    expect(second.totalMinor).toBe(5 * 1200 + 40 * 700 + 30 * 950 + 5000);
    expect(second.supplierTotals.length).toBe(2);
    expect(second.lines.find((entry) => entry.enquiryItemId === "l1")?.supplierId).toBe("zulu");
    expect(second.lines.find((entry) => entry.enquiryItemId === "l2")?.supplierId).toBe("zulu");
    const l3Choice = second.lines.find((entry) => entry.enquiryItemId === "l3");
    expect(l3Choice?.supplierId).toBe("yankee");
    expect(l3Choice?.option).toBe("EXPRESS");
    expect(l3Choice?.supplierId).not.toBe("bravo");

    // A single supplier can win the whole changed basket when its offer is best.
    const consolidated = solveDeliveredBasket({
      lines: changedLines,
      offers: datasetTwo.map((entry) =>
        entry.supplierId === "yankee"
          ? offer({ ...entry, supplierId: "zulu", supplierName: "Zulu Industrial", unitPriceMinor: 650 })
          : entry,
      ),
      policy: policy(),
      now: NOW,
    });
    expect(consolidated.supplierTotals.length).toBe(1);
    expect(consolidated.lines.every((entry) => entry.supplierId === "zulu")).toBe(true);
  });

  it("changes the feasible choice when the required deadline is earlier than a supplier's arrival", () => {
    const lines = [line("l1", 10)];
    const offers = [
      offer({ id: "slow", enquiryItemId: "l1", supplierId: "A", supplierName: "A", unitPriceMinor: 1000, leadTimeDays: 3 }),
      offer({ id: "fast", enquiryItemId: "l1", supplierId: "B", supplierName: "B", unitPriceMinor: 1100, leadTimeDays: 2 }),
    ];
    const wednesday = solveDeliveredBasket({ lines, offers, policy: policy({ requiredDate: WEDNESDAY }), now: NOW });
    expect(wednesday.feasible).toBe(true);
    expect(wednesday.totalMinor).toBe(11000);
    expect(wednesday.lines[0].supplierId).toBe("B");
    const thursday = solveDeliveredBasket({ lines, offers, policy: policy({ requiredDate: THURSDAY }), now: NOW });
    expect(thursday.lines[0].supplierId).toBe("A");
    expect(thursday.totalMinor).toBe(10000);
  });

  it("reports honest incomplete results when no eligible offer covers every line", () => {
    const result = solveDeliveredBasket({
      lines: [line("l1", 10), line("l2", 10)],
      offers: [
        offer({ id: "only1", enquiryItemId: "l1", supplierId: "A", supplierName: "A", unitPriceMinor: 1000 }),
        offer({
          id: "expired2",
          enquiryItemId: "l2",
          supplierId: "A",
          supplierName: "A",
          unitPriceMinor: 1000,
          validityDate: new Date("2026-12-01T00:00:00Z"),
        }),
      ],
      policy: policy(),
      now: NOW,
    });
    expect(result.feasible).toBe(false);
    if (result.feasible) return;
    expect(result.lines).toEqual([]);
    expect(result.uncoveredLines.some((entry) => entry.enquiryItemId === "l2" && /expired/i.test(entry.reason))).toBe(true);
  });

  it("does not leak a cheaper surplus purchase without permission and respects split fulfilment", () => {
    const lines = [line("l1", 10), line("l2", 10)];
    const offers = [
      offer({ id: "moq", enquiryItemId: "l1", supplierId: "A", supplierName: "A", unitPriceMinor: 500, moq: 20 }),
      offer({ id: "single", enquiryItemId: "l2", supplierId: "A", supplierName: "A", unitPriceMinor: 500 }),
    ];
    const noSurplus = solveDeliveredBasket({ lines, offers, policy: policy({ allowSurplusPurchases: false }), now: NOW });
    expect(noSurplus.feasible).toBe(false);
    const withSurplus = solveDeliveredBasket({ lines, offers, policy: policy({ allowSurplusPurchases: true }), now: NOW });
    expect(withSurplus.feasible).toBe(true);
    expect(withSurplus.lines[0].surplusQty).toBe(10);
    const splitOffers = [
      offer({ id: "a", enquiryItemId: "l1", supplierId: "A", supplierName: "A", unitPriceMinor: 1000 }),
      offer({ id: "b", enquiryItemId: "l2", supplierId: "B", supplierName: "B", unitPriceMinor: 1000 }),
    ];
    const blockedSplit = solveDeliveredBasket({
      lines,
      offers: splitOffers,
      policy: policy({ allowSplitFulfilment: false }),
      now: NOW,
    });
    expect(blockedSplit.feasible).toBe(false);
    const allowedSplit = solveDeliveredBasket({
      lines,
      offers: splitOffers,
      policy: policy({ allowSplitFulfilment: true }),
      now: NOW,
    });
    expect(allowedSplit.feasible).toBe(true);
    expect(allowedSplit.supplierTotals.length).toBe(2);
  });
});
