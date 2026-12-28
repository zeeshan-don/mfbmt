import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { governorEnabled, reviewWithGovernor } from "../src/lib/ai/governor";
import { verifySupplierReply } from "../src/lib/ai/supplierReplyGovernor";
import { parseOrdinaryQuote } from "../src/lib/procurement/ordinaryMail";
import { inspectSupplierSource } from "../src/lib/procurement/supplierReplySourceInspection";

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

afterEach(() => { expect(review).not.toHaveBeenCalled(); });

describe("retired supplier reply Governor executor", () => {
  it("does not grant commercial authority even to a grounded successful historical reviewer result", async () => {
    expect(await verifySupplierReply(input)).toEqual({status:"HOLD",reason:expect.stringMatching(/historical supplier-review executor is retired/)});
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

  it("does not grant retired review authority to prices in quoted history", async () => {
    expect(await verifySupplierReply({ ...input, body: `Thanks.\nOn Fri we wrote:\n${input.body}` })).toMatchObject({ status: "HOLD" });
  });

  it("requires current native supplier document proof even when historical attachment text is provided", async () => {
    expect(await verifySupplierReply({ ...input, body: "", documents: [{ filename: "quote.pdf", text: input.body }] })).toMatchObject({ status: "HOLD" });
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

  it("denies the retired executor even when its old Governor flag is switched off", async () => {
    enabled.mockReturnValue(false);
    expect(await verifySupplierReply(input)).toMatchObject({ status: "HOLD" });
    expect(review).not.toHaveBeenCalled();
  });
});

// Current source parser constraints are exercised independently of retirement.
// Durable signed attachment, identity and approval authority is verified by
// native-supplier-document-acceptance-parity.test.ts.
describe("current ordinary supplier term evidence", () => {
  function source(currency="AED", lead="5", basis="calendar days from receipt of PO", price="12.50") {
    const at=new Date(), until=new Date(at.valueOf()+7*86400000).toISOString().slice(0,10);
    const body=["Quotation: QA-REF", "Revision: 1", "Deliver to: QA Warehouse", "Payment terms: NET 30", "Valid until: "+until,
      "Freight: included in unit price", "Duty: included in unit price", "Tax: 0%", "Lead time basis: "+basis,
      "Line | Description | SKU | Specification | Qty | Unit | Available qty | MOQ | Pack size | Unit price | Currency | Lead time (days) | Deviations",
      `1 | 1 inch SS316 gate valve | QA-SKU | 1 inch SS316 gate valve | 10 | PCS | 50 | 1 | 1 | ${price} | ${currency} | ${lead} | none`].join("\n");
    return {org:"fixture-org", sender:"quote@fixture.invalid", rfqRef:"QA-RFQ", threadRef:"QA-THREAD", at, body};
  }
  it("reads exact current structured price, currency and calendar lead time but not ambiguous durations",()=>{
    expect(parseOrdinaryQuote(source(),undefined,"a".repeat(64))?.lines[0]).toMatchObject({unitPrice:"12.50",currency:"AED",leadDays:5});
    for(const lead of ["2 to 5","5 business days", ""]){expect(parseOrdinaryQuote(source("AED",lead),undefined,"a".repeat(64))).toBeNull();}
    expect(parseOrdinaryQuote(source("AED","5","business days from receipt of PO"),undefined,"a".repeat(64))).toBeNull();
  });
  it("retains literal unverified currency evidence without firm authority and rejects missing price/currency or quoted-only source",async()=>{
    // Firm normalization requires a supported currency, but native source
    // inspection must preserve the written values without converting them.
    const raw=source("ZZZ");
    expect(parseOrdinaryQuote(raw,undefined,"a".repeat(64))).toBeNull();
    const observed=await inspectSupplierSource({org:raw.org,enquiryId:"case",threadId:"thread",supplierId:"supplier",sender:raw.sender,mailbox:"procurement@fixture.invalid",connectionId:"box",provider:"GMAIL",requestId:"rfq",nativeId:"opaque"},{provider:"GMAIL",externalMessageId:"fixture-message",from:raw.sender,body:raw.body},raw.body,[],false);
    expect(observed.pricingEligible).toBe(false);expect(observed.observations).toHaveLength(1);
    expect(observed.observations[0]).toMatchObject({source:"BODY",literal:expect.arrayContaining(["12.50","ZZZ"]),amount:null,pricingEligible:false});
    for(const p of [source(""),source("AED","5",undefined,""),{...source(),body:"Thanks.\nOn Friday Procurement wrote:\n"+source().body}]) {
      expect(parseOrdinaryQuote(p,undefined,"a".repeat(64))).toBeNull();
    }
  });
});
