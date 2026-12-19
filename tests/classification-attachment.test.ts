import { beforeEach, describe, expect, it, vi } from "vitest";

const { completeJson, governorEnabled, reviewWithGovernor } = vi.hoisted(() => ({
  completeJson: vi.fn(), governorEnabled: vi.fn(), reviewWithGovernor: vi.fn(),
}));
vi.mock("../src/lib/ai/governor", () => ({ governorEnabled, reviewWithGovernor }));

vi.mock("../src/lib/ai/provider", () => ({
  aiStatus: () => ({ configured: true, provider: "test", model: "test" }),
  completeJson,
  DATA_ONLY_RULE: "data-only",
}));

import { classifyMessage } from "../src/lib/ai/classify";

function aiResult(overrides: Record<string, unknown> = {}) {
  return {
    ok: true,
    data: {
      classification: "PERSONAL",
      confidence: 0.95,
      reason: "Greeting",
      mentionsProducts: false,
      isQuotationRequest: false,
      customerName: null,
      customerPhone: null,
      customerEmail: null,
      ...overrides,
    },
  };
}

describe("attachment-backed classification", () => {
  beforeEach(() => {
    completeJson.mockReset();
    governorEnabled.mockReset().mockReturnValue(false);
    reviewWithGovernor.mockReset();
  });

  it("overrides a personal AI result when a document is attached", async () => {
    completeJson.mockResolvedValue(aiResult());
    const result = await classifyMessage({
      channel: "EMAIL",
      hasAttachments: true,
      text: "Hi, I urgently need these items",
    });

    expect(result.result.classification).toBe("RFQ");
    expect(result.result.isQuotationRequest).toBe(true);
    expect(result.result.confidence).toBeGreaterThanOrEqual(0.7);
  });

  it("keeps RFQ when the model says RFQ but not a quotation request", async () => {
    completeJson.mockResolvedValue(
      aiResult({ classification: "RFQ", confidence: 0.4, isQuotationRequest: false }),
    );
    const result = await classifyMessage({
      channel: "EMAIL",
      hasAttachments: true,
      text: "Hi, I urgently need these items",
    });

    expect(result.result.classification).toBe("RFQ");
    expect(result.result.isQuotationRequest).toBe(true);
  });

  it("holds disputed routing when the second model cites a phrase that is not in the source", async () => {
    governorEnabled.mockReturnValue(true);
    completeJson.mockResolvedValue(aiResult({
      classification: "RFQ", isQuotationRequest: true, mentionsProducts: true,
    }));
    reviewWithGovernor.mockResolvedValue({ ok: true, data: { classification: "RFQ", evidence: "invented statement" } });
    const result = await classifyMessage({
      channel: "EMAIL", hasAttachments: false, text: "Can you help with this project?",
    });
    expect(result).toMatchObject({ result: { classification: "UNCLEAR" }, needsReview: true, governorHold: expect.any(String) });
    expect(reviewWithGovernor).toHaveBeenCalledOnce();
  });

  it("does not send excluded contacts to either model", async () => {
    governorEnabled.mockReturnValue(true);
    const result = await classifyMessage({
      channel: "EMAIL", hasAttachments: false, text: "Happy birthday!", excludedCategory: "FAMILY",
    });
    expect(result.result.classification).toBe("PERSONAL");
    expect(completeJson).not.toHaveBeenCalled();
    expect(reviewWithGovernor).not.toHaveBeenCalled();
  });

  it("still allows a genuinely personal message with an attachment", async () => {
    completeJson.mockResolvedValue(aiResult());
    const result = await classifyMessage({
      channel: "EMAIL",
      hasAttachments: true,
      text: "Happy birthday, see you at dinner",
    });

    expect(result.result.classification).toBe("PERSONAL");
  });
});
