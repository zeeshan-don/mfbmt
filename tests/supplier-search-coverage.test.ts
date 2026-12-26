import { randomUUID } from "node:crypto";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SupplierSearchControl } from "../src/components/supplier-search-control";
import { db, rawDb } from "../src/lib/db";
import { currentInventoryCoverage } from "../src/lib/inventory/currentCoverage";
import { applyInventoryCheck } from "../src/lib/inventory/check";
import { reserveQuotationStock } from "../src/lib/inventory/reservations";
import { runWithTenant } from "../src/lib/tenant";
import { expectRetiredEffectParked } from "./fixtures/parked-legacy-effect";
import { queueSupplierSearch } from "../src/lib/workflow/queueSupplierSearch";
import { supplierSearchEligibility, type SupplierSearchLine } from "../src/lib/workflow/supplierSearchEligibility";

function line(overrides: Partial<SupplierSearchLine> = {}): SupplierSearchLine {
  return {
    description: "Long radius elbow ASTM A234 WPB 0.5in", category: "Pipe Fittings",
    size: "0.5in", material: "Carbon Steel", standard: "ASTM A234", quantity: 23, unit: "pcs",
    missingFields: "[]", inventoryStatus: "UNCHECKED", quantityFromStock: 0,
    stockMatchStatus: null, stockIsStale: false, matchedProductId: null, inventoryCheckedAt: null,
    sourcingStatus: "NOT_STARTED", ...overrides,
  };
}

function markup(input: SupplierSearchLine) {
  return renderToStaticMarkup(createElement(SupplierSearchControl, {
    state: supplierSearchEligibility(input), itemId: "fixture-line", enquiryId: "fixture-enquiry", action: () => {},
  }));
}

describe("ENQ-2026-0061 stock coverage and actual supplier control", () => {
  it("preserves the demand and renders Search suppliers for fixture lines 11–17, including six stored zero shortages", () => {
    const observed = [5, 23, 2, 3, 146, 16, 123];
    for (const [index, quantity] of observed.entries()) {
      const persisted = {
        ...line({ quantity, ...(index === 0 ? { inventoryStatus: "NONE", inventoryCheckedAt: new Date() } : {}) }),
        quantityToSource: index === 0 ? 5 : 0,
      };
      expect(supplierSearchEligibility(persisted)).toMatchObject({ fromStock: 0, toSource: quantity, covered: false, showSearch: true });
      expect(markup(persisted)).toContain("Search suppliers");
      expect(markup(persisted)).not.toContain("Covered by");
      expect(markup(persisted)).toContain(index === 0 ? "Not in stock" : "Stock is unknown");
    }
  });

  it("allocates only fresh compatible stock and retains unknown quantities for clarification", () => {
    const match = { matchedProductId: "stock-id", stockMatchStatus: "EXACT", inventoryCheckedAt: new Date() };
    for (const [stock, inventoryStatus] of [[0, "NONE"], [10, "PARTIAL"], [23, "AVAILABLE"]] as const) {
      const item = line({ ...match, quantityFromStock: stock, inventoryStatus });
      expect(supplierSearchEligibility(item)).toMatchObject({
        fromStock: stock, toSource: 23 - stock, covered: stock === 23, showSearch: stock < 23,
      });
      if (stock === 23) expect(markup(item)).toContain("Covered by verified stock");
    }
    for (const item of [
      line({ ...match, inventoryStatus: "AVAILABLE", quantityFromStock: 23, stockMatchStatus: "NO_MATCH" }),
      line({ ...match, inventoryStatus: "AVAILABLE", quantityFromStock: 23, stockIsStale: true }),
      line({ ...match, inventoryStatus: "AVAILABLE", quantityFromStock: 23, inventoryCheckedAt: new Date("2001-01-01") }),
    ]) {
      expect(supplierSearchEligibility(item)).toMatchObject({ fromStock: 0, toSource: 23, covered: false, showSearch: true });
    }
    const missing = line({ quantity: null });
    expect(supplierSearchEligibility(missing)).toMatchObject({ toSource: null, showSearch: false, covered: false });
    expect(markup(missing)).toContain("Needs clarification");
  });

  it("distinguishes queued, running, failed and discovery-only actions", () => {
    expect(markup(line({ sourcingStatus: "QUEUED" }))).toContain("Supplier search queued");
    expect(markup(line({ sourcingStatus: "SEARCHING" }))).toContain("Searching suppliers");
    expect(markup(line({ sourcingStatus: "SEARCHING" }))).not.toContain(">Search suppliers");
    expect(markup(line({ sourcingStatus: "FAILED" }))).toContain("Supplier search failed");
    expect(markup(line({ sourcingStatus: "FAILED" }))).toContain(">Search suppliers");
    const provisional = line({ missingFields: '["Material grade"]' });
    expect(supplierSearchEligibility(provisional)).toMatchObject({ eligible: true, discoveryOnly: false, showSearch: true });
    expect(markup(provisional)).toContain("Search suppliers");
  });
});

