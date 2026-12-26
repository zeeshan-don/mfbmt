import {createHash} from "node:crypto";
import type {Prisma} from "@prisma/client";
import {describe,expect,it,vi} from "vitest";
import {parkForBoundCustomerQuote,type WaitProof} from "../src/lib/procurement/caseWait";
import {quotationContentHash} from "../src/lib/commercial/approvalBinding";
import type {CaseFrame} from "../src/lib/procurement/casePlanner";
const guarded=vi.hoisted(()=>vi.fn());
vi.mock("../src/lib/procurement/partnerQuote",()=>({partnerQuoteBlock:guarded}));
const org="tenant-a",enquiry="case-a",version="request-v",event="supplier-event",sourceVersion="a".repeat(64),qid="quote-id",aid="approval-id",sender="sales@fixture.test",recipient="buyer@fixture.test",attachmentHash="b".repeat(64),digest=(parts:unknown)=>createHash("sha256").update(JSON.stringify(parts)).digest("hex");
function fixture(){
 const deadline=new Date(Date.now()+86400000);
 const q={id:qid,organizationId:org,enquiryId:enquiry,quoteNumber:"QT-1",version:1,customerName:"Buyer",customerEmail:recipient,customerPhone:null,currency:"AED",subtotal:174,taxAmount:0,total:174,internalCostTotal:145,paymentTerms:"NET 30",deliveryTerms:"One shipment",deliveryAddress:"Warehouse",validityDate:deadline,notes:null,status:"AWAITING_APPROVAL",sentAt:null,items:[{description:"Valve",specs:null,quantity:10,unit:"pcs",unitPrice:17.4,lineTotal:174,leadTimeDays:3,certification:null,countryOfOrigin:null}]};
 const a={contentHash:quotationContentHash({quotation:q,recipient,sender,mailboxRole:"SALES",attachmentHash}),documentVersion:"v1",boundRecipient:recipient,boundSender:sender,expiresAt:deadline,payloadJson:JSON.stringify({attachmentSha256:attachmentHash})};
 const marker={org,enquiryId:enquiry,quoteId:qid,eventId:event,boxId:"sales-box",buyer:recipient},bound={sourceVersion,boundQuote:qid,approvalId:aid};
 const sources=[{id:event,kind:"PROCUREMENT_AGENT_REPLY",decisionJson:JSON.stringify({sourceVersion})}];
 const tx={customerQuotation:{findFirst:vi.fn(async()=>q)},approval:{findFirst:vi.fn(async()=>a)},appSetting:{findUnique:vi.fn(async()=>null),count:vi.fn(async()=>0),findFirst:vi.fn(async(v:{where:{key:string}})=>({value:JSON.stringify(v.where.key.startsWith("procurement.partner.quote")?marker:bound)}))},sourcingMessage:{findMany:vi.fn(async()=>sources)},mailboxConnection:{findFirst:vi.fn(async()=>({id:"sales-box"}))}};
 const proof:WaitProof={wakeOn:"OWNER_DECISION_RECORDED",dependencyId:"dep_"+digest([org,enquiry,version,"OWNER_DECISION_RECORDED",aid+":"+a.contentHash,null]).slice(0,24)};
 const frame:CaseFrame={revision:1,events:[],operations:[{eventId:"request",effect:"read",spec:{type:"function",name:"read_request",description:"read",strict:true,parameters:{}}}],facts:{},waits:[proof]};
 const state={held:false,last:"CUSTOMER_DRAFT_BOUND_FOR_OWNER",history:[{event,version:sourceVersion,action:"prepare_customer_quotation",code:"CUSTOMER_DRAFT_BOUND_FOR_OWNER",ok:true,refs:[qid,aid]}]};
 guarded.mockReset();guarded.mockResolvedValue(null);
 const park=(complete=true)=>parkForBoundCustomerQuote(tx as unknown as Prisma.TransactionClient,org,enquiry,version,frame,state,complete);
 return {park,frame,state,proof,q,a,marker,bound,sources,tx};
}
describe("newly bound customer quotation parks only on exact immutable current owner dependency",()=>{
 it("parks after fresh same-case verified binding without another model or write",async()=>{
  const f=fixture();expect(await f.park()).toBe(true);expect(f.frame.operations).toEqual([]);expect(f.frame.waits).toEqual([f.proof]);expect(f.frame.facts.pendingOwnerApproval).toEqual({status:"PENDING",next:"WAIT_FOR_OWNER_DECISION",dependencies:[f.proof.dependencyId]});
  expect(guarded).toHaveBeenCalledWith(expect.anything(),org,enquiry,qid);
  expect(f.tx.customerQuotation.findFirst).toHaveBeenCalledWith(expect.objectContaining({where:{id:qid,organizationId:org,enquiryId:enquiry,status:"AWAITING_APPROVAL",sentAt:null}}));
  expect(f.tx.approval.findFirst).toHaveBeenCalledWith(expect.objectContaining({where:expect.objectContaining({id:aid,organizationId:org,enquiryId:enquiry,entityId:qid,status:"PENDING",invalidatedAt:null})}));
 });
 it.each(["held","failed","incomplete","other-tool","unprocessed-reply","new-buyer","scope","source","changed-content","expired","stale-proof","revoked","incomplete-offer"] as const)("does not auto-park %s",async mode=>{
  const f=fixture();
  if(mode==="held")f.state.held=true;
  if(mode==="failed")f.state.history[0].ok=false;
  if(mode==="other-tool")f.frame.operations.push({eventId:"supplier-new",effect:"read",spec:{type:"function",name:"read_supplier_reply",description:"new",strict:true,parameters:{}}});
  if(mode==="unprocessed-reply"||mode==="new-buyer")f.sources.push({id:"new-event",kind:mode==="new-buyer"?"PROCUREMENT_AGENT_BUYER":"PROCUREMENT_AGENT_REPLY",decisionJson:JSON.stringify({sourceVersion:"c".repeat(64)})});
  if(mode==="scope")f.marker.org="foreign";
  if(mode==="source")f.bound.sourceVersion="c".repeat(64);
  if(mode==="changed-content")f.q.total=175;
  if(mode==="expired")f.a.expiresAt=new Date(Date.now()-1000);
  if(mode==="stale-proof")f.frame.waits=[{...f.proof,dependencyId:"wrong-proof"}];
  if(mode==="revoked")guarded.mockResolvedValue("Changed current commercial authority");
  if(mode==="incomplete-offer")f.frame.facts.supplierOfferProgress=[{pending:[1]}];
  const before=f.frame.operations.length;expect(await f.park(mode!=="incomplete")).toBe(false);expect(f.frame.operations).toHaveLength(before);expect(f.frame.facts.pendingOwnerApproval).toBeUndefined();
 });
});
