import { randomUUID, createHash } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { db, rawDb } from "../src/lib/db";
import { runWithTenant } from "../src/lib/tenant";
import { sourceBackedOptions } from "../src/lib/workflow/sourceBackedOptions";
import { ingestSupplierReply } from "../src/lib/workflow/supplierReply";
import { runUnattendedForEnquiry } from "../src/lib/unattended/orchestrator";
import { assertIsolatedTestEnvironment } from "./acceptance/argus-flow";
import { configureRecordingTransport, getRecordedTransportMessages, resetRecordedTransportMessages } from "../src/lib/unattended/transport";
import { OPTIONS_REHEARSAL_KIND,runRecordedOptionsDispatch,sourceOptionsRecordingEnabled } from "../src/lib/unattended/sourceOptionsDispatch";
import { example } from "./fixtures/source-options";
import { buildOptionsGroup,groupMeta,type GroupRequest } from "../src/lib/unattended/sourceOptionsGroup";
import { prepareSourceOptions, readOptionsDiscoveryObservation } from "../src/lib/unattended/sourceOptionsHandoff";
import { setSourcingClock } from "../src/lib/unattended/clock";
import type { SourcingPolicyRecord } from "../src/lib/unattended/policy";
const policyFlags={allowSourceOptionsDiscovery:true,allowRecordedSourceOptions:true,maxContactsPerLine:2};
const procurement="procurement@opt-business.test";
afterEach(()=>{vi.unstubAllGlobals();vi.unstubAllEnvs();resetRecordedTransportMessages();configureRecordingTransport(null);setSourcingClock(null);});
type FixtureState={e:string;m:string;l:string;tenant:string;s:string;ev:string;from:string;
 group:GroupRequest;alternate:(t:Date)=>Promise<string>};
