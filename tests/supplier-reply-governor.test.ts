import { beforeEach, describe, expect, it, vi } from "vitest";
import { governorEnabled, reviewWithGovernor } from "../src/lib/ai/governor";
import { verifySupplierReply } from "../src/lib/ai/supplierReplyGovernor";

vi.mock("../src/lib/ai/governor", () => ({
  governorEnabled: vi.fn(),
  reviewWithGovernor: vi.fn(),
}));
const enabled = vi.mocked(governorEnabled);
const review = vi.mocked(reviewWithGovernor);

const input = {
  body: "1 inch SS316 gate valve. Unit price: AED 12.50 per piece. Delivery in 5 days.",
  documents: [],
  terms: { unitPrice: 12.5, currency: "AED", leadTimeDays: 5 },
  requestedItem: "1 inch SS316 gate valve",
};
const expectedRead = {
  outcome: "QUOTE_FOR_REQUESTED_ITEM",
  unitPrice: { value: 12.5, sourceId: "S1", quote: "Unit price: AED 12.50 per piece." },
  currency: { value: "AED", sourceId: "S1", quote: "Unit price: AED 12.50 per piece." },
  leadTimeDays: { value: 5, sourceId: "S1", quote: "Delivery in 5 days." },
};

beforeEach(() => {
  enabled.mockReturnValue(true);
  review.mockReset().mockResolvedValue({ ok: true, data: expectedRead });
});

describe("supplier reply Governor", () => {
  it("verifies an independent read grounded in verbatim supplier evidence", async () => {
    expect(await verifySupplierReply(input)).toEqual({
      status: "VERIFIED",
      evidence: { unitPrice: expectedRead.unitPrice, currency: expectedRead.currency, leadTimeDays: expectedRead.leadTimeDays },
    });
    const request = review.mock.calls[0][0];
    expect(request.stage).toBe("supplier_reply");
    expect(JSON.parse(request.user)).not.toHaveProperty("terms");
  });

  it("holds an extraction conflict rather than correcting or promoting the value", async () => {
    expect(await verifySupplierReply({ ...input, terms: { ...input.terms, leadTimeDays: 10 } })).toMatchObject({ status: "HOLD" });
  });

  it("rejects fabricated evidence or a number absent from its cited text", async () => {
    review.mockResolvedValue({ ok: true, data: { ...expectedRead, unitPrice: { ...expectedRead.unitPrice, quote: "Delivery in 5 days." } } });
    expect(await verifySupplierReply(input)).toMatchObject({ status: "HOLD" });
    review.mockResolvedValue({ ok: true, data: { ...expectedRead, currency: { ...expectedRead.currency, sourceId: "S9" } } });
    expect(await verifySupplierReply(input)).toMatchObject({ status: "HOLD" });
    review.mockResolvedValue({ ok: true, data: { ...expectedRead, currency: { ...expectedRead.currency, quote: "Delivery in 5 days." } } });
    expect(await verifySupplierReply(input)).toMatchObject({ status: "HOLD" });
  });

  it("holds a quoted lead time without a matching explicit duration", async () => {
    for (const phrase of ["Delivery in 10 days.", "Delivery in 2 to 5 days.", "Delivery in 5 business days."]) {
      review.mockResolvedValue({ ok: true, data: { ...expectedRead, leadTimeDays: { ...expectedRead.leadTimeDays, quote: phrase } } });
      expect(await verifySupplierReply({ ...input, body: input.body.replace("Delivery in 5 days.", phrase) })).toMatchObject({ status: "HOLD" });
    }
  });

  it("does not use a price merely repeated in quoted history", async () => {
    expect(await verifySupplierReply({ ...input, body: `Thanks.\nOn Fri we wrote:\n${input.body}` })).toMatchObject({ status: "HOLD" });
    expect(review.mock.calls[0][0].user).not.toContain("12.50");
  });

  it("uses the actual reply attachment as evidence", async () => {
    expect(await verifySupplierReply({ ...input, body: "", documents: [{ filename: "quote.pdf", text: input.body }] })).toMatchObject({ status: "VERIFIED" });
    expect(review.mock.calls[0][0].user).toContain("quote.pdf");
  });

  it("holds if a configured reviewer cannot run", async () => {
    review.mockResolvedValue({ ok: false, reason: "budget" });
    expect(await verifySupplierReply(input)).toMatchObject({ status: "HOLD" });
  });

  it("holds if the document is incomplete or the currency is unknown", async () => {
    expect(await verifySupplierReply({ ...input, terms: { ...input.terms, currency: null } })).toMatchObject({ status: "HOLD" });
    expect(await verifySupplierReply({ ...input, body: input.body.repeat(400) })).toMatchObject({ status: "HOLD" });
    expect(review).not.toHaveBeenCalled();
  });

  it("keeps the pre-rollout path unchanged when switched off", async () => {
    enabled.mockReturnValue(false);
    expect(await verifySupplierReply(input)).toEqual({ status: "OFF" });
    expect(review).not.toHaveBeenCalled();
  });
});
