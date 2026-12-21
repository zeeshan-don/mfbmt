import { expect } from "vitest";
import { db } from "../../src/lib/db";
import { runNextJob } from "../../src/lib/workflow/process";
import { lineBlock } from "../fixtures/argus-unattended";
import { getRecordedTransportMessages } from "../../src/lib/unattended/transport";

export async function exerciseNativeReceiptAudit(input:{
  id:string; lineId:string; org:string; vendor:string; description:string; subject:string; thread:string; parent:string;
  mail:(msg:{id:string;from:string;subject:string;thread:string;parent:string;body:string;nativeDate?:number})=>Promise<unknown>;
  wrongSales:(msg:{id:string;from:string;subject:string;thread:string;parent:string;body:string;nativeDate?:number})=>Promise<unknown>;
}) {
 const e=input.id, future=new Date(Date.now()+14*86400000).toISOString().slice(0,10);
 const baseline=await db.sourcingMessage.findFirstOrThrow({where:{enquiryId:e,kind:"RFQ_INITIAL",status:"SENT"}});
 const pre=baseline.sentAt!.getTime()-60_000;
 const quota=(price:number,lineNo=1)=>"Dear Procurement,\nCurrency: AED. All prices delivered.\nOffer validity: "+future+"\n"+
  lineBlock({lineNo,sku:"SYN-B16-70",description:input.description,price,quantity:2,availability:3,leadText:"2 days",validity:future});
 const msg=(name:string,body:string,date?:number)=>({id:"mixed-reply-"+name,from:input.vendor,subject:input.subject,thread:input.thread,parent:input.parent,body,nativeDate:date});
 const drain=async()=>{for(let i=0;i<10;i++){const j=await runNextJob("receipt-audit",{organizationId:input.org,types:["SOURCING_ENQUIRY"]});if(!j.ran)break;expect(j.outcome).toBe("completed");}};
 const pricing=()=>db.customerQuotation.count({where:{enquiryId:e}});
 const current=()=>db.sourcingOfferVersion.findMany({where:{enquiryId:e,status:"VALID",eligible:true}});
 const w=await input.wrongSales({...msg("wrong-sales",quota(0.5)),id:"mixed-sales-wrong-inbox",subject:"Standalone quotation, no RFQ reference",thread:"vendor-sales-unrelated",parent:""});
 expect(w).toMatchObject({ok:true});await drain();
 expect(await pricing()).toBe(0);expect(await current()).toHaveLength(0);
 const quarantined=await db.auditLog.findFirst({where:{action:"email.wrong_inbox_quarantined",entityId:"<mixed-sales-wrong-inbox@mixed.example>"}});
 expect(quarantined).not.toBeNull();
 const linkedWrong=await input.wrongSales({...msg("linked-sales",quota(0.65)),id:"mixed-sales-linked-inbox"});
 expect(linkedWrong).toMatchObject({ok:true});await drain();
 expect(await pricing()).toBe(0);expect(await current()).toHaveLength(0);
 const miss=await input.mail(msg("unexpected-line",quota(0.55,22)));expect(miss).toMatchObject({ok:true});await drain();
 expect(await pricing()).toBe(0);expect(await current()).toHaveLength(0);
 const stale=await input.mail(msg("older-provider",quota(1.05),pre));expect(stale).toMatchObject({ok:true});await drain();
 expect(await current(),"a real native provider date before the sent RFQ must never authorize current pricing").toHaveLength(0);
 expect(await pricing()).toBe(0);
 const post=await input.mail(msg("true-response",quota(7.25)));expect(post).toMatchObject({ok:true});await drain();
 const [good]=await current();expect(Number(good.unitPrice)).toBe(7.25);expect(good.enquiryItemId).toBe(input.lineId);
 expect(await pricing()).toBe(1);
 const memory=await db.supplierPriceHistory.count({where:{enquiryId:e}});
 const previous=await input.mail(msg("delayed-previous",quota(0.90),good.receivedAt.getTime()-1));expect(previous).toMatchObject({ok:true});await drain();
 expect((await current()).map(v=>v.id)).toEqual([good.id]);
 expect(await db.supplierPriceHistory.count({where:{enquiryId:e}})).toBe(memory);
 expect(await pricing()).toBe(1);
 expect(await db.purchaseOrder.count()).toBe(0);
 expect(getRecordedTransportMessages().every(r=>r.simulated&&r.mailboxRole==="PROCUREMENT")).toBe(true);
}