async function fixture(f:(x:FixtureState)=>Promise<void>,grouped=false){
 assertIsolatedTestEnvironment();
 const x=example(undefined,undefined,grouped?["DIN 931 HEX BOLT M16 metric coarse"]:[]),
  tenant=await rawDb.organization.create({data:{slug:"test-options-"+randomUUID(),name:"Synthetic options business",country:"AE"}});
 await runWithTenant({organizationId:tenant.id,source:"test"},async()=>{
  const buyer=await db.contact.create({data:{organizationId:tenant.id,email:x.buyer.email,kind:"CUSTOMER"}});
  const convo=await db.conversation.create({data:{organizationId:tenant.id,contactId:buyer.id,channel:"EMAIL"}});
  const e=await db.enquiry.create({data:{organizationId:tenant.id,publicRef:"TEST-OPTIONS-001",rawText:x.enquiry.rawText,channel:"EMAIL",
   classification:"RFQ",classificationConfidence:.99,status:"NEEDS_REVIEW",customerEmail:x.buyer.email,contactId:buyer.id}});
  const m=await db.message.create({data:{organizationId:tenant.id,conversationId:convo.id,enquiryId:e.id,channel:"EMAIL",externalMessageId:"test-opt-source",
   direction:"INBOUND",fromAddress:x.buyer.email,bodyRetained:true,body:x.message.body,subject:x.message.subject,classification:"RFQ",processingStatus:"PROCESSED",
   bodyHash:createHash("sha256").update(x.message.body).digest("hex")}});
  // The current fixture is an independently parsed 3-column schedule.
  const lines=await Promise.all(x.lines.map(async ({id:_fixtureId,...line})=>{
   const evidence=JSON.parse(line.extractedJson);evidence.procurementEvidence.sourceDocumentId=m.id;
   const key=JSON.parse(line.sourceKey);key[0]=m.id;
   return db.enquiryItem.create({data:{...line,organizationId:tenant.id,enquiryId:e.id,sourceKey:JSON.stringify(key),
    extractedJson:JSON.stringify(evidence),inventoryStatus:"CLARIFY",inventoryCheckedAt:new Date(),quantityToSource:25,quantityFromStock:0}});
  }));
  const l=lines[0];
  const report=JSON.parse(x.enquiry.extractedJson);report.procurement.roles[0].sourceDocumentId=m.id;
  const enquiry=await db.enquiry.update({where:{id:e.id},data:{extractedJson:JSON.stringify(report)}});
  const policy=await db.sourcingPolicy.create({data:{organizationId:tenant.id,commercialWorkflow:"OWNER_APPROVAL",sourcingMode:"COMPANY_ROUNDS",
   outreachEnabled:true,escalationJson:JSON.stringify({...policyFlags,maxContactsPerLine:grouped?1:2})}});
  await db.mailboxConnection.create({data:{organizationId:tenant.id,role:"PROCUREMENT",provider:"MICROSOFT365",address:procurement,status:"CONNECTED",
    configJson:JSON.stringify({sendingEnabled:true,grantedScopes:["Mail.Send"]})}});
  const now=new Date(),source={enquiry,message:{...m,_count:{attachments:0}},buyer,lines,now,excluded:false};
  const briefs=sourceBackedOptions(source);
  const vendor=async(domain:string,observed:Date)=>{
   const from="sales@"+domain,website="https://"+domain,page=website+"/contact";
   const supplier=await db.supplier.create({data:{organizationId:tenant.id,name:"Synthetic options vendor "+domain,email:from,
    website,domain,status:"ACTIVE",identityStatus:"VERIFIED"}});
   const evidence=await Promise.all(lines.map(line=>{
    const brief=briefs.get(line.id)!;expect(brief).toBeDefined();
    return db.sourcingCandidateEvidence.create({data:{organizationId:tenant.id,enquiryId:e.id,enquiryItemId:line.id,supplierId:supplier.id,
     supplierName:supplier.name,source:"OPTIONS_DISCOVERY",qualified:false,evidenceJson:JSON.stringify({
      purpose:"OPTIONS_ONLY",version:1,sourceMessageId:m.id,sourceKey:brief.sourceKey,sourceBodyHash:brief.sourceBodyHash,policyVersion:1,
      observedProductPage:true,sourceUrl:website+"/products/fasteners",observedProductAt:observed.toISOString(),
      capabilityText:"Our current catalogue\nProduct: "+line.description,
      contactProvenance:{hasPublicEmail:true,contactCheckStatus:"CHECKED",verificationStatus:"VERIFIED_PUBLIC_EMAIL",officialContactUrl:page,
        verifiedEmail:from,pages:[{status:"PUBLIC_PAGE",sourceUrl:page,emails:[from],retrievedAt:observed.toISOString()}]},
     })}});
   }));
   return {supplier,from,website,domain,evidence};
  };
  const original=await vendor("argus-opt-supplier.test",now);
  const packets=original.evidence.map((ev,i)=>prepareSourceOptions(briefs.get(lines[i].id)!,{
   source,policy:policy as unknown as SourcingPolicyRecord,observation:readOptionsDiscoveryObservation(ev)!,
   deniedRecipients:[],priorContacts:[],
   supplier:{...original.supplier,email:original.from,website:original.website,domain:original.domain,bounced:false,contacts:[]},
   stock:{organizationId:tenant.id,enquiryItemId:lines[i].id,inventoryStatus:"CLARIFY",quantityFromStock:0,
    quantityToSource:25,matchedProductId:null,stockMatchStatus:null,checkedAt:now,stale:false},
   mailbox:{organizationId:tenant.id,role:"PROCUREMENT",address:procurement,connected:true,sendEnabled:true}
  }));
  expect(packets.every(Boolean)).toBe(true);
  const group=buildOptionsGroup(packets.flatMap(p=>p?[p]:[]))!;
  await f({e:e.id,m:m.id,l:l.id,tenant:tenant.id,s:original.supplier.id,ev:original.evidence[0].id,from:original.from,
   group,alternate:async t=>(await vendor("a-verified-alternate.test",t)).from});
 });
}
function enable(){
 vi.stubEnv("ARGUS_TRANSPORT","recording");vi.stubEnv("ARGUS_RECORD_SOURCE_OPTIONS","1");
 expect(sourceOptionsRecordingEnabled()).toBe(true);
 const fetch=vi.fn().mockRejectedValue(new Error("Network forbidden"));vi.stubGlobal("fetch",fetch);
 return fetch;
}
it("a normal enquiry run records one bounded options request and stores its exact reply as reference rather than an offer",async()=>{
 const fetch=enable();
 await fixture(async x=>{
  const first=await runUnattendedForEnquiry(x.e);
  expect(first.messages.recordedOptions).toEqual({captured:1,held:0,uncertain:0,duplicate:0});
  const recorded=getRecordedTransportMessages();
  expect(recorded).toHaveLength(1);expect(recorded[0]).toMatchObject({kind:OPTIONS_REHEARSAL_KIND,from:procurement,to:x.from,simulated:true});
  expect(recorded[0].text).toContain("Buyer-stated quantity for market research only: 25 EA. This is not a confirmed shortage.");
  expect(recorded[0].text).not.toMatch(/40 mm|owner needs|confirmed stock/i);
  const again=await runUnattendedForEnquiry(x.e);
  expect(again.messages.recordedOptions?.duplicate).toBe(1);expect(getRecordedTransportMessages()).toHaveLength(1);
  const row=await db.outboundMessage.findFirstOrThrow({where:{kind:OPTIONS_REHEARSAL_KIND}});
  expect(row).toMatchObject({attempts:1,status:"SENT",recipient:x.from});
  const reply={provider:"MICROSOFT365" as const,externalMessageId:"opt-test-reply",from:x.from,subject:"Re: "+row.subject,
    inReplyTo:row.providerMessageId,mailboxRole:"PROCUREMENT",mailboxAddress:procurement,body:"We can offer 40 mm and 60 mm separately. Request price."};
  await expect(ingestSupplierReply({...reply,mailboxRole:"SALES"})).resolves.toMatchObject({handled:true,status:"UNMATCHED"});
  expect(await db.supplierEmailReply.count()).toBe(0);
  const linked=await ingestSupplierReply(reply);expect(linked).toMatchObject({handled:true,status:"UNMATCHED",replyId:expect.any(String)});
  expect(await ingestSupplierReply(reply)).toMatchObject({handled:true,duplicate:true});
  const stored=await db.supplierEmailReply.findFirstOrThrow({where:{externalMessageId:reply.externalMessageId}});
  expect(stored).toMatchObject({supplierId:x.s,supplierQuoteId:null,purchaseOrderId:null,reviewStatus:"DISMISSED",matchingStatus:"UNMATCHED"});
  expect(JSON.parse(stored.correlationJson)).toMatchObject({purpose:"OPTION_PROPOSAL_ONLY",commerciallyUsable:false});
  expect(await db.supplierQuote.count({where:{enquiryId:x.e}})).toBe(0);
  expect(await db.sourcingOfferVersion.count({where:{enquiryId:x.e}})).toBe(0);
  expect(fetch).not.toHaveBeenCalled();
 });
});
it("concurrent workers leave one durable unknown claim unretried; changing opt-in, policy or official proof cannot open a route",async()=>{
 const fetch=enable();
 await fixture(async x=>{
  vi.stubEnv("ARGUS_RECORD_SOURCE_OPTIONS","");
  expect(await runRecordedOptionsDispatch(x.e)).toEqual({captured:0,held:0,duplicate:0,uncertain:0});
  expect(await db.outboundMessage.count({where:{kind:OPTIONS_REHEARSAL_KIND}})).toBe(0);
  vi.stubEnv("ARGUS_RECORD_SOURCE_OPTIONS","1");
  await db.sourcingPolicy.update({where:{organizationId:x.tenant},data:{escalationJson:JSON.stringify({...policyFlags,allowRecordedSourceOptions:false})}});
  expect((await runRecordedOptionsDispatch(x.e)).captured).toBe(0);
  await db.sourcingPolicy.update({where:{organizationId:x.tenant},data:{escalationJson:JSON.stringify(policyFlags)}});
  await db.sourcingCandidateEvidence.update({where:{id:x.ev},data:{qualified:true}});
  expect((await runRecordedOptionsDispatch(x.e)).captured).toBe(0);
  expect(await db.outboundMessage.count({where:{kind:OPTIONS_REHEARSAL_KIND}})).toBe(0);
  await db.sourcingCandidateEvidence.update({where:{id:x.ev},data:{qualified:false}});
  // Old cached-looking product labels are not attributable supplier evidence,
  // even if the exact buyer wording and a verified contact happen to match.
  const kept=await db.sourcingCandidateEvidence.findFirstOrThrow({where:{id:x.ev}});
  const sourceLine=await db.enquiryItem.findFirstOrThrow({where:{id:x.l},select:{description:true}});
  await db.sourcingCandidateEvidence.update({where:{id:x.ev},data:{evidenceJson:JSON.stringify({
    ...JSON.parse(kept.evidenceJson),capabilityText:"Stock product "+sourceLine.description,
  })}});
  expect((await runRecordedOptionsDispatch(x.e)).captured).toBe(0);
  expect(await db.outboundMessage.count({where:{kind:OPTIONS_REHEARSAL_KIND}})).toBe(0);
  await db.sourcingCandidateEvidence.update({where:{id:x.ev},data:{evidenceJson:kept.evidenceJson}});
  configureRecordingTransport({mode:"uncertain"});
  await Promise.all([runRecordedOptionsDispatch(x.e),runRecordedOptionsDispatch(x.e)]);
  expect(getRecordedTransportMessages()).toHaveLength(1);
  const saved=await db.outboundMessage.findMany({where:{kind:OPTIONS_REHEARSAL_KIND},select:{status:true,attempts:true}});
  expect(saved).toEqual([{status:"UNKNOWN",attempts:1}]);
  configureRecordingTransport(null);
  expect((await runRecordedOptionsDispatch(x.e)).captured).toBe(0);
  expect(getRecordedTransportMessages()).toHaveLength(1);
  expect(fetch).not.toHaveBeenCalled();
 });
});


