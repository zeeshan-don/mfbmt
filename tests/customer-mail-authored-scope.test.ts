import {seedPreCutoverClassifiedEnquiryForRegression} from "./fixtures/preCutoverClassifiedEnquiry";
import {nativeReadingPreview,provisionNativeReading} from "../src/lib/procurement/existingTenantIntakePolicy";
import {encryptSecret} from "../src/lib/crypto";
import {caseRequestSource} from "../src/lib/procurement/responsesAgent";
import {recordCaseDisposition} from "../src/lib/procurement/caseTriage";
import { beforeEach,describe,it,expect,vi } from "vitest";
import { randomUUID } from "node:crypto";
import { extractEnquiry,finalizeItems } from "../src/lib/ai/extract";
import { correspondenceExtraction } from "../src/lib/intake/procurementPacket";
import { ingestInboundMessage,processInboundMessage } from "../src/lib/workflow/enquiry";
import { db } from "../src/lib/db";
import { processJob } from "../src/lib/workflow/process";
import { prepareCustomerPriceReply } from "../src/lib/pricing/customerPriceReply";
import { getRelevantCustomerPriceHistory } from "../src/lib/pricing/customerPriceHistory";

vi.mock("../src/lib/pricing/customerPriceHistory",async(load)=>({
  ...await load<typeof import("../src/lib/pricing/customerPriceHistory")>(),
  getRelevantCustomerPriceHistory:vi.fn(async()=>[]),
}));

vi.mock("../src/lib/ai/extract",async(load)=>({
  ...await load<typeof import("../src/lib/ai/extract")>(),extractEnquiry:vi.fn(),
}));
const fresh="M12 x 50mm hex bolt DIN 933 A2-70";
const historical="M8 x 30mm hex bolt DIN 933 A2-70";
const current="Please quote 16 pcs "+fresh+".";
const earlier="Please quote 999 pcs "+historical+".\nRequired by: 12 January 2025\nSubmit bid on or before 10 January 2025.";
const forwarded="\n\n----- Original Message -----\n"+earlier;
const q="<blockquote><p>Please quote 999 pcs "+historical+".</p><p>Required by: 12 January 2025.</p>"+
  "<table><tr><th>Description</th><th>Quantity</th><th>Unit</th></tr><tr><td>"+historical+"</td><td>999</td><td>PCS</td></tr></table></blockquote>";
