import { Prisma } from "@prisma/client";
import { env } from "../../env";
import { rawDb } from "../../db-base";
import { parseJson, stringifyJson } from "../../json";

/**
 * Provider cost accounting for Deep Research.
 *
 * A money reservation is accepted only when *all* components have an active
 * rate card and an explicitly sourced AED FX rate. Otherwise this module does
 * not pretend a currency amount is a hard cap: it records the known estimate
 * and applies the organization's strict unpriced-request ceiling instead.
 */
export const BILLABLE_SERVICES = ["SEARCH", "PAGE_FETCH", "AI_TEXT", "VISION", "OCR", "DOCUMENT"] as const;
export type BillableService = (typeof BILLABLE_SERVICES)[number];
export const BILLING_UNITS = ["REQUEST", "INPUT_TOKEN", "OUTPUT_TOKEN", "IMAGE", "PAGE", "DOCUMENT"] as const;
export type BillingUnit = (typeof BILLING_UNITS)[number];

export type CostComponent = {
  billingUnit: BillingUnit;
  units: number;
};

export type ResearchBudgetContext = {
  runId: string;
  /** A stable, per-provider-call idempotency suffix. */
  operationKey: string;
  service: BillableService;
};

type RateSnapshot = {
  rateCardId: string;
  provider: string;
  service: string;
  model: string;
  billingUnit: string;
  unitPrice: number;
  currency: string;
  effectiveAt: string;
  sourceNote: string;
  fxToAed: number;
  fxSource: string;
  fxFetchedAt: string;
  units: number;
  aed: number;
};

export type ReservationResult =
  | {
      allowed: true;
      reservationId: string;
      monetaryCovered: boolean;
      reservedCostAed: number;
      estimatedCostAed: number;
      /** The operation was already settled; the caller may retry it without a second charge. */
      replayed?: boolean;
    }
  | { allowed: false; reason: string; budgetKind: "PER_RUN" | "DAILY" | "MONTHLY" | "UNPRICED_CEILING" };

export async function getResearchBudgetPolicy(organizationId: string, perRunFallback = 25): Promise<{
  perRunAed: number;
  dailyAed: number;
  monthlyAed: number;
  unpricedRequestCeiling: number;
}> {
  const row = await rawDb.researchBudgetPolicy.findUnique({ where: { organizationId } });
  return {
    perRunAed: row ? numberValue(row.perRunAed) : Math.max(0, perRunFallback),
    dailyAed: row ? numberValue(row.dailyAed) : 100,
    monthlyAed: row ? numberValue(row.monthlyAed) : 1000,
    unpricedRequestCeiling: row ? Math.max(1, row.unpricedRequestCeiling) : 50,
  };
}

function money(value: number): number {
  return Math.round(Math.max(0, value) * 1_000_000) / 1_000_000;
}

function numberValue(value: Prisma.Decimal | number | null | undefined): number {
  if (value == null) return 0;
  return typeof value === "number" ? value : value.toNumber();
}

const ACTIVE_RESERVATION_STATUSES = new Set(["RESERVED", "SETTLED", "UNPRICED_RESERVED", "UNPRICED_SETTLED"]);

export type ResearchBudgetPolicySnapshot = {
  perRunAed: number;
  dailyAed: number;
  monthlyAed: number;
  unpricedRequestCeiling: number;
  snapshottedAt: string;
};

/**
 * A stored policy snapshot is authoritative for the life of a run. A missing or
 * corrupt snapshot is rebuilt once and persisted, never silently ignored.
 */
