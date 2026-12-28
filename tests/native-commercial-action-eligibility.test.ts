import {expect,it,vi} from "vitest";
import type {Prisma} from "@prisma/client";
const stub=vi.hoisted(()=>({allocator:vi.fn(),authority:vi.fn()}));
vi.mock("../src/lib/unattended/allocation",()=>({computeAllocationCandidate:stub.allocator}));
vi.mock("../src/lib/procurement/signedOfferAuthority",()=>({partnerAuthorityState:stub.authority}));
import {currentSupplierCommercialPreview,currentSupplierCostOfferIds,currentSupplierDraftPlanPacket} from "../src/lib/procurement/supplierCommercialEligibility";
import {clarificationSent,clarificationCoversUnverifiedEvent} from "../src/lib/procurement/caseWait";
import {currentBuyerSourcePacket} from "../src/lib/procurement/buyerEvent";
const org="tenant",enquiryId="case",threadId="thread",replyId="reply";
it("limits commercial trigger to latest independently validated exact event offers",async()=>{
 const rows=[{id:"valid",enquiryItemId:"a"},{id:"stale",enquiryItemId:"b"},{id:"invalid",enquiryItemId:"c"}];
 const findMany=vi.fn().mockResolvedValueOnce(rows).mockResolvedValueOnce([{id:"valid"},{id:"newer"},{id:"invalid"}]);
 stub.authority.mockImplementation(async(_tx,row)=>row.id==="valid"?"VERIFIED":"BLOCKED");
 const tx={sourcingOfferVersion:{findMany}} as unknown as Prisma.TransactionClient;
 expect(await currentSupplierCostOfferIds(tx,{org,enquiryId,threadId,replyId,recordIds:rows.map(r=>r.id)})).toEqual(["valid"]);
 expect(findMany.mock.calls[0][0].where).toMatchObject({organizationId:org,enquiryId,threadId,sourceReplyId:replyId,status:"VALID",eligible:true,matchStatus:"EXACT"});
 expect(stub.authority.mock.calls.some(c=>c[1].id==="stale")).toBe(false);
});
it("allows a complete alternative basket, gates missing coverage, no usable total or released candidate, and makes no plan write",async()=>{
 const plan=vi.fn().mockResolvedValue(null),create=vi.fn();const tx={sourcingAllocationPlan:{findFirst:plan,create}} as unknown as Prisma.TransactionClient;
 const result=(complete:boolean,feasible:boolean,total:number|null)=>({preview:{feasible},summary:{coverage:{complete},standardTotal:total,inputHash:"hash"}});
 stub.allocator.mockResolvedValue(result(false,true,100));expect(await currentSupplierCommercialPreview(tx,org,enquiryId)).toBeNull();
 stub.allocator.mockResolvedValue(result(true,false,null));expect(await currentSupplierCommercialPreview(tx,org,enquiryId)).toBeNull();
 stub.allocator.mockResolvedValue(result(true,true,100));expect(await currentSupplierCommercialPreview(tx,org,enquiryId)).toEqual({inputHash:"hash",plan:null});expect(stub.allocator).toHaveBeenLastCalledWith(enquiryId,{client:tx,preview:true});
 plan.mockResolvedValue({id:"plan",inputHash:"hash",status:"CANDIDATE"});expect(await currentSupplierCommercialPreview(tx,org,enquiryId)).toEqual({inputHash:"hash",plan:{id:"plan",hash:"hash"}});
 plan.mockResolvedValue({id:"plan",inputHash:"old",status:"CANDIDATE"});expect(await currentSupplierCommercialPreview(tx,org,enquiryId)).toEqual({inputHash:"hash",plan:null});
 plan.mockResolvedValue({id:"plan",inputHash:"hash",status:"RELEASED"});stub.allocator.mockClear();expect(await currentSupplierCommercialPreview(tx,org,enquiryId)).toBeNull();expect(stub.allocator).not.toHaveBeenCalled();expect(create).not.toHaveBeenCalled();
});
it("reprojects the exact same-event current allocation after a lease restart, and never projects stale or already-bound plans",()=>{
 const id="plan",hash="a".repeat(64),sourceVersion="b".repeat(64),eventId="supplier-event",currentPlan={id,hash},input={eventId,sourceVersion,receiptPlan:{id,hash},currentPlan,hasCurrentOffers:true};
 expect(currentSupplierDraftPlanPacket(input)).toEqual({eventId,sourceVersion,planId:id,inputHash:hash});
 // No ephemeral response or prior model history is required; only the exact
 // current preview and durable same-event receipt can yield the packet.
 expect(currentSupplierDraftPlanPacket({...input,receiptPlan:undefined})).toBeNull();
 expect(currentSupplierDraftPlanPacket({...input,receiptPlan:{id,hash:"c".repeat(64)}})).toBeNull();
 expect(currentSupplierDraftPlanPacket({...input,currentPlan:{id:"new-plan",hash}})).toBeNull();
 expect(currentSupplierDraftPlanPacket({...input,currentPlan:null})).toBeNull();
 expect(currentSupplierDraftPlanPacket({...input,hasCurrentOffers:false})).toBeNull();
 expect(currentSupplierDraftPlanPacket({...input,boundQuote:"already-bound"})).toBeNull();
});
it("requires exact clarification history and sent provider ledger before hiding old incomplete source read",async()=>{
 const v="a".repeat(64),original={id:"event",kind:"PROCUREMENT_AGENT_REPLY",decisionJson:JSON.stringify({sourceVersion:v,threadId,replyId,requestId:"rfq"})};
 const history=[{event:"event",version:v,action:"ask_supplier_clarification",ok:true,code:"NONBINDING_SUPPLIER_CLARIFICATION_RECORDED",refs:["sent"]}];
 const sent={id:"sent",sentAt:new Date(),providerMessageId:"provider",providerThreadId:"providerThread",outboundMessageId:"out",senderAddress:"proc@fixture.test",recipient:"supplier@fixture.test",operationKey:"op",decisionJson:JSON.stringify({agentEventId:"event",nativeClarification:{eventId:"event",sourceVersion:v,initialId:"rfq"},quotedLineNos:[2]})};
 const ledger=vi.fn().mockResolvedValue({id:"out"}),message=vi.fn().mockResolvedValue(sent),tx={sourcingMessage:{findFirst:message},outboundMessage:{findFirst:ledger},supplierThread:{findFirst:vi.fn().mockResolvedValue({supplierId:"supplier",lines:[{lineNo:2,enquiryItemId:"line"}]})},sourcingOfferVersion:{findFirst:vi.fn().mockResolvedValue(null)}} as unknown as Prisma.TransactionClient;
 expect(await clarificationSent(tx,org,enquiryId,original,history)).toBe(true);expect(await clarificationCoversUnverifiedEvent(tx,org,enquiryId,original,history,["line"])).toBe(true);expect(await clarificationCoversUnverifiedEvent(tx,org,enquiryId,original,history,["line","other"])).toBe(false);expect(await clarificationCoversUnverifiedEvent(tx,org,enquiryId,{...original,decisionJson:JSON.stringify({...JSON.parse(original.decisionJson),proofDigest:"firm"})},history,["line"])).toBe(false);expect(ledger.mock.calls[0][0].where).toMatchObject({organizationId:org,relatedId:enquiryId,status:"SENT",providerMessageId:"provider"});
 expect(await clarificationSent(tx,org,enquiryId,original,[])).toBe(false);ledger.mockResolvedValue(null);expect(await clarificationSent(tx,org,enquiryId,original,history)).toBe(false);ledger.mockResolvedValue({id:"out"});message.mockResolvedValue({...sent,providerMessageId:null});expect(await clarificationSent(tx,org,enquiryId,original,history)).toBe(false);
});
it("preserves the exact redacted authored buyer source and issued quote in the proven-read packet",()=>{
 const s={s:{hash:"source",directQuoteParent:true,purchaseDocument:{filename:"PO.pdf",textDigest:"doc-hash"}},event:{body:"Accept as issued. Contact buyer@fixture.test"},purchaseDocument:{filename:"PO.pdf",textDigest:"doc-hash",text:"PO number 17 contact buyer@fixture.test"},q:{quoteNumber:"QT-1",version:2,currency:"AED",paymentTerms:"NET 30",deliveryTerms:"delivery",deliveryAddress:"warehouse",taxAmount:0,items:[{description:"washer",quantity:2,unit:"pcs",unitPrice:3}]}} as unknown as Parameters<typeof currentBuyerSourcePacket>[0];
 const p=currentBuyerSourcePacket(s);expect(p).toMatchObject({sourceVersion:"source",directQuoteParent:true,exactIssuedQuoteContext:true,body:"Accept as issued. Contact [contact withheld]",purchaseDocument:{sourceDigest:"doc-hash",text:"PO number 17 contact [contact withheld]"},quote:{number:"QT-1",version:2,lines:[{ref:"QT-ITEM-1",description:"washer",quantity:2,unit:"pcs",unitPrice:3}]}});expect(JSON.stringify(p)).not.toContain("buyer@fixture.test");
});