describe.skipIf(process.env.SKIP_TEST_DB === "1")("inventory and sourcing service integration", () => {
  it("checks reserved, stale and compatible stock, denies retired sourcing and prevents concurrent double reservation", async () => {
    const organization = await rawDb.organization.create({ data: {
      slug: `stock-coverage-${randomUUID()}`, name: "Stock coverage regression", inventoryConfiguredAt: new Date(),
    }});
    try {
      await runWithTenant({ organizationId: organization.id, source: "test" }, async () => {
        const data = line();
        const enquiry = await db.enquiry.create({ data: { publicRef: "ENQ-0061-FIXTURE", channel: "MANUAL", rawText: data.description } });
        const demand = await db.enquiryItem.create({ data: {
          enquiryId: enquiry.id, description: data.description, category: data.category, size: data.size,
          material: data.material, standard: data.standard, grade: "WPB", quantity: 23, unit: "pcs",
        } });
        expect(await queueSupplierSearch(demand.id)).toMatchObject({ ok: false });
        await expectRetiredEffectParked("RUN_SOURCING",{enquiryId:enquiry.id,enquiryItemId:demand.id});
        expect(await db.enquiryItem.findUniqueOrThrow({where:{id:demand.id}})).toEqual(demand);
        expect(await applyInventoryCheck(demand.id)).toMatchObject({ outcome: { status: "NONE", fromStock: 0, toSource: 23 } });
        const product = await db.product.create({ data: {
          sku: "ELBOW-A234", name: data.description, category: "Pipe Fittings", size: data.size,
          material: data.material, standard: data.standard, grade: "WPB", unit: "pcs",
        } });
        const location = await db.inventoryLocation.create({ data: { code: "MAIN", name: "Main" } });
        const stock = await db.inventoryStock.create({ data: {
          productId: product.id, locationId: location.id, quantityOnHand: 23, quantityReserved: 13,
        } });
        expect(await applyInventoryCheck(demand.id)).toMatchObject({ outcome: { status: "PARTIAL", fromStock: 10, toSource: 13 } });
        await db.inventoryStock.update({ where: { id: stock.id }, data: { lastUpdatedAt: new Date("2001-01-01") } });
        expect(await applyInventoryCheck(demand.id)).toMatchObject({ outcome: { fromStock: 0, toSource: 23, stale: true } });
        await db.inventoryStock.update({ where: { id: stock.id }, data: { lastUpdatedAt: new Date(), quantityReserved: 0 } });
        const covered = await applyInventoryCheck(demand.id);
        expect(covered?.outcome).toMatchObject({ status: "AVAILABLE", fromStock: 23, toSource: 0 });
        expect(supplierSearchEligibility(covered!.item).showSearch).toBe(false);

        const anotherEnquiry = await db.enquiry.create({
          data: { publicRef: "ANOTHER-STOCK-REQUEST", channel: "MANUAL", rawText: data.description },
        });
        const anotherDemand = await db.enquiryItem.create({ data: {
          enquiryId: anotherEnquiry.id, description: data.description, category: data.category, size: data.size,
          material: data.material, standard: data.standard, grade: "WPB", quantity: 23, unit: "pcs",
        } });
        const anotherCovered = await applyInventoryCheck(anotherDemand.id);
        expect(anotherCovered?.outcome.fromStock).toBe(23);
        const competingLines = [covered!.item, anotherCovered!.item];
        const quotes = await Promise.all(competingLines.map((item, index) => db.customerQuotation.create({
          data: { enquiryId: item.enquiryId, quoteNumber: String(index + 1), customerName: "Fixture Customer",
            currency: "AED", items: { create: [{
              enquiryItemId: item.id, description: item.description, quantity: 23, unit: "pcs", stockQuantity: 23,
            }] } },
        })));
        const attempts = await Promise.allSettled(quotes.map((quote) => reserveQuotationStock({
          organizationId: organization.id, quotationId: quote.id,
        })));
        expect(attempts.map((attempt) => attempt.status).sort()).toEqual(["fulfilled", "rejected"]);
        expect((await db.inventoryStock.findUniqueOrThrow({ where: { id: stock.id } })).quantityReserved).toBe(23);
        const current = await currentInventoryCoverage(competingLines);
        const winner = attempts.findIndex((attempt) => attempt.status === "fulfilled");
        expect(supplierSearchEligibility(current[winner]).covered).toBe(true);
        expect(supplierSearchEligibility(current[1 - winner])).toMatchObject({ showSearch: true, fromStock: 0, toSource: 23 });
      });
    } finally {
      await rawDb.organization.delete({ where: { id: organization.id } });
    }
  });
});
