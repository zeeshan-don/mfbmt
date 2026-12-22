import { describe, expect, it } from "vitest";
import { decisiveCurrentIntent, currentMessageScope } from "../src/lib/ai/currentMessageIntent";

function classify(text: string) {
  return decisiveCurrentIntent({hasAttachments:true}, currentMessageScope(text, "", "EMAIL"))?.classification;
}
describe("expedited quotation terms", () => {
  it.each([
    "Please urgently provide quotation with expedited delivery by Friday.",
    "Kindly promptly submit your quote for the listed parts.",
    "Please immediately send us a quote by noon."
  ])("recognizes a current pricing instruction: %s", text => expect(classify(text)).toBe("RFQ"));
  it.each([
    "Please urgently provide quotation status for shipment.",
    "Please urgently provide quotation copy for the record.",
    "Acknowledged.\n-----Original Message-----\nPlease urgently provide quotation with delivery by noon.",
    "Please urgently provide your shipment status for our quote.",
    "This is an automated notice.\nPlease urgently provide quotation with delivery by noon."
  ])("does not elevate status, copies, automated or quoted instructions: %s", text => expect(classify(text)).not.toBe("RFQ"));
});
