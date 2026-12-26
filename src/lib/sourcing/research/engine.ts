import { createHash } from "node:crypto";

import { db } from "../../db";

import { parseJson, stringifyJson } from "../../json";

import { writeAudit } from "../../audit";

import type { CoverageEntry, SourcingCandidate } from "../types";
import { normalizeDomain } from "../contacts";
import { directoryHostOf, supplierIdentity } from "../classification";
import { RESEARCH_ACTIVE_STATUSES, type ResearchStatus } from "../../validation/research";

import { releaseOpenResearchReservations } from "./costs";

export const MIN_RESEARCH_MATCHES = 15;
export const RESEARCH_SHORTLIST_SIZE = 20;

export type DeepResearchResult = {
  runId: string | null;
  status: "SKIPPED" | ResearchStatus;
  candidates: number;
  exact: number;
  compatible: number;
  possible: number;
  unverified: number;
  noMatch: number;
  suppliersWithEvidence: number;
  queries: number;
  pages: number;
  evidence: number;
  searchRequests: number;
  pageFetches: number;
  documentsProcessed: number;
  aiCalls: number;
  estimatedCostUsd: number;
  reservedCostAed: number;
  estimatedCostAed: number;
  actualCostAed: number;
  unpricedRequests: number;
  costCoverageStatus: string;
  coverage: CoverageEntry[];
  message: string;
  alreadyRunning?: boolean;
};

function slug(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 120);
}

/**
 * Stable supplier identity for a research candidate.
 *
 * A directory/marketplace listing is one business, not the platform: sellers
 * sharing alibaba.com must not collapse into a single candidate, and one
 * seller's several listings should collapse into one supplier.
 */
function candidateKey(candidate: SourcingCandidate): string {
  if (directoryHostOf(candidate.sourceUrl)) {
    return supplierIdentity(candidate);
  }
  const domain = normalizeDomain(candidate.sourceUrl);
  if (domain) return `domain:${domain}`;
  if (candidate.supplierId) return `supplier:${candidate.supplierId}`;
  return `name:${slug(candidate.supplierName)}`;
}

function isActive(status: string): boolean {
  return RESEARCH_ACTIVE_STATUSES.includes(status as ResearchStatus);
}

async function emitEvent(
  runId: string,
  stage: string,
  message: string,
  iteration: number,
  meta: Record<string, unknown> = {},
  level: "INFO" | "WARN" | "ERROR" = "INFO",
): Promise<void> {
  await db.researchEvent
    .create({
      data: {
        runId,
        stage,
        level,
        message: message.slice(0, 900),
        iteration,
        metaJson: stringifyJson(meta),
      },
    })
    .catch(() => undefined);
}

function summarizeCandidates(
  candidates: Array<{ matchStatus: string }>,
): {
  candidates: number;
  suppliersWithEvidence: number;
  exact: number;
  compatible: number;
  possible: number;
  unverified: number;
  noMatch: number;
} {
  const summary = {
    candidates: candidates.length,
    suppliersWithEvidence: 0,
    exact: 0,
    compatible: 0,
    possible: 0,
    unverified: 0,
    noMatch: 0,
  };
  for (const candidate of candidates) {
    if (candidate.matchStatus === "EXACT") {
      summary.exact += 1;
      summary.suppliersWithEvidence += 1;
    } else if (candidate.matchStatus === "COMPATIBLE") {
      summary.compatible += 1;
      summary.suppliersWithEvidence += 1;
    } else if (candidate.matchStatus === "POSSIBLE") {
      summary.possible += 1;
      summary.suppliersWithEvidence += 1;
    } else if (candidate.matchStatus === "NO_MATCH") {
      summary.noMatch += 1;
    } else {
      summary.unverified += 1;
    }
  }
  return summary;
}

export type ResearchCoverageSnapshot = {
  round: number;
  maxRounds: number;
  /** Supplier identities added by the round that just finished. */
  newCandidates: number;
  totalCandidates: number;
  exact: number;
  compatible: number;
  distinctDomains: number;
  executedCategories: number;
  plannedCategories: number;
  providersOk: number;
  providersConfigured: number;
  /** Candidates with a published unit price and currency. */
  priceEvidence: number;
  consecutiveLowYieldRounds: number;
  remainingQueries: number;
};

/**
 * Decides whether research has reached useful coverage.
 *
 * The previous rule stopped at two exact matches and three candidates, which
 * could freeze discovery after a single provider answered one query — before
 * other providers, regions, directories or catalogue pages were explored. A
 * stop must now be justified by coverage (query categories, independent
 * providers, distinct supplier domains) or by genuine diminishing returns.
 */
