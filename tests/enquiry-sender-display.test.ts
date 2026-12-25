import {describe,expect,it} from "vitest";
import {enquirySenderDisplay,type SenderDisplayRow} from "../src/lib/enquiries/senderDisplay";

const org="tenant-display";
const fixture=():SenderDisplayRow=>({
 id:"enquiry-display",organizationId:org,channel:"EMAIL",contactId:"sender-contact",conversationId:"thread-display",
 customerName:null,customerPhone:null,customerEmail:null,
 contact:{id:"sender-contact",organizationId:org,kind:"UNKNOWN",name:"Fixture Sender",email:"sender@example.invalid",phone:null},
 Message:{id:"message-display",organizationId:org,enquiryId:"enquiry-display",conversationId:"thread-display",channel:"EMAIL",direction:"INBOUND",fromAddress:"sender@example.invalid",fromName:"Fixture Sender",
  toAddress:"sales@example.invalid",toPhoneNumberId:null,bodyRetained:true,skipReason:null,classification:null,processingStatus:"QUEUED",
  rawMeta:JSON.stringify({nativeSalesOrigin:{connectionId:"mailbox",provider:"GMAIL",address:"sales@example.invalid"},emailHeaders:{From:"Fixture Sender <sender@example.invalid>"}}),
  receivedAt:new Date("2025-02-03T04:05:06.000Z"),conversation:{id:"thread-display",organizationId:org,contactId:"sender-contact",channel:"EMAIL"}},
});
const match={id:"sender-contact",email:"sender@example.invalid",phone:null};
describe("display-only enquiry sender",()=>{
 it("retains established customer names",()=>{
  const e=fixture();e.customerName="Established customer";e.contact!.kind="CUSTOMER";
  expect(enquirySenderDisplay(e,org,[match])).toBe("Established customer");
 });
 it("shows an exact first-contact name without creating buyer authority",()=>{
  const e=fixture();const before=JSON.stringify(e);
  expect(enquirySenderDisplay(e,org,[match])).toBe("Fixture Sender (unverified sender)");
  expect(JSON.stringify(e)).toBe(before);expect(e.customerEmail).toBeNull();
 });
 it("uses exact sender address if no safe name or names conflict",()=>{
  const e=fixture();e.contact!.name=null;e.Message!.fromName=null;
  expect(enquirySenderDisplay(e,org,[match])).toBe("sender@example.invalid (unverified sender)");
  e.contact!.name="Other display";e.Message!.fromName="Provider display";expect(enquirySenderDisplay(e,org,[match])).toBe("sender@example.invalid (unverified sender)");
 });
 it("bounds display and strips control and bidi formatting",()=>{
  const e=fixture();e.contact!.name=null;e.Message!.fromName=" \u202E\u0000 "+"A".repeat(180);
  expect(enquirySenderDisplay(e,org,[match])).toBe("A".repeat(100)+" (unverified sender)");
 });
 it.each(["different source","foreign source","foreign contact","foreign conversation","different conversation","different contact",
  "mismatched sender","missing source","missing contact","private contact","ignored source","outbound","wrong mailbox","contradictory header","missing provenance",
  "duplicate identity","no identity"])("does not display a fallback for %s",kind=>{
   const e=fixture();let matches=[match];
   switch(kind){
    case "different source":e.Message!.enquiryId="other";break;
    case "foreign source":e.Message!.organizationId="foreign";break;
    case "foreign contact":e.contact!.organizationId="foreign";break;
    case "foreign conversation":e.Message!.conversation.organizationId="foreign";break;
    case "different conversation":e.Message!.conversationId="unrelated";break;
    case "different contact":e.Message!.conversation.contactId="other";break;
    case "mismatched sender":e.Message!.fromAddress="unrelated@example.invalid";break;
    case "missing source":e.Message=null;break;
    case "missing contact":e.contact=null;break;
    case "private contact":e.contact!.kind="PERSONAL";break;
    case "ignored source":e.Message!.processingStatus="IGNORED";break;
    case "outbound":e.Message!.direction="OUTBOUND";break;
    case "wrong mailbox":e.Message!.toAddress="other@example.invalid";break;
    case "contradictory header":e.Message!.rawMeta=JSON.stringify({...JSON.parse(e.Message!.rawMeta!),emailHeaders:{From:"different@example.invalid"}});break;
    case "missing provenance":e.Message!.rawMeta="{}";break;
    case "duplicate identity":matches=[match,{...match,id:"duplicate"}];break;
    case "no identity":matches=[];break;
   }
   expect(enquirySenderDisplay(e,org,matches)).toBeNull();
 });
 it("never renders fields from a foreign enquiry even if they are populated",()=>{
  const e=fixture();e.organizationId="foreign";e.customerName="Foreign";
  expect(enquirySenderDisplay(e,org,[match])).toBeNull();
 });
 it("shows an authenticated source-bound WhatsApp sender name as unverified, not a customer email",()=>{
  const e=fixture();e.channel="WHATSAPP";const c=e.contact!,m=e.Message!;c.name="Fixture WhatsApp";c.email=null;c.phone="+971500000000";
  m.channel="WHATSAPP";m.conversation.channel="WHATSAPP";m.fromAddress="+971500000000";m.fromName="Fixture WhatsApp";m.toPhoneNumberId="fixture-number";
  m.rawMeta=JSON.stringify({whatsappProcurementReceipt:{version:1,number:"fixture-number",receivedAt:m.receivedAt.toISOString(),payloadSha:"a".repeat(64)}});
  expect(enquirySenderDisplay(e,org,[{id:c.id,email:null,phone:c.phone}])).toBe("Fixture WhatsApp (unverified sender)");
  expect(e.customerEmail).toBeNull();
 });
});
