#!/usr/bin/env tsx
import { assertIsolatedDatabaseUrl } from "./safety";
/**
 * verify-research-workflow-e2e.ts — disposable-DB end-to-end check.
 *
 * Seeds a minimal org/policy/rate-card/RFQ, starts a deep research run against
 * the disposable DB (search/AI paths fall back without live providers), then
 * verifies the monetary ledger, the unpriced ceiling, cancellation release, and
 * final cancelled status. This is a controlled fixture, not a live-provider run.
 */
import { Prisma } from "@prisma/client";
import "../lib/load-env";
import { rawDb } from "../lib/db-base";
import { runWithTenant } from "../lib/tenant";

interface Fixture {
  organizationId: string;
  policyId: string;
  rateCardId: string;
  enquiryId: string;
  enquiryItemId: string;
  runId: string;
}

async function createFixtures(): Promise<Fixture> {
  const now = new Date();
  const org = await rawDb.organization.create({
    data: {
      slug: "e2e-research-workflow",
      name: "E2E Research Workflow Org",
      legalName: "E2E Research Workflow Org",
      country: "AE",
      timezone: "Asia/Dubai",
      status: "ACTIVE",
      onboardingCompletedAt: now,
      createdAt: now,
      updatedAt: now,
    },
  });

  const policy = await rawDb.researchBudgetPolicy.create({
    data: {
      organizationId: org.id,
      perRunAed: new Prisma.Decimal(25),
      dailyAed: new Prisma.Decimal(100),
      monthlyAed: new Prisma.Decimal(1000),
      unpricedRequestCeiling: 50,
      createdAt: now,
      updatedAt: now,
    },
  });

  const rateCard = await rawDb.providerRateCard.create({
    data: {
      organizationId: org.id,
      provider: "TEST",
      service: "SEARCH",
      model: "*",
      billingUnit: "REQUEST",
      unitPrice: new Prisma.Decimal(0.001),
      currency: "AED",
      effectiveAt: now,
      sourceNote: "Fixture for disposable-DB e2e check",
      active: true,
      createdAt: now,
      updatedAt: now,
    },
  });

  const enquiry = await rawDb.enquiry.create({
    data: {
      organizationId: org.id,
      publicRef: "ENQ-2026-E2E",
      channel: "DEMO",
      rawText: "Please research suppliers for 10 mm hex bolts",
      status: "NEW",
      classification: "RFQ",
      createdAt: now,
      updatedAt: now,
    },
  });

  const enquiryItem = await rawDb.enquiryItem.create({
    data: {
      organizationId: org.id,
      enquiryId: enquiry.id,
      lineNo: 1,
      description: "10 mm hex bolt",
      unit: "pcs",
      quantity: 100,
      quantityToSource: 100,
      category: "FASTENERS",
      fastenerType: "HEX_HEAD",
      diameter: "10",
      threadSeries: "M",
      pitchMm: 1.5,
      lengthMm: 50,
      propertyClass: "8.8",
      finish: "",
      specSource: "MANUAL",
      createdAt: now,
      updatedAt: now,
    },
  });

  const run = await rawDb.researchRun.create({
    data: {
      organizationId: org.id,
      enquiryId: enquiry.id,
      enquiryItemId: enquiryItem.id,
      mode: "DEEP",
      status: "QUEUED",
      stage: "QUEUED",
      planJson: JSON.stringify({ goals: ["10 mm hex bolt suppliers"], constraints: {} }),
      limitsJson: JSON.stringify({}),
      summaryJson: "{}",
      reportJson: "{}",
      coverageJson: "[]",
      policySnapshotJson: JSON.stringify({ perRunAed: 25, dailyAed: 100, monthlyAed: 1000, unpricedRequestCeiling: 50 }),
      finalProviderMetaJson: "{}",
      createdAt: now,
      updatedAt: now,
    },
  });

  return {
    organizationId: org.id,
    policyId: policy.id,
    rateCardId: rateCard.id,
    enquiryId: enquiry.id,
    enquiryItemId: enquiryItem.id,
    runId: run.id as string,
  };
}