function policySnapshot(raw: string | null | undefined): ResearchBudgetPolicySnapshot | null {
  const parsed = parseJson<Partial<ResearchBudgetPolicySnapshot>>(raw ?? "", {});
  const perRunAed = Number(parsed.perRunAed);
  const dailyAed = Number(parsed.dailyAed);
  const monthlyAed = Number(parsed.monthlyAed);
  const unpricedRequestCeiling = Number(parsed.unpricedRequestCeiling);
  if (![perRunAed, dailyAed, monthlyAed, unpricedRequestCeiling].every((value) => Number.isFinite(value) && value >= 0)) {
    return null;
  }
  return {
    perRunAed,
    dailyAed,
    monthlyAed,
    unpricedRequestCeiling: Math.max(1, Math.round(unpricedRequestCeiling)),
    snapshottedAt: typeof parsed.snapshottedAt === "string" ? parsed.snapshottedAt : new Date(0).toISOString(),
  };
}

function starts(now: Date) {
  const daily = new Date(now);
  daily.setUTCHours(0, 0, 0, 0);
  const monthly = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  return { daily, monthly };
}

async function fxToAed(
  tx: Prisma.TransactionClient,
  organizationId: string,
  currency: string,
  now: Date,
): Promise<{ rate: number; source: string; fetchedAt: Date } | null> {
  const base = currency.trim().toUpperCase();
  if (base === "AED") return { rate: 1, source: "Same currency", fetchedAt: now };
  const cached = await tx.exchangeRate.findFirst({
    where: { organizationId, base, quote: "AED" },
    orderBy: { fetchedAt: "desc" },
  });
  if (cached?.rate && Number.isFinite(cached.rate) && cached.rate > 0) {
    return { rate: cached.rate, source: cached.source, fetchedAt: cached.fetchedAt };
  }
  // USD/AED may use the explicitly configured fixed peg. This records its
  // source/time in the reservation snapshot rather than silently converting.
  if (base === "USD" && env.EXCHANGE_RATE_PROVIDER === "fixed" && env.FIXED_USD_AED > 0) {
    return { rate: env.FIXED_USD_AED, source: "Configured fixed rate (USD/AED peg)", fetchedAt: now };
  }
  return null;
}

async function priceComponents(
  tx: Prisma.TransactionClient,
  input: {
    organizationId: string;
    provider: string;
    service: BillableService;
    model?: string | null;
    components: CostComponent[];
    now: Date;
  },
): Promise<{ covered: boolean; knownEstimateAed: number; snapshots: RateSnapshot[] }> {
  const snapshots: RateSnapshot[] = [];
  let knownEstimateAed = 0;
  let covered = true;
  const model = input.model?.trim() || "*";

  for (const component of input.components.filter((entry) => entry.units > 0)) {
    const cards = await tx.providerRateCard.findMany({
      where: {
        organizationId: input.organizationId,
        provider: input.provider,
        service: input.service,
        billingUnit: component.billingUnit,
        active: true,
        effectiveAt: { lte: input.now },
        model: { in: [model, "*"] },
      },
      orderBy: { effectiveAt: "desc" },
      take: 4,
    });
    // The newest applicable price wins; an exact-model card wins a tie against
    // a wildcard published at the same effective time.
    const card = cards.sort(
      (a, b) =>
        b.effectiveAt.getTime() - a.effectiveAt.getTime() ||
        Number(b.model === model) - Number(a.model === model),
    )[0];
    if (!card) {
      covered = false;
      continue;
    }
    const fx = await fxToAed(tx, input.organizationId, card.currency, input.now);
    if (!fx) {
      covered = false;
      continue;
    }
    const aed = money(numberValue(card.unitPrice) * component.units * fx.rate);
    knownEstimateAed += aed;
    snapshots.push({
      rateCardId: card.id,
      provider: card.provider,
      service: card.service,
      model: card.model,
      billingUnit: card.billingUnit,
      unitPrice: numberValue(card.unitPrice),
      currency: card.currency,
      effectiveAt: card.effectiveAt.toISOString(),
      sourceNote: card.sourceNote,
      fxToAed: fx.rate,
      fxSource: fx.source,
      fxFetchedAt: fx.fetchedAt.toISOString(),
      units: component.units,
      aed,
    });
  }
  return { covered: covered && snapshots.length === input.components.filter((entry) => entry.units > 0).length, knownEstimateAed: money(knownEstimateAed), snapshots };
}

