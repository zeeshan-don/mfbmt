import {randomUUID} from "node:crypto";
import {expect,it,vi} from "vitest";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {encryptSecret} from "../src/lib/crypto";
import {nativeReadingPreview,provisionNativeReading,restoreVerifiedNativeReadingForSetup,readVerifiedWaitingSalesConsent,pausedSalesReadingPreview,provisionPausedSalesReading,readVerifiedPausedSalesConsent,revokePausedSalesReading} from "../src/lib/procurement/existingTenantIntakePolicy";

import {ingestInboundMessage,processInboundMessage} from "../src/lib/workflow/enquiry";
it("requires explicit current-owner consent to the exact verified source and budget; preserves pause, prior denials, and all commercial/outbound gates",async()=>{
 const u=new URL(process.env.DATABASE_URL!);expect(u.hostname).toBe("127.0.0.1");expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const org=(await rawDb.organization.create({data:{slug:"native-consent-"+randomUUID(),name:"Existing tenant"}})).id;
 const other=(await rawDb.organization.create({data:{slug:"native-consent-other-"+randomUUID(),name:"Other tenant"}})).id;
 const tenant=<T>(id:string,fn:()=>Promise<T>)=>runWithTenant({organizationId:id,source:"test"},fn);
 const createUser=(id:string,role:string)=>tenant(id,()=>db.user.create({data:{organizationId:id,role,isActive:true,name:"Fixture",email:randomUUID()+"@fixture.invalid",passwordHash:"fixture"}}));
 const own=await createUser(org,"OWNER"),staff=await createUser(org,"STAFF"),foreign=await createUser(other,"OWNER");
 const actor={id:own.id,organizationId:org,role:"OWNER"};
 const unknown=async (tenantId:string,sales:string,connectionId:string,subject:string)=>tenant(tenantId,async()=>{
  const buyer=randomUUID()+"@unknown-buyer.invalid";
  expect(await db.contact.count({where:{organizationId:tenantId,email:buyer}})).toBe(0);
  const msg=await ingestInboundMessage({channel:"EMAIL",externalMessageId:randomUUID(),from:buyer,to:sales,subject,body:"Please quote 4 PCS of steel nuts.",nativeSalesOrigin:{provider:"GMAIL",address:sales,connectionId}});
  return processInboundMessage(msg.messageId);
 });
 const address="sales@controlled.invalid";
 const config=(address:string,subject:string)=>JSON.stringify({accountEmail:address,googleSubject:subject,grantedScopes:["https://www.googleapis.com/auth/gmail.readonly","https://www.googleapis.com/auth/gmail.send"],sendingEnabled:true});
 const box=await tenant(org,()=>db.mailboxConnection.create({data:{organizationId:org,role:"SALES",provider:"GMAIL",address,status:"CONNECTED",configJson:config(address,"fixture-sales"),secretsJson:JSON.stringify({REFRESH_TOKEN:encryptSecret("fixture-only")})}}));
 await tenant(org,()=>db.mailboxConnection.create({data:{organizationId:org,role:"PROCUREMENT",provider:"GMAIL",address:"proc@controlled.invalid",status:"CONNECTED",configJson:JSON.stringify({...JSON.parse(config("proc@controlled.invalid","fixture-proc")),sendingEnabled:false}),secretsJson:JSON.stringify({REFRESH_TOKEN:encryptSecret("fixture-only")})}}));
 const pause=new Date("2025-01-01T00:00:00.000Z");
 await tenant(org,()=>db.sourcingPolicy.create({data:{organizationId:org,commercialWorkflow:"OWNER_APPROVAL",pausedAt:pause,outreachEnabled:true}}));
 const limit=JSON.stringify({monthlyAiBudgetAed:20,webSearchEnabled:false});
 await tenant(org,()=>db.appSetting.create({data:{organizationId:org,key:"commercial.limits",value:limit}}));
 const readPolicy=()=>tenant(org,()=>db.appSetting.findFirst({where:{organizationId:org,key:"procurement.agent.v1"}}));
 expect(await readPolicy()).toBeNull();
 expect(await pausedSalesReadingPreview(actor)).toBeNull();
 const view=await nativeReadingPreview(actor);expect(view?.status).toBe("AUTHORIZE");expect(view?.sales).toBe(address);expect(view?.monthlyAed).toBe(20);
 expect(await nativeReadingPreview({...actor,id:staff.id})).toBeNull();
 expect(await provisionNativeReading({...actor,id:foreign.id},view!.stamp,true)).toBe("DENIED");
 expect(await provisionNativeReading(actor,view!.stamp,false)).toBe("DENIED");
 expect(await readPolicy()).toBeNull();
 // A stale form issued before channel identity or budget changes is never assent.
 await tenant(org,()=>db.mailboxConnection.update({where:{id:box.id},data:{address:"other@controlled.invalid",configJson:config("other@controlled.invalid","new-identity")}}));
 expect(await provisionNativeReading(actor,view!.stamp,true)).toBe("CHANGED");
 const changed=await nativeReadingPreview(actor);
 expect(await provisionNativeReading(actor,changed!.stamp,true)).toBe("READY");
 expect(await provisionNativeReading(actor,changed!.stamp,true)).toBe("READY");
 const native=JSON.parse((await readPolicy())!.value);
 // Tool eligibility is separate from read-only mailbox send consent, the active company pause,
 // and the independently authorized standing dispatch grant. It cannot itself send anything.
 expect(native).toMatchObject({enabled:true,processor:"OPENAI_RESPONSES",mailbox:"other@controlled.invalid",allowSalesText:true,allowFirstContactTriage:true,allowSalesDocuments:true,allowProcurementText:true,allowUnmatchedProcurementTriage:true,allowPublicResearch:false,allowNonbindingRfq:true,agentFirst:{enabled:true}});
 expect(await tenant(org,()=>db.auditLog.count({where:{organizationId:org,action:"procurement.native_reading_authorized",actorId:own.id}}))).toBe(1);
 const waiting=()=>tenant(org,()=>db.$transaction(tx=>readVerifiedWaitingSalesConsent(tx,org)));
 expect(await waiting()).toMatchObject({actorId:own.id,mailbox:"other@controlled.invalid"});
 // A separate, initially absent paused-read scope is needed. No global stop,
 // company pause or commercial consent is changed by this choice.
 const paused=()=>tenant(org,()=>db.$transaction(tx=>readVerifiedPausedSalesConsent(tx,org)));
 expect(await paused()).toBeNull();
 expect((await unknown(org,"other@controlled.invalid",box.id,"Waiting for paused reading permission")).outcome).toBe("agent_policy_held");
 vi.stubEnv("ARGUS_RESPONSES_ENABLED","1");
 const stalePaused=await pausedSalesReadingPreview(actor);
 expect(stalePaused).toMatchObject({status:"AUTHORIZE",waitingSalesIntake:true});
 expect(await provisionPausedSalesReading(actor,stalePaused!.stamp,false)).toBe("DENIED");
 expect(await provisionPausedSalesReading({...actor,id:foreign.id},stalePaused!.stamp,true)).toBe("DENIED");
 await tenant(org,()=>db.sourcingPolicy.update({where:{organizationId:org},data:{version:{increment:1}}}));
 expect(await provisionPausedSalesReading(actor,stalePaused!.stamp,true)).toBe("CHANGED");
 const freshPaused=await pausedSalesReadingPreview(actor);
 expect(await provisionPausedSalesReading(actor,freshPaused!.stamp,true)).toBe("READY");
 expect(await provisionPausedSalesReading(actor,freshPaused!.stamp,true)).toBe("READY");
 expect(await paused()).toMatchObject({actorId:own.id,mailbox:"other@controlled.invalid",pausedAt:pause.toISOString(),waitingSalesIntake:true,waitingDuringPause:true});
 expect(await tenant(org,()=>db.auditLog.count({where:{organizationId:org,action:"procurement.paused_sales_reading_authorized"}}))).toBe(1);
 expect((await tenant(org,()=>db.sourcingPolicy.findUniqueOrThrow({where:{organizationId:org}}))).pausedAt).toEqual(pause);
 vi.stubEnv("ARGUS_AGENT_FIRST_ENABLED","0");expect(await paused()).toBeNull();vi.unstubAllEnvs();vi.stubEnv("ARGUS_RESPONSES_ENABLED","1");
 expect((await unknown(org,"other@controlled.invalid",box.id,"First tenant first-contact")).outcome).toBe("neutral_case_created");
 const {agentFirst,...permittedData}=native;
 await tenant(org,()=>db.appSetting.update({where:{organizationId_key:{organizationId:org,key:"procurement.agent.v1"}},data:{value:JSON.stringify(permittedData)}}));
 expect((await nativeReadingPreview(actor))?.status).toBe("AUTO_UPGRADE");
 expect(await waiting()).toBeNull();expect(await paused()).toBeNull();
 expect(await restoreVerifiedNativeReadingForSetup(actor)).toBe(true);
 expect(JSON.parse((await readPolicy())!.value)).toEqual(native);
 expect(await paused()).toBeNull(); // the old paused receipt cannot be restored by a policy rewrite
 expect(await waiting()).toMatchObject({actorId:own.id,mailbox:"other@controlled.invalid"});
 expect(await restoreVerifiedNativeReadingForSetup(actor)).toBe(true);
 expect(await tenant(org,()=>db.auditLog.count({where:{organizationId:org,action:"procurement.native_planner_restored"}}))).toBe(1);
 await tenant(org,()=>db.appSetting.update({where:{organizationId_key:{organizationId:org,key:"procurement.agent.v1"}},data:{value:JSON.stringify({...permittedData,allowSalesDocuments:false})}}));
 expect((await nativeReadingPreview(actor))?.status).toBe("UPGRADE");
 expect(await restoreVerifiedNativeReadingForSetup(actor)).toBe(false);
 expect(await waiting()).toBeNull();
 await tenant(org,()=>db.appSetting.update({where:{organizationId_key:{organizationId:org,key:"procurement.agent.v1"}},data:{value:JSON.stringify({...permittedData,agentFirst})}}));

 expect((await tenant(org,()=>db.sourcingPolicy.findUniqueOrThrow({where:{organizationId:org}}))).pausedAt).toEqual(pause);
 expect(await tenant(org,()=>db.outboundMessage.count())).toBe(0);
 expect(await tenant(org,()=>db.approval.count())).toBe(0);
 expect(await tenant(org,()=>db.appSetting.count({where:{key:"procurement.verified-outreach.v1"}}))).toBe(0);
 // A denied or removed policy cannot silently become enabled again, even if the
 // old positive consent row survives and the mailbox remains connected.
 await tenant(org,()=>db.appSetting.update({where:{organizationId_key:{organizationId:org,key:"procurement.agent.v1"}},data:{value:JSON.stringify({...native,enabled:false})}}));
 const disabled=await nativeReadingPreview(actor);expect(disabled?.status).toBe("HELD");
 expect(await provisionNativeReading(actor,disabled!.stamp,true)).toBe("HELD");
 expect(JSON.parse((await readPolicy())!.value).enabled).toBe(false);
 await tenant(org,()=>db.appSetting.delete({where:{organizationId_key:{organizationId:org,key:"procurement.agent.v1"}}}));
 expect((await nativeReadingPreview(actor))?.status).toBe("HELD");
 // A prior positive explicit processor policy can be upgraded without granting
 // denied document/first-contact permissions or automatically issuing originals.
 const legacy={enabled:true,processor:"OPENAI_RESPONSES",mailbox:"other@controlled.invalid",allowSalesText:true,allowSalesDocuments:false,allowSalesImages:false,allowFirstContactTriage:false,allowNonbindingRfq:false,scopedOriginalsAtIntake:false};
 await tenant(org,()=>db.appSetting.create({data:{organizationId:org,key:"procurement.agent.v1",value:JSON.stringify(legacy)}}));
 const old=await nativeReadingPreview(actor);expect(old?.status).toBe("UPGRADE");
 expect(await provisionNativeReading(actor,old!.stamp,true)).toBe("READY");
 expect(JSON.parse((await readPolicy())!.value)).toMatchObject({...legacy,agentFirst:{enabled:true}});expect(JSON.parse((await readPolicy())!.value)).not.toHaveProperty("allowUnmatchedProcurementTriage");
 expect((await tenant(org,()=>db.sourcingPolicy.findUniqueOrThrow({where:{organizationId:org}}))).pausedAt).toEqual(pause);
 // Two unrelated owners/companies have their own first-contact authority. A
 // fresh customer is not added to a sender allowlist and no supplier is mailed.
 const secondActor={id:foreign.id,organizationId:other,role:"OWNER"};
 const secondAddress="separate-sales@fixture.invalid";
 const secondBox=await tenant(other,()=>db.mailboxConnection.create({data:{organizationId:other,role:"SALES",provider:"GMAIL",address:secondAddress,status:"CONNECTED",configJson:config(secondAddress,"second-identity"),secretsJson:JSON.stringify({REFRESH_TOKEN:encryptSecret("second-fixture-only")})}}));
 await tenant(other,()=>db.sourcingPolicy.create({data:{organizationId:other,commercialWorkflow:"OWNER_APPROVAL",outreachEnabled:false}}));
 const held=await unknown(other,secondAddress,secondBox.id,"First unapproved request");expect(held.outcome).toBe("agent_policy_held");
 const secondView=await nativeReadingPreview(secondActor);expect(secondView?.status).toBe("AUTHORIZE");
 expect(await provisionNativeReading(secondActor,secondView!.stamp,true)).toBe("READY");
 expect((await unknown(other,secondAddress,secondBox.id,"Second tenant first-contact")).outcome).toBe("neutral_case_created");
 const secondPaused=()=>tenant(other,()=>db.$transaction(tx=>readVerifiedPausedSalesConsent(tx,other)));
 expect(await pausedSalesReadingPreview(secondActor)).toBeNull();expect(await secondPaused()).toBeNull();
 await tenant(other,()=>db.sourcingPolicy.update({where:{organizationId:other},data:{pausedAt:pause}}));
 const secondPauseView=await pausedSalesReadingPreview(secondActor);expect(secondPauseView?.status).toBe("AUTHORIZE");
 expect(await provisionPausedSalesReading(secondActor,secondPauseView!.stamp,true)).toBe("READY");
 expect(await secondPaused()).toMatchObject({actorId:foreign.id,mailbox:secondAddress,pausedAt:pause.toISOString()});
 expect(await paused()).toBeNull();
 await tenant(other,()=>db.sourcingPolicy.update({where:{organizationId:other},data:{pausedAt:new Date(pause.getTime()+1)}}));
 expect(await secondPaused()).toBeNull();
 const changedPause=await pausedSalesReadingPreview(secondActor);expect(await provisionPausedSalesReading(secondActor,changedPause!.stamp,true)).toBe("READY");
 expect(await revokePausedSalesReading(secondActor)).toBe(true);expect(await secondPaused()).toBeNull();
 expect((await tenant(other,()=>db.sourcingPolicy.findUniqueOrThrow({where:{organizationId:other}}))).pausedAt).toEqual(new Date(pause.getTime()+1));
 vi.unstubAllEnvs();

 // First tenant's prior explicit refusal is not widened by upgrade; the second
 // company's positive permission cannot loosen that separate tenant's consent.
 expect((await unknown(org,"other@controlled.invalid",box.id,"Restricted first tenant")).outcome).toBe("agent_source_held");
 expect(await tenant(other,()=>db.outboundMessage.count())).toBe(0);
 expect(await tenant(other,()=>db.approval.count())).toBe(0);
 expect(await tenant(other,()=>db.auditLog.count({where:{organizationId:other,actorId:foreign.id,action:"procurement.native_reading_authorized"}}))).toBe(1);
},60000);