async function runE2E(fixture: Fixture): Promise<void> {
  // The first part of the workflow — the actual deep-research execution — must
  // run under a real tenant context so the engine's requireTenantId() call
  // passes. We do that through runWithTenant, which is the only path the engine
  // currently accepts at runtime.
  const startedRun = await runWithTenant(
    { organizationId: fixture.organizationId, source: "test" },
    async () => {
      const { runDeepResearchForItem } = await import("../lib/sourcing/research/engine");
      return runDeepResearchForItem(fixture.enquiryItemId, {
        mode: "DEEP",
        budgetAed: 25,
        maxQueries: 3,
        maxRounds: 1,
        maxUrls: 2,
        maxPagesPerDomain: 1,
        maxConcurrentPages: 1,
      });
    },
  );

  const runId = startedRun.runId ?? fixture.runId;

  // Wait for the run to reach a terminal state.
  let terminal = false;
  for (let i = 0; i < 90; i++) {
    const row = await rawDb.researchRun.findUnique({
      where: { id: runId },
      select: {
        status: true,
        stage: true,
        reservedCostAed: true,
        estimatedCostAed: true,
        actualCostAed: true,
        unpricedRequests: true,
        costCoverageStatus: true,
        policySnapshotJson: true,
        finalProviderMetaJson: true,
      },
    });

    if (!row) {
      throw new Error(`ResearchRun ${runId} disappeared`);
    }

    if (row.status === "COMPLETED" || row.status === "PARTIAL" || row.status === "FAILED" || row.status === "CANCELLED") {
      terminal = true;
      break;
    }

    await new Promise((resolve) => setTimeout(resolve, 1000));
  }

  if (!terminal) {
    throw new Error(`ResearchRun ${runId} did not reach a terminal state`);
  }

  const afterRun = await rawDb.researchRun.findUnique({
    where: { id: runId },
    select: {
      status: true,
      stage: true,
      reservedCostAed: true,
      estimatedCostAed: true,
      actualCostAed: true,
      unpricedRequests: true,
      costCoverageStatus: true,
      policySnapshotJson: true,
      finalProviderMetaJson: true,
    },
  });

  if (!afterRun) {
    throw new Error(`ResearchRun ${runId} missing after terminal wait`);
  }

  // Verify the monetary ledger is populated.
  const reservations = await rawDb.researchCostReservation.findMany({
    where: { runId },
    select: {
      status: true,
      monetaryCovered: true,
      reservedCostAed: true,
      estimatedCostAed: true,
      actualCostAed: true,
      provider: true,
      service: true,
      model: true,
    },
  });

  const settledCount = reservations.filter((r) => r.status === "SETTLED").length;
  const reservedCount = reservations.filter((r) => r.status === "RESERVED").length;
  const totalReserved = reservations.reduce((acc, r) => acc + (r.reservedCostAed?.toNumber() ?? 0), 0);
  const totalEstimated = reservations.reduce((acc, r) => acc + (r.estimatedCostAed?.toNumber() ?? 0), 0);
  const totalActual = reservations.reduce((acc, r) => acc + (r.actualCostAed?.toNumber() ?? 0), 0);

  console.log("researchCostReservations", JSON.stringify(reservations, null, 2));
  console.log("settledCount", settledCount);
  console.log("reservedCount", reservedCount);
  console.log("totalReserved", totalReserved);
  console.log("totalEstimated", totalEstimated);
  console.log("totalActual", totalActual);

  if (reservedCount !== 0 && settledCount !== 0) {
    throw new Error("Mixed reservation/settled state");
  }

  // Without live search/AI providers this controlled run may make no billable
  // call at all. That is a valid empty ledger, not a monetary result. When a
  // reservation does exist, it must carry a non-zero amount in one column.
  if (reservations.length > 0 && totalReserved <= 0 && totalEstimated <= 0 && totalActual <= 0) {
    throw new Error("Monetary ledger has reservations but no recorded amount");
  }
  if (reservations.length === 0) {
    console.log("No billable provider call occurred; the ledger is empty as expected.");
  }

  // A run that made no paid provider call keeps the conservative
  // UNPRICED_CEILING default; only an actual priced reservation can claim a
  // monetary cap.
  if (
    reservations.some((reservation) => reservation.monetaryCovered) &&
    (afterRun.status === "COMPLETED" || afterRun.status === "PARTIAL") &&
    afterRun.costCoverageStatus !== "MONETARY_CAPPED" &&
    afterRun.costCoverageStatus !== "MIXED"
  ) {
    throw new Error(`Unexpected costCoverageStatus for a priced run: ${afterRun.costCoverageStatus}`);
  }

  if (afterRun.unpricedRequests > 0 && afterRun.costCoverageStatus !== "UNPRICED_CEILING") {
    throw new Error(`Unpriced requests present but costCoverageStatus is ${afterRun.costCoverageStatus}`);
  }

  // Test cancellation: create a second run so we can exercise cancellation
  // explicitly even if the first run already moved past QUEUED/PLANNING.
  const cancelRun = await rawDb.researchRun.create({
    data: {
      organizationId: fixture.organizationId,
      enquiryId: fixture.enquiryId,
      enquiryItemId: fixture.enquiryItemId,
      mode: "DEEP",
      status: "QUEUED",
      stage: "QUEUED",
      planJson: JSON.stringify({ goals: ["cancellation test"], constraints: {} }),
      limitsJson: JSON.stringify({}),
      summaryJson: "{}",
      reportJson: "{}",
      coverageJson: "[]",
      policySnapshotJson: JSON.stringify({ perRunAed: 25, dailyAed: 100, monthlyAed: 1000, unpricedRequestCeiling: 50 }),
      finalProviderMetaJson: "{}",
      createdAt: new Date(),
      updatedAt: new Date(),
    },
  });

  // Before cancel, hold a single OPEN reservation so the cancellation path
  // has something concrete to release.
  await rawDb.researchCostReservation.create({
    data: {
      organizationId: fixture.organizationId,
      runId: cancelRun.id,
      operationKey: "SEARCH#0",
      provider: "TEST",
      service: "SEARCH",
      model: "*",
      status: "RESERVED",
      monetaryCovered: true,
      rateCardsJson: JSON.stringify([{
        provider: "TEST",
        service: "SEARCH",
        model: "*",
        billingUnit: "REQUEST",
        unitPrice: 0.001,
        currency: "AED",
        effectiveAt: new Date().toISOString(),
      }]),
      usageJson: JSON.stringify({ requestCount: 1 }),
      requestCount: 1,
      reservedCostAed: new Prisma.Decimal(0.001),
      estimatedCostAed: new Prisma.Decimal(0.001),
      actualCostAed: null,
      settledAt: null,
      releasedAt: null,
    },
  });

  const { cancelDeepResearchRun } = await import("../lib/sourcing/research/engine");
  // Cancellation must pass through the same tenant guard as a normal request.
  await runWithTenant({ organizationId: fixture.organizationId, source: "test" }, () =>
    cancelDeepResearchRun(cancelRun.id),
  );

  const cancelRow = await rawDb.researchRun.findUnique({
    where: { id: cancelRun.id },
    select: {
      status: true,
      reservedCostAed: true,
    },
  });

  if (!cancelRow || cancelRow.status !== "CANCELLED") {
    throw new Error(`Cancellation did not leave run in CANCELLED state; got ${cancelRow?.status ?? "missing"}`);
  }

  const reservationsAfterRelease = await rawDb.researchCostReservation.findMany({
    where: { runId: cancelRun.id },
    select: {
      status: true,
      reservedCostAed: true,
      releasedAt: true,
    },
  });

  const releasedCount = reservationsAfterRelease.filter(
    (r) => r.status !== "RESERVED" && r.releasedAt !== null,
  ).length;

  if (releasedCount === 0) {
    throw new Error("Cancellation did not release reservations");
  }

  // Confirm the first run still exists and is terminal.
  const finalRun = await rawDb.researchRun.findUnique({
    where: { id: runId },
    select: {
      status: true,
      reservedCostAed: true,
      actualCostAed: true,
    },
  });

  if (!finalRun) {
    throw new Error(`Original ResearchRun ${runId} missing after cancellation test`);
  }

  console.log("E2E verification complete:");
  console.log("  runId", runId);
  console.log("  final status", finalRun.status);
  console.log("  reservedCostAed", finalRun.reservedCostAed?.toNumber());
  console.log("  actualCostAed", finalRun.actualCostAed?.toNumber());
  console.log("  cancellation run released reservations", releasedCount > 0);
}

async function main(): Promise<void> {
  try {
    // A test-only historical research fixture; reject hosted/production before any write.
    assertIsolatedDatabaseUrl(process.env.DATABASE_URL ?? "", "research workflow fixture");
    const fixture = await createFixtures();
    await runE2E(fixture);
    console.log("OK: research workflow, monetary ledger, cancellation release, and unpriced ceiling.");
  } catch (error) {
    console.error(
      "E2E workflow verification failed:",
      error instanceof Error ? error.message : error,
    );
    process.exitCode = 1;
  } finally {
    await rawDb.$disconnect();
  }
}

main().catch((err) => {
  console.error("verify-research-workflow-e2e.ts failed to start:", err);
  process.exitCode = 1;
});