/**
 * Provider usage must be reconciled against the price and FX evidence that
 * authorized the request, not whatever card happens to be active later. That
 * makes the ledger reproducible when an owner updates a rate card mid-run.
 */
function priceActualFromReservationSnapshot(
  rawSnapshots: string,
  components: CostComponent[],
): number | null {
  const snapshots = parseJson<RateSnapshot[]>(rawSnapshots, []);
  const byUnit = new Map<string, RateSnapshot>();
  for (const snapshot of snapshots) {
    if (!byUnit.has(snapshot.billingUnit)) byUnit.set(snapshot.billingUnit, snapshot);
  }

  let total = 0;
  for (const component of components.filter((entry) => entry.units >= 0)) {
    const snapshot = byUnit.get(component.billingUnit);
    if (!snapshot || !Number.isFinite(snapshot.aed) || snapshot.units <= 0) return null;
    total += (snapshot.aed / snapshot.units) * component.units;
  }
  return money(total);
}

async function refreshRunTotals(tx: Prisma.TransactionClient, runId: string): Promise<void> {
  const rows = await tx.researchCostReservation.findMany({
    where: { runId },
    select: { status: true, monetaryCovered: true, requestCount: true, reservedCostAed: true, estimatedCostAed: true, actualCostAed: true },
  });
  // Released reservations are historical audit rows. They never represent
  // spend, so they must not inflate the run's estimate or change its coverage.
  const relevant = rows.filter((row) => ACTIVE_RESERVATION_STATUSES.has(row.status));
  const reserved = relevant
    .filter((row) => row.status === "RESERVED")
    .reduce((sum, row) => sum + numberValue(row.reservedCostAed), 0);
  const estimated = relevant.reduce((sum, row) => sum + numberValue(row.estimatedCostAed), 0);
  const actual = relevant.reduce((sum, row) => sum + numberValue(row.actualCostAed), 0);
  const unpricedRequests = relevant
    .filter((row) => !row.monetaryCovered)
    .reduce((sum, row) => sum + row.requestCount, 0);
  const hasPriced = relevant.some((row) => row.monetaryCovered);
  const hasUnpriced = relevant.some((row) => !row.monetaryCovered);
  await tx.researchRun.update({
    where: { id: runId },
    data: {
      reservedCostAed: money(reserved),
      estimatedCostAed: money(estimated),
      actualCostAed: money(actual),
      unpricedRequests,
      costCoverageStatus: hasPriced && hasUnpriced ? "MIXED" : hasPriced ? "MONETARY_CAPPED" : "UNPRICED_CEILING",
    },
  });
}

