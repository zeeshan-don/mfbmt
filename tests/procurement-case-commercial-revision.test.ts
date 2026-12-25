import {describe,expect,it} from "vitest";
import {revisionMatches,type NewRevisionRead} from "../src/lib/procurement/caseCommercialRevision";
const date=(n:number)=>new Date(n),now=3000;
const x:NewRevisionRead={id:"new",version:"v2",thread:"thread",reply:"recipient-receipt",native:"new-native",request:"rfq",at:date(2500),recipient:"supplier@example.test",box:"proc@example.test",supplier:"pinned",completeRows:true};
const old={id:"old",version:"v1",native:"old-native",request:"rfq",thread:"thread"};
const sent={sentAt:date(2000),providerMessageId:"<negotiation@recording.test>",recipient:x.recipient,senderAddress:x.box};
const native={inReplyTo:sent.providerMessageId,fromAddress:x.recipient,mailboxAddress:x.box,receivedAt:x.at};
describe("negotiated-mail read eligibility; never price or approve on this predicate",()=>{
 it("matches the independently verified document to its native negotiation message",()=>{expect(revisionMatches(x,old,sent,native,now)).toBe(true)});
 it.each([{completeRows:false},{id:old.id},{version:old.version},{native:old.native},{request:"other-rfq"},{thread:"other-thread"},{at:date(1900)},{at:date(3200)},{recipient:"unknown@other.test"},{box:"other@other.test"}])("rejects stale, duplicate, incomplete or differently scoped evidence: %j",patch=>expect(revisionMatches({...x,...patch},old,sent,native,now)).toBe(false));
 it.each([{inReplyTo:"<other>"},{fromAddress:"spoof@other.test"},{mailboxAddress:"sales@other.test"},{receivedAt:date(2501)}])("rejects an unbound native receipt: %j",patch=>expect(revisionMatches(x,old,sent,{...native,...patch},now)).toBe(false));
});