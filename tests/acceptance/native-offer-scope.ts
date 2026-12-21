import { expect,vi } from "vitest";
import * as jobs from "../../src/lib/workflow/jobs";
import { db } from "../../src/lib/db";
import { runUnattendedForEnquiry } from "../../src/lib/unattended/orchestrator";
import { runNextJob } from "../../src/lib/workflow/process";
import { getOwnerWorkQueue } from "../../src/lib/workflow/ownerWorkQueue";
import { lineBlock } from "../fixtures/argus-unattended";

export async function exerciseNativeQuoteScope(input: {
  id: string; lineId: string; org: string; vendor: string; description: string; subject: string; thread: string; parent: string;
  repoll: ()=>Promise<unknown>;
  mail: (message:{id:string;from:string;subject:string;thread:string;parent:string;body:string})=>Promise<unknown>;
}) {
  const {id,lineId,org,vendor,description}=input;
  const expiry=new Date(Date.now()+14*86400000).toISOString().slice(0,10);
  const header="Dear Procurement,\nCurrency: AED. All prices delivered.\nOffer validity: "+expiry+"\n";
  const row=(qty:number,price:number,stock:number)=>lineBlock({lineNo:1,sku:"SYN-B16-70",description,price,quantity:qty,availability:stock,leadText:"2 days",validity:expiry});
  const history="\n\nOn Mon, Nov 2, 2026, <archived@vendor.test> wrote:\n> "+(header+row(3,1.01,3)).replaceAll("\n","\n> ");
  const submit=async(tag:string,from:string,body:string)=>{
    const msg={id:"mixed-reply-"+tag,from,subject:input.subject,thread:input.thread,parent:input.parent,body};
    const externalId="<"+msg.id+"@mixed.example>";
    const key="sourcing-reply:GMAIL:"+externalId;
    if(tag==="current-exact"){
      const enqueue=jobs.enqueueJob;
      let interrupted=false;
      const spy=vi.spyOn(jobs,"enqueueJob").mockImplementation(async(args,client)=>{
        if(!interrupted&&args.idempotencyKey===key){interrupted=true;throw Error("synthetic transient queue failure");}
        return enqueue(args,client);
      });
      try{
        const failed=await input.mail(msg);
        expect(interrupted).toBe(true);expect(failed).toMatchObject({ok:false});
        expect(await db.backgroundJob.count({where:{idempotencyKey:key}})).toBe(0);
        expect(await db.sourcingOfferVersion.count({where:{enquiryId:id,status:"VALID",eligible:true}})).toBe(1);
        expect(await db.customerQuotation.count({where:{enquiryId:id}})).toBe(0);
      }finally{spy.mockRestore();}
      await input.repoll();
    } else await input.mail(msg);
    const queued=await db.backgroundJob.findFirstOrThrow({where:{idempotencyKey:key,type:"SOURCING_ENQUIRY"}});
    expect(queued.status).toBe("QUEUED");
    for(let i=0;i<10;i++){
      const job=await runNextJob("native-offer-scope",{organizationId:org,types:["SOURCING_ENQUIRY"]});
      if (!job.ran) break;
      expect(job.outcome).toBe("completed");
    }
    const done=await db.backgroundJob.findUniqueOrThrow({where:{id:queued.id}});
    expect(done.status).toBe("COMPLETED");expect(done.lastError).toBeNull();
  };
  const noPricing=async(tag:string)=>{
    expect(await db.customerQuotation.count({where:{enquiryId:id}}),tag+" cannot reach customer pricing").toBe(0);
    expect(await db.sourcingOfferVersion.count({where:{enquiryId:id,eligible:true,status:"VALID"}}),tag+" cannot be eligible").toBe(0);
    expect(await db.purchaseOrder.count(),tag+" cannot order").toBe(0);
    const tasks=(await getOwnerWorkQueue({limit:80})).items.filter(t=>t.dealKey.includes(id));
    expect(tasks.map(t=>t.kind).filter(k=>/PRODUCT|EXTRACT|CLARIF|ENQUIRY_REVIEW|OFFER_VERIFICATION|READY_TO_SOURCE/i.test(k)),tag+" needs no owner input").toEqual([]);
  };
  await submit("wrong-current","wrong@unmatched.test",header+row(2,0.50,2));await noPricing("wrong sender");
  await submit("history",vendor,"Thank you for your message."+history);await noPricing("history-only three");
  await submit("current-moq",vendor,header+row(3,3.10,3)+" | MOQ: 3 pcs"+history);await noPricing("MOQ three for demand two");
  await submit("current-pack",vendor,header+row(2,3.20,30)+" | Pack size: 3 pcs");await noPricing("pack three for demand two");
  await submit("current-unit",vendor,header+row(2,3.30,2).replace("2 pcs | AED","2 sets | AED"));await noPricing("set versus piece");
  await submit("current-price-unit",vendor,header+row(2,3.45,2).replace("per pc delivered","per set delivered"));await noPricing("price per set for pieces");
  await submit("current-exact",vendor,header+row(2,7.25,3)+" | MOQ: 1 pcs"+history);
  const current=await db.sourcingOfferVersion.findMany({where:{enquiryId:id,status:"VALID",eligible:true}});
  expect(current).toHaveLength(1);
  expect(current[0]).toMatchObject({enquiryItemId:lineId,matchStatus:"EXACT",currency:"AED",priceBasis:"DELIVERED",quantityAvailable:3,moq:1,leadTimeDays:2});
  expect(Number(current[0].unitPrice)).toBe(7.25);
  expect(current[0].validityDate?.toISOString().slice(0,10)).toBe(expiry);
  expect(JSON.parse(current[0].evidenceJson)).toMatchObject({externalMessageId:"<mixed-reply-current-exact@mixed.example>"});
  const queue=(await getOwnerWorkQueue({limit:80})).items.filter(t=>t.dealKey.includes(id)).map(t=>t.kind);
  expect(queue).toEqual(["CUSTOMER_QUOTATION"]);
  const quote=await db.customerQuotation.findFirstOrThrow({where:{enquiryId:id}});
  expect(quote.status).toBe("AWAITING_APPROVAL");expect(await db.purchaseOrder.count()).toBe(0);
  const pricing=await db.sourcingEvent.findFirstOrThrow({where:{enquiryId:id,type:"customer_quote.awaiting_approval"}});
  expect(JSON.parse(pricing.payloadJson)).toMatchObject({internalPurchasingCost:14.50,recommendedSellingPrice:17.40});
  const before=await db.sourcingOfferVersion.count({where:{enquiryId:id}});
  await runUnattendedForEnquiry(id);
  expect(await db.sourcingOfferVersion.count({where:{enquiryId:id}})).toBe(before);
  expect(await db.customerQuotation.count({where:{enquiryId:id}})).toBe(1);
}
