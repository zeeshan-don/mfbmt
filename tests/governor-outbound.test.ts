import { describe, expect, it, vi, beforeEach } from "vitest";
import { formatSupplierRfq } from "../src/lib/unattended/supplierRfq";
import { outboundGovernorDigest, verifyOutboundDraft, type OutboundGovernorInput } from "../src/lib/unattended/outboundGovernor";

const mocks = vi.hoisted(() => ({ reviewWithGovernor: vi.fn() }));
vi.mock("../src/lib/ai/governor", () => mocks);

const lines = [{ lineNo: 18, description: "2 inch Class 600 dual plate wafer check valve API 594", quantity: 4, unit: "pcs" }];
const message = formatSupplierRfq({
  enquiryPublicRef: "VALVE-TEST", supplierName: "Valve Co", lines, correlationToken: "SYNTHETIC012345",
  amendment: false, deliveryDate: null, deliveryLocation: null,
});

const initial: OutboundGovernorInput = {
  enquiryId: "synthetic-valve", kind: "RFQ_INITIAL", subject: message.subject, body: message.body, html: message.html,
  attachmentHashes: [], evidence: { lines },
};

const pass = { ok: true, data: { decision: "PASS", issue: "NONE", draftExcerpt: "" } };
beforeEach(() => mocks.reviewWithGovernor.mockReset());

describe("source-grounded outbound Governor", () => {
  it("reviews the actual formatted RFQ and independently supplied facts", async () => {
    mocks.reviewWithGovernor.mockResolvedValue(pass);
    await expect(verifyOutboundDraft(initial)).resolves.toEqual({ ok: true });
    expect(mocks.reviewWithGovernor).toHaveBeenCalledWith(expect.objectContaining({ stage: "outbound", enquiryId: initial.enquiryId }), expect.anything());
    const [request] = mocks.reviewWithGovernor.mock.calls[0];
    expect(JSON.parse(request.user)).toMatchObject({ body: message.body, html: message.html, evidence: { lines } });
  });

  it("does not send supplier portal capability tokens to the model", async () => {
    const secret = "respond-token-for-one-supplier";
    const body = `${initial.body} https://example.test/supplier-response/${secret}`;
    mocks.reviewWithGovernor.mockResolvedValue(pass);
    await expect(verifyOutboundDraft({ ...initial, body })).resolves.toEqual({ ok: true });
    expect(mocks.reviewWithGovernor.mock.calls[0][0].user).not.toContain(secret);
  });

  it("holds a grounded altered valve description and does not copy model prose into the audit reason", async () => {
    const contaminatedDraft = { ...initial, body: initial.body.replace("dual plate wafer check valve", "gate valve") };
    mocks.reviewWithGovernor.mockResolvedValue({ ok: true, data: { decision: "BLOCK", issue: "WRONG_SPEC", draftExcerpt: "gate valve" } });
    await expect(verifyOutboundDraft(contaminatedDraft)).resolves.toEqual({
      ok: false, reason: "The message has a product specification that needs checking.", retryable: false,
    });
    expect(outboundGovernorDigest(contaminatedDraft)).not.toBe(outboundGovernorDigest(initial));
  });

  it("never treats missing source, invalid proof, or failed review as a pass", async () => {
    await expect(verifyOutboundDraft({ ...initial, evidence: null })).resolves.toMatchObject({ ok: false, retryable: false });
    expect(mocks.reviewWithGovernor).not.toHaveBeenCalled();
    mocks.reviewWithGovernor.mockResolvedValueOnce({ ok: true, data: { decision: "BLOCK", issue: "WRONG_SPEC", draftExcerpt: "invented just now" } })
      .mockResolvedValueOnce({ ok: false, reason: "unavailable" });
    await expect(verifyOutboundDraft(initial)).resolves.toMatchObject({ ok: false, retryable: false });
    await expect(verifyOutboundDraft(initial)).resolves.toMatchObject({ ok: false, retryable: true });
  });

  it("independently reviews the negotiation or commercial handoff in the correct stage", async () => {
    mocks.reviewWithGovernor.mockResolvedValue(pass);
    await verifyOutboundDraft({ ...initial, kind: "NEGOTIATION" });
    await verifyOutboundDraft({ ...initial, kind: "CUSTOMER_PO" });
    expect(mocks.reviewWithGovernor.mock.calls.map(([request]) => request.stage)).toEqual(["negotiation", "commercial"]);
  });
});
