import { randomUUID, createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { db, rawDb } from "../src/lib/db";
import { runWithTenant } from "../src/lib/tenant";
import { saveMailboxConnection } from "../src/lib/email/mailboxes";
import { syncEmailIntake } from "../src/lib/email/sync";
import { runNextJob } from "../src/lib/workflow/process";
import { getOwnerWorkQueue } from "../src/lib/workflow/ownerWorkQueue";
import { getRecordedTransportMessages, resetRecordedTransportMessages } from "../src/lib/unattended/transport";
import * as poReader from "../src/lib/ai/customerPo";
import { awaitingCompleteBuyerAcceptance } from "../src/lib/orders/customerAcceptance";
import { assertIsolatedTestEnvironment } from "./acceptance/argus-flow";

const buyer = "buyer@buyer-revision.test", sales = "sales@buyer-revision.test", procurement = "procurement@buyer-revision.test";
const thread = "quote-scope-thread", parent = "<issued-quote@buyer-revision.test>";
const quoteNumber = "QT-SCOPE-872", token = "SCOPEFIXTURE872";
const one = "M12 steel hex bolt 60 mm zinc plated";
const two = "DN50 stainless gate valve Class 150";
const known = [{ d:one, n:10, p:5 }, { d:two, n:5, p:100 }];
type Fixture = { id:string; po:string; lines:typeof known; total:number; condition:string };
const samples:Fixture[] = [
 { id:"partial-a",po:"PO-QA-PART-101",lines:[known[0]],total:50,condition:"We accept the first line only. Do not order the gate valve." },
 { id:"quantity-b",po:"PO-QA-QTY-102",lines:[{...known[0],n:12},known[1]],total:560,condition:"Please proceed with the revised quantities below; all unit prices are unchanged." },
 { id:"exact-c",po:"PO-QA-EXACT-103",lines:known,total:550,condition:"We accept both lines of the original quotation as issued." },
];
const body=(x:Fixture)=>["Purchase Order: "+x.po,"Quotation: "+quoteNumber,x.condition,
  ...x.lines.flatMap(l=>["Item: "+l.d,"Quantity: "+l.n+" pcs","Unit price delivered: AED "+l.p.toFixed(2),"Line total: AED "+(l.n*l.p).toFixed(2)]),
  "VAT amount: AED 0.00","Grand total: AED "+x.total.toFixed(2)].join("\n");
const hash=(s:string)=>createHash("sha256").update(s).digest("hex");
const mid=(a:Fixture)=>"<"+a.id+"@buyer-revision.test>";
const scope=(id:string)=>({organizationId:id,source:"test" as const});
type Difference = {code:string;severity:string;quotationItemId:string;quoted:unknown;requested:unknown};
type Comparison = {blocking:Difference[];warnings:Difference[];confirmationReceipt?:unknown};

it.runIf(process.env.ARGUS_QA_BUYER_SCOPE==="1")("keeps a genuine partial acceptance and changed count separate from an unchanged two-line customer quotation",async()=>{
 assertIsolatedTestEnvironment();
 const path=process.env.ARGUS_INTEGRATION_RECEIPT_DIR;expect(path).toBeTruthy();expect(process.env.ARGUS_TRANSPORT).toBe("recording");
 const now=Date.now(), start=new Date(now-120_000);
 const graph="https://graph.microsoft.com",base="/v1.0/me/",route="mailFolders/inbox/messages/delta";
 const cursor=(role:string,round:number)=>graph+base+route+"?fixture="+role+"-"+round;
 const outside:string[]=[],calls:string[]=[],results:unknown[]=[];
 let current=0,round=1;
 const save=(extra:object={})=>writeFileSync(join(path!,"buyer-scope-receipt.json"),JSON.stringify({sha:process.env.ARGUS_INTEGRATION_SHA,
  source:"One preissued two-line synthetic quotation. Native Graph Sales and worker budget are real app paths; buyer PO extraction is an offline source-reading double.",results,calls,outside,...extra},null,2));
 const fetchGuard=vi.spyOn(globalThis,"fetch").mockImplementation(async(input,init)=>{
   const u=new URL(typeof input==="string"||input instanceof URL?input.toString():input.url);
   const token=new Headers(init?.headers).get("Authorization"), role=token==="Bearer fixture-qa-sales"?"SALES":token==="Bearer fixture-qa-proc"?"PROCUREMENT":null;
   if(!role||u.origin!==graph||u.pathname!==base+route||(init?.method??"GET")!=="GET"){
     outside.push(u.origin+u.pathname);throw Error("Provider network is not authorized.");
   }
   calls.push(role+":"+round);
   const x=samples[current];
   const item={ id:x.id,conversationId:thread,internetMessageId:mid(x),
     subject:"Re: Quotation "+quoteNumber+" [QTN-"+tokenForSubject()+"] - "+x.po,
     from:{emailAddress:{address:buyer,name:"Synthetic Buyer"}},toRecipients:[{emailAddress:{address:sales}}],
     receivedDateTime:new Date(now-30_000+current*1000).toISOString(),hasAttachments:false,
     body:{contentType:"text",content:body(x)},internetMessageHeaders:[{name:"In-Reply-To",value:parent}]};
   return Response.json({value:role==="SALES"?[item]:[],"@odata.deltaLink":cursor(role,round)});
 });
 const tokenForSubject=()=>token;
 const extract=vi.spyOn(poReader,"extractCustomerPurchaseOrder").mockImplementation(async p=>{
   const text=p.body, po=text.match(/^Purchase Order: (PO-QA-[A-Z]+-\d+)$/m)?.[1];
   const lines=[...text.matchAll(/^Item: (.+)\nQuantity: (\d+) pcs\nUnit price delivered: AED (\d+\.\d\d)\nLine total: AED (\d+\.\d\d)$/gm)].map(m=>({
    description:m[1],quantity:Number(m[2]),unit:"pcs",unit_price:Number(m[3]),line_total:Number(m[4]),
    evidence:[{source:"Current email body",locator:"literal PO line",quote:m[0]}],
   }));
   if(!po||!lines.length)return {status:"FAILED",error:"Native fixture did not have explicit/current source rows."};
   return {status:"OK",data:poReader.CustomerPurchaseOrderSchema.parse({is_purchase_order:true,po_number:po,currency:"AED",tax_amount:0,confidence:1,lines})};
 });
 try{
  resetRecordedTransportMessages();
  const tenant=await rawDb.organization.create({data:{name:"Fixture Sales Buyer Scope",slug:"buyer-scope-"+randomUUID(),country:"AE",defaultCurrency:"AED",taxEnabled:false}});
  await runWithTenant(scope(tenant.id),async()=>{
   await db.user.create({data:{email:"owner@buyer-revision.test",name:"Fixture Owner",passwordHash:"not-used",role:"OWNER",isActive:true}});
   const cust=await db.customer.create({data:{name:"Synthetic Buyer",email:buyer}});
   // A genuinely established Sales customer, not an unclassified first-contact sender.
   await db.contact.create({data:{name:cust.name,email:buyer,kind:"CUSTOMER"}});
   const req=await db.enquiry.create({data:{publicRef:"ENQ-SCOPE-872",channel:"EMAIL",customerId:cust.id,customerName:cust.name,customerEmail:buyer,
      classification:"RFQ",rawText:"Please quote 10 pcs "+one+" and 5 pcs "+two+".",status:"QUOTED",currency:"AED"}});
   await db.sourcingPolicy.create({data:{organizationId:tenant.id,commercialWorkflow:"OWNER_APPROVAL",outreachEnabled:false,
      pausedAt:null,sourcingMode:"COMPANY_ROUNDS",customerQuotingEnabled:false,purchasingEnabled:false}});
   const quotation=await db.customerQuotation.create({data:{enquiryId:req.id,customerId:cust.id,quoteNumber,version:1,customerName:cust.name,
      customerEmail:buyer,currency:"AED",subtotal:550,taxAmount:0,total:550,status:"SENT",sentAt:start,sentTo:buyer,sentChannel:"EMAIL",
      providerThreadId:thread,providerMessageId:parent,correlationToken:token,validityDate:new Date(now+86400_000),
      items:{create:known.map(l=>({description:l.d,quantity:l.n,unit:"pcs",unitPrice:l.p,lineTotal:l.n*l.p,priceStatus:"PRICED"}))}}});
   const snapshot=async()=>{
    const z=await db.customerQuotation.findUniqueOrThrow({where:{id:quotation.id},include:{items:{orderBy:{id:"asc"}}}});
    return {status:z.status,version:z.version,total:Number(z.total),sentAt:z.sentAt,providerMessageId:z.providerMessageId,
      lines:z.items.map(l=>({id:l.id,description:l.description,quantity:Number(l.quantity),unit:l.unit,price:Number(l.unitPrice),amount:Number(l.lineTotal)})).sort((a,b)=>a.description.localeCompare(b.description)),
      buyerSource:(await db.enquiry.findUniqueOrThrow({where:{id:req.id},select:{rawText:true}})).rawText};
   };
   const initial=await snapshot();
   expect(initial.lines.map(l=>[l.description,l.quantity,l.price])).toEqual([[two,5,100],[one,10,5]]);
   for(const [role,address,accessToken] of [["SALES",sales,"fixture-qa-sales"],["PROCUREMENT",procurement,"fixture-qa-proc"]] as const)
    await saveMailboxConnection({role,provider:"MICROSOFT365",address,status:"CONNECTED",
      config:{accountEmail:address,graphUserId:"qa-"+role,deltaLink:cursor(role,0),grantedScopes:["Mail.Read"]},
      secrets:{ACCESS_TOKEN:accessToken,EXPIRES_AT:String(now+3600_000)}});
   const stages=async()=>({
    purchaseOrders:await db.purchaseOrder.count(),salesOrders:await db.salesOrder.count(),
    purchaseApprovals:await db.approval.count({where:{type:"SUPPLIER_PO"}}),commercialOutbound:await db.outboundMessage.count({where:{kind:{not:"NOTIFICATION"}}}),
    recordedNonAlert:getRecordedTransportMessages().filter(r=>r.kind!=="NOTIFICATION").length,
    ownerTasks:(await getOwnerWorkQueue({limit:50})).items.map(a=>a.kind),
    customerNotices:await db.notification.findMany({select:{type:true,title:true,body:true,link:true}}),
   });
   for(const [index,sample] of samples.entries()){
    current=index;
    const polled=await syncEmailIntake({trigger:"poll"});expect(polled,polled.detail).toMatchObject({ok:true});
    const result=await runNextJob("qa-buyer-scope-worker",{organizationId:tenant.id,types:["SOURCING_ENQUIRY"]});
    save({initial,latest:{case:sample.id,polled,result,reviews:await db.customerAcceptanceReview.findMany({select:{externalMessageId:true,status:true}}),jobs:await db.backgroundJob.findMany({select:{type:true,idempotencyKey:true,status:true,runAfter:true}})}});
    expect(result, JSON.stringify({polled,calls,case:sample.id})).toMatchObject(index===2?{ran:true,outcome:"completed"}:{ran:false,outcome:"none"});
    const r=await db.customerAcceptanceReview.findFirstOrThrow({where:{externalMessageId:mid(sample)}});
    const comparison=JSON.parse(r.comparisonJson) as Comparison, active=await stages();
    const kept=await snapshot();
    const roundEvidence={fixture:sample.id,id:r.id,receipt:r.receivedAt,expectedBodyHash:hash(body(sample)),savedBodyHash:hash(r.bodySummary??""),
      provider:r.provider,role:r.mailboxRole,status:r.status,customerPoNumber:r.customerPoNumber,linkedQuotation:r.quotationId,salesOrderId:r.salesOrderId,comparison,active,
      sourceUnchanged:kept.lines&&JSON.stringify(kept.lines)===JSON.stringify(initial.lines)&&kept.buyerSource===initial.buyerSource,worker:result};
    results.push(roundEvidence);save({initial});
    expect(r.quotationId).toBe(quotation.id);expect(r.quotationVersion).toBe(1);expect(r.customerPoNumber).toBe(sample.po);
    expect(r.fromAddress).toBe(buyer);expect(r.provider).toBe("MICROSOFT365");expect(r.mailboxRole).toBe("SALES");
    expect(r.bodySummary).toBe(body(sample));expect(roundEvidence.sourceUnchanged).toBe(true);expect(kept.total).toBe(550);expect(kept.version).toBe(1);expect(kept.providerMessageId).toBe(parent);
    expect(active.ownerTasks).not.toContain("ENQUIRY_REVIEW");expect(active.customerNotices.every(n=>n.type!=="ENQUIRY_REVIEW")).toBe(true);
    expect([active.purchaseOrders,active.purchaseApprovals,active.commercialOutbound,active.recordedNonAlert]).toEqual([0,0,0,0]);
    if(index<2){
      expect(r.status).toBe(awaitingCompleteBuyerAcceptance);expect(r.salesOrderId).toBeNull();
      expect(active.ownerTasks).not.toContain("CUSTOMER_ACCEPTANCE");
      expect(active.customerNotices.some(x=>x.link==="/orders/acceptance/"+r.id)).toBe(false);
      expect(JSON.parse(r.comparisonJson).buyerScopeDisposition).toBe("INCOMPLETE_QUOTATION_ACCEPTANCE");expect(active.salesOrders).toBe(0);expect(kept.status).toBe("SENT");
      const hit=initial.lines.find(l=>l.description===(index===0?two:one))!;
      if(index===0){
       expect(comparison.blocking).toEqual([]);
       expect(comparison.warnings).toContainEqual(expect.objectContaining({code:"MISSING_LINE",quotationItemId:hit.id,quoted:5,requested:0}));

      }else{
       expect(comparison.blocking).toContainEqual(expect.objectContaining({code:"QUANTITY",quotationItemId:hit.id,quoted:10,requested:12}));
       expect(comparison.warnings).not.toContainEqual(expect.objectContaining({code:"MISSING_LINE"}));
      }
      expect(comparison.confirmationReceipt).toBeUndefined();
    }else{
      expect([comparison.blocking,comparison.warnings]).toEqual([[],[]]);expect(r.status).toBe("CONVERTED");expect(active.salesOrders).toBe(1);
      const order=await db.salesOrder.findUniqueOrThrow({where:{id:r.salesOrderId!},include:{lines:true}});
      expect(order.lines.map(l=>[l.description,Number(l.quantity),Number(l.unitPrice)]).sort()).toEqual(known.map(l=>[l.d,l.n,l.p]).sort());
      expect(Number(order.total)).toBe(550);
    }
    const count=await db.customerAcceptanceReview.count();const jobsBefore=await db.backgroundJob.count();const before=await stages();round+=1;
    const replay=await syncEmailIntake({trigger:"poll"});expect(replay,replay.detail).toMatchObject({ok:true,processed:0});
    expect(await db.customerAcceptanceReview.count()).toBe(count);expect(await db.backgroundJob.count()).toBe(jobsBefore);expect(await stages()).toEqual(before);round+=1;
   }
   expect(outside).toEqual([]);expect(extract).toHaveBeenCalledTimes(3);
   save({initial,final:await stages()});
  });
 }finally{fetchGuard.mockRestore();extract.mockRestore();resetRecordedTransportMessages();}
},120000);

