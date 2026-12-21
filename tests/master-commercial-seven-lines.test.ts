import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { db } from "../src/lib/db";
import { createQuotationDraft } from "../src/lib/workflow/quotations";
const rows = [
  ["SS BOLT 16X70",30,2.8],["SS SELF LOCKING NUT M16",50,1.5],["MS TAPPING BOLT FULL THREAD M20X40",50,1.8],
  ["MS NUT&BOLT 20X70",80,2.4],["MS NUT&BOLT 16X60",50,1.25],["MS NUT&BOLT 12X50",50,.54],["MS NUT&BOLT 18X80",12,2.25],
] as const;
// Stage-D commercial integration only: inputs are synthetic current matched offers;
// intake, dispatch, supplier matching and customer acceptance are tested separately.
let userId: string;
beforeAll(async () => {
  const u=await db.user.create({data:{email:randomUUID()+"@example.test",name:"Synthetic owner",passwordHash:"test",role:"OWNER"}});
  userId=u.id;
  await db.pricingRule.create({data:{scope:"GLOBAL",type:"PERCENT_MARKUP",value:20}});
});
async function staged() {
  const buyerEmail=randomUUID()+"@example.test";
  const enquiry=await db.enquiry.create({data:{publicRef:randomUUID(),channel:"EMAIL",customerName:"Fixture Buyer",customerEmail:buyerEmail,rawText:rows.map(r=>r[0]+"-"+r[1]+"NOS").join("\n"),status:"APPROVED",currency:"AED"}});
  const valid=new Date(Date.now()+3*86400000);
  const offers=[];
  for(const [description,quantity,unitPrice] of rows){
    const item=await db.enquiryItem.create({data:{enquiryId:enquiry.id,description,quantity,unit:"pcs",missingFields:"[]"}});
    const snapshot={landed:{currency:"AED",complete:true,total:quantity*unitPrice,requestedQuantity:quantity,missing:[]},evaluation:{eligible:true,rankable:true}};
    const offer=await db.supplierOffer.create({data:{enquiryItemId:item.id,supplierName:"Synthetic hardware supplier",productTitle:description,unitPrice,currency:"AED",matchStatus:"EXACT",status:"QUOTE_RECEIVED",sourceType:"SUPPLIER_QUOTE",isEligible:true,quantityAvailable:quantity,landedCostJson:JSON.stringify(snapshot),validityDate:valid,leadTimeDays:3}});
    await db.enquiryItem.update({where:{id:item.id},data:{approvedOfferId:offer.id}});
    offers.push({offer,item,snapshot});
  }
  return {id:enquiry.id,offers,valid};
}
async function draft(id:string){const arg={enquiryId:id,userId,actorLabel:"isolated worker",requireCompleteCommercialPricing:true};return createQuotationDraft(arg);}
describe("all active lines before unattended commercial approval",()=>{
 it("writes no owner task for an incomplete basket, then creates one complete seven-line draft once the genuine cost exists", async()=>{
   const {id,offers,valid}=await staged();
   const last=offers[6];
   await db.supplierOffer.update({where:{id:last.offer.id},data:{landedCostJson:"{}"}});
   const r=await draft(id);
   expect(r.ok).toBe(false);
   expect(await db.customerQuotation.count({where:{enquiryId:id}})).toBe(0);
   expect(await db.approval.count({where:{enquiryId:id}})).toBe(0);
   await db.supplierOffer.update({where:{id:last.offer.id},data:{landedCostJson:JSON.stringify(last.snapshot)}});
   const result=await draft(id);expect(result.ok).toBe(true);if(!result.ok)return;
   const q=await db.customerQuotation.findUniqueOrThrow({where:{id:result.quotationId},include:{items:true}});
   expect(q.items).toHaveLength(7);
   expect(q.internalCostTotal).toBeCloseTo(557.5,2);expect(q.subtotal).toBeCloseTo(669.1,2);
   expect(q.status).toBe("AWAITING_APPROVAL");expect(q.validityDate?.getTime()).toBe(valid.getTime());
   expect(q.items.every(x=>x.leadTimeDays===3)).toBe(true);
   expect(await draft(id)).toMatchObject({ok:true,quotationId:q.id});
   expect(await db.approval.count({where:{enquiryId:id}})).toBe(1);
   expect(await db.sourcingMessage.count({where:{enquiryId:id}})).toBe(0);
 });
 it.each(["noCurrency","differentCurrency","ineligible","expired","missingQuantity","partialQuantity","missingLead","deviation"] as const)("never makes a final approval when evidence is %s",async(kind)=>{
   const {id,offers}=await staged();const {offer,snapshot}=offers[2];
   const landed={...snapshot.landed,currency:kind==="noCurrency"?"":kind==="differentCurrency"?"USD":"AED",requestedQuantity:kind==="missingQuantity"?null:kind==="partialQuantity"?49:50};
   await db.supplierOffer.update({where:{id:offer.id},data:{landedCostJson:JSON.stringify({...snapshot,landed}),isEligible:kind!=="ineligible",leadTimeDays:kind==="missingLead"?null:3,matchStatus:kind==="deviation"?"POSSIBLE":"EXACT",validityDate:kind==="expired"?new Date(0):offer.validityDate}});
   expect((await draft(id)).ok).toBe(false); expect(await db.approval.count({where:{enquiryId:id}})).toBe(0);expect(await db.sourcingMessage.count({where:{enquiryId:id}})).toBe(0);
 });
});