it("matches explicit returned proposal quantities and one safe negotiation on real worker, with wrong sender, stale, wrong role and duplicate guards",async()=>{
 const fetch=enable();
 await fixture(async x=>{
  await db.sourcingPolicy.update({where:{organizationId:x.tenant},data:{followUpEnabled:true,negotiationEnabled:true,maxNegotiationRounds:1}});
  await runUnattendedForEnquiry(x.e);
  const row=await db.outboundMessage.findFirstOrThrow({where:{kind:OPTIONS_REHEARSAL_KIND,relatedId:x.e}});
  expect(Math.abs(row.sentAt!.valueOf()-Date.now()),"The database must store a UTC instant, independent of its server time zone").toBeLessThan(120000);
  const d=JSON.parse(row.metadataJson).members[0].description;
  const text="Line | Description | Quoted qty | Unit | Unit price | Currency | Available qty | MOQ | Deviations\n"+
   "1 | "+d+" | 25 | EA | 3.25 | AED | 10 | 50 | None";
  const reply={providerReceivedAt:new Date(),provider:"MICROSOFT365" as const,externalMessageId:"option-e2e-reply",internetMessageId:"<revised-request@argus-opt-supplier.test>",from:x.from,subject:"Re: "+row.subject,inReplyTo:row.providerMessageId,
    mailboxRole:"PROCUREMENT",mailboxAddress:procurement,body:text};
  for(const overrides of [{from:"other@else.test"},{mailboxRole:"SALES"},{providerReceivedAt:new Date(0)},{providerReceivedAt:new Date(Date.now()+300000)},{inReplyTo:"rec-unrelated"}]){
   await expect(ingestSupplierReply({...reply,...overrides})).resolves.toMatchObject({status:"UNMATCHED"});
   expect(await db.supplierEmailReply.count()).toBe(0);
  }
  const fallback={...reply,externalMessageId:"option-no-native-time",providerReceivedAt:undefined};
  await expect(ingestSupplierReply(fallback)).resolves.toMatchObject({status:"MATCHED"});
  expect(getRecordedTransportMessages()).toHaveLength(1);
  reply.providerReceivedAt=new Date();
  await expect(ingestSupplierReply(reply)).resolves.toMatchObject({status:"MATCHED"});
  const r=await db.supplierEmailReply.findFirstOrThrow({where:{externalMessageId:reply.externalMessageId}});
  expect(JSON.parse(r.extractedJson??"{}").rows[0]).toMatchObject({lineId:x.l,quotedQty:25,availableQty:10,moq:50,unitPrice:3.25,currency:"AED",commerciallyUsable:false});
  expect(await db.supplierQuote.count({where:{enquiryId:x.e}})).toBe(0);
  const negotiation=await db.outboundMessage.findFirstOrThrow({where:{kind:"SUPPLIER_OPTIONS_NEGOTIATION_REHEARSAL",relatedId:x.e}});
  expect(negotiation).toMatchObject({status:"SENT",recipient:x.from,attempts:1,maxAttempts:1});expect(negotiation.body).toContain("without the higher minimum");
  expect(negotiation.body).not.toMatch(/competitor|award|will buy/i);
  await expect(ingestSupplierReply(reply)).resolves.toMatchObject({status:"MATCHED",duplicate:true});
  await runUnattendedForEnquiry(x.e);
  expect(getRecordedTransportMessages()).toHaveLength(2);
  const revision={...reply,providerReceivedAt:new Date(),externalMessageId:"option-e2e-revision",inReplyTo:negotiation.providerMessageId,subject:negotiation.subject,body:text.replace("3.25 | AED | 10 | 50","3.1 | AED | 25 | 1")};
  await expect(ingestSupplierReply(revision)).resolves.toMatchObject({status:"MATCHED"});
  const amended=await db.supplierEmailReply.findFirstOrThrow({where:{externalMessageId:revision.externalMessageId}});
  expect(JSON.parse(amended.extractedJson??"{}").rows[0]).toMatchObject({moq:1,availableQty:25,unitPrice:3.1,commerciallyUsable:false});
  expect(getRecordedTransportMessages()).toHaveLength(2);expect(fetch).not.toHaveBeenCalled();
 });
});

