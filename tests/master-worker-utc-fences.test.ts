import { randomUUID } from "node:crypto";
import { expect,it } from "vitest";
import { db,rawDb } from "../src/lib/db";
import { runWithTenant } from "../src/lib/tenant";
import { claimJob,completeJob,enqueueJob,failJob,heartbeatJob,releaseExpiredJobs } from "../src/lib/workflow/jobs";
import { assertIsolatedTestEnvironment } from "./acceptance/isolated-environment";

async function fixture(run:(id:string)=>Promise<void>){
 assertIsolatedTestEnvironment();
 const t=await rawDb.organization.create({data:{slug:"utc-queue-"+randomUUID(),name:"Isolated job clock fixture",country:"AE"}});
 await runWithTenant({organizationId:t.id,source:"test"},()=>run(t.id));
}

it("does not claim a supplier research cooldown before its real time in the database session timezone",async()=>{
 await fixture(async org=>{
  const [dbClock]=await rawDb.$queryRaw<{zone:string;offsetSeconds:number}[]>`SELECT current_setting('TimeZone') AS zone, EXTRACT(timezone FROM CURRENT_TIMESTAMP)::int AS "offsetSeconds"`;
  console.log("ARGUS_JOB_CLOCK_LOCAL",JSON.stringify(dbClock));
  const scope={organizationId:org,types:["RETRY_OPTION_DISCOVERY"] as const};
  const notBefore=new Date(Date.now()+15*60_000);
  const pending=await enqueueJob({type:"RETRY_OPTION_DISCOVERY",idempotencyKey:"fixture-cooldown",payload:{},runAfter:notBefore,maxAttempts:1});
  const taken=await claimJob("cooldown-worker",scope);
  expect(taken).toBeNull();
  expect(await db.backgroundJob.findUniqueOrThrow({where:{id:pending.id}})).toMatchObject({status:"QUEUED",attempts:0,runAfter:notBefore});
  expect(await db.outboundMessage.count()).toBe(0);
 });
});

it("uses one clock for lease expiry, stale worker fencing and post-restart backoff",async()=>{
 await fixture(async org=>{
  const scope={organizationId:org,types:["RETRY_OPTION_DISCOVERY"] as const};
  const soon=Date.now();
  const pending=await enqueueJob({type:"RETRY_OPTION_DISCOVERY",idempotencyKey:"fixture-restart",payload:{},runAfter:new Date(soon-1000),maxAttempts:3});
  expect(await claimJob("worker-before-restart",scope)).toMatchObject({id:pending.id,attempts:1});
  const running=await db.backgroundJob.findUniqueOrThrow({where:{id:pending.id}});
  expect(running.lockedAt!.valueOf()).toBeGreaterThanOrEqual(soon);
  expect(running.lockedAt!.valueOf()).toBeLessThan(Date.now()+2000);
  expect(running.leaseExpiresAt!.valueOf()).toBeGreaterThan(Date.now());
  // Move only this fixture's expiry behind the clock to model an interrupted worker.
  await db.backgroundJob.update({where:{id:pending.id},data:{leaseExpiresAt:new Date(Date.now()-1000)}});
  expect(await heartbeatJob(pending.id,"worker-before-restart")).toBe(false);
  expect(await releaseExpiredJobs(scope)).toEqual({requeued:1,failed:0});
  expect(await claimJob("worker-after-restart",scope)).toMatchObject({id:pending.id,attempts:2});
  expect(await completeJob(pending.id,"worker-before-restart")).toBe(false);
  expect(await failJob(pending.id,"worker-before-restart","A late result from the interrupted test worker")).toBe("lost");
  expect(await heartbeatJob(pending.id,"worker-after-restart")).toBe(true);
  const t=Date.now();
  expect(await failJob(pending.id,"worker-after-restart","Synthetic regression backoff")).toBe("retry");
  const retry=await db.backgroundJob.findUniqueOrThrow({where:{id:pending.id}});
  expect(retry.status).toBe("QUEUED");expect(retry.attempts).toBe(2);
  expect(retry.runAfter.valueOf()-t).toBeGreaterThanOrEqual(38_000);
  expect(retry.runAfter.valueOf()-t).toBeLessThan(60_000);
  expect(await claimJob("too-early-for-backoff",scope)).toBeNull();
  await db.backgroundJob.update({where:{id:pending.id},data:{runAfter:new Date(Date.now()-1000)}});
  expect(await claimJob("worker-after-backoff",scope)).toMatchObject({id:pending.id,attempts:3});
  expect(await completeJob(pending.id,"worker-after-backoff")).toBe(true);
  expect(await claimJob("no-duplicate",scope)).toBeNull();
  expect(await db.backgroundJob.count({where:{type:"RETRY_OPTION_DISCOVERY"}})).toBe(1);
  expect(await db.outboundMessage.count()).toBe(0);
 });
});
