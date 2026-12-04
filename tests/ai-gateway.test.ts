import { afterEach, describe, expect, it } from "vitest";
import {
  FALLBACK_CHAIN,
  breakerState,
  configuredModel,
  isTransientFailure,
  recordBreakerFailure,
  recordBreakerSuccess,
  resetBreakers,
  resetGatewayMetrics,
  gatewaySnapshot,
} from "../src/lib/ai/gateway";
import { env } from "../src/lib/env";

afterEach(() => {
  resetBreakers();
  resetGatewayMetrics();
});

describe("AI gateway routing", () => {
  it("resolves every capability to a configured model", () => {
    for (const capability of ["routine", "vision", "reasoning", "escalation"] as const) {
      expect(configuredModel(capability)).toBeTruthy();
    }
    // With no capability overrides, every capability falls back to AI_MODEL.
    expect(configuredModel("routine")).toBe(env.AI_MODEL);
    expect(configuredModel("escalation")).toBe(env.AI_MODEL);
  });

  it("keeps a compatible fallback for every capability without downgrading escalation to vision", () => {
    for (const capability of Object.keys(FALLBACK_CHAIN) as Array<keyof typeof FALLBACK_CHAIN>) {
      expect(FALLBACK_CHAIN[capability][0]).toBe(capability);
      expect(FALLBACK_CHAIN[capability].length).toBeGreaterThan(0);
      // A textual decision must never be retried on the image route.
      if (capability !== "vision") expect(FALLBACK_CHAIN[capability]).not.toContain("vision");
    }
  });

  it("does not fall back for a permanent validation or budget failure", () => {
    expect(isTransientFailure({ ok: false, invalidOutput: true })).toBe(false);
    expect(isTransientFailure({ ok: false, budgetBlocked: true })).toBe(false);
    expect(isTransientFailure({ ok: false, notConfigured: true })).toBe(false);
  });

  it("falls back for rate limits, provider outages and transport errors", () => {
    expect(isTransientFailure({ ok: false, providerStatus: 429 })).toBe(true);
    expect(isTransientFailure({ ok: false, providerStatus: 503 })).toBe(true);
    expect(isTransientFailure({ ok: false })).toBe(true);
  });

  it("opens a breaker after repeated failures and half-opens after the reset window", () => {
    const capability = "routine" as const;
    const model = configuredModel(capability);
    const started = 1_000_000;

    for (let index = 0; index < env.AI_BREAKER_FAILURE_THRESHOLD; index += 1) {
      recordBreakerFailure(capability, model, started);
    }
    expect(breakerState(capability, model, started).open).toBe(true);
    expect(breakerState(capability, model, started + env.AI_BREAKER_RESET_MS - 1).open).toBe(true);
    // Once the window passes, one probe is allowed through.
    expect(breakerState(capability, model, started + env.AI_BREAKER_RESET_MS).open).toBe(false);
  });

  it("clears the breaker after a success", () => {
    const capability = "reasoning" as const;
    const model = configuredModel(capability);
    recordBreakerFailure(capability, model);
    recordBreakerFailure(capability, model);
    recordBreakerSuccess(capability, model);
    expect(breakerState(capability, model)).toEqual({ open: false, failures: 0, openedAt: null });
  });

  it("reports a routing snapshot for the ops view", () => {
    const snapshot = gatewaySnapshot();
    expect(Object.keys(snapshot).sort()).toEqual(["escalation", "reasoning", "routine", "vision"]);
    expect(snapshot.routine.calls).toBe(0);
    expect(snapshot.routine.breakerOpen).toBe(false);
  });
});