/** Atomically reserves a provider operation before the caller touches the network. */
export async function reserveResearchOperation(input: {
  context: ResearchBudgetContext;
  provider: string;
  model?: string | null;
  components: CostComponent[];
}): Promise<ReservationResult> {
  const provider = input.provider.trim().toLowerCase();
  const now = new Date();
  return rawDb.$transaction(async (tx) => {
    const run = await tx.researchRun.findUnique({
      where: { id: input.context.runId },
      select: {
        id: true,
        organizationId: true,
        status: true,
        budgetAed: true,
        reservedAt: true,
        policySnapshotJson: true,
      },
    });
    if (!run) return { allowed: false as const, reason: "Research run no longer exists.", budgetKind: "PER_RUN" as const };
    if (run.status === "CANCELLED") {
      return { allowed: false as const, reason: "Research was cancelled before the provider request.", budgetKind: "PER_RUN" as const };
    }
    // Transaction-scoped advisory lock serializes reservations across distinct
    // workers and Prisma clients for this organization.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`mfbmt:research-budget:${run.organizationId}`}))`;

    const existing = await tx.researchCostReservation.findUnique({
      where: { runId_operationKey: { runId: run.id, operationKey: input.context.operationKey } },
    });
    if (existing?.status === "RESERVED" || existing?.status === "UNPRICED_RESERVED") {
      return {
        allowed: true as const,
        reservationId: existing.id,
        monetaryCovered: existing.monetaryCovered,
        reservedCostAed: numberValue(existing.reservedCostAed),
        estimatedCostAed: numberValue(existing.estimatedCostAed),
      };
    }
    if (existing?.status === "SETTLED" || existing?.status === "UNPRICED_SETTLED") {
      // A crash can happen after settlement but before the caller persisted the
      // work. Allow one deterministic replay without billing the operation again;
      // settlement is a no-op because the row is no longer RESERVED.
      return {
        allowed: true as const,
        reservationId: existing.id,
        monetaryCovered: existing.monetaryCovered,
        reservedCostAed: 0,
        estimatedCostAed: numberValue(existing.estimatedCostAed),
        replayed: true,
      };
    }
    if (existing) {
      return { allowed: false as const, reason: "This provider operation was already released and will not be replayed.", budgetKind: "PER_RUN" as const };
    }

    const livePolicy = await tx.researchBudgetPolicy.findUnique({ where: { organizationId: run.organizationId } });
    let policy = policySnapshot(run.policySnapshotJson);
    if (!policy) {
      const policyPerRun = livePolicy ? numberValue(livePolicy.perRunAed) : Math.max(0, run.budgetAed ?? 25);
      const runCap = run.budgetAed == null ? policyPerRun : Math.max(0, run.budgetAed);
      policy = {
        perRunAed: Math.min(policyPerRun, runCap),
        dailyAed: livePolicy ? numberValue(livePolicy.dailyAed) : 100,
        monthlyAed: livePolicy ? numberValue(livePolicy.monthlyAed) : 1000,
        unpricedRequestCeiling: livePolicy ? Math.max(1, livePolicy.unpricedRequestCeiling) : 50,
        snapshottedAt: now.toISOString(),
      };
      await tx.researchRun.update({
        where: { id: run.id },
        data: {
          policySnapshotJson: stringifyJson(policy),
          budgetAed: policy.perRunAed,
        },
      });
    }
    // The run's own budget is always a cap, even when a later policy change or
    // an old snapshot would otherwise authorize more.
    const perRunLimit =
      run.budgetAed == null ? policy.perRunAed : Math.min(policy.perRunAed, Math.max(0, run.budgetAed));
    const priced = await priceComponents(tx, {
      organizationId: run.organizationId,
      provider,
      service: input.context.service,
      model: input.model,
      components: input.components,
      now,
    });
    const { daily, monthly } = starts(now);
    if (priced.covered) {
      // Aggregate the ledger in PostgreSQL. Each window returns at most two
      // rows even as the organization processes more enquiries.
      function committedByStatus(window: Prisma.ResearchCostReservationWhereInput) {
        return tx.researchCostReservation.groupBy({
          by: ["status"],
          where: { ...window, monetaryCovered: true, status: { in: ["RESERVED", "SETTLED"] } },
          _sum: { reservedCostAed: true, actualCostAed: true },
        });
      }
      const [runSpent, dailySpent, monthlySpent] = await Promise.all([
        committedByStatus({ runId: run.id }),
        committedByStatus({ organizationId: run.organizationId, createdAt: { gte: daily } }),
        committedByStatus({ organizationId: run.organizationId, createdAt: { gte: monthly } }),
      ]);
      const committedCost = (rows: typeof runSpent) => money(rows.reduce((sum, row) =>
        sum + numberValue(row.status === "RESERVED" ? row._sum.reservedCostAed : row._sum.actualCostAed), 0));
      const dailyLimit = policy.dailyAed;
      const monthlyLimit = policy.monthlyAed;
      const amount = priced.knownEstimateAed;
      if (committedCost(runSpent) + amount > perRunLimit) {
        return { allowed: false as const, reason: "Per-run research monetary limit reached before this provider call.", budgetKind: "PER_RUN" as const };
      }
      if (committedCost(dailySpent) + amount > dailyLimit) {
        return { allowed: false as const, reason: "Organization daily research monetary limit reached before this provider call.", budgetKind: "DAILY" as const };
      }
      if (committedCost(monthlySpent) + amount > monthlyLimit) {
        return { allowed: false as const, reason: "Organization monthly research monetary limit reached before this provider call.", budgetKind: "MONTHLY" as const };
      }
    } else {
      const [runRequests, dailyRequests, monthlyRequests] = await Promise.all([
        tx.researchCostReservation.aggregate({ where: { runId: run.id, monetaryCovered: false, status: { in: ["UNPRICED_RESERVED", "UNPRICED_SETTLED"] } }, _sum: { requestCount: true } }),
        tx.researchCostReservation.aggregate({ where: { organizationId: run.organizationId, monetaryCovered: false, status: { in: ["UNPRICED_RESERVED", "UNPRICED_SETTLED"] }, createdAt: { gte: daily } }, _sum: { requestCount: true } }),
        tx.researchCostReservation.aggregate({ where: { organizationId: run.organizationId, monetaryCovered: false, status: { in: ["UNPRICED_RESERVED", "UNPRICED_SETTLED"] }, createdAt: { gte: monthly } }, _sum: { requestCount: true } }),
      ]);
      const ceiling = Math.max(1, policy.unpricedRequestCeiling);
      if (
        (runRequests._sum.requestCount ?? 0) + 1 > ceiling ||
        (dailyRequests._sum.requestCount ?? 0) + 1 > ceiling ||
        (monthlyRequests._sum.requestCount ?? 0) + 1 > ceiling
      ) {
        return { allowed: false as const, reason: "Provider pricing or FX is not fully configured; the strict unpriced request ceiling was reached.", budgetKind: "UNPRICED_CEILING" as const };
      }
    }

    const row = await tx.researchCostReservation.create({
      data: {
        organizationId: run.organizationId,
        runId: run.id,
        operationKey: input.context.operationKey,
        provider,
        service: input.context.service,
        model: input.model?.trim() || null,
        status: priced.covered ? "RESERVED" : "UNPRICED_RESERVED",
        monetaryCovered: priced.covered,
        rateCardsJson: stringifyJson(priced.snapshots),
        usageJson: stringifyJson({ requested: input.components, covered: priced.covered }),
        reservedCostAed: priced.covered ? priced.knownEstimateAed : 0,
        estimatedCostAed: priced.knownEstimateAed,
      },
    });
    if (!run.reservedAt) {
      await tx.researchRun.update({ where: { id: run.id }, data: { reservedAt: now } });
    }
    await refreshRunTotals(tx, run.id);
    return {
      allowed: true as const,
      reservationId: row.id,
      monetaryCovered: priced.covered,
      reservedCostAed: priced.covered ? priced.knownEstimateAed : 0,
      estimatedCostAed: priced.knownEstimateAed,
    };
  // The transaction-scoped advisory lock is the serialization primitive. Read
  // Committed then observes the previous lock-holder's committed ledger rows;
  // Serializable would take a snapshot before waiting on that lock and cause a
  // spurious retry/write-conflict under exactly the race we are preventing.
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, maxWait: 10_000, timeout: 20_000 });
}

