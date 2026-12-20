import {describe,expect,it} from "vitest";
import {currentMessageScope,decisiveCurrentIntent} from "../src/lib/ai/currentMessageIntent";

describe("commercial acceptance is not fresh demand",()=>{
  const route=(body:string)=>decisiveCurrentIntent({hasAttachments:true},currentMessageScope(body,"Re: RFQ old parts","EMAIL"));
  it("does not promote previously quoted rows while handling explicit price acceptance",()=>{
    expect(route("We accept your target price. Kindly send the purchase order so we can proceed.\n-----Original Message-----\nPlease quote 15 pumps."))
      .toMatchObject({classification:"FOLLOW_UP",isQuotationRequest:false});
  });
  it("leaves a fresh, explicit additional quotation request distinct",()=>{
    expect(route("We accept your target price. Please quote 15 replacement washers for the next order."))
      .toMatchObject({classification:"RFQ",isQuotationRequest:true});
  });
  it("never interprets a price acceptance inside old text or a negation as acceptance",()=>{
    expect(route("For reference\n-----Original Message-----\nWe accept your target price.")?.classification).not.toBe("FOLLOW_UP");
    expect(route("We do not accept your target price.")?.classification).not.toBe("FOLLOW_UP");
  });
});
