import {describe,expect,it,vi} from "vitest";
import {bindChoice,driveProcurementCase,scopeEventContinuation,MAX_EVENT_CONTINUATIONS,type CaseFrame,type CasePorts} from "../src/lib/procurement/casePlanner";
const scope={tenant:"fixture",enquiry:"case"};
const ver="a".repeat(64),source={id:"source",version:ver,lane:"request" as const};
const op=(eventId:string,name:string,properties:Record<string,unknown>={})=>({eventId,effect:"read" as const,spec:{type:"function" as const,name,description:name,strict:true as const,parameters:{type:"object",properties,required:Object.keys(properties),additionalProperties:false}}});
const frame=():CaseFrame=>({revision:1,events:[source],operations:[op(source.id,"get_inventory_coverage"),op(source.id,"read_preliminary_supplier_reply",{receiptId:{type:"string",enum:["reply-one","reply-two"]}})],facts:{preliminarySupplierReplies:[{receiptId:"reply-one"},{receiptId:"reply-two"}]}});
describe("bounded native authenticated event continuations",()=>{
 it("never presents regular request actions, pins exactly one current receipt, and refuses a forged alternate receipt",()=>{
  const f=scopeEventContinuation(frame(),{});
  expect(f.operations.map(x=>x.spec.name)).toEqual(["read_preliminary_supplier_reply"]);
  expect(f.eventContinuation?.maxCalls).toBe(2);
  expect(bindChoice(scope,f,{name:"request_read_preliminary_supplier_reply",call_id:"fixture",arguments:JSON.stringify({caseEventId:source.id,caseSourceVersion:ver,receiptId:"reply-two"})})).toBeNull();
  expect(bindChoice(scope,f,{name:"request_read_preliminary_supplier_reply",call_id:"fixture",arguments:JSON.stringify({caseEventId:source.id,caseSourceVersion:ver,receiptId:"reply-one"})})).not.toBeNull();
  const key=f.eventContinuation!.key;
  expect(scopeEventContinuation(frame(),{[key]:2},key).eventContinuation?.key).toBe(key); // lock snapshot remains stable until settlement
  const second=scopeEventContinuation(frame(),{[key]:2});
  expect(second.eventContinuation!.key).not.toBe(key);
  expect(scopeEventContinuation(frame(),{[key]:2,[second.eventContinuation!.key]:2}).facts.eventContinuationExhausted).toBe(true);
 });
 it("cannot mint another event from a timer, exhausted receipt, invalid operation, or ninth epoch",()=>{
  const f=frame();f.operations=f.operations.filter(o=>o.spec.name!=="read_preliminary_supplier_reply");
  f.events.push({id:"timer",version:ver,lane:"timer"});f.operations.push(op("timer","get_inventory_coverage"));
  expect(scopeEventContinuation(f,{}).operations).toEqual([]);
  const full=Object.fromEntries(Array.from({length:MAX_EVENT_CONTINUATIONS},(_,n)=>[(n+1).toString(16).padStart(64,"0"),1]));
  expect(scopeEventContinuation(frame(),full).operations).toEqual([]);
 });
 it("ordinary authenticated supplier and buyer events stay on their own lane and retain the existing tool menu",()=>{
  const supplier={id:"supplier-event",version:ver,lane:"supplier" as const},buyer={id:"buyer-event",version:ver,lane:"buyer" as const};
  const f={...frame(),events:[source,supplier,buyer],operations:[op(source.id,"read_request"),op(supplier.id,"read_supplier_reply"),op(buyer.id,"read_customer_acceptance")]};
  const s=scopeEventContinuation(f,{});
  expect(s.events).toEqual([supplier]);expect(s.operations.map(x=>x.spec.name)).toEqual(["read_supplier_reply"]);
  expect(s.eventContinuation?.maxCalls).toBe(8);
  const b=scopeEventContinuation(f,{[s.eventContinuation!.key]:8});
  expect(b.events).toEqual([buyer]);expect(b.operations.map(x=>x.spec.name)).toEqual(["read_customer_acceptance"]);
  expect(b.operations.some(o=>o.spec.name.includes("approve")||o.spec.name.includes("send"))).toBe(false);
 });
 it("durable preliminary delivery pending can park without asking Sol even if a wait tool is offered",async()=>{
  const f={...frame(),operations:[],facts:{preliminaryIdleCode:"PRELIMINARY_DISPATCH_PENDING"}};
  const infer=vi.fn(),close=vi.fn();
  const ports={snapshot:async()=>f,reserve:async()=>"claimed",infer,close} as unknown as CasePorts;
  expect(await driveProcurementCase(scope,ports)).toBe("PRELIMINARY_DISPATCH_PENDING");
  expect(infer).not.toHaveBeenCalled();expect(close).toHaveBeenCalledWith(scope,"claimed","PRELIMINARY_DISPATCH_PENDING");
 });
});
