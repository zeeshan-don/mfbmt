import {randomUUID} from "node:crypto";
import {expect,it,vi} from "vitest";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {runNextJob} from "../src/lib/workflow/process";
import {RETIRED_PROCUREMENT_REASON} from "../src/lib/procurement/retiredWorkflow";
const h=vi.hoisted(()=>({actor:null as null|{id:string;name:string;role:"OWNER"|"STAFF";organizationId:string;permissions:string[]},permission:vi.fn()}));
vi.mock("@/lib/auth",()=>({requireUser:async()=>{if(!h.actor)throw Error("Unauthenticated");return h.actor;},requirePermission:async(permission:string)=>{h.permission(permission);if(!h.actor||h.actor.role!=="OWNER"&&!h.actor.permissions.includes(permission))throw Error("Not authorized");return h.actor;}}));
vi.mock("next/cache",()=>({revalidatePath:()=>{}}));
import {recordBuyerOfferAction,confirmBuyerOfferAction,recordDecisionAction} from "../src/app/actions/procurementReview";

it("retains a permitted manual evidence note and historical explicit decisions without reviving retired review/confirmation or delivery",async()=>{
 expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const org=(await rawDb.organization.create({data:{name:"Retained offer fixture",slug:"retained-note-"+randomUUID()}})).id;
 const foreign=(await rawDb.organization.create({data:{name:"Other fixture",slug:"foreign-note-"+randomUUID()}})).id;
 const fetch=vi.spyOn(globalThis,"fetch").mockImplementation(async()=>{throw Error("No network allowed");});
 try{await runWithTenant({organizationId:org,source:"test"},async()=>{
  const owner=await db.user.create({data:{name:"Fixture owner",email:randomUUID()+"@fixture.test",role:"OWNER",passwordHash:"fixture",isActive:true}}),
   reviewer=await db.user.create({data:{name:"Fixture reviewer",email:randomUUID()+"@fixture.test",role:"STAFF",passwordHash:"fixture",isActive:true}});
  const supplier=await db.supplier.create({data:{name:"Original supplier",email:"original@vendor.test",status:"ACTIVE",identityStatus:"VERIFIED"}});
  const independent=await db.supplier.create({data:{name:"Independent vendor",email:"independent@vendor.test",status:"ACTIVE",identityStatus:"VERIFIED"}});
  const enquiry=await db.enquiry.create({data:{publicRef:"OLD-"+randomUUID(),channel:"EMAIL",rawText:"Historical request",currency:"AED",status:"SOURCING"}});
  const otherEnquiry=await runWithTenant({organizationId:foreign,source:"test"},()=>db.enquiry.create({data:{publicRef:"FOREIGN-"+randomUUID(),channel:"EMAIL",rawText:"Other request",status:"SOURCING"}}));
  const item=await db.enquiryItem.create({data:{enquiryId:enquiry.id,description:"Ball valve 2 inch SS316",category:"Valves",quantity:10,unit:"PCS",reviewStatus:"CONFIRMED",quantityToSource:10}});
  // Explicitly enable the old verbal policy, without an unattended sourcing policy.
  // The formerly reachable service would have made a draft and an approval here.
  await db.appSetting.create({data:{key:"procurement.automation",value:JSON.stringify({autoVerbalConfirmation:true,autoIndependentOutreach:true,autoCounteroffer:true})}});
  const historicBuyer=await db.buyerOffer.create({data:{enquiryId:enquiry.id,enquiryItemId:item.id,supplierId:supplier.id,supplierName:supplier.name,scope:item.description,quantity:10,quantityUnit:"PCS",price:100,currency:"AED",termsJson:JSON.stringify({priceBasis:"DELIVERED",paymentTerms:"30 days"}),status:"RECORDED"}});
  const historicIndependent=await db.supplierOffer.create({data:{enquiryItemId:item.id,supplierId:independent.id,supplierName:independent.name,productTitle:item.description,matchStatus:"EXACT",currency:"AED",unitPrice:90,quantityAvailable:10,procurementQuantity:10,sourceType:"SUPPLIER_QUOTE",offerSource:"INDEPENDENT",verificationStatus:"VERIFIED",isEligible:true,paymentTerms:"30 days",evidenceJson:JSON.stringify({priceBasis:"DELIVERED"}),validityDate:new Date(Date.now()+3600000)}});
  // Pre-cutover stored comparison and package; no legacy orchestration invoked to construct them.
  const cmp=await db.priceComparison.create({data:{enquiryId:enquiry.id,enquiryItemId:item.id,buyerOfferId:historicBuyer.id,independentOfferId:historicIndependent.id,status:"COMPARABLE",differenceJson:JSON.stringify({difference:-10,currency:"AED"}),missingJson:"[]",differencesJson:"[]"}});
  const pkg=await db.decisionPackage.create({data:{enquiryId:enquiry.id,comparisonId:cmp.id,status:"PENDING",snapshotJson:JSON.stringify({buyerOfferId:historicBuyer.id,buyerOfferVersion:historicBuyer.version,independentOfferId:historicIndependent.id,independentOfferVersion:historicIndependent.version,comparisonUpdatedAt:cmp.updatedAt.toISOString()})}});
  const historicQuote=await db.supplierQuote.create({data:{supplierId:supplier.id,enquiryItemId:item.id,token:randomUUID(),status:"RESPONDED",kind:"VERBAL_CONFIRMATION",expiresAt:new Date(Date.now()+3600000)}});
  const historicVerbal=await db.buyerOffer.create({data:{enquiryId:enquiry.id,enquiryItemId:item.id,supplierName:supplier.name,status:"AWAITING_CONFIRMATION",awaitingConfirmation:true,source:"VERBAL",evidenceJson:JSON.stringify({supplierQuoteId:historicQuote.id})}});
  const form=new FormData();form.set("enquiryId",enquiry.id);form.set("supplierName",supplier.name);form.set("scope",item.description);form.set("price","99");form.set("currency","AED");form.set("quantity","10");form.set("quantityUnit","PCS");form.set("priceBasis","DELIVERED");form.set("verbal","on");form.set("evidence","Reviewer heard the supplier's verbal price");form.set("source","EMAIL");form.set("manualRecordedBy",owner.id);
  const confirm=(id:string)=>{const f=new FormData();f.set("offerId",id);return confirmBuyerOfferAction(f);};
  const decision=new FormData();decision.set("packageId",pkg.id);decision.set("decision","approve");decision.set("reason","Historical recommendation reviewed explicitly.");
  await expect(recordBuyerOfferAction(form)).rejects.toThrow("Not authorized");
  h.actor={id:reviewer.id,name:reviewer.name,role:"STAFF",organizationId:org,permissions:["enquiries.view"]};
  await expect(recordBuyerOfferAction(form)).rejects.toThrow("Not authorized");await expect(confirm(historicVerbal.id)).rejects.toThrow("Not authorized");
  h.actor.permissions.push("enquiries.review");const cross=new FormData();cross.set("enquiryId",otherEnquiry.id);cross.set("supplierName",supplier.name);await expect(recordBuyerOfferAction(cross)).rejects.toThrow("Purchase not found");
  await recordBuyerOfferAction(form);
  const retained=await db.buyerOffer.findFirstOrThrow({where:{source:"VERBAL",price:99}});
  expect(retained).toMatchObject({organizationId:org,enquiryId:enquiry.id,enquiryItemId:item.id,status:"AWAITING_CONFIRMATION",awaitingConfirmation:true,quantity:10,price:99,currency:"AED"});
  expect(JSON.parse(retained.evidenceJson)).toMatchObject({note:"Reviewer heard the supplier's verbal price",manualRecordedBy:{userId:reviewer.id,role:"STAFF"}});
  const retiredJob=await db.backgroundJob.create({data:{organizationId:org,type:"REVIEW_PROCUREMENT",payloadJson:JSON.stringify({enquiryId:enquiry.id,offerId:retained.id}),idempotencyKey:"retired-verbal:"+retained.id,runAfter:new Date(Date.now()-1000)}});
  expect(await runNextJob("retired-verbal",{organizationId:org,types:["REVIEW_PROCUREMENT"]})).toMatchObject({jobId:retiredJob.id,outcome:"parked"});
  expect(await db.backgroundJob.findUniqueOrThrow({where:{id:retiredJob.id}})).toMatchObject({status:"PARKED",progress:RETIRED_PROCUREMENT_REASON});
  await expect(confirm(retained.id)).rejects.toThrow("Linked evidence is required");await confirm(historicVerbal.id);
  expect(await db.buyerOffer.findUniqueOrThrow({where:{id:historicVerbal.id}})).toMatchObject({status:"CONFIRMED",awaitingConfirmation:false,evidenceJson:historicVerbal.evidenceJson});
  await expect(recordDecisionAction(decision)).rejects.toThrow("Not authorized");
  h.actor={id:owner.id,name:owner.name,role:"OWNER",organizationId:org,permissions:[]};
  await recordDecisionAction(decision);const decided=await db.decisionPackage.findUniqueOrThrow({where:{id:pkg.id}});expect(decided).toMatchObject({status:"APPROVED",decidedById:owner.id,decisionReason:"Historical recommendation reviewed explicitly.",snapshotJson:pkg.snapshotJson});
  expect(await db.priceComparison.count()).toBe(1);expect(await db.priceComparison.findUniqueOrThrow({where:{id:cmp.id}})).toEqual(cmp);
  expect(await db.decisionPackage.count()).toBe(1);expect(await db.commercialFinding.count()).toBe(0);
  expect(await db.supplierQuote.count()).toBe(1);expect(await db.supplierQuote.findUniqueOrThrow({where:{id:historicQuote.id}})).toEqual(historicQuote);
  expect(await db.supplierOffer.count()).toBe(1);expect(await db.approval.count()).toBe(0);expect(await db.backgroundJob.count()).toBe(1);expect(await db.backgroundJob.count({where:{status:{not:"PARKED"}}})).toBe(0);expect(await db.customerQuotation.count()).toBe(0);expect(await db.purchaseOrder.count()).toBe(0);expect(await db.outboundMessage.count()).toBe(0);
  expect(h.permission.mock.calls.every(([permission])=>permission==="enquiries.review")).toBe(true);
  console.log("HISTORICAL_REVIEW_NOTE_RECEIPT "+JSON.stringify({manualNote:true,permissionDenied:true,foreignDenied:true,linkedConfirmation:true,ownerHistoricalDecision:true,newLegacyApprovals:0,outbound:0,parkedJobs:1}));
 });expect(fetch).not.toHaveBeenCalled();}finally{h.actor=null;fetch.mockRestore();await rawDb.$disconnect();}
},60000);
