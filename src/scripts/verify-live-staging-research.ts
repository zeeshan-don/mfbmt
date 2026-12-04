/**
 * One-call live-provider smoke check for a non-production staging credential.
 *
 * It never loads business data, accepts only the disposable local test
 * database, and must be explicitly armed. Gemini 3.1 Flash-Lite is capped at
 * AED 0.001 using Google's published paid-token rates. Tavily pricing is
 * credit-plan dependent, so its one request is governed by the unpriced
 * request ceiling and is deliberately not reported as a monetary hard cap.
 *
 * Example (PowerShell):
 *   $env:DATABASE_URL='postgresql://postgres:postgres@127.0.0.1:55432/mfbmt_test?schema=public'
 *   $env:LIVE_PROVIDER_PROBE='true'
 *   npx tsx --env-file=.env src/scripts/verify-live-staging-research.ts
 */
import { randomUUID } from "node:crypto";
import { z } from "zod";

const LIVE_PROVIDER_PROBE = process.env.LIVE_PROVIDER_PROBE === "true";
const databaseUrl = process.env.DATABASE_URL ?? "";

function assertSafeProbeEnvironment(): void {
  if (!LIVE_PROVIDER_PROBE) {
    throw new Error("Refusing live provider probe. Set LIVE_PROVIDER_PROBE=true explicitly.");
  }
  let url: URL;
  try {
    url = new URL(databaseUrl);
  } catch {
    throw new Error("Refusing live provider probe without a PostgreSQL test DATABASE_URL.");
  }
  const database = url.pathname.replace(/^\//, "");
  if (!/^(127\.0\.0\.1|localhost)$/i.test(url.hostname) || url.port !== "55432" || database !== "mfbmt_test") {
    throw new Error("Refusing live provider probe unless DATABASE_URL is the disposable localhost:55432/mfbmt_test database.");
  }
  if (process.env.AI_PROVIDER !== "gemini" || process.env.AI_MODEL !== "gemini-3.1-flash-lite" || !process.env.AI_API_KEY) {
    throw new Error("This controlled probe has a verified rate card only for configured Gemini gemini-3.1-flash-lite.");
  }
  if (process.env.WEB_SEARCH_PROVIDER !== "tavily" || !process.env.TAVILY_API_KEY) {
    throw new Error("This controlled probe requires Tavily as the configured search provider.");
  }
}

async function main() {
  assertSafeProbeEnvironment();
  const [{ rawDb }, { runWithTenant }, { completeJson }, { webSearchAdapter }] = await Promise.all([
    import("../lib/db-base"),
    import("../lib/tenant"),
    import("../lib/ai/provider"),
    import("../lib/sourcing/adapters/web"),
  ]);

  const nonce = randomUUID().slice(0, 12);
  const organizationId = `org_live_provider_probe_${nonce}`;
  let created = false;

  try {
    await rawDb.organization.create({
      data: { id: organizationId, slug: `live-provider-${nonce}`, name: "Live provider probe", status: "ACTIVE" },
    });
    created = true;
    await rawDb.researchBudgetPolicy.create({
      data: {
        organizationId,
        // At most two 32-token JSON attempts fit within this amount, including
        // the response_format compatibility retry.
        perRunAed: 0.001,
        dailyAed: 0.001,
        monthlyAed: 0.001,
        // Tavily charges credits whose AED value depends on the tenant's plan;
        // permit exactly one such request rather than claiming a money cap.
        unpricedRequestCeiling: 1,
      },
    });
    await rawDb.providerRateCard.createMany({
      data: [
        {
          organizationId,
          provider: "gemini",
          service: "AI_TEXT",
          model: "gemini-3.1-flash-lite",
          billingUnit: "INPUT_TOKEN",
          // USD 0.25 / 1M * AED/USD 3.6725 (Google Gemini API paid tier).
          unitPrice: 0.0000009181,
          currency: "AED",
          effectiveAt: new Date("2026-01-01T00:00:00.000Z"),
          sourceNote: "Google Gemini API pricing: USD 0.25 per 1M input tokens; converted at 3.6725 AED/USD.",
        },
        {
          organizationId,
          provider: "gemini",
          service: "AI_TEXT",
          model: "gemini-3.1-flash-lite",
          billingUnit: "OUTPUT_TOKEN",
          // USD 1.50 / 1M * AED/USD 3.6725 (Google Gemini API paid tier).
          unitPrice: 0.0000055088,
          currency: "AED",
          effectiveAt: new Date("2026-01-01T00:00:00.000Z"),
          sourceNote: "Google Gemini API pricing: USD 1.50 per 1M output tokens; converted at 3.6725 AED/USD.",
        },
      ],
    });
    const enquiry = await rawDb.enquiry.create({
      data: {
        organizationId,
        publicRef: `LIVE-PROVIDER-${nonce}`,
        channel: "MANUAL",
        rawText: "Synthetic live provider verification only",
        status: "SOURCING",
      },
    });
    const item = await rawDb.enquiryItem.create({
      data: {
        organizationId,
        enquiryId: enquiry.id,
        description: "Synthetic no-procurement-data probe",
        quantity: 1,
        quantityToSource: 1,
        unit: "EACH",
        missingFields: "[]",
      },
    });
    const run = await rawDb.researchRun.create({
      data: {
        organizationId,
        enquiryId: enquiry.id,
        enquiryItemId: item.id,
        mode: "DEEP",
        status: "SEARCHING",
        stage: "SEARCHING",
        planJson: "{}",
        limitsJson: "{}",
        budgetAed: 0.001,
      },
    });

    const result = await runWithTenant({ organizationId, source: "test" }, async () => {
      const ai = await completeJson(
        {
          system: "Return only the requested JSON. This is a synthetic staging connectivity check with no business data.",
          user: 'Return exactly {"value":"ok"}.',
          maxTokens: 32,
          jobType: "live-provider-probe",
          researchBudget: { runId: run.id, operationKey: "live-ai", service: "AI_TEXT" },
        },
        z.object({ value: z.literal("ok") }),
      );
      if (!ai.ok) throw new Error(`Live AI probe failed: ${ai.error}`);

      const search = await webSearchAdapter.search(
        ["industrial valve supplier Dubai"],
        {
          request: { description: "industrial valve", quantity: 1, unit: "EACH" },
          fetchPages: false,
          forceLiveSearch: true,
          researchBudget: { runId: run.id, operationPrefix: "live-search" },
        },
      );
      if (search.budgetStopped || !search.queries.some((query) => query.status === "OK")) {
        throw new Error(`Live search probe did not complete one Tavily request: ${search.note ?? "no successful query"}`);
      }
      return { ai, search };
    });

    const [refreshed, ledger] = await Promise.all([
      rawDb.researchRun.findUniqueOrThrow({ where: { id: run.id } }),
      rawDb.researchCostReservation.findMany({ where: { runId: run.id }, orderBy: { createdAt: "asc" } }),
    ]);
    console.log(
      JSON.stringify({
        ok: true,
        aiUsage: result.ai.usage ?? null,
        successfulSearchQueries: result.search.queries.filter((query) => query.status === "OK").length,
        reservedCostAed: Number(refreshed.reservedCostAed),
        estimatedCostAed: Number(refreshed.estimatedCostAed),
        actualCostAed: Number(refreshed.actualCostAed),
        unpricedRequests: refreshed.unpricedRequests,
        costCoverageStatus: refreshed.costCoverageStatus,
        ledger: ledger.map((row) => ({
          service: row.service,
          status: row.status,
          monetaryCovered: row.monetaryCovered,
          reservedCostAed: Number(row.reservedCostAed),
          estimatedCostAed: Number(row.estimatedCostAed),
          actualCostAed: row.actualCostAed == null ? null : Number(row.actualCostAed),
        })),
      }),
    );
  } finally {
    if (created) await rawDb.organization.deleteMany({ where: { id: organizationId } });
    await rawDb.$disconnect();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
