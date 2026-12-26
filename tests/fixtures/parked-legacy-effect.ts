import { randomUUID } from "node:crypto";
import { expect } from "vitest";
import { db } from "../../src/lib/db";
import { runNextJob } from "../../src/lib/workflow/process";
import { RETIRED_PROCUREMENT_REASON } from "../../src/lib/procurement/retiredWorkflow";
import { requireTenantId } from "../../src/lib/tenant";
import type { JobType } from "../../src/lib/workflow/jobs";

/** Exercise the real worker and retain the terminal receipt, never emulate the removed executor. */
export async function expectRetiredEffectParked(type: JobType,payload:Record<string,unknown>) {
  expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");
  expect(process.env.ARGUS_TRANSPORT).toBe("recording");
  expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
  const organizationId=await requireTenantId();
  const job=await db.backgroundJob.create({data:{organizationId,type,payloadJson:JSON.stringify(payload),idempotencyKey:"retired-effect:"+randomUUID(),runAfter:new Date(Date.now()-1000),priority:100000}});
  expect(await runNextJob("retired-effect",{organizationId,types:[type]})).toMatchObject({jobId:job.id,outcome:"parked"});
  expect(await db.backgroundJob.findUniqueOrThrow({where:{id:job.id}})).toMatchObject({status:"PARKED",progress:RETIRED_PROCUREMENT_REASON,payloadJson:job.payloadJson,attempts:1});
  return job;
}