it("binds a genuine provider-dated recorded supplier CSV to its original bytes; unrelated and partly parsed files never become exact offers",async()=>{
 const fetch=enable();
 await fixture(async x=>{
  await db.sourcingPolicy.update({where:{organizationId:x.tenant},data:{followUpEnabled:true,negotiationEnabled:true,maxNegotiationRounds:1}});
  await runUnattendedForEnquiry(x.e);
  const sent=await db.outboundMessage.findFirstOrThrow({where:{kind:OPTIONS_REHEARSAL_KIND,relatedId:x.e}});
  const d=JSON.parse(sent.metadataJson).members[0].description;
  const header="Line,Description,Quoted qty,Unit,Unit price,Currency,Available qty,MOQ,Deviations";
  const request={provider:"MICROSOFT365" as const,from:x.from,subject:"Re: "+sent.subject,inReplyTo:sent.providerMessageId,mailboxRole:"PROCUREMENT",mailboxAddress:procurement,
   body:"Dear Team, Please find attached our quotation. Thank you.",providerReceivedAt:new Date()};
  const content=Buffer.from(header+"\r\n1,\""+d+"\",25,EA,2.79,AED,0,1,None","utf8");
  const attachments=[{filename:"current-offer.csv",buffer:content}];
  await expect(ingestSupplierReply({...request,attachments,from:"other@else.test",externalMessageId:"unknownfile"})).resolves.toMatchObject({status:"UNMATCHED"});
  await expect(ingestSupplierReply({...request,attachments,providerReceivedAt:undefined,externalMessageId:"no-proof-file"})).resolves.toMatchObject({status:"UNMATCHED"});
  expect(await db.supplierEmailReply.count()).toBe(0);
  // The simulated supplier must receive the durable dispatch before responding.
  // PostgreSQL timestamps and the Windows wall clock can round differently;
  // do not relax the real chronology checks to accommodate a racing fixture.
  const sentTime=sent.sentAt!.valueOf();
  expect(Math.abs(Date.now()-sentTime)).toBeLessThan(5000);
  await expect(ingestSupplierReply({...request,attachments,externalMessageId:"csv-before-delivery",providerReceivedAt:new Date(sentTime-1)})).resolves.toMatchObject({status:"UNMATCHED",reason:"The reply time predates the recorded request."});
  await expect(ingestSupplierReply({...request,attachments,externalMessageId:"future-csv",providerReceivedAt:new Date(Date.now()+60000)})).resolves.toMatchObject({status:"UNMATCHED",reason:"The reply time time is later than the current processing time."});
  const waitMs=Math.max(0,sentTime+1-Date.now());
  if(waitMs>0)await new Promise(resolve=>setTimeout(resolve,waitMs+2));
  const providerReceivedAt=new Date(); expect(providerReceivedAt.valueOf()).toBeGreaterThanOrEqual(sentTime);
  const r={...request,attachments,externalMessageId:"genuine-csv-id",providerReceivedAt};
  const received=await ingestSupplierReply(r);expect(received,received.reason).toMatchObject({status:"MATCHED"});await expect(ingestSupplierReply(r)).resolves.toMatchObject({duplicate:true});
  const stored=await db.supplierEmailReply.findFirstOrThrow({where:{externalMessageId:r.externalMessageId},include:{attachments:true}});
  const sha=createHash("sha256").update(content).digest("hex");
  expect(stored.attachments).toHaveLength(1);expect(stored.attachments[0]).toMatchObject({sha256:sha,filename:"current-offer.csv",sizeBytes:content.length,organizationId:x.tenant,processingStatus:"COMPLETED"});
  const {readAttachment}=await import("../src/lib/storage");expect(await readAttachment(stored.attachments[0].storagePath)).toEqual(content);
  const proof=JSON.parse(stored.extractedJson!);expect(proof).toMatchObject({attachmentState:"COMPLETE",commerciallyUsable:false});
  expect(proof.rows[0]).toMatchObject({lineId:x.l,quantityStatus:"NO_AVAILABILITY",unitPrice:2.79,currency:"AED",locator:{attachmentSha256:sha,row:2}});
  const partial={...r,externalMessageId:"partial-csv-id",attachments:[{filename:"revised.csv",buffer:Buffer.concat([content,Buffer.from("\r\n99,Other,4,PCS,4.12,USD,99,1,None")])}]};
  await ingestSupplierReply(partial);
  const partialRow=await db.supplierEmailReply.findFirstOrThrow({where:{externalMessageId:partial.externalMessageId},include:{attachments:true}});
  expect(partialRow.extractionStatus).toBe("FAILED");expect(JSON.parse(partialRow.extractedJson!)).toMatchObject({attachmentState:"PARTIAL",unboundRows:1});expect(partialRow.attachments[0].processingStatus).toBe("PARTIAL");
  const quarantine={...r,attachmentFetchIncomplete:true,externalMessageId:"provider-failed-second-file"};
  await ingestSupplierReply(quarantine);const unresolved=await db.supplierEmailReply.findFirstOrThrow({where:{externalMessageId:quarantine.externalMessageId}});
  expect(JSON.parse(unresolved.extractedJson!)).toMatchObject({attachmentState:"UNRESOLVED",rows:[]});
  expect(getRecordedTransportMessages()).toHaveLength(1);expect(await db.supplierQuote.count()).toBe(0);expect(fetch).not.toHaveBeenCalled();
 });
});