/** Settles a response and releases the difference between max reservation and actual reported usage. */
export async function settleResearchReservation(input: {
  reservationId: string;
  actualComponents?: CostComponent[];
  usage?: Record<string, unknown>;
  responseReceived: boolean;
}): Promise<void> {
  await rawDb.$transaction(async (tx) => {
    // The lock key needs the organization, but the state used to settle must be
    // read *after* the lock. Otherwise a concurrent cancellation could release
    // the row between the status check and this update, reviving a dead charge.
    const locator = await tx.researchCostReservation.findUnique({
      where: { id: input.reservationId },
      select: { organizationId: true },
    });
    if (!locator) return;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`mfbmt:research-budget:${locator.organizationId}`}))`;
    const reservation = await tx.researchCostReservation.findUnique({ where: { id: input.reservationId } });
    if (!reservation || !["RESERVED", "UNPRICED_RESERVED"].includes(reservation.status)) return;
    let actual: number | null = null;
    if (reservation.monetaryCovered) {
      const components = input.actualComponents?.filter((entry) => entry.units >= 0);
      if (components?.length) {
        actual = priceActualFromReservationSnapshot(reservation.rateCardsJson, components);
      }
      if (actual == null) actual = numberValue(reservation.reservedCostAed);
    }
    const status = reservation.monetaryCovered ? "SETTLED" : input.responseReceived ? "UNPRICED_SETTLED" : "UNPRICED_RELEASED";
    await tx.researchCostReservation.update({
      where: { id: reservation.id },
      data: {
        status,
        // The active reservation falls to zero. Actual spend is kept in its
        // own column and is counted separately by future budget checks.
        reservedCostAed: 0,
        actualCostAed: actual,
        // Keep the requested components that authorized the call and add the
        // settled provider response. The audit trail must retain both.
        usageJson: stringifyJson({
          ...parseJson<Record<string, unknown>>(reservation.usageJson, {}),
          ...(input.usage ?? {}),
        }),
        settledAt: input.responseReceived ? new Date() : null,
        releasedAt: input.responseReceived ? null : new Date(),
      },
    });
    await refreshRunTotals(tx, reservation.runId);
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, maxWait: 10_000, timeout: 20_000 });
}

/** Releases reservations that were created but never sent to a provider (for cancellation/crash recovery). */
export async function releaseOpenResearchReservations(runId: string): Promise<void> {
  await rawDb.$transaction(async (tx) => {
    const row = await tx.researchRun.findUnique({ where: { id: runId }, select: { organizationId: true } });
    if (!row) return;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`mfbmt:research-budget:${row.organizationId}`}))`;
    await tx.researchCostReservation.updateMany({
      where: { runId, status: "RESERVED" },
      data: { status: "RELEASED", reservedCostAed: 0, releasedAt: new Date() },
    });
    await tx.researchCostReservation.updateMany({
      where: { runId, status: "UNPRICED_RESERVED" },
      data: { status: "UNPRICED_RELEASED", reservedCostAed: 0, releasedAt: new Date() },
    });
    await refreshRunTotals(tx, runId);
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, maxWait: 10_000, timeout: 20_000 });
}

