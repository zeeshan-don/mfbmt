import {describe,expect,it,vi} from "vitest";
import {protectBoundQuote} from "../src/lib/procurement/caseIssuedQuote";
import type {CaseFrame,ToolSpec} from "../src/lib/procurement/casePlanner";
import type {Memory} from "../src/lib/procurement/caseActions";
function scope(){
 const events:CaseFrame["events"]=[{id:"mail",version:"m1",lane:"request"},{id:"old",version:"s1",lane:"supplier"},{id:"other",version:"s2",lane:"supplier"},{id:"buyer",version:"b1",lane:"buyer"}];
 const op=(eventId:string,name:string,effect:"read"|"write")=>({eventId,spec:{name} as ToolSpec,effect});
 const f:CaseFrame={revision:10,events,operations:[op("mail","calculate_commercial_plan","write"),op("mail","read_request","read"),op("old","calculate_commercial_plan","write"),op("other","read_supplier_reply","read"),op("buyer","read_customer_acceptance","read"),op("buyer","record_customer_acceptance","write")],facts:{}};
 const row=(event:string,version:string,action:string,code:string,ok:boolean,refs:string[]=[])=>({event,version,action,code,ok,refs});
 const m:Memory={calls:4,charge:0,revision:10,version:"v1",last:"GOVERNOR_INSUFFICIENT_EVIDENCE",history:[row("old","s1","read_supplier_reply","CURRENT_SUPPLIER_REPLY",true),row("old","s1","prepare_customer_quotation","CUSTOMER_DRAFT_BOUND_FOR_OWNER",true,["q","a"]),row("old","s1","calculate_commercial_plan","OFFER_SCOPE_CHANGED",false)]};
 const tx={appSetting:{findUnique:vi.fn(async()=>null),count:vi.fn(async()=>0)},customerQuotation:{findFirst:vi.fn().mockResolvedValue({id:"q",status:"SENT",version:1,providerMessageId:"sent-native",sentTo:"buyer",sentAt:new Date()})},approval:{findFirst:vi.fn().mockResolvedValue({boundRecipient:"buyer"})},backgroundJob:{findFirst:vi.fn().mockResolvedValue({payloadJson:JSON.stringify({enquiryId:"e",eventId:"buyer"})})}};
 const j={jobId:"j",workerId:"worker",attempt:1,enquiryId:"e"};const r={id:"buyer",version:"b1",quote:"q",exact:true};
 const call=()=>protectBoundQuote(tx as never,{tenant:"t",enquiry:"e"},j,m,f,[r]);
 return {tx,j,f,m,r,call};
}
describe("owner-bound quote lifecycle",()=>{
 it("opens exactly the current authenticated buyer read; no pricing, approval or send",async()=>{const x=scope();await x.call();expect(x.f.operations.map(v=>v.spec.name)).toEqual(["read_customer_acceptance"]);expect(x.f.events.map(v=>v.id)).toEqual(["buyer"]);expect(x.f.facts.exactIssuedQuoteReadOnly).toBe(true)});
 it.each(["not exact","different quote","wrong job","already read"])("preserves stale-supplier hold for %s",async issue=>{const x=scope();if(issue==="not exact")x.r.exact=false;if(issue==="different quote")x.r.quote="unrelated";if(issue==="wrong job")x.tx.backgroundJob.findFirst.mockResolvedValue(null);if(issue==="already read")x.m.history.unshift({event:"buyer",version:"b1",ok:true,action:"read_customer_acceptance",code:"CURRENT_BUYER_RESPONSE",refs:[]});await x.call();expect(x.f.facts.exactIssuedQuoteReadOnly).not.toBe(true);expect(x.f.operations.filter(o=>o.eventId==="old"||o.eventId==="buyer")).toEqual([]);expect(x.f.operations.some(o=>o.eventId==="other")).toBe(true)});
 it("does not let an obsolete pricing turn rewrite an owner-bound quote, but does not remove a genuinely new supplier event",async()=>{const x=scope();x.m.history.pop();await x.call();expect(x.f.operations.some(o=>o.eventId==="old"||o.eventId==="mail"&&o.spec.name==="calculate_commercial_plan")).toBe(false);expect(x.f.operations.some(o=>o.eventId==="other")).toBe(true)});
});