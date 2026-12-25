#!/usr/bin/env tsx
/** Historical sourcing backfill is retired. The explicit dry-run is a read-only
 * tenant-scoped count of former candidate rows, never a proposal to execute
 * the old engine. Use the authorized native workflow for actual work. */
import { RETIRED_PROCUREMENT_REASON } from "../lib/procurement/retiredWorkflow";

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (!argv.includes("--dry-run")) {
    console.error(RETIRED_PROCUREMENT_REASON + " Use --dry-run for a read-only candidate count.");
    process.exitCode = 2;
    return;
  }
  // db-base loads .env via its side-effect import, only in explicit dry-run.
  const {rawDb}=await import("../lib/db-base");
  try {
    const get = (name: string) => { const i=argv.indexOf(`--${name}`); return i>=0?argv[i+1]:undefined; };
    const org=get("org") ?? process.env.BACKFILL_ORG;
    if (!org) throw new Error("Pass --org <organization id or slug>.");
    const limit=Number(get("limit") ?? Number.MAX_SAFE_INTEGER);
    if(!Number.isSafeInteger(limit)||limit<1) throw new Error("--limit must be a positive integer.");
    const matches=await rawDb.organization.findMany({where:{OR:[{id:org},{slug:org}]},take:2,select:{id:true}});
    if(matches.length!==1) throw new Error("Organization could not be identified uniquely.");
    const count=await rawDb.enquiryItem.count({where:{organizationId:matches[0].id,retiredAt:null,reviewStatus:{not:"REJECTED"},sourcingStatus:"NOT_STARTED",quantity:{gt:0}}});
    console.log(JSON.stringify({mode:"READ_ONLY",formerCandidateCount:count,countWithinLimit:Math.min(count,limit),reason:RETIRED_PROCUREMENT_REASON}));
  } finally { await rawDb.$disconnect(); }
}

main().catch(error=>{console.error("Read-only backfill report failed:",error instanceof Error?error.message:"Unknown error");process.exitCode=1;});
