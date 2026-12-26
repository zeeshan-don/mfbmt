import {randomUUID} from "node:crypto";
import {expect,it} from "vitest";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {nativeFrozenRfqFixture} from "./fixtures/nativeRfqDraft";
import {authoredNeutralDeliveryWindow,soleBuyerWorkbookCover} from "../src/lib/procurement/buyerOfficeRequestScope";
import {currentCustomerDeliveryTarget,rfqCustomerTermSourceSelect} from "../src/lib/unattended/rfqCustomerTerms";

const BODY="Hi, I need these items urgently in 3 days. Please quote.";
const SUBJECT="Urgent requirement";
const rows=[
 {description:"Long radius elbow, carbon steel, ASTM A234 WPB, 0.5in",quantity:90,unit:"PCS",category:"Pipe fittings"},
 {description:"Gate valve 2 inch SS316 Class 150",quantity:40,unit:"PCS",category:"Valves"},
] as const;

it("recognizes only a bounded neutral buyer deadline on the current sole workbook, not stock/terms/product alternatives or inherited requests",()=>{
 const scope={body:BODY,subject:SUBJECT,allowDocumentProcessing:true,hasQuotedHistory:false,attachments:[{mediaType:"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"}]};
 expect(authoredNeutralDeliveryWindow(BODY)).toEqual({phrase:"in 3 days",days:3,urgent:true});
 expect(soleBuyerWorkbookCover(scope)).toBe(true);
 expect(authoredNeutralDeliveryWindow("We require the products within 14 calendar days. Kindly provide your quotation.")).toMatchObject({phrase:"within 14 calendar days",days:14,urgent:false});
 for(const body of [
  BODY+" Quote 10 other bolts too.",
  BODY+" Goods are in stock. Standard lead time 3 days.",
  BODY+" Quote AED 100, NET 30.",
  "We need these items urgently in 3 or 5 days. Please quote.",
  "We need these items in 3 business days. Please quote.",
  "We need these items in 366 days. Please quote.",
  "> "+BODY,
 ])expect(soleBuyerWorkbookCover({...scope,body}),body).toBe(false);
 expect(soleBuyerWorkbookCover({...scope,hasQuotedHistory:true})).toBe(false);
 expect(soleBuyerWorkbookCover({...scope,attachments:[...scope.attachments,...scope.attachments]})).toBe(false);
 expect(soleBuyerWorkbookCover({...scope,subject:"Prior offer"})).toBe(false);
 expect(soleBuyerWorkbookCover({...scope,allowDocumentProcessing:false})).toBe(false);
});

it("native recording worker binds the 90/40 urgent workbook lines, preserves buyer deadline and freezes one clean grouped RFQ, not a lead-time promise",async()=>{
 const org=(await rawDb.organization.create({data:{slug:"native-urgent-"+randomUUID(),name:"Urgent workbook fixture",defaultCurrency:"AED"}})).id;
 const receivedAt=new Date(Date.now()-2*3600_000);
 const target=new Date(receivedAt.getTime()+3*86400_000);
 await runWithTenant({organizationId:org,source:"test"},async()=>{
  const fixture=await nativeFrozenRfqFixture(org,{body:BODY,subject:SUBJECT,receivedAt,rows});
  const enquiry=await db.enquiry.findUniqueOrThrow({where:{id:fixture.enquiryId},select:{...rfqCustomerTermSourceSelect,urgency:true,deliveryDate:true,requestedDeliveryTimeframe:true}});
  expect(enquiry.Message?.receivedAt).toEqual(receivedAt);
  expect(enquiry.requestedDeliveryTimeframe).toBe("in 3 days");
  expect(enquiry.urgency).toBe("URGENT");
  expect(enquiry.deliveryDate).toEqual(target);
  expect(currentCustomerDeliveryTarget(enquiry)).toEqual({phrase:"in 3 days",days:3,urgent:true,date:target});
  expect(currentCustomerDeliveryTarget({...enquiry,rawText:BODY+" changed"})).toBeNull();
  expect(currentCustomerDeliveryTarget({...enquiry,Message:{...enquiry.Message!,organizationId:"other"}})).toBeNull();
  const items=await db.enquiryItem.findMany({where:{enquiryId:fixture.enquiryId},orderBy:{lineNo:"asc"}});
  expect(items.map(x=>[x.description,x.quantity,x.unit?.toLowerCase()])).toEqual(rows.map(x=>[x.description,x.quantity,"pcs"]));
  expect(items.map(x=>x.sourceRef)).toEqual([expect.stringMatching(/#row=2$/),expect.stringMatching(/#row=3$/)]);
  expect(items.map(x=>x.description).join(" ")).not.toMatch(/need these items|please quote/i);
  const messages=await db.sourcingMessage.findMany({where:{enquiryId:fixture.enquiryId,kind:"RFQ_INITIAL"}});
  expect(messages).toHaveLength(1);
  const [message]=messages;
  expect(message).toMatchObject({status:"QUEUED",recipient:fixture.recipient,sentAt:null,providerMessageId:null});
  expect(message.body).toContain("Required delivery date: "+target.toLocaleDateString("en-GB",{day:"numeric",month:"long",year:"numeric",timeZone:"UTC"}));
  expect(message.body).toContain("Buyer-requested delivery timeframe: in 3 days from the original request. Please confirm whether achievable.");
  expect(message.body).toMatch(/elbow.*Qty 90 PCS/i);expect(message.body).toMatch(/gate valve.*Qty 40 PCS/i);
  expect(message.body).not.toMatch(/lead time:\s*3 days|catalog(?:ue)?|internal|confidence|row \d+/i);
  expect((message.body.match(/gate valve/gi)??[]).length).toBe(1);
  expect(await fixture.ledger()).toMatchObject({status:"PENDING",attempts:0,sentAt:null,providerMessageId:null});
  expect(await db.approval.count({where:{organizationId:org}})).toBe(0);
  expect(await db.outboundMessage.count({where:{organizationId:org,status:"SENT"}})).toBe(0);
 });
},120_000);
