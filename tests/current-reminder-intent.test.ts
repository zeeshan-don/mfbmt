import {ruleClassify} from "../src/lib/ai/classify";
import {scopeRetainedCustomerEmail} from "../src/lib/email/inboundBody";
import {describe,expect,it} from "vitest";
import {currentMessageScope,decisiveCurrentIntent} from "../src/lib/ai/currentMessageIntent";
const route=(body:string)=>decisiveCurrentIntent({hasAttachments:true},currentMessageScope(body,"Re: dashboard","EMAIL"));
const past="\n-----Original Message-----\nPlease quote for 12 pipe clamps.";
describe("current reminders",()=>{
  it.each(["Gentle reminder.","Dear Sir,\nThis is a kind reminder regarding our request below.\nCould you please check whether you are able to offer the listed items."])
    ("routes an actual reminder to existing correspondence",body=>expect(route(body+past)).toMatchObject({classification:"FOLLOW_UP",isQuotationRequest:false}));
  it("does not turn an explicitly new request into an old reminder",()=>expect(route("Gentle reminder.\nPlease quote the extra 5 washers."+past)).toMatchObject({classification:"RFQ"}));
  it("does not interpret an inherited reminder as a current intent",()=>expect(route("FYI"+past+"\nGentle reminder.")?.classification).not.toBe("FOLLOW_UP"));
});


const outlookHistory = [
  "________________________________",
  "From: Prior Buyer <buyer@example.invalid>",
  "Sent: Tuesday, December 8, 2026 1:30 PM",
  "To: Sales <sales@example.invalid>",
  "Subject: Prior requisition",
  "",
  "Please quote for the old pipe clamps.",
  "Description",
  "Quantity",
  "Unit",
  "Pipe clamp",
  "12",
  "PCS",
].join("\n");

const asInbound = (body: string, subject = "Re: Prior requisition") => {
  const authored = scopeRetainedCustomerEmail(body, subject);
  return { authored, routed: ruleClassify({
    text: authored.body, subject, channel: "EMAIL", hasAttachments: false,
    allowAi: false, sourceHasQuotedHistory: authored.hasHistoricalBody,
  }) };
};

describe("Outlook separator and authored enquiry boundary", () => {
  it.each(["\n", "\n\n\n"])("does not count a proved separator as part of the reminder", spacing => {
    const raw = "Kind reminder\n\n" + outlookHistory.replace("____\nFrom:", "____" + spacing + "From:");
    const { authored, routed } = asInbound(raw);
    expect(authored.body.trim()).toBe("Kind reminder");
    expect(authored.hasHistoricalBody).toBe(true);
    expect(authored.disregardArchivedTables).toBe(true);
    expect(routed).toMatchObject({ classification: "FOLLOW_UP", isQuotationRequest: false });
  });

  it("keeps a decoration and authored demand when there is no next envelope", () => {
    const raw = "Kind reminder\n________________\nPlease quote for 5 new pipe clamps.";
    const { authored, routed } = asInbound(raw, "Procurement");
    expect(authored.body).toBe(raw);
    expect(authored.hasHistoricalBody).toBe(false);
    expect(routed.classification).toBe("RFQ");
  });

  it("keeps a new ask between a decoration and a later real divider", () => {
    const raw = "Kind reminder\n________________\nPlease quote for 5 new pipe clamps.\n" + outlookHistory;
    const { authored, routed } = asInbound(raw);
    expect(authored.body).toContain("Please quote for 5 new pipe clamps.");
    expect(authored.body).not.toContain("old pipe clamps");
    expect(routed.classification).toBe("RFQ");
  });

  it("does not cut at underscores when a dismantled header is not history", () => {
    const raw = "Kind reminder\n________________\nFrom: current buyer\nSent: today\nPlease quote for 5 pipe clamps.";
    const { authored, routed } = asInbound(raw, "Procurement");
    expect(authored.body).toBe(raw);
    expect(authored.hasHistoricalBody).toBe(false);
    expect(routed.classification).toBe("RFQ");
  });

  it("does not infer a historical thread from a bare reminder without history", () => {
    const { authored, routed } = asInbound("Kind reminder", "Procurement");
    expect(authored.hasHistoricalBody).toBe(false);
    expect(routed.classification).not.toBe("FOLLOW_UP");
    expect(routed.isQuotationRequest).toBe(false);
  });
});
