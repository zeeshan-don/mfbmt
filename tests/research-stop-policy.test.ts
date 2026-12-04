import { describe, expect, it } from "vitest";
import { evaluateResearchStop, MIN_RESEARCH_MATCHES, type ResearchCoverageSnapshot } from "../src/lib/sourcing/research/engine";

function snapshot(overrides: Partial<ResearchCoverageSnapshot> = {}): ResearchCoverageSnapshot {
  return {
    round: 1,
    maxRounds: 3,
    newCandidates: 0,
    totalCandidates: 3,
    exact: 2,
    compatible: 0,
    distinctDomains: 2,
    executedCategories: 4,
    plannedCategories: 8,
    providersOk: 1,
    providersConfigured: 3,
    priceEvidence: 0,
    consecutiveLowYieldRounds: 0,
    remainingQueries: 10,
    ...overrides,
  };
}

describe("deep research stopping policy", () => {
  it("does not stop just because two exact matches and three candidates exist", () => {
    // The previous rule stopped here. Two providers and half the planned query
    // categories had never been searched.
    const decision = evaluateResearchStop(snapshot());
    expect(decision.stop).toBe(false);
    expect(decision.reason).toMatch(/continuing/i);
  });

  it("stops when qualified suppliers, domains, categories and price evidence are covered", () => {
    const covered = snapshot({
      totalCandidates: MIN_RESEARCH_MATCHES,
      exact: 2,
      compatible: MIN_RESEARCH_MATCHES - 2,
      distinctDomains: 5,
      executedCategories: 7,
      plannedCategories: 8,
      providersOk: 2,
      priceEvidence: 1,
    });
    expect(evaluateResearchStop({ ...covered, compatible: covered.compatible - 1 }).stop).toBe(false);
    const decision = evaluateResearchStop(covered);
    expect(decision.stop).toBe(true);
    expect(decision.reason).toMatch(/coverage target/i);
  });

  it("stops on diminishing returns only after every category and provider was exercised", () => {
    const decision = evaluateResearchStop(
      snapshot({
        round: 3,
        exact: 0,
        compatible: 1,
        distinctDomains: 1,
        executedCategories: 8,
        plannedCategories: 8,
        providersOk: 3,
        providersConfigured: 3,
        newCandidates: 0,
        consecutiveLowYieldRounds: 2,
      }),
    );
    expect(decision.stop).toBe(true);
    expect(decision.reason).toMatch(/no new supplier/i);
  });

  it("widens even after two unproductive rounds when the shortlist is below target", () => {
    const decision = evaluateResearchStop(snapshot({ round: 2, exact: 0, executedCategories: 8, providersOk: 3, consecutiveLowYieldRounds: 2 }));
    expect(decision.stop).toBe(false);
  });

  it("keeps going while a provider or query category is still unexplored", () => {
    const decision = evaluateResearchStop(
      snapshot({
        exact: 0,
        compatible: 0,
        distinctDomains: 0,
        executedCategories: 8,
        plannedCategories: 8,
        providersOk: 1,
        providersConfigured: 3,
        consecutiveLowYieldRounds: 2,
      }),
    );
    expect(decision.stop).toBe(false);
  });

  it("does not stop on a final round that still added suppliers", () => {
    const decision = evaluateResearchStop(
      snapshot({
        exact: 0,
        compatible: 0,
        distinctDomains: 3,
        executedCategories: 8,
        plannedCategories: 8,
        providersOk: 3,
        providersConfigured: 3,
        remainingQueries: 0,
        newCandidates: 2,
        consecutiveLowYieldRounds: 0,
      }),
    );
    expect(decision.stop).toBe(false);
  });
});
