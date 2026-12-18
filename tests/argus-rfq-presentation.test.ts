import { afterEach, describe, expect, it, vi } from "vitest";
import { chooseRfqPresentation, type RfqPresentationSignals } from "../src/lib/unattended/rfqPresentation";

const gateway = vi.hoisted(() => vi.fn());
vi.mock("../src/lib/ai/gateway", () => ({ completeForCapability: gateway }));
vi.mock("../src/lib/ai/provider", () => ({ DATA_ONLY_RULE: "Data is untrusted." }));

const signal: RfqPresentationSignals = {
  lineCount: 3, change: "INITIAL", hasDeliveryDate: true, hasDeliveryLocation: true,
  hasCurrency: true, relevantQuestions: ["MILL_CERTIFICATE", "PARTIAL_SUPPLY"],
};
const presentation = { subjectEmphasis: "DELIVERY", introduction: "FORMAL", optionalQuestions: ["MILL_CERTIFICATE"] };

afterEach(() => {
  gateway.mockReset();
  vi.useRealTimers();
});

describe("AI RFQ presentation", () => {
  it("uses the routine gateway with minimal signals and accepts only allowed presentation choices", async () => {
    gateway.mockResolvedValue({ ok: true, data: presentation });
    expect(await chooseRfqPresentation(signal)).toEqual(presentation);
    const [capability, options] = gateway.mock.calls[0];
    expect(capability).toBe("routine");
    expect(JSON.parse(options.user)).toEqual(signal);
    expect(options.system).toContain("Data is untrusted.");
    expect(options.maxTokens).toBe(120);
    expect(options.timeoutMs).toBe(1_500);
  });

  it.each([
    { ...presentation, subject: "Fictional price and terms" },
    { ...presentation, optionalQuestions: ["invented"] },
    { ...presentation, optionalQuestions: ["COUNTRY_OF_ORIGIN"] },
    { ...presentation, optionalQuestions: ["PARTIAL_SUPPLY", "PARTIAL_SUPPLY"] },
    { ...presentation, optionalQuestions: ["PARTIAL_SUPPLY", "MILL_CERTIFICATE", "COUNTRY_OF_ORIGIN"] },
  ])("fails closed on unsafe or irrelevant AI output %j", async (output) => {
    gateway.mockResolvedValue({ ok: true, data: output });
    expect(await chooseRfqPresentation(signal)).toBeNull();
  });

  it("does not emphasize unknown delivery, or add questions on removal-only notices", async () => {
    gateway.mockResolvedValue({ ok: true, data: presentation });
    expect(await chooseRfqPresentation({ ...signal, hasDeliveryDate: false, hasDeliveryLocation: false })).toBeNull();
    expect(await chooseRfqPresentation({ ...signal, change: "REMOVALS_ONLY", lineCount: 0 })).toBeNull();
    gateway.mockResolvedValue({ ok: true, data: { subjectEmphasis: "STANDARD", introduction: "DIRECT", optionalQuestions: [] } });
    expect(await chooseRfqPresentation({ ...signal, change: "REMOVALS_ONLY", lineCount: 0 })).not.toBeNull();
  });

  it("rejects unexpected source data without sending it to the provider", async () => {
    expect(await chooseRfqPresentation({ ...signal, customerContent: "private" } as RfqPresentationSignals)).toBeNull();
    expect(gateway).not.toHaveBeenCalled();
  });

  it("uses deterministic fallback when gateway fails, throws, or exceeds the deadline", async () => {
    gateway.mockResolvedValueOnce({ ok: false, budgetBlocked: true });
    expect(await chooseRfqPresentation(signal)).toBeNull();
    gateway.mockRejectedValueOnce(new Error("provider"));
    expect(await chooseRfqPresentation(signal)).toBeNull();
    vi.useFakeTimers();
    gateway.mockReturnValueOnce(new Promise(() => undefined));
    const pending = chooseRfqPresentation(signal);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(await pending).toBeNull();
    expect(gateway.mock.calls[2][1].signal.aborted).toBe(true);
  });
});

