import { describe, expect, it } from "vitest";
import { extractEnquiry } from "../src/lib/ai/extract";

const BODY = "Hi, I need these items urgently in 3 days. Please quote.";
const ATTACHMENT = {
  filename: "customer-rfq.xlsx",
  kind: "excel" as const,
  text:
    "Sheet: RFQ\n" +
    "90 pcs Long radius elbow, carbon steel, ASTM A234 WPB, 0.5in [RFQ row 2]\n" +
    "40 pcs Gate valve 2 inch SS316 Class 150 [RFQ row 3]",
};

describe("read-only communication context extraction", () => {
  it("keeps greeting, urgency, buyer timeframe and request wording separate from the two original products", async () => {
    const extraction = await extractEnquiry(
      { text: BODY, subject: "Urgent requirement", documents: [ATTACHMENT] },
      { allowAi: false },
    );

    // Communication context is captured separately and never becomes a product.
    expect(extraction.extraction.customerContext?.greeting).toMatch(/^hi\b/i);
    expect(extraction.extraction.customerContext?.urgency).toMatch(/urgent/i);
    expect(extraction.extraction.customerContext?.requestedDeliveryTimeframe).toMatch(/3 days/i);
    expect(extraction.extraction.customerContext?.instructions.join(" ")).toMatch(/please quote/i);
    expect(extraction.items).toHaveLength(2);
    expect(extraction.items.map((item) => item.description).join(" ")).not.toMatch(/need these items/i);
    expect(extraction.items.map((item) => item.description).join(" ")).not.toMatch(/please quote/i);

    const elbow = extraction.items.find((item) => /elbow/i.test(item.description));
    const valve = extraction.items.find((item) => /gate valve/i.test(item.description));
    expect(elbow?.quantity).toBe(90);
    expect(valve?.quantity).toBe(40);
    expect(valve?.missingFields ?? []).toHaveLength(0);

  });
});
