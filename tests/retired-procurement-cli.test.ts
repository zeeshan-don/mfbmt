import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { expect,it } from "vitest";
import { db,rawDb } from "../src/lib/db";
import { runWithTenant } from "../src/lib/tenant";
import { RETIRED_PROCUREMENT_REASON } from "../src/lib/procurement/retiredWorkflow";

const cli=(script:string,args:string[],overrides:Record<string,string>={})=>spawnSync(process.execPath,[resolve("node_modules/tsx/dist/cli.mjs"),resolve("src/scripts",script),...args],{cwd:process.cwd(),env:{...process.env,...overrides},encoding:"utf8",timeout:20000,windowsHide:true});
const blockedUrl="postgresql://fixture:fixture@retired-guard.invalid/production";

it("retired production CLI mutation refuses before any DB or original-file read; historical hosted fixture execution is rejected",()=>{
 const opts={DATABASE_URL:blockedUrl,TEST_DATABASE_URL:blockedUrl,APP_ENV:"development",VERCEL_ENV:"preview",NODE_ENV:"test",DEMO_MODE:"true",SEED_DEMO_DATA:"true"};
 for(const [script,args] of [["backfill-sourcing.ts",["--org","org_mfbmt"]],["add-manual-enquiry.ts",["--org","org_mfbmt","--file","no-such-private-original.xlsx","--allow-sourcing"]]] as const){
  const r=cli(script,[...args],opts);expect(r.error).toBeUndefined();expect(r.status,`${script}: ${r.stderr}`).toBe(2);expect(r.stderr).toContain(RETIRED_PROCUREMENT_REASON);
  expect(r.stderr).not.toContain("ENOENT");expect(r.stderr).not.toContain("External connection denied");
 }
 // The historical demo seed now imports a Next server-only procurement
 // module. Plain tsx must still fail closed; never substitute a client stub
 // or treat the early runtime refusal as proof of the actual nonlocal guard.
 const plain=cli("seed.ts",[],opts);expect(plain.error).toBeUndefined();expect(plain.status).toBe(1);
 expect(plain.stderr).toMatch(/This module cannot be imported from a Client Component module|refusing a non-local database host/);expect(plain.stderr).not.toContain("External connection denied");
 // Exercise the genuine guarded code path in a server-compatible Node CLI,
 // retaining the same network fence and intentionally nonexistent DB URL.
 const server=cli("seed.ts",[],{...opts,NODE_OPTIONS:((process.env.NODE_OPTIONS??"")+" --conditions=react-server").trim()});
 expect(server.error).toBeUndefined();expect(server.status).toBe(1);expect(server.stderr).toContain("refusing a non-local database host");expect(server.stderr).not.toContain("External connection denied");
 const research=cli("verify-research-workflow-e2e.ts",[],opts);expect(research.error).toBeUndefined();expect(research.status).toBe(1);expect(research.stderr).toContain("refusing a non-local database host");expect(research.stderr).not.toContain("External connection denied");
},90000);

it("explicit dry-run reports only the former candidate count for the exact tenant without changing rows or commercial state",async()=>{
 expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");expect(process.env.ARGUS_TRANSPORT).toBe("recording");
 const a=(await rawDb.organization.create({data:{slug:"retired-cli-a-"+randomUUID(),name:"Count fixture A"}})).id;
 const b=(await rawDb.organization.create({data:{slug:"retired-cli-b-"+randomUUID(),name:"Count fixture B"}})).id;
 const seed=async(org:string,quantities:number[])=>runWithTenant({organizationId:org,source:"test"},async()=>{
  const e=await db.enquiry.create({data:{publicRef:"ENQ-CLI-HISTORY",channel:"EMAIL",rawText:"Historical fixture only"}});
  for(const [i,quantity] of quantities.entries()) await db.enquiryItem.create({data:{enquiryId:e.id,lineNo:i+1,description:"private fixture product",quantity,inventoryStatus:"UNCHECKED",sourcingStatus:"NOT_STARTED"}});
 });
 await seed(a,[1,2,0]);await seed(b,[4,5,6]);
 const snapshot=()=>rawDb.enquiryItem.findMany({where:{organizationId:{in:[a,b]}},orderBy:{id:"asc"}});
 const before=await snapshot(); const counts=()=>Promise.all([rawDb.aiUsage.count(),rawDb.outboundMessage.count(),rawDb.backgroundJob.count(),rawDb.searchSession.count(),rawDb.approval.count()]);const totals=await counts();
 const r=cli("backfill-sourcing.ts",["--org",a,"--dry-run","--limit","1"]);expect(r.error).toBeUndefined();expect(r.status,r.stderr).toBe(0);
 expect(JSON.parse(r.stdout.trim())).toEqual({mode:"READ_ONLY",formerCandidateCount:2,countWithinLimit:1,reason:RETIRED_PROCUREMENT_REASON});
 expect(r.stdout).not.toContain("private fixture product");
 expect(await snapshot()).toEqual(before);expect(await counts()).toEqual(totals);
},90000);
