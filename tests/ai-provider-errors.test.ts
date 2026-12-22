import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";

const config = vi.hoisted(() => ({
  VERCEL_ENV: "preview",
  AI_PROVIDER: "test-provider",
  AI_API_KEY: "fixture-secret",
  AI_BASE_URL: "https://provider.example.test",
  AI_MODEL: "text-model",
  AI_VISION_MODEL: "vision-model",
}));

vi.mock("../src/lib/env", () => ({ env: config }));
const budget = vi.hoisted(() => vi.fn(async () => ({ allowed: true })));
vi.mock("../src/lib/limits", () => ({ aiBudgetStatus: budget }));
vi.mock("../src/lib/ai/usage", () => ({ recordAiUsage: vi.fn(), estimateAiCostUsd: vi.fn() }));
vi.mock("../src/lib/sourcing/research/costs", () => ({}));

import { aiStatus, completeJson } from "../src/lib/ai/provider";
import { selectVisionModel } from "../src/lib/ai/vision-model";

const request = { system: "Read this document", user: "Confidential fixture", images: ["data:image/png;base64,AAAA"] };

beforeEach(() => {
  for (const [key, value] of Object.entries(config)) vi.stubEnv(key, value);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it("makes no provider request when the spend check is unavailable", async () => {
  budget.mockRejectedValueOnce(new Error("local metering unavailable"));
  const provider=vi.fn(); vi.stubGlobal("fetch",provider);
  await expect(completeJson(request,z.object({}))).resolves.toMatchObject({ok:false,budgetBlocked:true,failureKind:"budget_blocked"});
  expect(provider).not.toHaveBeenCalled();
});

it("blocks Preview AI calls when a required variable is missing", async () => {
  vi.stubEnv("AI_MODEL", "");
  const fetchProvider = vi.fn();
  vi.stubGlobal("fetch", fetchProvider);
  await expect(completeJson(request, z.object({}))).resolves.toMatchObject({
    ok: false,
    notConfigured: true,
    error: "Preview AI settings missing: AI_MODEL.",
  });
  expect(fetchProvider).not.toHaveBeenCalled();
});

it("allows Preview image calls to use AI_MODEL when there is no vision override", () => {
  const previous = config.AI_VISION_MODEL;
  config.AI_VISION_MODEL = "";
  vi.stubEnv("AI_VISION_MODEL", "");
  try {
    expect(aiStatus()).toMatchObject({ configured: true, model: config.AI_MODEL });
    expect(selectVisionModel()).toBe(config.AI_MODEL);
  } finally {
    config.AI_VISION_MODEL = previous;
  }
});

it("keeps only allowlisted metadata from a provider error", async () => {
  const response = Response.json(
    [{ error: { code: 429, status: "RESOURCE_EXHAUSTED", message: request.user, details: { key: config.AI_API_KEY } } }],
    { status: 429, headers: { "Retry-After": "15" } },
  );
  const fetchProvider = vi.fn().mockResolvedValue(response);
  vi.stubGlobal("fetch", fetchProvider);
  await expect(completeJson(request, z.object({}))).resolves.toEqual({
    ok: false,
    providerStatus: 429,
    error: 'AI provider returned 429. {"retryAfterSeconds":15,"code":429,"status":"RESOURCE_EXHAUSTED"}',
    failureKind: "rate_limit",
    dailyQuota: false,
  });
  expect(fetchProvider).toHaveBeenCalledTimes(1);
});

it("marks a Google per-day quota 429 as a daily quota failure", async () => {
  const response = Response.json(
    [{ error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "Quota exceeded for metric generate_content_free_tier_requests, limit 1500, model gemini-3.1-flash-lite. QuotaFailure PerDay", details: [{ "@type": "type.googleapis.com/google.rpc.QuotaFailure", violations: [{ quotaMetric: "generativelanguage.googleapis.com/generate_content_free_tier_requests", quotaId: "GenerateContentInputTokensPerDayPerProjectPerModel-FreeTier", quotaValue: "1500" }] }] } }],
    { status: 429, headers: { "Retry-After": "86400" } },
  );
  const fetchProvider = vi.fn().mockResolvedValue(response);
  vi.stubGlobal("fetch", fetchProvider);
  await expect(completeJson(request, z.object({}))).resolves.toMatchObject({
    ok: false,
    providerStatus: 429,
    failureKind: "rate_limit",
    dailyQuota: true,
  });
  expect(fetchProvider).toHaveBeenCalledTimes(1);
});
