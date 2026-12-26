import { expect } from "vitest";
import { db } from "../../src/lib/db";
import { runNextJob } from "../../src/lib/workflow/process";

/** Claim the exact target through the ordinary scoped queue, allowing previously
 * seeded historical fixtures to park first. Abort before claiming any native
 * or unexpected case. No job status/priority is manipulated by the test. */
export async function parkHistoricalExtraction(organizationId:string,targetJobId:string,workerId:string) {
  expect(process.env.NODE_ENV).toBe("test");
  expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");
  expect(process.env.ARGUS_TRANSPORT).toBe("recording");
  const scope={organizationId,types:["EXTRACT_ENQUIRY"] as const};
  const queued=await db.backgroundJob.findMany({where:{organizationId,type:"EXTRACT_ENQUIRY",status:"QUEUED"}});
  expect(queued.some(job=>job.id===targetJobId)).toBe(true);
  const snapshots=await Promise.all(queued.map(async job=>{
    const {enquiryId}=JSON.parse(job.payloadJson) as {enquiryId:string};
    expect(typeof enquiryId).toBe("string");
    expect(await db.appSetting.count({where:{organizationId,key:"procurement.agent.run.v1:"+enquiryId}})).toBe(0);
    const original=await db.enquiry.findFirstOrThrow({where:{organizationId,id:enquiryId},include:{items:{orderBy:{lineNo:"asc"}},attachments:{orderBy:{id:"asc"}}}});
    return {job,enquiryId,original};
  }));
  const outbound=await db.outboundMessage.count({where:{organizationId}});
  const sourcing=await db.backgroundJob.count({where:{organizationId,type:"SOURCING_ENQUIRY"}});
  const pending=new Map(snapshots.map(snapshot=>[snapshot.job.id,snapshot]));
  for(let n=0;n<snapshots.length;n++) {
    const result=await runNextJob(workerId,scope);
    expect(result).toMatchObject({ran:true,outcome:"parked"});
    const snapshot=pending.get(result.jobId!);
    expect(snapshot).toBeDefined();
    if(!snapshot)throw Error("Unexpected queued fixture");
    pending.delete(snapshot.job.id);
    expect(await db.backgroundJob.findUniqueOrThrow({where:{id:snapshot.job.id}})).toMatchObject({status:"PARKED",payloadJson:snapshot.job.payloadJson});
    expect(await db.enquiry.findFirstOrThrow({where:{organizationId,id:snapshot.enquiryId},include:{items:{orderBy:{lineNo:"asc"}},attachments:{orderBy:{id:"asc"}}}})).toEqual(snapshot.original);
    expect(await db.outboundMessage.count({where:{organizationId}})).toBe(outbound);
    expect(await db.backgroundJob.count({where:{organizationId,type:"SOURCING_ENQUIRY"}})).toBe(sourcing);
    if(result.jobId===targetJobId)return;
  }
  throw Error("Target historical fixture was not parked");
}
