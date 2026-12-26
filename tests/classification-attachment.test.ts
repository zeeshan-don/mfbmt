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

  it("keeps ambiguous historical observation unclear without invoking either retired model", async () => {
    governorEnabled.mockReturnValue(true);
    completeJson.mockResolvedValue(aiResult({
      classification: "RFQ", isQuotationRequest: true, mentionsProducts: true,
    }));
    reviewWithGovernor.mockResolvedValue({ ok: true, data: { classification: "RFQ", evidence: "invented statement" } });
    const result = await classifyMessage({
      channel: "EMAIL", hasAttachments: false, text: "Can you help with this project?",
    });
    expect(result).toMatchObject({ result: { classification: "UNCLEAR", isQuotationRequest:false }, source:"rule", needsReview: true });
    expect(result.governorHold).toBeUndefined();
    expect(completeJson).not.toHaveBeenCalled(); expect(reviewWithGovernor).not.toHaveBeenCalled();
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
  it("does not revive an inherited RFQ subject or previous quote request after an Outlook boundary", async () => {
    completeJson.mockResolvedValue(aiResult({classification:"RFQ",isQuotationRequest:true,confidence:0.99}));
    const result = await classifyMessage({
      channel:"EMAIL",subject:"RE: RFQ - pipe",hasAttachments:true,
      text:"Unfortunately, these are not available.\n\nFrom: buyer@example.invalid\nSent: 12 March 2026\nSubject: RFQ\nPlease quote 78 pipes",
    });
    expect(result.result).toMatchObject({classification:"FOLLOW_UP",isQuotationRequest:false});
    expect(completeJson).not.toHaveBeenCalled();
  });

  it.each([
    ["Hello,\n\nPlease see attached for your records only.\n> Please quote 8 valves.", "BUSINESS_OTHER"],
    ["Hello,\n\nWe are pleased to provide the following quote for your enquiry.\n-----Original Message-----\nPlease quote 8 valves.", "SUPPLIER"],
    ["Please deliver the goods shown below as agreed.", "FOLLOW_UP"],
    ["Hello. See the document in the prior thread.\nBegin forwarded message:\nPlease quote 8 valves.", "UNCLEAR"],
    ["Hello. Documentation attached.", "UNCLEAR"],
    ["A previous quotation and stock sheet for 25 pcs valves is attached.", "UNCLEAR"],
  ])("does not create fresh demand from non-RFQ current text: %s", async (text, classification) => {
    completeJson.mockResolvedValue(aiResult({classification:"RFQ",isQuotationRequest:true,confidence:0.98}));
    const r=await classifyMessage({channel:"EMAIL",hasAttachments:true,text});
    expect(r.result).toMatchObject({classification,isQuotationRequest:false});
  });

  it("allows an explicit new quote request with attachments even on a reply", async () => {
    const r=await classifyMessage({channel:"EMAIL",subject:"RE: previous inquiry",hasAttachments:true,
      text:"Please quote the attached schedule for the expansion.\n> Thanks, we already received the other batch."});
    expect(r.result).toMatchObject({classification:"RFQ",isQuotationRequest:true});
  });

  it("allows a fresh RFQ subject and an attached schedule while holding an inherited RFQ subject", async () => {
    const mail={channel:"EMAIL",hasAttachments:true,text:"Please see attached.", allowAi:false};
    expect((await classifyMessage({...mail,subject:"RFQ - new pump order"})).result.classification).toBe("RFQ");
    expect((await classifyMessage({...mail,subject:"FW: RFQ - new pump order"})).result.classification).toBe("UNCLEAR");
  });

  it("classifies current offer solicitation with many vertical schedule rows without treating the table as an outbound quote", async () => {
    const rows=Array.from({length:27},(_,i)=>[String(i+1),"PN"+i,"Special assembly","specification "+i,String(i+2),i===3?"ROL":"EA","P2"].join("\n")).join("\n");
    const text="Hello,\nWe request you to share your best offer for the products below.\n\nline\ncode\ndetails\nspecification\nQTY\nUOM\nsite\n"+rows;
    expect((await classifyMessage({channel:"EMAIL",hasAttachments:false,text,allowAi:false})).result.classification).toBe("RFQ");
  });

});
