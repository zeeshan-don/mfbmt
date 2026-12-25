import {randomUUID} from "node:crypto";
import {expect,it} from "vitest";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {saveMailboxConnection} from "../src/lib/email/mailboxes";
import {bindQuotationApproval} from "../src/lib/commercial/sendFlow";
import {approveAndSendApproval,decideApproval} from "../src/lib/workflow/approvals";
import {getRecordedTransportMessages,resetRecordedTransportMessages} from "../src/lib/unattended/transport";

it("rechecks and sends the exact approved quotation in canonical row order, not insertion order",async()=>{
 expect(process.env.ARGUS_TRANSPORT).toBe("recording");
 expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");
 expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const org=await rawDb.organization.create({data:{slug:"quote-order-"+randomUUID(),name:"Quotation ordering fixture",defaultCurrency:"AED",taxEnabled:false,minMarginPct:0}});
 await runWithTenant({organizationId:org.id,source:"test"},async()=>{
  resetRecordedTransportMessages();
  const owner=await db.user.create({data:{email:"owner@fixture.test",name:"Test Owner",role:"OWNER",passwordHash:"non-login-fixture"}});
  await db.sourcingPolicy.create({data:{organizationId:org.id,commercialWorkflow:"OWNER_APPROVAL"}});
  const from="sales@fixture.test",to="buyer@fixture.test";
  await saveMailboxConnection({role:"SALES",provider:"GMAIL",address:from,status:"CONNECTED",config:{accountEmail:from,googleSubject:"fixture-sales",sendingEnabled:true,grantedScopes:["https://www.googleapis.com/auth/gmail.readonly","https://www.googleapis.com/auth/gmail.send"]},secrets:{ACCESS_TOKEN:"recording-fixture",EXPIRES_AT:String(Date.now()+3600000)}});
  const enq=await db.enquiry.create({data:{publicRef:"ENQ-ORDER",channel:"EMAIL",rawText:"Synthetic quote ordering fixture",customerName:"Test Buyer",customerEmail:to,status:"AWAITING_APPROVAL"}});
  const quote=await db.customerQuotation.create({data:{enquiryId:enq.id,quoteNumber:"QT-ORDER",customerName:"Test Buyer",customerEmail:to,currency:"AED",subtotal:30,total:30,taxAmount:0,internalCostTotal:15,internalCostComplete:true,status:"AWAITING_APPROVAL",validityDate:new Date(Date.now()+86400000)}});
  const z=quote.id+"-z",a=quote.id+"-a";
  await db.customerQuotationItem.create({data:{id:z,quotationId:quote.id,description:"Zinc washer",quantity:2,unit:"pcs",unitPrice:10,lineTotal:20,costPrice:5,priceStatus:"PRICED",costStatus:"COMPLETE",costIncomplete:false}});
  await db.customerQuotationItem.create({data:{id:a,quotationId:quote.id,description:"Allen key",quantity:1,unit:"pcs",unitPrice:10,lineTotal:10,costPrice:5,priceStatus:"PRICED",costStatus:"COMPLETE",costIncomplete:false}});
  const inserted=await db.$queryRaw<Array<{id:string}>>`SELECT "id" FROM "CustomerQuotationItem" WHERE "organizationId"=${org.id} AND "quotationId"=${quote.id} ORDER BY ctid`;
  expect(inserted.map(x=>x.id)).toEqual([z,a]);
  expect((await db.customerQuotationItem.findMany({where:{quotationId:quote.id},orderBy:{id:"asc"}})).map(x=>x.id)).toEqual([a,z]);
  const bound=await bindQuotationApproval(quote.id);expect(bound.ok,JSON.stringify(bound)).toBe(true);
  const approval=await db.approval.findUniqueOrThrow({where:{id:bound.approvalId!}});
  expect(JSON.parse(approval.payloadJson).items.map((x:{description:string})=>x.description)).toEqual(["Allen key","Zinc washer"]);
  const actor={approvalId:approval.id,userId:owner.id,actorLabel:"Test Owner"};
  for(const [change,restore] of [
   [{description:"Changed product"},{description:"Allen key"}],
   [{quantity:5},{quantity:1}],
   [{unitPrice:99},{unitPrice:10}],
  ]){
   await db.customerQuotationItem.update({where:{id:a},data:change});
   expect(await decideApproval({...actor,decision:"APPROVED"})).toMatchObject({ok:false,error:/changed after/i});
   await db.customerQuotationItem.update({where:{id:a},data:restore});
  }
  await db.customerQuotation.update({where:{id:quote.id},data:{customerEmail:"other@fixture.test"}});
  expect(await decideApproval({...actor,decision:"APPROVED"})).toMatchObject({ok:false,error:/recipient changed/i});
  await db.customerQuotation.update({where:{id:quote.id},data:{customerEmail:to}});
  expect((await db.approval.findUniqueOrThrow({where:{id:approval.id}})).status).toBe("PENDING");
  expect(getRecordedTransportMessages()).toHaveLength(0);
  const sent=await approveAndSendApproval(actor);
  expect(sent,JSON.stringify(sent)).toMatchObject({ok:true,messageStatus:"SENT"});
  const recorded=getRecordedTransportMessages();expect(recorded).toHaveLength(1);
  expect(recorded[0]).toMatchObject({to,from,mailboxRole:"SALES"});
  expect(recorded[0].attachments[0].sha256).toBe(JSON.parse(approval.payloadJson).attachmentSha256);
  await approveAndSendApproval(actor);expect(getRecordedTransportMessages()).toHaveLength(1);
 });
});