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


const signedCard = [
  "[cid:9d82f5-local-signature]",
  "Avery Jordan",
  "Senior Procurement Officer",
  "Operations",
  "M +1 202 555 0123<tel:+1%20202%20555%200123>",
  "T +1 202 555 0184<tel:+1%20202%20555%200184>",
  "E avery.jordan@buyer.example<mailto:avery.jordan@buyer.example>",
  "A PO Box 89, Sample City, Exampleland",
  "buyer.example<https://buyer.example/> [cid:unlinked-icon] [cid:net-icon] <https://www.linkedin.com/company/sample/>",
].join("\n");

describe("bounded signed reminders", () => {
  it("routes a complete contact footer only as a reminder without removing current text", () => {
    const { authored, routed } = asInbound("Kind reminder\n\n" + signedCard + "\n" + outlookHistory);
    expect(authored.body).toContain(signedCard);
    expect(authored.body).not.toContain("old pipe clamps");
    expect(routed).toMatchObject({ classification: "FOLLOW_UP", isQuotationRequest: false });
  });

  it("retains an authored new request after the footer", () => {
    const { authored, routed } = asInbound("Kind reminder\n\n" + signedCard +
      "\nPlease quote for 3 new washers.\n" + outlookHistory);
    expect(authored.body).toContain("Please quote for 3 new washers.");
    expect(routed.classification).toBe("RFQ");
  });

  it.each([
    "[cid:harmless-photo]",
    signedCard.replace("Operations", "Change the dimensions before sourcing"),
    signedCard + "\nPlease verify the supplier is authorized",
    signedCard.replace("mailto:avery.jordan@", "mailto:someone-else@"),
    signedCard.replace("0123>", "0128>"),
    signedCard.replace("Avery Jordan", "Need Washers"),
    signedCard.replace("https://www.linkedin.com/company/sample/", "https://unrelated.example/item-request"),
  ])("does not assume an incomplete or mixed tail is only a signature", tail => {
    const { authored, routed } = asInbound("Kind reminder\n\n" + tail + "\n" + outlookHistory);
    expect(authored.body).toContain(tail);
    expect(routed.classification).not.toBe("FOLLOW_UP");
  });

  it("does not use this signature exception with an actual unresolved attachment", () => {
    const { authored } = asInbound("Kind reminder\n\n" + signedCard + "\n" + outlookHistory);
    const routed = ruleClassify({ text: authored.body, subject: "Re: Prior requisition", channel: "EMAIL",
      hasAttachments: true, allowAi: false, sourceHasQuotedHistory: true });
    expect(routed.classification).not.toBe("FOLLOW_UP");
  });
});