it.each(["expiry","withdrawal","unknown","claimed","prior-attempt","provider-receipt","reconciled","no-current-alternate","still-current","paused"] as const)(
 "grouped reservation replacement is limited to untouched and positively stale holds: %s",async control=>{
 const fetch=enable();
 await fixture(async x=>{
  expect(x.group.members.map(m=>m.lineNo)).toEqual([1,2]);
  const time=new Date(Date.now()+(control==="withdrawal"||control==="still-current"?1:49)*3600000);
  const recordedAt=new Date(Date.now()+10);
  const old=await db.outboundMessage.create({data:{organizationId:x.tenant,kind:OPTIONS_REHEARSAL_KIND,channel:"EMAIL",
   operationKey:x.group.operationKey,recipient:x.from,subject:x.group.subject,body:x.group.text,relatedType:"Enquiry",relatedId:x.e,
   metadataJson:JSON.stringify(groupMeta(x.group)),createdAt:recordedAt,maxAttempts:1,
   ...(control==="unknown"?{status:"UNKNOWN",attempts:1,claimedAt:recordedAt}:{}),
   ...(control==="claimed"?{claimedAt:recordedAt,claimToken:"existing-claim",leaseExpiresAt:time}:{}),
   ...(control==="prior-attempt"?{attempts:1}:{}),
   ...(control==="provider-receipt"?{providerMessageId:"recorded-old-receipt"}:{}),
   ...(control==="reconciled"?{reconciledAt:recordedAt}:{})
  }});
  const alternate=control==="no-current-alternate"?null:await x.alternate(time);
  if(control==="withdrawal")await db.supplier.update({where:{id:x.s},data:{doNotContact:true}});
  if(control==="paused")await db.sourcingPolicy.update({where:{organizationId:x.tenant},data:{pausedAt:recordedAt}});
  setSourcingClock(time);
  const results=await Promise.all([runRecordedOptionsDispatch(x.e),runRecordedOptionsDispatch(x.e)]);
  const untouched=await db.outboundMessage.findUniqueOrThrow({where:{id:old.id}});
  if(control==="expiry"||control==="withdrawal"){
   expect(untouched).toMatchObject({status:"CANCELLED",attempts:0,providerMessageId:null,claimToken:null,claimedAt:null});
   expect(untouched.lastError).toContain("Retired before any attempt");
   expect(results.reduce((total,x)=>total+x.captured,0)).toBe(1);
   const messages=getRecordedTransportMessages();
   expect(messages).toHaveLength(1);expect(messages[0]).toMatchObject({to:alternate,from:procurement,simulated:true});
   expect(messages[0].text).toContain("Line 1: DIN 931 HEX BOLT M12 metric coarse");
   expect(messages[0].text).toContain("Line 2: DIN 931 HEX BOLT M16 metric coarse");
   const all=await db.outboundMessage.findMany({where:{relatedId:x.e},select:{status:true,recipient:true,attempts:true},orderBy:{createdAt:"asc"}});
   expect(all).toEqual(expect.arrayContaining([{status:"CANCELLED",recipient:x.from,attempts:0},{status:"SENT",recipient:alternate,attempts:1}]));
   expect(all).toHaveLength(2);
   expect((await runRecordedOptionsDispatch(x.e)).captured).toBe(0);
   expect(getRecordedTransportMessages()).toHaveLength(1);
  } else if(control==="still-current"){
   expect(untouched).toMatchObject({status:"SENT",attempts:1,recipient:x.from});
   expect(results.reduce((total,r)=>total+r.captured,0)).toBe(1);
   expect(getRecordedTransportMessages()).toHaveLength(1);
   expect(getRecordedTransportMessages()[0].to).toBe(x.from);
   expect(await db.outboundMessage.count({where:{relatedId:x.e}})).toBe(1);
  } else {
   expect(untouched).toEqual(old);
   expect(results.every(result=>result.captured===0)).toBe(true);
   expect(getRecordedTransportMessages()).toHaveLength(0);
   expect(await db.outboundMessage.count({where:{relatedId:x.e}})).toBe(1);
  }
  expect(fetch).not.toHaveBeenCalled();
 },true);
});
