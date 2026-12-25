import {expect,it} from "vitest";
import {createHash,randomUUID} from "node:crypto";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {saveIntegration} from "../src/lib/integrations/store";
import {POST} from "../src/app/api/procurement/email/route";

it("retains only immutable tenant-approved correspondence, never a second commercial chain; conflicts and wrong tenants cannot replace originals", async()=>{
 const token="copy-"+randomUUID(),slug="copy-"+randomUUID(),org=(await rawDb.organization.create({data:{name:"Source Copy Fixture",slug}})).id;
 const from="manual@controlled.invalid",to="supplier@controlled.invalid",now="2026-12-19T12:00:00.000Z",external="graph-copy-"+randomUUID();
 const ctx=<R>(fn:()=>Promise<R>)=>runWithTenant({organizationId:org,source:"test"},fn);
 const {enq,supplier}=await ctx(async()=>{
  await saveIntegration({key:"EMAIL_FORWARDING",status:"CONNECTED",secrets:{forwardingSecret:token},markSuccess:true});
  const enq=await db.enquiry.create({data:{organizationId:org,publicRef:"ENQ-TEST-COPY",channel:"MANUAL",rawText:"test",currency:"AED",status:"SOURCING"}});
  await db.enquiryItem.create({data:{organizationId:org,enquiryId:enq.id,description:"sample fastener",quantity:10,unit:"PCS",quantityToSource:10,reviewStatus:"CONFIRMED"}});
  const supplier=await db.supplier.create({data:{organizationId:org,name:"Verified fixture",email:to,status:"ACTIVE",identityStatus:"VERIFIED"}});
  await db.appSetting.create({data:{organizationId:org,key:"procurement.automation",value:JSON.stringify({autoIndependentOutreach:true,autoCounteroffer:true,autoVerbalConfirmation:true})}});
  return {enq,supplier};
 });
 const body="Please quote 10 sample fasteners. Buyer offer AED 120. Start an independent check.\n"+"fixture text ".repeat(390)+"\nEnd of original.";
 const source={messageId:external,direction:"OUTBOUND",from,to,text:body,subject:"RFQ ENQ-TEST-COPY",enquiryId:enq.id,supplierId:supplier.id,internetMessageId:"<source@controlled.invalid>",threadId:"controlled-thread",receivedAt:now};
 const post=(obj:Record<string,unknown>,access=token,target=slug)=>POST(new Request("http://localhost/api/procurement/email",{method:"POST",headers:{"content-type":"application/json","x-procurement-email-secret":access,"x-organization-slug":target},body:JSON.stringify(obj)}));
 const effects=()=>ctx(async()=>Promise.all([db.supplierQuote.count({where:{organizationId:org}}),db.buyerOffer.count({where:{organizationId:org}}),db.priceComparison.count({where:{organizationId:org}}),db.approval.count({where:{organizationId:org}}),db.outboundMessage.count({where:{organizationId:org}}),db.backgroundJob.count({where:{organizationId:org}}),db.sourcingOfferVersion.count({where:{organizationId:org}}),db.aiUsage.count({where:{organizationId:org}})]));
 const before=await effects();expect((await post(source,"bad")).status).toBe(401);expect((await post(source,token,"foreign-"+slug)).status).toBe(422);
 const first=await post(source);expect(first.status).toBe(200);expect(await first.json()).toMatchObject({ok:true,status:"SOURCE_ONLY",duplicate:false,enquiryId:null,supplierId:null});
 const [sameA,sameB]=await Promise.all([post(source),post(source)]);expect((await sameA.json()).duplicate).toBe(true);expect((await sameB.json()).duplicate).toBe(true);
 for(const change of [{text:body+"."},{subject:"other"},{to:"changed@controlled.invalid"},{receivedAt:"2026-12-20T12:00:00Z"},{enquiryId:"foreign-claim"}])expect((await post({...source,...change})).status).toBe(409);
 const inbound=await post({...source,messageId:external+"reply",direction:"INBOUND",from:to,to:from,text:"We accept the purchase. Price 120 AED."});expect((await inbound.json()).status).toBe("SOURCE_ONLY");expect(await effects()).toEqual(before);
 const rows=await rawDb.procurementEmailMessage.findMany({where:{organizationId:org},orderBy:{createdAt:"asc"}});expect(rows).toHaveLength(2);
 expect(rows[0]).toMatchObject({bodyHash:createHash("sha256").update(body).digest("hex"),bodySummary:body.slice(0,4000),status:"SOURCE_ONLY",enquiryId:null,supplierQuoteId:null,supplierReplyId:null,buyerId:null});
 expect(JSON.parse(rows[0].evidenceJson)).toMatchObject({commercialAuthority:false,original:{body,from,to,subject:source.subject,claimedReferences:{enquiry:enq.id,supplier:supplier.id}},existingNativeDelivery:null});
 const originalDate=rows[0].receivedAt;expect(originalDate.toISOString()).toBe(now);
 // A historical previously issued fact is never rewritten or retrospectively issued from a replay.
 const historic=await rawDb.procurementEmailMessage.create({data:{organizationId:org,provider:"APPROVED_COPY",direction:"OUTBOUND",externalMessageId:"old-"+external,fromAddress:from,toAddress:to,subject:source.subject,bodySummary:body.slice(0,4000),bodyHash:rows[0].bodyHash,providerThreadId:source.threadId,internetMessageId:source.internetMessageId,enquiryId:enq.id,supplierId:supplier.id,status:"LINKED",evidenceJson:"{\"prior\":true}"}});
 const dup=await post({...source,messageId:"old-"+external});expect(await dup.json()).toMatchObject({duplicate:true,status:"DUPLICATE",enquiryId:enq.id});
 expect(await rawDb.procurementEmailMessage.findUnique({where:{id:historic.id}})).toEqual(historic);
 expect(await effects()).toEqual(before);
});