/**
 * Releases reservations left behind by a worker that died before it could
 * settle them. The threshold is deliberately longer than any single provider
 * timeout, so a live call is never reclaimed. This runs when a new research
 * run starts or a run is resumed, which also unblocks an organization whose
 * daily/monthly budget was consumed by a crashed worker.
 */
export async function releaseStaleResearchReservations(input: {
  organizationId: string;
  olderThanMinutes?: number;
}): Promise<number> {
  const minutes = Math.max(1, input.olderThanMinutes ?? 15);
  const cutoff = new Date(Date.now() - minutes * 60_000);
  const now = new Date();
  return rawDb.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`mfbmt:research-budget:${input.organizationId}`}))`;
    const stale = await tx.researchCostReservation.findMany({
      where: {
        organizationId: input.organizationId,
        status: { in: ["RESERVED", "UNPRICED_RESERVED"] },
        reservedAt: { lt: cutoff },
      },
      select: { id: true, runId: true },
    });
    if (stale.length === 0) return 0;
    const ids = stale.map((row) => row.id);
    await tx.researchCostReservation.updateMany({
      where: { id: { in: ids }, status: "RESERVED" },
      data: { status: "RELEASED", reservedCostAed: 0, releasedAt: now },
    });
    await tx.researchCostReservation.updateMany({
      where: { id: { in: ids }, status: "UNPRICED_RESERVED" },
      data: { status: "UNPRICED_RELEASED", reservedCostAed: 0, releasedAt: now },
    });
    for (const runId of new Set(stale.map((row) => row.runId))) {
      await refreshRunTotals(tx, runId);
    }
    return stale.length;
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, maxWait: 10_000, timeout: 20_000 });
}
