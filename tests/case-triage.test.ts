import {randomUUID} from "node:crypto";
import {expect,it,vi} from "vitest";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {ingestInboundMessage,processInboundMessage} from "../src/lib/workflow/enquiry";
import {readCaseTriage,recordCaseDisposition} from "../src/lib/procurement/caseTriage";
import {caseRequestSource} from "../src/lib/procurement/responsesAgent";

const enabled=process.env.ARGUS_NEUTRAL_TRIAGE_TEST==="1";
it.skipIf(!enabled)("ingests real neutral rows before classification, scopes later disposition, parks unsafe channels, and leaves unrelated traffic alone",async()=>{
 const u=new URL(process.env.DATABASE_URL??"invalid://none");
 if(u.hostname!=="127.0.0.1"||!/^\/argus_vt_[0-9a-f]{12}_test_/.test(u.pathname)||process.env.ARGUS_TRANSPORT!=="recording"||!process.env.NODE_OPTIONS?.includes("integration-net-fence.cjs")||process.env.NODE_ENV!=="test")throw Error("Dedicated isolated test harness required");
 vi.stubEnv("ARGUS_AGENT_FIRST_ENABLED","1");
 const wire=vi.spyOn(globalThis,"fetch").mockImplementation(async()=>{throw Error("No network allowed");});
 try{
 const tenant=(await rawDb.organization.create({data:{slug:"triage-"+randomUUID(),name:"Triage fixture"}})).id;
 await runWithTenant({organizationId:tenant,source:"test"},async()=>{
  const address="sales@fixture.invalid",from="buyer@fixture.invalid";
  const conn=await db.mailboxConnection.create({data:{organizationId:tenant,provider:"GMAIL",role:"SALES",status:"CONNECTED",address}});
  await db.contact.create({data:{email:from,kind:"CUSTOMER"}});
  await db.sourcingPolicy.create({data:{organizationId:tenant,commercialWorkflow:"OWNER_APPROVAL",outreachEnabled:false}});
  const pol={enabled:true,processor:"OPENAI_RESPONSES",allowSalesText:true,mailbox:address,agentFirst:{enabled:true,maxUsd:1,maxCalls:8}};
  await db.appSetting.create({data:{organizationId:tenant,key:"procurement.agent.v1",value:JSON.stringify(pol)}});
  const make=(body:string,origin=conn.id,headers?:Record<string,string>)=>ingestInboundMessage({channel:"EMAIL",externalMessageId:randomUUID(),conversationExternalId:"common-test-thread",from,to:address,subject:"Fixture",body,headers,nativeSalesOrigin:{provider:"GMAIL",address,connectionId:origin}});
  const ask="We would like a price for 12 steel clamps.",offer="Our offer is AED 7 per clamp.",follow="Thanks for your earlier quotation.";
  const list=await Promise.all([make(ask),make(offer),make(follow)]);
  const res=[];for(const msg of list)res.push(await processInboundMessage(msg.messageId));
  expect(res.map(v=>v.outcome)).toEqual(Array(3).fill("neutral_case_created"));
  expect(new Set(res.map(v=>v.enquiryId)).size).toBe(3);
  for(let n=0;n<3;n++){
   const e=res[n].enquiryId!,id=list[n].messageId;
   expect((await db.enquiry.findFirstOrThrow({where:{id:e}})).classification).toBe("UNCLEAR");
   expect((await db.message.findFirstOrThrow({where:{id}})).classification).toBeNull();
   expect((await processInboundMessage(id)).enquiryId).toBe(e);
   expect(await db.backgroundJob.count({where:{type:"EXTRACT_ENQUIRY",idempotencyKey:"neutral-case:"+id}})).toBe(1);
   expect((await db.$transaction(tx=>readCaseTriage(tx,tenant,e,id)))?.state).toBe("PENDING");
  }
  const first=(addr:string)=>ingestInboundMessage({channel:"EMAIL",externalMessageId:randomUUID(),from:addr,to:address,subject:"New contact",body:ask,nativeSalesOrigin:{provider:"GMAIL",address,connectionId:conn.id}});
  const unapproved=await first("unapproved@fixture.invalid");expect((await processInboundMessage(unapproved.messageId)).outcome).toBe("agent_source_held");
  await db.appSetting.update({where:{organizationId_key:{organizationId:tenant,key:"procurement.agent.v1"}},data:{value:JSON.stringify({...pol,allowFirstContactTriage:true})}});
  const outside="first@fixture.invalid",approved=await first(outside);expect((await processInboundMessage(approved.messageId)).outcome).toBe("neutral_case_created");
  expect((await db.contact.findFirstOrThrow({where:{email:outside}})).kind).toBe("UNKNOWN");
  const supplier="seller@fixture.invalid";await db.contact.create({data:{email:supplier,kind:"SUPPLIER"}});const sellerMsg=await first(supplier);expect((await processInboundMessage(sellerMsg.messageId)).outcome).toBe("neutral_case_created");
  for(const msg of [approved,sellerMsg]){
   const e=(await db.message.findFirstOrThrow({where:{id:msg.messageId}})).enquiryId!,job=await db.backgroundJob.findFirstOrThrow({where:{idempotencyKey:"neutral-case:"+msg.messageId}});
   const j={enquiryId:e,workerId:"negative-buyer-identity",attempt:1,jobId:job.id};await db.backgroundJob.update({where:{id:job.id},data:{status:"PROCESSING",lockedBy:j.workerId,attempts:1,leaseExpiresAt:new Date(Date.now()+60000)}});
   const s=(await db.$transaction(tx=>caseRequestSource(tx,tenant,j))).data!;await db.$transaction(tx=>recordCaseDisposition(tx,tenant,j,s,{disposition:"DEMAND",sourceQuote:ask}));
   expect((await db.enquiry.findFirstOrThrow({where:{id:e}})).customerEmail).toBeNull();
  }
  const attached=await ingestInboundMessage({channel:"EMAIL",externalMessageId:randomUUID(),from,to:address,subject:"With original",body:ask,nativeSalesOrigin:{provider:"GMAIL",address,connectionId:conn.id},attachments:[{filename:"image.png",buffer:Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a/nkAAAAASUVORK5CYII=","base64")}]});
  const withFile=await processInboundMessage(attached.messageId);expect(withFile.outcome).toBe("neutral_case_created");
  const bad=await make(ask,"foreign-connection");
  expect((await processInboundMessage(bad.messageId)).outcome).toBe("agent_source_held");
  const failed=await make(ask,conn.id,{"Authentication-Results":"fixture; dmarc=fail"});
  expect((await processInboundMessage(failed.messageId)).outcome).toBe("agent_source_held");
  const e=res[0].enquiryId!,id=list[0].messageId;
  const job=await db.backgroundJob.findFirstOrThrow({where:{idempotencyKey:"neutral-case:"+id}});
  const j={enquiryId:e,workerId:"unit-worker",attempt:1,jobId:job.id};
  await db.backgroundJob.update({where:{id:job.id},data:{status:"PROCESSING",lockedBy:j.workerId,attempts:1,leaseExpiresAt:new Date(Date.now()+60000)}});
  const sc=await db.$transaction(tx=>caseRequestSource(tx,tenant,j));
  expect(sc.data).not.toBeNull();const source=sc.data!;
  const d={disposition:"DEMAND",sourceQuote:ask},invoke=(data:unknown,scope=source,lease=j)=>db.$transaction(tx=>recordCaseDisposition(tx,tenant,lease,scope,data));
  await expect(invoke(d,source,{...j,workerId:"other"})).rejects.toThrow("TRIAGE_LEASE_LOST");
  await expect(invoke({...d,sourceQuote:offer})).rejects.toThrow("TRIAGE_EVIDENCE_NOT_CURRENT");
  await expect(invoke(d,{...source,sourceVersion:"old"})).rejects.toThrow("TRIAGE_EVIDENCE_NOT_CURRENT");
  await expect(invoke(d)).resolves.toMatchObject({ok:true,code:"TRIAGE_DEMAND"});
  expect((await db.enquiry.findFirstOrThrow({where:{id:e}})).customerEmail).toBe(from);
  await expect(invoke(d)).resolves.toMatchObject({ok:true,code:"TRIAGE_DEMAND"});
  await expect(invoke({...d,disposition:"MIXED"})).rejects.toThrow("TRIAGE_DISPOSITION_ALREADY_RECORDED");
  for(const [index,disposition] of [[1,"NON_DEMAND"],[2,"INSUFFICIENT"]] as const){
   const target=res[index].enquiryId!,origin=list[index].messageId,jb=await db.backgroundJob.findFirstOrThrow({where:{idempotencyKey:"neutral-case:"+origin}});
   const work={...j,enquiryId:target,jobId:jb.id};await db.backgroundJob.update({where:{id:jb.id},data:{status:"PROCESSING",lockedBy:j.workerId,attempts:1,leaseExpiresAt:new Date(Date.now()+60000)}});
   const src=(await db.$transaction(tx=>caseRequestSource(tx,tenant,work))).data!;
   await db.$transaction(tx=>recordCaseDisposition(tx,tenant,work,src,{disposition,sourceQuote:index===1?offer:follow}));
   const enq=await db.enquiry.findFirstOrThrow({where:{id:target}});expect(enq.status).toBe(index===1?"IGNORED":"NEEDS_REVIEW");expect(enq.customerEmail).toBeNull();
  }
  const fileCase=withFile.enquiryId!,messageId=attached.messageId,fjob=await db.backgroundJob.findFirstOrThrow({where:{idempotencyKey:"neutral-case:"+messageId}});
  const fj={...j,enquiryId:fileCase,jobId:fjob.id};await db.backgroundJob.update({where:{id:fjob.id},data:{status:"PROCESSING",lockedBy:j.workerId,attempts:1,leaseExpiresAt:new Date(Date.now()+60000)}});
  const fileSource=(await db.$transaction(tx=>caseRequestSource(tx,tenant,fj))).data!;expect(fileSource.attachments).toHaveLength(1);
  const submitFile=()=>db.$transaction(tx=>recordCaseDisposition(tx,tenant,fj,fileSource,d));
  await expect(submitFile()).rejects.toThrow("TRIAGE_ORIGINAL_INSPECTION_REQUIRED");
  const original=fileSource.attachments[0],memKey="procurement.case.v2:"+fileCase;
  const memory=(digest:string)=>JSON.stringify({history:[{ok:true,event:messageId,version:fileSource.sourceVersion,action:"inspect_original_attachment",code:"ORIGINAL_VERIFIED_DECORATION",refs:[messageId,original.id,digest]}]});
  // Scoped receipt contract from the sibling inspector; synthetic ledger injection, not an image-read claim.
  await db.appSetting.create({data:{organizationId:tenant,key:memKey,value:memory("mismatched")}});await expect(submitFile()).rejects.toThrow("TRIAGE_ORIGINAL_INSPECTION_REQUIRED");
  await db.appSetting.update({where:{organizationId_key:{organizationId:tenant,key:memKey}},data:{value:memory(original.sha256)}});await expect(submitFile()).resolves.toMatchObject({code:"TRIAGE_DEMAND"});
  expect(await db.enquiryItem.count()).toBe(0);expect(await db.supplierThread.count()).toBe(0);expect(await db.approval.count()).toBe(0);
  expect(await db.sourcingEvent.count({where:{type:"PROC_CASE_DISPOSITION"}})).toBe(6);
  await db.message.update({where:{id},data:{classificationSource:"owner"}});
  await expect(invoke(d)).rejects.toThrow("TRIAGE_SOURCE_CHANGED_OR_REVOKED");
  await db.appSetting.update({where:{organizationId_key:{organizationId:tenant,key:"procurement.agent.v1"}},data:{value:JSON.stringify({...pol,agentFirst:{enabled:true}})}});
  const malformed=await make(ask);expect((await processInboundMessage(malformed.messageId)).outcome).toBe("agent_policy_held");expect((await db.message.findFirstOrThrow({where:{id:malformed.messageId}})).enquiryId).toBeNull();
  vi.stubEnv("ARGUS_AGENT_FIRST_ENABLED","0");const old=await make("Thank you for the information.");expect((await processInboundMessage(old.messageId)).outcome).not.toBe("neutral_case_created");
  expect(wire).not.toHaveBeenCalled();
 });
 }finally{wire.mockRestore();vi.unstubAllEnvs();}
});