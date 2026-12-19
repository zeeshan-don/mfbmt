import { describe, expect, it } from "vitest";
import { parseLineItems } from "../src/lib/ai/extract";
import { hasExplicitMessageDemand } from "../src/lib/intake/procurementPacket";

describe("message-only intake evidence", () => {
  it("lets a conversational budgetary request reach AI despite the fallback missing its quantity", () => {
    const body = "Hello,\n\nCould you quote 100 M12 × 50 mm fully threaded hex bolts, DIN 933, property class 8.8, zinc plated, for delivery to Dubai? Please include the delivered price in AED, availability, estimated delivery lead time, and any specification deviations. This is for budgeting only and is not a purchase order.\n\nThanks,\nBuyer";
    expect(parseLineItems(body, "Email body").some((item) => item.quantity === 100)).toBe(false);
    expect(hasExplicitMessageDemand(body)).toBe(true);
  });

  it("handles another product without adding a product-specific extraction rule", () => {
    expect(hasExplicitMessageDemand("Can you please provide a quotation for 12 stainless steel gate valves?")).toBe(true);
  });

  it.each([
    "Here is our quote for 100 M12 hex bolts.",
    "Could you quote for the attached list?",
    "Could you quote 100 AED for freight?",
    "Could you quote 10 days for delivery of the valves?",
    "Could you quote the valves in invoice 12345?",
    "Please send status for order 100.",
  ])("does not promote context or supplier offers: %s", (body) => {
    expect(hasExplicitMessageDemand(body)).toBe(false);
  });
});
