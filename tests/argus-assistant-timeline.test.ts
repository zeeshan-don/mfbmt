import { describe, expect, it } from "vitest";
import { AssistantTimeline } from "../src/components/assistant/timeline";
import type { AssistantStep } from "../src/lib/assistant/engine";

describe("Assistant conversation history", () => {
  it("does not render an execution timeline for read-only drawer metadata", () => {
    const steps = { readOnly: true, scope: { pageType: "enquiries" }, evidence: [] } as unknown as AssistantStep[];
    expect(AssistantTimeline({ steps })).toBeNull();
  });
  it("still renders recorded execution steps", () => {
    const steps: AssistantStep[] = [{
      tool: "read_enquiry", title: "Read enquiry", category: "enquiries",
      status: "EXECUTED", summary: "Loaded the requested enquiry.", at: "2026-12-18T00:00:00.000Z",
    }];
    expect(AssistantTimeline({ steps })).not.toBeNull();
  });
});
