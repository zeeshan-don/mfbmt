import { describe, expect, it } from "vitest";
import { isClearlyNonProductText, segmentText } from "../src/lib/ai/segmentation";

describe("email attachment instructions", () => {
  it("does not become a product", () => {
    const text = "I am attaching one more enquiry. Check this one as well.";
    expect(isClearlyNonProductText(text)).toBe(true);
    const segments = segmentText(text, "email");
    expect(segments.filter((s) => s.kind === "PRODUCT")).toHaveLength(0);
  });
});