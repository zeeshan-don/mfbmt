import {createHash,randomUUID} from "node:crypto";
import {expect,it} from "vitest";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {encryptSecret} from "../src/lib/crypto";
import {nativeReadingPreview,provisionNativeReading,readVerifiedWaitingSalesConsent,pausedSalesReadingPreview,provisionPausedSalesReading,readVerifiedPausedSalesConsent} from "../src/lib/procurement/existingTenantIntakePolicy";
import {ingestInboundMessage,processInboundMessage} from "../src/lib/workflow/enquiry";
import {drainPendingSalesReadOnly,pendingSalesKey,finishedPendingSalesKey} from "../src/lib/procurement/pendingIntakeReplay";
import {caseRequestSource} from "../src/lib/procurement/responsesAgent";
import {isResponsesOwned} from "../src/lib/procurement/ownership";
import {buildCaseFrame} from "../src/lib/procurement/caseActions";
const digest=(s:string)=>createHash("sha256").update(s).digest("hex");
it("replays only this deployment's verified waiting Sales mail once, under exact owner consent and a preserved pause",async()=>{
 expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const address="sales@controlled.invalid";
 const tenant=<T>(organizationId:string,fn:()=>Promise<T>)=>runWithTenant({organizationId,source:"test"},fn);
 async function createWorkspace(){
  const org=(await rawDb.organization.create({data:{slug:"pending-sales-"+randomUUID(),name:"Controlled pending replay"}})).id;
  return tenant(org,async()=>{
   const user=await db.user.create({data:{organizationId:org,email:randomUUID()+"@owner.invalid",name:"Owner",passwordHash:"fixture",role:"OWNER",isActive:true}});
   const box=await db.mailboxConnection.create({data:{organizationId:org,role:"SALES",provider:"GMAIL",address,status:"CONNECTED",configJson:JSON.stringify({accountEmail:address,googleSubject:randomUUID(),grantedScopes:["https://www.googleapis.com/auth/gmail.readonly"],sendingEnabled:false}),secretsJson:JSON.stringify({REFRESH_TOKEN:encryptSecret("fixture-only")})}});
   const policy=await db.sourcingPolicy.create({data:{organizationId:org,commercialWorkflow:"OWNER_APPROVAL",outreachEnabled:true,pausedAt:new Date("2025-01-01T00:00:00.000Z")}});
   await db.appSetting.create({data:{organizationId:org,key:"commercial.limits",value:JSON.stringify({monthlyAiBudgetAed:20,webSearchEnabled:true})}});
   return {org,box,policy,actor:{id:user.id,organizationId:org,role:"OWNER"}};
  });
 }
 const a=await createWorkspace(),b=await createWorkspace();
 type Workspace=typeof a;
 const mark=(org:string,id:string)=>tenant(org,()=>db.appSetting.findUnique({where:{organizationId_key:{organizationId:org,key:pendingSalesKey(id)}}}));
 const ingest=(w:Workspace,extra:Partial<Parameters<typeof ingestInboundMessage>[0]>={})=>tenant(w.org,()=>ingestInboundMessage({channel:"EMAIL",externalMessageId:randomUUID(),from:randomUUID()+"@buyer.invalid",to:address,subject:"Please quote",body:"M6 hex nuts - 10 pcs",nativeSalesOrigin:{connectionId:w.box.id,address,provider:"GMAIL"},...extra}));
 const processMail=(w:Workspace,id:string)=>tenant(w.org,()=>processInboundMessage(id));
 const sendHeld=async(w:Workspace,extra:Partial<Parameters<typeof ingestInboundMessage>[0]>={})=>{const m=await ingest(w,extra);await processMail(w,m.messageId);return m.messageId};
 const csv=Buffer.from("Item,Description,Quantity,Unit\n1,M6 hex nuts,10,pcs", "utf8");
 const genuine=await sendHeld(a,{attachments:[{filename:"lines.csv",buffer:csv}]}),other=await sendHeld(b);
 expect(await mark(a.org,genuine)).not.toBeNull();expect(await mark(b.org,other)).not.toBeNull();expect(await mark(a.org,other)).toBeNull();
 const marker=JSON.parse((await mark(a.org,genuine))!.value);
 expect(marker).toMatchObject({org:a.org,sourceId:genuine,connectionId:a.box.id,v:1});expect(marker.fingerprint).toMatch(/^[a-f0-9]{64}$/);expect(JSON.stringify(marker)).not.toContain("M6");expect(JSON.stringify(marker)).not.toContain(address);
 const before=await mark(a.org,genuine);expect((await processMail(a,genuine)).outcome).toBe("agent_policy_held");expect((await mark(a.org,genuine))!.value).toBe(before!.value);
 // Generic pre-cutover source and forwarded, wrong-inbox, private, owner-classified
 // and explicitly disabled-policy messages are never promoted by the marker sweep.
 const historical=await ingest(a);
 await tenant(a.org,async()=>{const m=await db.message.findUniqueOrThrow({where:{id:historical.messageId}});const v=JSON.parse(m.rawMeta??"{}");delete v.nativePendingCutoverV1;await db.message.update({where:{id:m.id},data:{rawMeta:JSON.stringify(v)}})});
 await processMail(a,historical.messageId);expect(await mark(a.org,historical.messageId)).toBeNull();
 const forwarded=await sendHeld(a,{subject:"Fwd: supplier offer",headers:{"References":"<old@fixture.invalid>"}}),wrong=await sendHeld(a,{to:"procurement@controlled.invalid"});
 expect(await mark(a.org,forwarded)).toBeNull();expect(await mark(a.org,wrong)).toBeNull();
 const privateSender="private@buyer.invalid";
 await tenant(a.org,()=>db.excludedContact.create({data:{organizationId:a.org,identifier:privateSender,category:"PERSONAL"}}));
 const privateSource=await ingest(a,{from:privateSender});expect(privateSource.ignored).toBe(true);expect(await mark(a.org,privateSource.messageId)).toBeNull();
 const stale=await sendHeld(a),stalePrivateSender="newly-excluded@buyer.invalid",stalePrivate=await sendHeld(a,{from:stalePrivateSender});
 await tenant(a.org,()=>db.message.update({where:{id:stale},data:{body:"changed after hold",bodyHash:digest("changed after hold")}}));
 await tenant(a.org,()=>db.excludedContact.create({data:{organizationId:a.org,identifier:stalePrivateSender,category:"PERSONAL"}}));
 const ownerOverride=await sendHeld(a);await tenant(a.org,()=>db.message.update({where:{id:ownerOverride},data:{classification:"BUSINESS_OTHER",classificationSource:"owner"}}));
 await tenant(b.org,()=>db.appSetting.create({data:{organizationId:b.org,key:"procurement.agent.v1",value:JSON.stringify({enabled:false})}}));
 const disabled=await sendHeld(b);expect(await mark(b.org,disabled)).toBeNull();
 expect(await tenant(a.org,()=>drainPendingSalesReadOnly(a.org))).toEqual({released:0,stale:0});
 const preview=await nativeReadingPreview(a.actor);expect(preview?.status).toBe("AUTHORIZE");expect(await provisionNativeReading(a.actor,preview!.stamp,true)).toBe("READY");
 expect(await tenant(a.org,()=>db.$transaction(tx=>readVerifiedWaitingSalesConsent(tx,a.org)))).not.toBeNull();
 const duringPause=await sendHeld(a);
 expect(JSON.parse((await mark(a.org,duringPause))!.value)).toMatchObject({kind:"WAITING_PAUSE",pauseScope:{pausedAt:a.policy.pausedAt!.toISOString()}});
 expect(await tenant(a.org,()=>db.enquiry.count({where:{organizationId:a.org}}))).toBe(0);
 // Company pause is unchanged and blocks all automatic replay despite new consent.
 expect(await tenant(a.org,()=>drainPendingSalesReadOnly(a.org))).toEqual({released:0,stale:0});
 expect((await tenant(a.org,()=>db.sourcingPolicy.findUniqueOrThrow({where:{id:a.policy.id}}))).pausedAt?.toISOString()).toBe(a.policy.pausedAt?.toISOString());
 expect(await tenant(b.org,()=>drainPendingSalesReadOnly(b.org))).toEqual({released:0,stale:0});
 // A distinct signed, current pause-epoch approval explicitly permits only
 // existing waiting Sales reading. The broad production pause is never changed.
 expect(await tenant(a.org,()=>db.$transaction(tx=>readVerifiedPausedSalesConsent(tx,a.org)))).toBeNull();
 const pausePreview=await pausedSalesReadingPreview(a.actor);expect(pausePreview?.status).toBe("AUTHORIZE");
 expect(await provisionPausedSalesReading(a.actor,pausePreview!.stamp,false)).not.toBe("READY");
 expect(await provisionPausedSalesReading(a.actor,pausePreview!.stamp,true)).toBe("READY");
 const pausedConsent=await tenant(a.org,()=>db.$transaction(tx=>readVerifiedPausedSalesConsent(tx,a.org)));
 expect(pausedConsent).toMatchObject({mailbox:address,actorId:a.actor.id,pausedAt:a.policy.pausedAt!.toISOString(),waitingSalesIntake:true});
 expect((await tenant(a.org,()=>db.sourcingPolicy.findUniqueOrThrow({where:{id:a.policy.id}}))).pausedAt?.toISOString()).toBe(a.policy.pausedAt?.toISOString());
 const results=await Promise.allSettled([tenant(a.org,()=>drainPendingSalesReadOnly(a.org)),tenant(a.org,()=>drainPendingSalesReadOnly(a.org))]);
 expect(results.some(r=>r.status==="fulfilled")).toBe(true);
 await tenant(a.org,()=>drainPendingSalesReadOnly(a.org));
 const enq=await tenant(a.org,()=>db.enquiry.findMany({where:{organizationId:a.org}}));expect(enq).toHaveLength(2);
 const linked=await tenant(a.org,()=>db.message.findUniqueOrThrow({where:{id:genuine}})),pausedLinked=await tenant(a.org,()=>db.message.findUniqueOrThrow({where:{id:duringPause}}));
 const id=linked.enquiryId!;expect(id).toBeTruthy();expect(pausedLinked.enquiryId).toBeTruthy();expect(pausedLinked.enquiryId).not.toBe(id);
 expect(await mark(a.org,duringPause)).toBeNull();expect(await tenant(a.org,()=>db.backgroundJob.count({where:{organizationId:a.org,idempotencyKey:"neutral-case:"+duringPause}}))).toBe(1);
 const freshPaused=await sendHeld(a);const freshLinked=await tenant(a.org,()=>db.message.findUniqueOrThrow({where:{id:freshPaused}}));expect(freshLinked.enquiryId).toBeTruthy();expect(await mark(a.org,freshPaused)).toBeNull();
 const pausedSource=await tenant(a.org,()=>db.$transaction(tx=>caseRequestSource(tx,a.org,{enquiryId:pausedLinked.enquiryId!,jobId:"",workerId:"",attempt:0})));
 expect(pausedSource.data).toMatchObject({readOnlyHeldReplay:true,allowCommercialData:false,allowPublicResearch:false,allowNonbindingRfq:false});
 const directSource=await tenant(a.org,()=>db.$transaction(tx=>caseRequestSource(tx,a.org,{enquiryId:freshLinked.enquiryId!,jobId:"",workerId:"",attempt:0})));
 expect(directSource.data).toMatchObject({readOnlyHeldReplay:true,allowNonbindingRfq:false});
 expect(await mark(a.org,genuine)).toBeNull();
 expect(await tenant(a.org,()=>isResponsesOwned(id))).toBe(true);
 expect(await tenant(b.org,()=>isResponsesOwned(id))).toBe(false);
 // Malformed tenant marker cannot claim an unrelated legacy enquiry.
 const legacy=await tenant(a.org,()=>db.enquiry.create({data:{organizationId:a.org,publicRef:"ENQ-LOCAL-HISTORICAL",channel:"EMAIL",rawText:"",classification:"RFQ",status:"NEEDS_REVIEW"}}));
 await tenant(a.org,()=>db.appSetting.create({data:{organizationId:a.org,key:"procurement.case.triage.v1:"+legacy.id,value:JSON.stringify({v:1,organizationId:a.org,enquiryId:legacy.id,sourceId:genuine,fingerprint:"0".repeat(64),state:"PENDING",sourceVersion:null,quoteHash:null})}}));
 expect(await tenant(a.org,()=>isResponsesOwned(legacy.id))).toBe(false);
 const result=await tenant(a.org,()=>db.appSetting.findUniqueOrThrow({where:{organizationId_key:{organizationId:a.org,key:finishedPendingSalesKey(genuine)}}}));expect(JSON.parse(result.value)).toMatchObject({state:"RELEASED",enquiryId:id});
 const sources=[historical.messageId,forwarded,wrong,stale,stalePrivate,ownerOverride];
 for(const sourceId of sources){const m=await tenant(a.org,()=>db.message.findUniqueOrThrow({where:{id:sourceId}}));expect(m.enquiryId).toBeNull();}
 expect(await tenant(a.org,()=>db.backgroundJob.count({where:{organizationId:a.org,idempotencyKey:"neutral-case:"+genuine}}))).toBe(1);
 expect((await tenant(a.org,()=>db.sourcingPolicy.findUniqueOrThrow({where:{id:a.policy.id}}))).pausedAt?.toISOString()).toBe(a.policy.pausedAt?.toISOString());
 const job={enquiryId:id,jobId:"",workerId:"",attempt:0};
 const current=await tenant(a.org,()=>db.$transaction(tx=>caseRequestSource(tx,a.org,job)));
 expect(current.code).toBe("CURRENT_REQUEST");
 expect(current.data?.attachments).toHaveLength(1);expect(current.data?.attachments[0].sha256).toBe(createHash("sha256").update(csv).digest("hex"));
 const grant=await tenant(a.org,()=>db.appSetting.findFirstOrThrow({where:{organizationId:a.org,key:"procurement.original-evidence.v1:"+genuine}}));
 expect(JSON.parse(grant.value)).toMatchObject({sourceVersion:current.version,attachments:[{id:current.data!.attachments[0].id,sha256:current.data!.attachments[0].sha256}]});
 expect(current.data).toMatchObject({readOnlyHeldReplay:true,allowCommercialData:false,allowPublicResearch:false,allowNonbindingRfq:false,stockDraftEnabled:false});
 // A normal subsequent native planner must offer only request-reading actions.
 const frame=await tenant(a.org,()=>db.$transaction(async tx=>{
  await tx.appSetting.create({data:{organizationId:a.org,key:"procurement.agent.run.v1:"+id,value:JSON.stringify({version:1,engine:"RESPONSES",sourceVersion:current.version,phase:"READING",calls:0,read:false})}});
  return buildCaseFrame(tx,{tenant:a.org,enquiry:id},job,{version:current.version,revision:0,calls:0,charge:0,last:"READY",history:[]});
 }));
 expect(frame?.operations.map(o=>o.spec.name)).toEqual(["read_request"]);
 // Policy receipt revocation blocks even the local source through the normal worker adapter.
 const consentRow=await tenant(a.org,()=>db.appSetting.findUniqueOrThrow({where:{organizationId_key:{organizationId:a.org,key:"procurement.reading-consent.v1"}}}));
 await tenant(a.org,()=>db.appSetting.delete({where:{organizationId_key:{organizationId:a.org,key:consentRow.key}}}));
 const denied=await tenant(a.org,()=>db.$transaction(tx=>caseRequestSource(tx,a.org,job)));expect(denied.data).toBeNull();
 expect(await tenant(b.org,()=>db.enquiry.count({where:{organizationId:b.org}}))).toBe(0);
 for(const w of [a,b]){expect(await tenant(w.org,()=>db.outboundMessage.count({where:{organizationId:w.org}}))).toBe(0);expect(await tenant(w.org,()=>db.approval.count({where:{organizationId:w.org}}))).toBe(0);expect(await tenant(w.org,()=>db.aiUsage.count({where:{organizationId:w.org}}))).toBe(0);}
},120000);
