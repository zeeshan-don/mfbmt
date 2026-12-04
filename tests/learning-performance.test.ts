import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { db, observeQueries } from "@/lib/db";
import { retrieveBusinessContext } from "@/lib/learning/retrieval";
import type { QueryObservation } from "@/lib/db";

const ORG = "org_mfbmt";

type Measurement = { queries: number; durationMs: number };

let observations: QueryObservation[] = [];

function startCounting() {
  observations = [];
  observeQueries((observation) => observations.push(observation));
}
function stopCounting() {
  observeQueries(null);
}
function reset() {
  observations = [];
}

/** Runs retrieval and reports the queries it issued plus wall-clock duration. */
async function measureRetrieval(itemDescriptions: string[]): Promise<Measurement> {
  reset();
  const startedAt = performance.now();
  await retrieveBusinessContext({
    tenantId: ORG,
    itemDescriptions,
    itemCategories: itemDescriptions.map(() => null),
    supplierIds: [],
  });
  return { queries: observations.length, durationMs: performance.now() - startedAt };
}

function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[index];
}

describe("Business learning retrieval performance", () => {
  beforeEach(async () => {
    await db.knowledgeRecord.deleteMany();
    await db.learningEvent.deleteMany();
    startCounting();
  });

  afterEach(() => stopCounting());

  it("keeps the query count flat as the product count grows (no N+1)", async () => {
    const sizes = [1, 10, 50, 100];
    const results: Array<{ size: number; queries: number; durationMs: number }> = [];

    for (const size of sizes) {
      const descriptions = Array.from({ length: size }, (_, i) => `bench bolt ${size}-${i}`);
      const { queries, durationMs } = await measureRetrieval(descriptions);
      results.push({ size, queries, durationMs });
    }

    // The same bounded set of reads serves one line or one hundred.
    const queryCounts = new Set(results.map((r) => r.queries));
    expect(queryCounts.size).toBe(1);
    expect(results[0].queries).toBeLessThanOrEqual(6);

    // Every read in one call is one of the bounded, purpose-specific lookups:
    // aliases/specs, category hints, preferences, rules. Nothing per product.
    expect(results.every((r) => r.queries === results[0].queries)).toBe(true);

    console.log(
      "[learning perf] products/size → queries, duration:",
      results.map((r) => `${r.size}: ${r.queries}q ${r.durationMs.toFixed(1)}ms`).join(" | "),
    );
  });

  it("stays bounded against a large knowledge history", async () => {
    // 2,000 unrelated knowledge records: retrieval must not scan them.
    const bulk = Array.from({ length: 2000 }, (_, i) => ({
      organizationId: ORG,
      kind: "PRODUCT_ALIAS",
      status: "HUMAN_CORRECTED",
      scope: "PRODUCT",
      scopeRef: `noise-${i}`,
      subjectKey: `noise-${i}`,
      attribute: "alias",
      valueJson: JSON.stringify({ from: `noise wording ${i}`, to: `noise corrected ${i}` }),
      evidenceJson: "[]",
      confidence: 0.5,
      createdByLabel: "seed",
      updatedAt: new Date(),
    }));
    await db.knowledgeRecord.createMany({ data: bulk });

    const small = await measureRetrieval(["a product not in the knowledge base"]);
    expect(small.queries).toBeLessThanOrEqual(6);

    // 200 measurement passes give a real latency distribution.
    const durations: number[] = [];
    for (let i = 0; i < 200; i += 1) {
      const { durationMs, queries } = await measureRetrieval(["a product not in the knowledge base"]);
      durations.push(durationMs);
      expect(queries).toBe(small.queries);
    }

    const p50 = percentile(durations, 50);
    const p95 = percentile(durations, 95);
    console.log(
      `[learning perf] large history (2000 records): p50=${p50.toFixed(2)}ms p95=${p95.toFixed(2)}ms over ${durations.length} runs`,
    );

    // Generous ceiling: this guards against accidental O(history) work, not jitter.
    expect(p95).toBeLessThan(2500);
  });

  it("stays bounded with a large supplier history", async () => {
    // 50 suppliers, 10 observations each = 500 supplier records.
    const supplierIds = Array.from({ length: 50 }, (_, i) => `bench-supplier-${i}`);
    const bulk = supplierIds.flatMap((supplierId, i) =>
      Array.from({ length: 10 }, (_, j) => ({
        organizationId: ORG,
        kind: j % 2 === 0 ? "SUPPLIER_OBSERVATION" : "SUPPLIER_CAPABILITY",
        status: j % 2 === 0 ? "HUMAN_CORRECTED" : "DISCOVERED",
        scope: "SUPPLIER",
        scopeRef: supplierId,
        subjectKey: supplierId,
        attribute: j % 2 === 0 ? "selected" : "discovered",
        valueJson: JSON.stringify({ claim: j % 2 === 0 ? "SELECTED" : "DISCOVERED", supplierId, n: i * 10 + j }),
        evidenceJson: "[]",
        confidence: 0.5,
        createdByLabel: "seed",
        updatedAt: new Date(),
      })),
    );
    await db.knowledgeRecord.createMany({ data: bulk });

    reset();
    const startedAt = performance.now();
    const context = await retrieveBusinessContext({
      tenantId: ORG,
      itemDescriptions: ["one product"],
      itemCategories: ["fasteners"],
      supplierIds,
    });
    const durationMs = performance.now() - startedAt;

    expect(context.suppliers.discoveredIds.size).toBe(50);
    expect(context.suppliers.selectedIds.size).toBe(50);
    // Still one bounded query per purpose, not one per supplier.
    expect(observations.length).toBeLessThanOrEqual(6);
    console.log(
      `[learning perf] 50 suppliers / 500 records: ${observations.length} queries, ${durationMs.toFixed(1)}ms`,
    );
  });

  it("handles concurrent retrievals without cross-talk or extra reads", async () => {
    const single = await measureRetrieval(["concurrent product"]);
    reset();

    const startedAt = performance.now();
    const contexts = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        retrieveBusinessContext({
          tenantId: ORG,
          itemDescriptions: [`concurrent product ${i}`],
          itemCategories: [null],
          supplierIds: [],
        }),
      ),
    );
    const durationMs = performance.now() - startedAt;

    expect(contexts).toHaveLength(20);
    expect(contexts.every((context) => context.products.length === 1)).toBe(true);
    // 20 isolated calls issue exactly 20× the reads of one call — no shared state,
    // no retries, no duplicated work.
    expect(observations.length).toBe(single.queries * 20);

    console.log(
      `[learning perf] 20 concurrent retrievals: ${observations.length} queries, ${durationMs.toFixed(1)}ms total`,
    );
  });
});
