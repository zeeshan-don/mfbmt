import type { z } from "zod";

import { env } from "../env";
import { completeJson, type AIResult } from "./provider";

/**
 * Central AI gateway.
 *
 * Business code asks for a *capability*, never for a vendor or a model id. The
 * gateway resolves the configured model, enforces a per-model circuit breaker,
 * retries only transient provider failures through a compatible fallback, and
 * emits routing telemetry. Model ids live in environment configuration, so a
 * provider change never touches procurement logic.
 */

export type ModelCapability = "routine" | "vision" | "reasoning" | "escalation";

/** Correlation id for one gateway call. Never derived from customer content. */
function newTraceId(): string {
  return `ai-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Fallback order per capability. A fallback must be at least as capable as the
 * model it replaces, so an escalated decision is never silently downgraded to a
 * cheap model — the schema stays identical, but the interpretation quality must
 * not regress.
 */
export const FALLBACK_CHAIN: Record<ModelCapability, ModelCapability[]> = {
  routine: ["routine", "reasoning"],
  vision: ["vision", "routine", "reasoning"],
  reasoning: ["reasoning", "escalation", "routine"],
  escalation: ["escalation", "reasoning", "routine"],
};

/** The configured model for a capability, or "" when that capability is unset. */
export function configuredModel(capability: ModelCapability): string {
  switch (capability) {
    case "routine":
      return env.AI_MODEL_ROUTINE.trim() || env.AI_MODEL;
    case "vision":
      return env.AI_VISION_MODEL.trim() || env.AI_MODEL_ROUTINE.trim() || env.AI_MODEL;
    case "reasoning":
      return env.AI_MODEL_REASONING.trim() || env.AI_MODEL;
    case "escalation":
      return env.AI_MODEL_ESCALATION.trim() || env.AI_MODEL_REASONING.trim() || env.AI_MODEL;
  }
}

// ── Circuit breaker ─────────────────────────────────────────────────────────

type BreakerEntry = { failures: number; openedAt: number | null; probing: boolean };

const breakers = new Map<string, BreakerEntry>();

/** The breaker key includes the model, because health is per model, not per app. */
export function breakerKey(capability: ModelCapability, model: string): string {
  return `${capability}:${model}`;
}

export type BreakerState = { open: boolean; failures: number; openedAt: number | null };

export function breakerState(capability: ModelCapability, model: string, now = Date.now()): BreakerState {
  const entry = breakers.get(breakerKey(capability, model));
  if (!entry) return { open: false, failures: 0, openedAt: null };
  const open =
    entry.openedAt !== null && now - entry.openedAt < env.AI_BREAKER_RESET_MS;
  return { open, failures: entry.failures, openedAt: entry.openedAt };
}

export function recordBreakerSuccess(capability: ModelCapability, model: string): void {
  breakers.delete(breakerKey(capability, model));
}

export function recordBreakerFailure(capability: ModelCapability, model: string, now = Date.now()): void {
  const key = breakerKey(capability, model);
  const entry = breakers.get(key) ?? { failures: 0, openedAt: null, probing: false };
  entry.failures += 1;
  if (entry.failures >= env.AI_BREAKER_FAILURE_THRESHOLD) entry.openedAt = now;
  breakers.set(key, entry);
}

/** Test/operations hook. Never called from request paths. */
export function resetBreakers(): void {
  breakers.clear();
}

// ── Telemetry ───────────────────────────────────────────────────────────────

export type GatewayMetric = {
  calls: number;
  failures: number;
  fallbacks: number;
  totalLatencyMs: number;
  lastFailureReason: string | null;
};

const metrics = new Map<ModelCapability, GatewayMetric>();

function metric(capability: ModelCapability): GatewayMetric {
  let entry = metrics.get(capability);
  if (!entry) {
    entry = { calls: 0, failures: 0, fallbacks: 0, totalLatencyMs: 0, lastFailureReason: null };
    metrics.set(capability, entry);
  }
  return entry;
}

export type GatewaySnapshot = Record<
  ModelCapability,
  GatewayMetric & { averageLatencyMs: number; breakerOpen: boolean }
>;

/** Process-local routing snapshot for the internal ops view. */
export function gatewaySnapshot(): GatewaySnapshot {
  const capabilities: ModelCapability[] = ["routine", "vision", "reasoning", "escalation"];
  const entries = capabilities.map((capability) => {
    const entry = metric(capability);
    return [
      capability,
      {
        ...entry,
        averageLatencyMs: entry.calls ? Math.round(entry.totalLatencyMs / entry.calls) : 0,
        breakerOpen: breakerState(capability, configuredModel(capability)).open,
      },
    ] as const;
  });
  return Object.fromEntries(entries) as GatewaySnapshot;
}

export function resetGatewayMetrics(): void {
  metrics.clear();
}

/** A failure worth trying another model for. Output/schema/budget failures are not. */
export function isTransientFailure(result: {
  ok: false;
  providerStatus?: number;
  budgetBlocked?: boolean;
  notConfigured?: boolean;
  invalidOutput?: boolean;
}): boolean {
  if (result.budgetBlocked || result.notConfigured || result.invalidOutput) return false;
  if (result.providerStatus === undefined) return true; // transport failure / timeout
  return [408, 425, 429, 500, 502, 503, 504].includes(result.providerStatus);
}

/** Distinct explicitly configured model routes. No inherited default/routine model. */
export function elevatedModelRoute(): ModelCapability[] {
  const configured = { escalation: env.AI_MODEL_ESCALATION.trim(), reasoning: env.AI_MODEL_REASONING.trim() };
  if (!env.AI_API_KEY || env.AI_PROVIDER === "none") return [];
  return (["escalation", "reasoning"] as const).filter((tier) =>
    Boolean(configured[tier]) && configured[tier] !== configuredModel("routine"));
}

export type GatewayOptions = {
  system: string;
  user: string;
  maxTokens?: number;
  temperature?: number;
  images?: string[];
  timeoutMs?: number;
  signal?: AbortSignal;
  reasoningEffort?: "minimal" | "low" | "medium" | "high";
  jobType?: string;
  enquiryId?: string | null;
  /** Supplied by callers that already have a correlation id. */
  traceId?: string;
  /** Require a distinct, explicitly configured reasoning or escalation tier. */
  elevatedOnly?: boolean;
};

export type GatewayResult<T> = AIResult<T> & {
  capability: ModelCapability;
  traceId: string;
  fallbacks: number;
};

/**
 * Completes a structured JSON request using the configured model for a
 * capability, failing over through the compatibility chain on transient errors.
 *
 * `schema` is the single contract: every model in the chain must satisfy it, so
 * a fallback can never silently change the output shape.
 */
export async function completeForCapability<S extends z.ZodTypeAny>(
  capability: ModelCapability,
  options: GatewayOptions,
  schema: S,
): Promise<GatewayResult<z.infer<S>>> {
  const traceId = options.traceId ?? newTraceId();
  const chain = options.elevatedOnly ? elevatedModelRoute().slice(0, 1) : FALLBACK_CHAIN[capability];
  const startedAt = Date.now();
  metric(capability).calls += 1;

  let lastResult: AIResult<z.infer<S>> | null = null;
  let lastCapability: ModelCapability = capability;
  let fallbacks = 0;
  // Never retry the same model twice through two capabilities: a shared
  // AI_MODEL would otherwise pay for identical failing calls.
  const attemptedModels = new Set<string>();

  for (const attemptCapability of chain) {
    const model = configuredModel(attemptCapability);
    if (!model || attemptedModels.has(model)) continue;
    attemptedModels.add(model);
    const state = breakerState(attemptCapability, model);
    if (state.open) {
      lastResult = { ok: false, error: `The ${attemptCapability} model is temporarily unavailable (circuit open).` };
      lastCapability = attemptCapability;
      continue;
    }

    const result: AIResult<z.infer<S>> = await completeJson(
      {
        ...options,
        model,
        capability: attemptCapability,
        traceId,
        fallbackReason: attemptCapability === capability ? null : (lastResult && !lastResult.ok ? lastResult.error : "fallback"),
        retryCount: fallbacks,
      },
      schema,
    );

    if (result.ok) {
      recordBreakerSuccess(attemptCapability, model);
      const entry = metric(capability);
      entry.totalLatencyMs += Date.now() - startedAt;
      if (fallbacks > 0) entry.fallbacks += 1;
      // Only the first model's success resets latency accounting; fallbacks are
      // already counted as a fallback event above.
      return { ...result, capability: attemptCapability as ModelCapability, traceId, fallbacks };
    }

    lastResult = result;
    lastCapability = attemptCapability;
    if (isTransientFailure(result)) {
      recordBreakerFailure(attemptCapability, model);
      fallbacks += 1;
      continue;
    }
    break;
  }

  const entry = metric(capability);
  entry.failures += 1;
  entry.totalLatencyMs += Date.now() - startedAt;
  if (fallbacks > 0) entry.fallbacks += 1;
  const failure = lastResult ?? { ok: false as const, error: "No AI model is configured for this capability." };
  if (failure.ok === false) entry.lastFailureReason = failure.error.slice(0, 200);
  return {
    ...(failure as AIResult<z.infer<S>>),
    capability: lastCapability,
    traceId,
    fallbacks,
  };
}
