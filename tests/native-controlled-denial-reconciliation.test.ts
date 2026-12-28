import {createHash} from "node:crypto";
import {readFileSync,writeFileSync} from "node:fs";
import {spawnSync} from "node:child_process";
import {resolve} from "node:path";
import {expect,it} from "vitest";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {lockCommercialEnquiry} from "../src/lib/commercial/enquiryLock";
import {recoverModelUncertainCase} from "../src/lib/procurement/caseOwnerRecovery";

// Test-only, one specific independently sealed synthetic receipt, not a generic
// production refund API. The live runtime cannot authenticate exceptions from fetch.
const dumpSha="0b82f6c061322755a4ec251f6bb62e1e2e6f04d22864e1826d40ff546b147fd7",gateSha="91412b45078886d4085578e2388191fcbe30fe6581162d2928bc6e56e96404f2",finalSha="829d5ede1efe5d42abc7e614d3eca673d79ae18b154de81a10e804723dfef203";
const sha=(b:Buffer|string)=>createHash("sha256").update(b).digest("hex");
it.runIf(process.env.ARGUS_EXACT_OFFLINE_DENIAL==="1")("reconciles only the proven pre-dispatch denial in an isolated clone, retaining every call allowance",async()=>{
 const u=new URL(process.env.DATABASE_URL??"invalid://missing"),dir=process.env.ARGUS_INTEGRATION_RECEIPT_DIR,dump=process.env.ARGUS_SYNTHETIC_PAID_SNAPSHOT,gateFile=process.env.ARGUS_SYNTHETIC_PAID_GATE_LEDGER,receiptFile=process.env.ARGUS_SYNTHETIC_PAID_FINAL_RECEIPT;
 if(u.hostname!=="127.0.0.1"||!/^\/argus_vt_[0-9a-f]{12}_test_[0-9a-f]{16}$/.test(u.pathname)||process.env.DATABASE_URL!==process.env.TEST_DATABASE_URL||process.env.ARGUS_TRANSPORT!=="recording"||!process.env.NODE_OPTIONS?.includes("integration-net-fence")||process.env.ARGUS_CONTROLLED_REAL||!dir||!dump||!gateFile||!receiptFile)throw Error("Exact isolated fixture required");
 const gateBytes=readFileSync(gateFile),sealedBytes=readFileSync(receiptFile);expect(sha(gateBytes)).toBe(gateSha);expect(sha(sealedBytes)).toBe(finalSha);expect(sha(readFileSync(dump))).toBe(dumpSha);
 const durl=new URL(u);durl.search="";const restored=spawnSync("C:/Program Files/PostgreSQL/16/bin/pg_restore.exe",["--clean","--if-exists","--no-owner","--no-privileges","--dbname="+durl.href,dump],{timeout:120000,windowsHide:true,encoding:"utf8"});expect(restored.status,restored.stderr).toBe(0);
 const sealed=JSON.parse(sealedBytes.toString("utf8"));const id=sealed.cases[0].id;const org=(await rawDb.enquiry.findUniqueOrThrow({where:{id},select:{organizationId:true}})).organizationId;
 await runWithTenant({organizationId:org,source:"test"},async()=>{
  const owner=await db.user.findFirstOrThrow({where:{organizationId:org,role:"OWNER"}}),key="procurement.case.v2:"+id,action="procurement.case.fixture_gate_denial_reconciled",oldCost=.119552,newCost=0;
  const reconcile=async(bytes:Buffer)=>db.$transaction(async tx=>{
   await lockCommercialEnquiry(tx,id);
   if(sha(bytes)!==gateSha)return false;
   const journal=bytes.toString("utf8").trim().split(/\r?\n/).map(x=>JSON.parse(x));const reserves=journal.filter(x=>x.kind==="reserve"),settles=journal.filter(x=>x.kind==="settle"),halt=journal.at(-1);
   if(reserves.length!==5||settles.length!==5||journal.length!==11||reserves.some(x=>x.model!=="gpt-6.2-sol"||!settles.some(s=>s.id===x.id&&s.model===x.model&&s.httpStatus===200&&s.status==="completed"))||halt?.kind!=="halt"||halt.reason!=="HARD_LIMIT"||halt.model!=="gpt-6.3-astra"||halt.lane!=="CASE_ASTRA"||halt.count!==0||halt.usedMicros!==36070||halt.cap!==800000)return false;
   const row=await tx.appSetting.findFirstOrThrow({where:{organizationId:org,key}}),m=JSON.parse(row.value),usage=await tx.aiUsage.findMany({where:{organizationId:org,enquiryId:id},orderBy:{createdAt:"asc"}}),events=await tx.sourcingEvent.findMany({where:{organizationId:org,enquiryId:id,type:{in:["PROC_CASE_MODEL_INTENT","PROC_CASE_MODEL_RESULT","PROC_CASE_MODEL_FAILURE"]}},orderBy:{createdAt:"asc"}}),parsed=events.map(e=>({type:e.type,...JSON.parse(e.payloadJson)}));
   const denial=usage.filter(x=>x.model==="gpt-6.3-astra"&&!x.success&&x.traceId===m.claim&&x.inputTokens===0&&x.cachedInputTokens===0&&x.outputTokens===0);if(denial.length!==1)return false;
   const charge=denial[0],intent=parsed.filter(x=>x.type==="PROC_CASE_MODEL_INTENT"&&x.claim===m.claim&&x.model==="gpt-6.3-astra"&&x.maxUsd===oldCost&&x.turn===6),failure=parsed.filter(x=>x.type==="PROC_CASE_MODEL_FAILURE"&&x.claim===m.claim&&x.requestedModel==="gpt-6.3-astra"&&x.code==="MODEL_CONNECTION_UNAVAILABLE"&&x.chargeReconciled===false);
   if(intent.length!==1||failure.length!==1||parsed.some(x=>x.type==="PROC_CASE_MODEL_RESULT"&&x.claim===m.claim)||usage.length!==6||m.calls!==6)return false;
   for(const s of settles){const ev=parsed.find(x=>x.type==="PROC_CASE_MODEL_RESULT"&&x.providerId===s.responseId&&x.returnedModel===s.model);if(!ev||!usage.some(x=>x.traceId===ev.claim&&x.success&&x.inputTokens===s.input&&x.cachedInputTokens===s.cached&&x.outputTokens===s.output&&x.estimatedCostUsd===(s.input*2+s.output*10)/1e6))return false;}
   const audit=await tx.auditLog.findMany({where:{organizationId:org,entityType:"Enquiry",entityId:id,action}});
   if(audit.length){const proof=JSON.parse(audit[0].metaJson);return audit.length===1&&proof.gateSha===gateSha&&proof.usageId===charge.id&&proof.previousCostUsd===oldCost&&charge.estimatedCostUsd===0&&charge.error==="FIXTURE_CONFIRMED_PRE_DISPATCH_DENIAL"&&Math.abs(m.charge-.031016)<1e-10;}
   if(!m.held||m.last!=="MODEL_RECONCILIATION_REQUIRED"||m.pending?.stage!=="MODEL_PENDING"||charge.estimatedCostUsd!==oldCost||charge.error!=="MODEL_CONNECTION_UNAVAILABLE"||Math.abs(m.charge-.150568)>1e-10)return false;
   const original=JSON.parse(sealed.settings.find((s:any)=>s.key===key).value);if(m.version!==original.version||m.claim!==original.claim||m.revision!==original.revision||JSON.stringify(m.history)!==JSON.stringify(original.history))return false;
   if(await tx.outboundMessage.count({where:{organizationId:org,relatedId:id}})||await tx.sourcingMessage.count({where:{organizationId:org,enquiryId:id}})||await tx.customerQuotation.count({where:{organizationId:org,enquiryId:id}})||await tx.approval.count({where:{organizationId:org,enquiryId:id}}))return false;
   const proof={gateSha,dumpSha,finalSha,usageId:charge.id,claim:m.claim,previousCostUsd:oldCost,reconciledCostUsd:newCost,priorCaseChargeUsd:m.charge,reconciledCaseChargeUsd:m.charge-oldCost,actualProviderUsd:.036070,retainedCalls:m.calls,priorError:charge.error,providerDispatch:false,recordedOnly:true};
   const updated=await tx.aiUsage.updateMany({where:{id:charge.id,organizationId:org,enquiryId:id,success:false,traceId:m.claim,estimatedCostUsd:oldCost,error:charge.error},data:{estimatedCostUsd:newCost,error:"FIXTURE_CONFIRMED_PRE_DISPATCH_DENIAL"}});if(updated.count!==1)throw Error("USAGE_CHANGED");
   await tx.appSetting.update({where:{organizationId_key:{organizationId:org,key}},data:{value:JSON.stringify({...m,charge:m.charge-oldCost})}});
   await tx.auditLog.create({data:{organizationId:org,actorId:owner.id,actorLabel:"Synthetic offline reconciliation",entityType:"Enquiry",entityId:id,action,metaJson:JSON.stringify(proof)}});
   await tx.sourcingEvent.create({data:{organizationId:org,enquiryId:id,type:"PROC_CASE_FIXTURE_DENIAL_RECONCILED",payloadJson:JSON.stringify(proof)}});return true;
  });
  expect(await reconcile(Buffer.concat([gateBytes,Buffer.from("\n")]))).toBe(false);expect(await reconcile(gateBytes)).toBe(true);expect(await reconcile(gateBytes)).toBe(true);
  const after=JSON.parse((await db.appSetting.findFirstOrThrow({where:{key}})).value);expect(after.calls).toBe(6);expect(after.held).toBe(true);expect(after.charge).toBeCloseTo(.031016,10);expect(await db.auditLog.count({where:{action,entityId:id}})).toBe(1);expect(await db.aiUsage.count({where:{enquiryId:id}})).toBe(6);expect(await db.billableEnquiryUsage.count({where:{enquiryId:id}})).toBe(1);
  const recovery=await recoverModelUncertainCase({enquiryId:id,actor:{id:owner.id,label:"Synthetic offline owner",role:"OWNER"},reason:"Exact independently sealed controlled gate denial; no provider dispatch. Test-only accounting reconciliation retained every consumed allowance and original evidence.",mailboxVerified:false,reconciliations:[]});expect(recovery).toMatchObject({ok:true,released:true,newState:"OWNER_RECOVERED"});
  const final=JSON.parse((await db.appSetting.findFirstOrThrow({where:{key}})).value);expect(final.calls).toBe(6);expect(final.charge).toBeCloseTo(.031016,10);expect(await db.backgroundJob.count({where:{type:"EXTRACT_ENQUIRY",status:"QUEUED"}})).toBe(1);
  writeFileSync(resolve(dir,"reconciliation.json"),JSON.stringify({proof:JSON.parse((await db.auditLog.findFirstOrThrow({where:{action,entityId:id}})).metaJson),recovery,retainedCalls:final.calls,retainedUsage:await db.aiUsage.findMany({where:{enquiryId:id},select:{model:true,success:true,error:true,estimatedCostUsd:true,inputTokens:true,outputTokens:true,traceId:true}}),billingCount:await db.billableEnquiryUsage.count({where:{enquiryId:id}}),negativeTamperRejected:true,idempotent:true,allOriginalEvidenceUnchanged:sha(readFileSync(dump))===dumpSha&&sha(readFileSync(gateFile))===gateSha},null,2));
 });
},120000);