beforeEach(()=>{
  vi.mocked(extractEnquiry).mockReset();
  vi.mocked(getRelevantCustomerPriceHistory).mockClear();
  vi.mocked(extractEnquiry).mockImplementation(async(input)=>{
    const items=finalizeItems([
      ...(input.text.includes(fresh)?[{description:fresh,quantity:16,unit:"pcs",sourceRef:"Email body",missingFields:[],confidence:{}}]:[]),
      ...(input.text.includes(historical)?[{description:historical,quantity:999,unit:"pcs",sourceRef:"Email body",missingFields:[],confidence:{}}]:[]),
    ],{strictUnits:true});
    return {...correspondenceExtraction({id:"local-test",body:input.text},items),source:"ai"};
  });
});
// These legacy assertions cover an already classified pre-cutover enquiry,
// not admission of a new unprovisioned message under current application code.
async function historicalFixture(body:string,options:{html?:string;csv?:boolean;subject?:string}={}){
  const key=randomUUID(),from=key+"@example.invalid";
  await db.contact.create({data:{email:from,kind:"CUSTOMER"}});
  const {messageId}=await ingestInboundMessage({channel:"EMAIL",externalMessageId:key,from,subject:options.subject??"Re: quote",
    receivedAt:new Date("2025-01-01T10:00:00Z"),body,bodyHtml:options.html,attachments:options.csv?[{filename:"new-demand.csv",buffer:Buffer.from("Description,Quantity,Unit\n"+fresh+",16,PCS\n")}]:undefined});
  await db.message.update({where:{id:messageId},data:{createdAt:new Date("2025-01-01T10:00:00Z")}});
  const enquiryId=await seedPreCutoverClassifiedEnquiryForRegression("org_mfbmt",messageId,"previously-classified");
  return {messageId,intake:{enquiryId}};
}
async function authorizeSales(){
 const org="org_mfbmt",sales="bound-authored-sales@example.invalid",owner=await db.user.create({data:{organizationId:org,email:randomUUID()+"@owner.invalid",name:"Fixture Owner",passwordHash:"fixture",role:"OWNER",isActive:true}});
 const route=await db.mailboxConnection.upsert({where:{organizationId_role:{organizationId:org,role:"SALES"}},create:{organizationId:org,role:"SALES",provider:"GMAIL",status:"CONNECTED",address:sales,configJson:JSON.stringify({accountEmail:sales,googleSubject:"fixture-authored-sales",grantedScopes:["https://www.googleapis.com/auth/gmail.readonly"]}),secretsJson:JSON.stringify({REFRESH_TOKEN:encryptSecret("fixture-only")})},update:{}});
 await db.sourcingPolicy.upsert({where:{organizationId:org},create:{organizationId:org,commercialWorkflow:"OWNER_APPROVAL",outreachEnabled:false,sourcingMode:"LEGACY_ENQUIRY"},update:{commercialWorkflow:"OWNER_APPROVAL",outreachEnabled:false,pausedAt:null}});
 const existing=await db.appSetting.findFirst({where:{organizationId:org,key:"procurement.agent.v1"}});
 if(!existing){const actor={id:owner.id,organizationId:org,role:"OWNER"},preview=await nativeReadingPreview(actor);expect(preview?.status).toBe("AUTHORIZE");expect(await provisionNativeReading(actor,preview!.stamp,true)).toBe("READY");}
 return route;
}
async function freshNative(body:string,html?:string){
 const route=await authorizeSales(),key=randomUUID(),from=key+"@example.invalid";
 await db.contact.create({data:{email:from,kind:"CUSTOMER"}});
 const {messageId}=await ingestInboundMessage({channel:"EMAIL",externalMessageId:key,from,to:route.address,subject:"Re: quote",body,bodyHtml:html,nativeSalesOrigin:{provider:"GMAIL",address:route.address,connectionId:route.id}});
 const result=await processInboundMessage(messageId);expect(result.outcome).toBe("neutral_case_created");
 const id=result.enquiryId!,source=await db.$transaction(tx=>caseRequestSource(tx,"org_mfbmt",{enquiryId:id,jobId:"",attempt:0,workerId:""}));
 return {messageId,id,source};
}
async function assertRetainedOnly(id:string,messageId:string){
 const enquiry=await db.enquiry.findUniqueOrThrow({where:{id}}), message=await db.message.findUniqueOrThrow({where:{id:messageId}});
 const job=await db.backgroundJob.findFirstOrThrow({where:{idempotencyKey:"extract:"+id}});
 expect(await processJob(job.id,"historical-scope-regression")).toMatchObject({parked:true});
 expect(await db.enquiry.findUniqueOrThrow({where:{id}})).toEqual(enquiry);
 expect(await db.message.findUniqueOrThrow({where:{id:messageId}})).toEqual(message);
 expect(await db.enquiryItem.count({where:{enquiryId:id}})).toBe(0);
 expect(vi.mocked(extractEnquiry)).not.toHaveBeenCalled();
 expect(await db.outboundMessage.count()).toBe(0);
}
describe("current customer demand is separate from archived thread history",()=>{
  it("preserves a historical authored body and quoted metadata without re-extracting it",async()=>{
    const {messageId,intake}=await historicalFixture(current+forwarded);
    expect(intake.enquiryId).toBeTruthy();
    await assertRetainedOnly(intake.enquiryId!,messageId);
    expect((await db.message.findUniqueOrThrow({where:{id:messageId}})).body).toContain(historical);
  });
  it("preserves an explicitly requested new attachment and does not write historical dates or rows",async()=>{
    const {messageId,intake}=await historicalFixture("Please quote only the attached new schedule."+forwarded,{csv:true,subject:"Fwd: purchase request"});
    expect(intake.enquiryId).toBeTruthy();
    await assertRetainedOnly(intake.enquiryId!,messageId);
    expect((await db.attachment.findMany({where:{messageId}})).map(r=>r.filename)).toEqual(["new-demand.csv"]);
  });
  it("preserves marked historical HTML without creating rows",async()=>{
    const {messageId,intake}=await historicalFixture("",{html:"<p>"+current+"</p>"+q});
    expect(intake.enquiryId).toBeTruthy();
    await assertRetainedOnly(intake.enquiryId!,messageId);
    expect((await db.message.findUniqueOrThrow({where:{id:messageId}})).body).toContain(fresh);
  });
  it("blocks a fresh unprovisioned message without legacy extraction",async()=>{
    const key=randomUUID(),from=key+"@example.invalid";
    const {messageId}=await ingestInboundMessage({channel:"EMAIL",externalMessageId:key,from,subject:"Re: quote",body:current+forwarded});
    const intake=await processInboundMessage(messageId);
    expect(intake.outcome).toBe("agent_policy_held");expect(intake.enquiryId).toBeFalsy();
    expect((await db.message.findUniqueOrThrow({where:{id:messageId}})).processingStatus).toBe("NEEDS_REVIEW");
    expect(vi.mocked(extractEnquiry)).not.toHaveBeenCalled();
  });
  it("holds a fresh authorized message before any AI reading when plain and formatted authored scopes disagree",async()=>{
    const plain="Please quote 30 pcs of a different product.\n"+earlier;
    const {messageId,id,source}=await freshNative(plain,"<p>"+current+"</p>"+q);
    expect(source.data).toBeNull();expect(source.code).toBe("CURRENT_SCOPE_INCOMPLETE");
    expect(await db.enquiryItem.count({where:{enquiryId:id}})).toBe(0);
    expect(await db.backgroundJob.count({where:{type:"SOURCING_ENQUIRY",payloadJson:{contains:id}}})).toBe(0);
    expect(vi.mocked(extractEnquiry)).not.toHaveBeenCalled();expect((await db.message.findUniqueOrThrow({where:{id:messageId}})).body).toBe(plain);
    expect(await db.outboundMessage.count()).toBe(0);
    // A real previously classified copy of the conflict also remains held on
    // the old extraction path; it never invokes a model on ambiguous content.
    const legacy=await historicalFixture(plain,{html:"<p>"+current+"</p>"+q});
    await assertRetainedOnly(legacy.intake.enquiryId,legacy.messageId);
    expect(vi.mocked(extractEnquiry)).not.toHaveBeenCalled();
  });
  it("gives the elected native agent only current authored text, not earlier products or dates",async()=>{
    const {messageId,id,source}=await freshNative(current+forwarded);
    expect(source.code).toBe("CURRENT_REQUEST");expect(source.data?.body.trim()).toBe(current);
    expect(source.data?.hasQuotedHistory).toBe(true);expect(source.data?.body).not.toContain("999");expect(source.data?.body).not.toContain("January 2025");
    expect((await db.message.findUniqueOrThrow({where:{id:messageId}})).body).toContain(historical);
    expect(await db.enquiryItem.count({where:{enquiryId:id}})).toBe(0);
  });
  it("does not convert a historical schedule into new business demand when current sender only acknowledges it",async()=>{
    const {id,source}=await freshNative("Thanks, noted."+forwarded);
    expect(source.data?.body.trim()).toBe("Thanks, noted.");expect(source.data?.hasQuotedHistory).toBe(true);
    const job=await db.backgroundJob.findFirstOrThrow({where:{idempotencyKey:"neutral-case:"+source.data!.sourceId}});
    await db.backgroundJob.update({where:{id:job.id},data:{status:"PROCESSING",lockedBy:"native-fixture",attempts:1,leaseExpiresAt:new Date(Date.now()+60000)}});
    // Explicit scripted disposition exercising the real native tool; not a live model.
    const result=await db.$transaction(tx=>recordCaseDisposition(tx,"org_mfbmt",{enquiryId:id,jobId:job.id,workerId:"native-fixture",attempt:1},source.data!,{disposition:"NON_DEMAND",sourceQuote:"Thanks, noted."}));
    expect(result.code).toBe("TRIAGE_NON_DEMAND");expect(await db.enquiryItem.count({where:{enquiryId:id}})).toBe(0);
    expect(vi.mocked(extractEnquiry)).not.toHaveBeenCalled();
  });
  it("does not feed a quoted thread to the legacy pricing and stock shortcut",async()=>{
    const {intake}=await historicalFixture(current+forwarded);
    const id=intake.enquiryId!;
    expect(id).toBeTruthy();
    // Controlled extraction supplies one eligible current item. The legacy
    // fallback would pass that item's material into pricing history anyway,
    // and may schedule an unintended alternative supplier job on stock miss.
    const previous=await db.enquiryItem.create({data:{enquiryId:id,description:fresh,quantity:16,unit:"pcs",specSource:"EXTRACTED"}});
    expect(previous.quantity).toBe(16);
    expect(await prepareCustomerPriceReply(id,true)).toBeNull();
    expect(getRelevantCustomerPriceHistory).not.toHaveBeenCalled();
    expect(await db.backgroundJob.count({where:{type:"RUN_SOURCING",payloadJson:{contains:previous.id}}})).toBe(0);
  });
});
