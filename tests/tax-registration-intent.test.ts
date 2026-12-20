import { describe, expect, it } from "vitest";
import { ruleClassify } from "../src/lib/ai/classify";

const classify = (body: string) => ruleClassify({text:body, channel:"EMAIL",hasAttachments:false});

describe("standalone tax registration in an item list",()=>{
  it.each(["*TRN Number - 000000000000001*", "VAT No: 123456789", "VAT registration number: 123456789"])("does not discard an ambiguous item list: %s",footer=>{
    const result=classify("1) Workshop flange\nqty 3 pcs\n2) Workshop bolt\nqty 10 pcs\n"+footer);
    expect(result.classification).toBe("UNCLEAR");
    expect(result.isQuotationRequest).toBe(false);
  });
  it("does not remove a substantive tax or payment request",()=>{
    expect(classify("Please issue the invoice quoting VAT No: 123456789 for 3 pcs.").classification).toBe("FOLLOW_UP");
  });
  it("preserves a direct price request even with a registration footer",()=>{
    expect(classify("Please quote for 3 pcs of flanges.\nTRN: 123456789").classification).toBe("RFQ");
  });
});