export function evaluateResearchStop(input: ResearchCoverageSnapshot): { stop: boolean; reason: string } {
  const categoryCoverage =
    input.plannedCategories > 0 ? input.executedCategories / input.plannedCategories : 1;
  const shortlist =
    input.exact + input.compatible >= MIN_RESEARCH_MATCHES &&
    input.distinctDomains >= 4 &&
    categoryCoverage >= 0.8 &&
    input.providersOk >= Math.min(2, input.providersConfigured);

  if (shortlist && (input.priceEvidence >= 1 || input.exact + input.compatible >= RESEARCH_SHORTLIST_SIZE || input.round >= 2)) {
    return {
      stop: true,
      reason: `Coverage target reached: ${input.exact + input.compatible} qualified suppliers across ${input.distinctDomains} domains, ${Math.round(categoryCoverage * 100)}% of planned query categories.`,
    };
  }
  if (
    categoryCoverage >= 1 &&
    input.providersOk >= input.providersConfigured &&
    input.consecutiveLowYieldRounds >= 2 &&
    (input.exact + input.compatible >= MIN_RESEARCH_MATCHES || input.round >= input.maxRounds)
  ) {
    return {
      stop: true,
      reason: `All ${input.plannedCategories} planned query categories and ${input.providersConfigured} configured provider(s) were exercised; the last ${input.consecutiveLowYieldRounds} rounds added no new supplier.`,
    };
  }
  if (input.remainingQueries === 0 && input.newCandidates === 0 && input.consecutiveLowYieldRounds >= 1) {
    return {
      stop: true,
      reason: "The configured query budget is exhausted and the final round added no new supplier.",
    };
  }
  return {
    stop: false,
    reason: `Continuing: ${Math.round(categoryCoverage * 100)}% query-category coverage, ${input.providersOk}/${input.providersConfigured} providers usable, ${input.newCandidates} new supplier(s) this round.`,
  };
}

export async function cancelDeepResearchRun(runId: string): Promise<DeepResearchResult> {
  const run = await db.researchRun.findUnique({ where: { id: runId } });
  if (!run) throw new Error("Research run not found");
  if (!isActive(run.status) && run.status !== "PARTIAL" && run.status !== "FAILED") {
    return summarizeRun(runId);
  }
  await db.researchRun.update({
    where: { id: runId },
    data: {
      status: "CANCELLED",
      stage: "CANCELLED",
      activeKey: null,
      completedAt: new Date(),
      error: null,
    },
  });
  await releaseOpenResearchReservations(runId).catch((error: unknown) => {
    emitEvent(runId, "CANCELLED_BUDGET_RELEASE_FAILED", (error as Error)?.message ?? "Budget reservation release failed", run.iteration, {}, "ERROR");
  });
  await emitEvent(runId, "CANCELLED", "Research cancelled by the owner. Existing results were preserved.", run.iteration, {}, "WARN");
  await writeAudit({
    action: "sourcing.deep_research.cancelled",
    entityType: "ResearchRun",
    entityId: runId,
    actorLabel: "owner",
  }).catch(() => undefined);
  return summarizeRun(runId);
}

export async function summarizeRun(runId: string): Promise<DeepResearchResult> {
  const run = await db.researchRun.findUnique({ where: { id: runId } });
  if (!run) throw new Error("Research run not found");
  const [candidates, queries, pages, evidence] = await Promise.all([
    db.researchCandidate.findMany({ where: { runId }, select: { matchStatus: true } }),
    db.researchQuery.count({ where: { runId } }),
    db.researchPage.count({ where: { runId } }),
    db.researchEvidence.count({ where: { runId } }),
  ]);
  const summary = summarizeCandidates(candidates);
  const coverage = parseJson<CoverageEntry[]>(run.coverageJson, []);
  return {
    runId,
    status: run.status as ResearchStatus,
    candidates: summary.candidates,
    exact: summary.exact,
    compatible: summary.compatible,
    possible: summary.possible,
    unverified: summary.unverified,
    noMatch: summary.noMatch,
    suppliersWithEvidence: summary.suppliersWithEvidence,
    queries,
    pages,
    evidence,
    searchRequests: run.searchRequests,
    pageFetches: run.pageFetches,
    documentsProcessed: run.documentsProcessed,
    aiCalls: run.aiCalls,
    estimatedCostUsd: Math.round(run.estimatedCostUsd * 1_000_000) / 1_000_000,
    reservedCostAed: Number(run.reservedCostAed),
    estimatedCostAed: Number(run.estimatedCostAed),
    actualCostAed: Number(run.actualCostAed),
    unpricedRequests: run.unpricedRequests,
    costCoverageStatus: run.costCoverageStatus,
    coverage,
    message:
      summary.candidates === 0
        ? "No usable supplier candidate was found. This is not proof that no supplier exists."
        : `${summary.suppliersWithEvidence} supplier candidate${summary.suppliersWithEvidence === 1 ? "" : "s"} with relevant evidence; ${summary.exact} exact and ${summary.compatible} compatible.`,
  };
}
export const cancelResearchRun = cancelDeepResearchRun;

/** Stable, non-secret identifier for a website entity. */
export function researchCandidateKey(candidate: SourcingCandidate): string {
  return candidateKey(candidate);
}

/** Stable hash used to avoid processing an unchanged page twice. */
export function researchContentHash(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}
