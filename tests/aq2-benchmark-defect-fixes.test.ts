
import {randomUUID,createHash} from "node:crypto";
import {afterAll,describe,expect,it,vi} from "vitest";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {env} from "../src/lib/env";
import {saveSourcingPolicy} from "../src/lib/unattended/policy";
import {discoverEnquiryLines} from "../src/lib/unattended/discovery";
import {setPublicPageFetcherForTests} from "../src/lib/sourcing/pages";
import {caseRequestSource} from "../src/lib/procurement/responsesAgent";
import {isActiveV2Case} from "../src/lib/procurement/activeCaseOwnership";
import {inspectCaseShortlist,selectCaseShortlist} from "../src/lib/procurement/caseShortlist";
import type {AdapterResult} from "../src/lib/sourcing/types";
import {getEnquiryCostRollup,enquiryCostCsv} from "../src/lib/usage";
import {STANDING_OUTREACH_POLICY_KEY} from "../src/lib/procurement/durableOutreachGrant";

const orgs:string[]=[];
async function org(label:string){const id="org_ae2_"+label+"_"+randomUUID().slice(0,8);await rawDb.organization.create({data:{id,slug:id.replace(/_/g,"-"),name:"AE2 "+label,country:"AE",timezone:"Asia/Dubai",defaultCurrency:"AED",status:"ACTIVE"}});orgs.push(id);return id;}
afterAll(async()=>{for(const id of orgs)await rawDb.organization.deleteMany({where:{id}}).catch(()=>undefined);});

async function policy(extra:Record<string,unknown>={}){
 return saveSourcingPolicy({outreachEnabled:true,followUpEnabled:false,negotiationEnabled:false,customerQuotingEnabled:false,purchasingEnabled:false,resaleMode:false,maxItemsPerEnquiry:20,maxNegotiationRounds:0,maxOrderValueAed:null,maxEnquiryExposureAed:null,maxOrdersPerSupplier:5,allowSplitFulfilment:true,allowSurplusPurchases:false,planningDeadlineHours:4,quoteValidityDays:30,markupPct:20,marginFloorPct:0,escalationJson:JSON.stringify({allowFreshSearch:true,competitionTarget:3,maxSearchQueries:2,...extra}),paused:false},{label:"AE2"});
}

describe("AQ-2 benchmark defect fixes",()=>{
 it("defect 1: discovery-path provider searches are reserved/settled against the enquiry and unpriced providers fail closed",async()=>{
  const o=await org("meter");
  const prev={p:env.WEB_SEARCH_PROVIDER,k:env.TAVILY_API_KEY,s:env.SERPER_API_KEY,b:env.BRAVE_SEARCH_API_KEY};
  env.WEB_SEARCH_PROVIDER="tavily";env.TAVILY_API_KEY="fixture-only";env.SERPER_API_KEY="";env.BRAVE_SEARCH_API_KEY="";
  let tavilyCalls=0;
  const fetchSpy=vi.spyOn(globalThis,"fetch").mockImplementation(async(input:unknown)=>{
   const url=typeof input==="string"?input:input instanceof URL?input.href:input instanceof Request?input.url:String(input);
   if(url==="https://api.tavily.com/search"){tavilyCalls++;return Response.json({results:[]});}
   throw Error("Unexpected network "+url);
  });
  setPublicPageFetcherForTests(async()=>({ok:false,status:"FAILED",finalUrl:"",text:"",html:"",links:[]} as unknown as Awaited<ReturnType<Parameters<typeof setPublicPageFetcherForTests>[0] & object>>));
  try{await runWithTenant({organizationId:o,source:"test"},async()=>{
   await policy();
   const e=await db.enquiry.create({data:{publicRef:"AE2-"+randomUUID().slice(0,6),channel:"MANUAL",rawText:"Gate valve DN25 SS316",status:"SOURCING",currency:"AED"}});
   const mk=(n:number,d:string)=>db.enquiryItem.create({data:{enquiryId:e.id,lineNo:n,description:d,category:"Valves",material:"SS316",size:"DN25",quantity:10,unit:"pcs",quantityToSource:10,missingFields:"[]",reviewStatus:"CONFIRMED",inventoryStatus:"NONE",inventoryCheckedAt:new Date(),stockIsStale:false,quantityFromStock:0,stockMatchStatus:"NO_MATCH",sourceKey:"responses:src:"+n}});
   const a=await mk(1,"Gate valve DN25 SS316");
   await discoverEnquiryLines(e.id,{lineIds:[a.id]});
   expect(tavilyCalls).toBeGreaterThan(0);
   const rows=await rawDb.researchCostReservation.findMany({where:{enquiryId:e.id}});
   expect(rows.length).toBe(tavilyCalls);
   expect(rows.every(r=>r.status==="SETTLED"&&r.provider==="tavily"&&r.service==="SEARCH"&&r.monetaryCovered)).toBe(true);
   expect(await rawDb.researchRun.count({where:{enquiryId:e.id,mode:"DISCOVERY_METER"}})).toBe(1);
   const expectedAed=tavilyCalls*0.008*3.6725;
   const roll=await getEnquiryCostRollup(e.id);
   expect(roll.researchProviderCalls).toBe(tavilyCalls);
   expect(roll.researchCostAed).toBeCloseTo(expectedAed,4);
   expect(enquiryCostCsv(roll)).toContain(roll.researchCostAed.toFixed(6));

   // Unpriced provider: disable fallback pricing and use a provider without any rate card.
   const before=tavilyCalls;
   process.env.ARGUS_DISABLE_FALLBACK_PROVIDER_RATES="1";
   try{
    const b=await mk(2,"Ball valve DN25 SS316");
    await discoverEnquiryLines(e.id,{lineIds:[b.id]});
   }finally{delete process.env.ARGUS_DISABLE_FALLBACK_PROVIDER_RATES;}
   expect(tavilyCalls).toBe(before);
   const blocked=await rawDb.researchCostReservation.count({where:{enquiryId:e.id}});
      const dl=await db.sourcingDiscoveryLine.findFirst({where:{enquiryId:e.id,enquiryItemId:(await db.enquiryItem.findFirstOrThrow({where:{enquiryId:e.id,lineNo:2}})).id}});expect(dl).not.toBeNull();
   expect(blocked).toBe(rows.length);
  });}finally{fetchSpy.mockRestore();setPublicPageFetcherForTests(null);env.WEB_SEARCH_PROVIDER=prev.p;env.TAVILY_API_KEY=prev.k;env.SERPER_API_KEY=prev.s;env.BRAVE_SEARCH_API_KEY=prev.b;}
 },60000);

 it("defect 2: supplier discovery does not clobber a Responses-owned stock observation",async()=>{
  const o=await org("stock");
  const search=vi.spyOn((await import("../src/lib/sourcing/adapters/web")).webSearchAdapter,"search").mockResolvedValue({adapter:"PUBLIC_WEB",label:"Public web search",status:"OK",queries:[{query:"q",status:"OK",resultCount:0}],candidates:[]} as unknown as AdapterResult);
  const avail=vi.spyOn((await import("../src/lib/sourcing/adapters/web")).webSearchAdapter,"available").mockReturnValue(true);
  try{await runWithTenant({organizationId:o,source:"test"},async()=>{
   await policy();
   const e=await db.enquiry.create({data:{publicRef:"AE2-"+randomUUID().slice(0,6),channel:"MANUAL",rawText:"Gate valve DN25 SS316",status:"SOURCING",currency:"AED"}});
   const v="d".repeat(64);
   const observed=JSON.stringify({engine:"RESPONSES",sourceVersion:v,coverage:{id:"x",status:"CONFIRMED_SHORT",fromStock:0,toSource:10,checkedAt:new Date().toISOString(),basis:"BUYER_CONFIGURED_SKU_INFORMATIONAL"}});
   // Responses observations can legitimately leave inventoryStatus UNCHECKED (informational buyer-SKU basis).
   const item=await db.enquiryItem.create({data:{enquiryId:e.id,lineNo:1,description:"Gate valve DN25 SS316",category:"Valves",material:"SS316",size:"DN25",quantity:10,unit:"pcs",quantityToSource:0,missingFields:"[]",reviewStatus:"CONFIRMED",inventoryStatus:"UNCHECKED",inventoryCheckedAt:new Date(),stockIsStale:false,quantityFromStock:0,matchedStockJson:observed,sourceKey:"responses:src:1"}});
   await discoverEnquiryLines(e.id,{lineIds:[item.id]});
   const after=await db.enquiryItem.findUniqueOrThrow({where:{id:item.id}});
   expect(search).toHaveBeenCalled();expect(await db.sourcingDiscoveryLine.count({where:{enquiryItemId:item.id}})).toBe(1);
   expect(after.matchedStockJson).toBe(observed);
   const legacy=await db.enquiryItem.create({data:{enquiryId:e.id,lineNo:2,description:"Gate valve DN50 SS316",category:"Valves",quantity:10,unit:"pcs",missingFields:"[]",reviewStatus:"CONFIRMED",inventoryStatus:"UNCHECKED"}});
   await discoverEnquiryLines(e.id,{lineIds:[legacy.id]});
   const legacyAfter=await db.enquiryItem.findUniqueOrThrow({where:{id:legacy.id}});
   expect(legacyAfter.inventoryCheckedAt).not.toBeNull();
  });}finally{search.mockRestore();avail.mockRestore();}
 },60000);
});

describe("defect 3: multi-manufacturer shortlist above the standing recipient cap",()=>{
 it.each(["baseline","twenty","mixed-stale"])("refuses excessive recipients and prepares only the covered lines: %s",async variant=>{
  const expanded=variant!=="baseline",stale=variant==="mixed-stale",covered=stale?16:17;
  const capacity=expanded?3:12,nLines=expanded?20:10;
  const u=new URL(process.env.DATABASE_URL??"invalid://none");if(u.hostname!=="127.0.0.1"||!/^\/argus_vt_[0-9a-f]{12}_test_/.test(u.pathname)||process.env.ARGUS_TRANSPORT!=="recording"||!process.env.NODE_OPTIONS?.includes("integration-net-fence.cjs"))throw Error("Fenced disposable DB required");
  const send=vi.fn().mockResolvedValue({ok:true,providerIds:{messageId:"fixture-ae2",threadId:"fixture-ae2-thread"}});
  const mail=await import("../src/lib/email/send");const sendSpy=vi.spyOn(mail,"sendEmail").mockImplementation(send as unknown as typeof mail.sendEmail);
  const boxes=await import("../src/lib/email/mailboxes");
  const s1=vi.spyOn(boxes,"mailboxSenderForRole").mockResolvedValue("proc@buyer.invalid");
  const fetchSpy=vi.spyOn(globalThis,"fetch").mockImplementation(async()=>{throw Error("No network permitted")});
  const o=await org("cap");const sender="proc@buyer.invalid",sales="sales@buyer.invalid";
  try{
   vi.stubEnv("NODE_ENV","development");vi.stubEnv("ARGUS_TRANSPORT","live");vi.stubEnv("ARGUS_AGENT_FIRST_ENABLED","1");vi.stubEnv("ARGUS_RESPONSES_ENABLED","1");vi.stubEnv("ARGUS_RESPONSES_OUTREACH_GRANT",undefined);vi.stubEnv("ARGUS_CONTROLLED_MAIL_ROUTE",undefined);
   await runWithTenant({organizationId:o,source:"test"},async()=>{
    const mbox=await db.mailboxConnection.create({data:{organizationId:o,status:"CONNECTED",provider:"GMAIL",role:"SALES",address:sales}});
    const proc=await db.mailboxConnection.create({data:{organizationId:o,status:"CONNECTED",provider:"GMAIL",role:"PROCUREMENT",address:sender}});
    const owner=await db.user.create({data:{organizationId:o,email:"owner@buyer.invalid",name:"Fixture owner",passwordHash:"fixture",role:"OWNER"}});
    const buyer=await db.contact.create({data:{email:"buyer@a.invalid",kind:"CUSTOMER"}});
    await db.sourcingPolicy.create({data:{organizationId:o,outreachEnabled:true,commercialWorkflow:"OWNER_APPROVAL",sourcingMode:"LEGACY_ENQUIRY",maxItemsPerEnquiry:20}});
    await db.appSetting.create({data:{organizationId:o,key:"procurement.agent.v1",value:JSON.stringify({enabled:true,processor:"OPENAI_RESPONSES",allowSalesText:true,allowProcurementText:true,allowNonbindingRfq:true,mailbox:sales,procurementMailbox:sender,agentFirst:{enabled:true,maxCalls:24,maxUsd:3},receivingLocation:"Dubai"})}});
    await db.appSetting.create({data:{organizationId:o,key:STANDING_OUTREACH_POLICY_KEY,value:JSON.stringify({enabled:true,generation:randomUUID(),mailboxConnectionId:proc.id,mailboxAddress:sender,kinds:["RFQ_INITIAL"],maxRecipientsPerEnquiry:capacity,maxSendsPerEnquiry:24,maxSendsPerDay:100,issuedAt:new Date(Date.now()-1000).toISOString(),expiresAt:new Date(Date.now()+86400000).toISOString(),approvedBy:owner.id})}});
    // The benchmark starts from a synthetic post-extraction snapshot. Supply
    // actual authored quantity/unit lines so its positive RFQ case carries the
    // same exact source witness now required of all native commercial quantities.
    const descriptions=Array.from({length:nLines},(_,n)=>"Gate valve DN"+(25+n)+" SS316");
    const authoredRows=descriptions.map((d,n)=>(n+1)+". "+d+" - 10 PCS");
    const body=["Please quote the following industrial lines.",...authoredRows].join("\n"),subject="Price request",bh=createHash("sha256").update(body).digest("hex");
    const conv=await db.conversation.create({data:{channel:"EMAIL",externalId:randomUUID(),contactId:buyer.id}});
    const e=await db.enquiry.create({data:{publicRef:"ENQ-"+randomUUID(),channel:"EMAIL",conversationId:conv.id,contactId:buyer.id,customerEmail:buyer.email,rawText:body,status:"SOURCING",classification:"RFQ"}});
    const m=await db.message.create({data:{conversationId:conv.id,channel:"EMAIL",externalMessageId:randomUUID(),fromAddress:buyer.email!,toAddress:sales,subject,body,bodyHash:bh,classification:"RFQ",enquiryId:e.id,rawMeta:JSON.stringify({nativeSalesOrigin:{address:sales,provider:"GMAIL",connectionId:mbox.id}})}});
    const job=await db.backgroundJob.create({data:{organizationId:o,type:"EXTRACT_ENQUIRY",payloadJson:JSON.stringify({enquiryId:e.id}),status:"PROCESSING",attempts:1,lockedBy:"fixture",leaseExpiresAt:new Date(Date.now()+600000),idempotencyKey:randomUUID()}});
    const j={enquiryId:e.id,jobId:job.id,attempt:1,workerId:"fixture"};
    const fingerprint=createHash("sha256").update(JSON.stringify([m.organizationId,m.id,m.conversationId,m.channel,m.externalMessageId,m.fromAddress,m.toPhoneNumberId,m.receivedAt.toISOString(),m.bodyHash,m.subject,m.rawMeta,[]])).digest("hex");
    await db.appSetting.create({data:{organizationId:o,key:"procurement.case.triage.v1:"+e.id,value:JSON.stringify({v:1,sourceId:m.id,organizationId:o,enquiryId:e.id,fingerprint,state:"DEMAND",sourceVersion:(await db.$transaction(tx=>caseRequestSource(tx,o,j))).version,quoteHash:bh})}});
    const source=await db.$transaction(tx=>caseRequestSource(tx,o,j));expect(source.data?.triage,source.code).toBe("DEMAND");const v=source.version;
    await db.appSetting.create({data:{organizationId:o,key:"procurement.case.v2:"+e.id,value:JSON.stringify({version:v,revision:0,calls:0,charge:0,last:"READY",history:[]})}});
    await db.appSetting.create({data:{organizationId:o,key:"procurement.agent.run.v1:"+e.id,value:JSON.stringify({version:1,engine:"RESPONSES",sourceVersion:v,phase:"READING",calls:0,read:true,lastCode:"AGENT_FIRST_OWNS_CASE"})}});
    expect(await db.$transaction(tx=>isActiveV2Case(tx,o,e.id))).toBe(true);
    const sups=[];for(let i=0;i<13;i++)sups.push(await db.supplier.create({data:{name:"Industrial maker "+i,email:"sales@maker"+i+".invalid",status:"ACTIVE",identityStatus:"VERIFIED"}}));
    // 10 lines; supplier assignment chosen so the full selection uses 13 distinct suppliers, within-cap uses 12.
    const assign:number[][]=expanded?Array.from({length:nLines},(_,n)=>n<17?[n%3]:[3+n-17]):[[0,1],[2,3],[4,5],[6,7],[8,9],[10,11],[0,12],[1,2],[3,4],[5,6]];
    const lines:{id:string;sup:number[]}[]=[];const evId=new Map<string,string>();
    for(let n=0;n<nLines;n++){
     const desc=descriptions[n],sourceLine=n+2;
     const l=await db.enquiryItem.create({data:{enquiryId:e.id,lineNo:n+1,description:desc,size:"DN"+(25+n),material:"SS316",quantity:10,unit:"PCS",sourceKey:"responses:"+m.id+":"+sourceLine,sourceRef:"message:"+m.id+"#L"+sourceLine,rawText:authoredRows[n],extractedJson:JSON.stringify({engine:"RESPONSES",sourceId:m.id,sourceVersion:v,sourceLine,descriptionEvidence:desc,quantityText:"10",unitText:"PCS",level:"CURRENT_LINE_LITERAL"}),matchedStockJson:JSON.stringify({engine:"RESPONSES",sourceVersion:v,coverage:{status:"CONFIRMED_SHORT",toSource:10,checkedAt:new Date().toISOString()}})}});
     const qualified=[];for(const k of assign[n]){const s=sups[k];const ev=await db.sourcingCandidateEvidence.create({data:{enquiryId:e.id,enquiryItemId:l.id,supplierId:s.id,supplierName:s.name,qualified:true,createdAt:new Date(Date.now()-(stale&&n===16?49*3600000:60000)),source:"INTERNAL_CATALOG",score:10,evidenceJson:JSON.stringify({capabilityText:desc,compoundConfirmed:true,priceOnRequest:true})}});evId.set(l.id+":"+k,ev.id);qualified.push({supplierId:s.id,supplierName:s.name,supplierEmail:s.email,vendorType:"APPROVED",score:10,sources:["INTERNAL_CATALOG"]});}
     await db.sourcingDiscoveryLine.create({data:{enquiryId:e.id,enquiryItemId:l.id,status:"DONE",resultJson:JSON.stringify({action:"DISCOVER",toSource:10,qualified})}});
     lines.push({id:l.id,sup:assign[n]});
    }
    const inspect=await db.$transaction(tx=>inspectCaseShortlist(tx,o,e.id,v));expect(inspect.ok,inspect.code).toBe(true);
    type View={lineId:string;candidates:Array<{candidateId:string;supplierGroup:string;evidenceIds:string[]}>};
    const view=inspect.data!.lines as View[];expect(view).toHaveLength(nLines);expect(inspect.data!.maxDistinctRecipients).toBe(capacity);
    if(expanded){const groups=lines.slice(0,4).map(l=>view.find(x=>x.lineId===l.id)!.candidates[0].supplierGroup);expect(groups[0]).toMatch(/^[0-9a-f]{64}$/);expect(groups[0]).toBe(groups[3]);expect(new Set(groups).size).toBe(3);}
    const pick=(lineId:string,k:number)=>{const evidenceId=evId.get(lineId+":"+k)!;const c=view.find(x=>x.lineId===lineId)!.candidates.find(cd=>cd.evidenceIds.includes(evidenceId));expect(c,"candidate "+k).toBeTruthy();return {candidateId:c!.candidateId,evidenceId,reasonCodes:["INTERNAL_CATALOG","PRICE_NEEDS_RFQ","DELIVERY_NEEDS_RFQ"]};};
    const over={evidenceVersion:inspect.data!.evidenceVersion,lines:lines.map((l,n)=>({lineId:l.id,choices:(stale&&n===16?[]:l.sup).map(k=>pick(l.id,k))}))};
    const refused=await db.$transaction(tx=>selectCaseShortlist(tx,o,e.id,v,over));
    expect(refused.code).toBe("SHORTLIST_RECIPIENT_CAP_EXCEEDED");expect(refused.ok).toBe(false);
    expect(await db.appSetting.count({where:{organizationId:o,key:{startsWith:"procurement.case.shortlist.v1:"}}})).toBe(0);
    // Within cap: drop supplier 12 from line 7.
    const within={evidenceVersion:inspect.data!.evidenceVersion,lines:lines.map((l,n)=>({lineId:l.id,choices:l.sup.filter(k=>expanded?k<3&&(!stale||n!==16):k!==12||n!==6).map(k=>pick(l.id,k))}))};
    if(expanded){
     for(const [code,rows] of [
      ["SHORTLIST_LINE_SCOPE_MISMATCH",within.lines.slice(1)],
      ["SHORTLIST_UNJUSTIFIED_DEFERRAL",within.lines.map((r,i)=>i===0?{...r,choices:[]}:r)],
      ["SHORTLIST_UNSUPPORTED_CHOICE",within.lines.map((r,i)=>i===0?{...r,choices:within.lines[1].choices}:r)]
     ] as const){expect((await db.$transaction(tx=>selectCaseShortlist(tx,o,e.id,v,{...within,lines:rows}))).code).toBe(code);}
    }
    const ok=await db.$transaction(tx=>selectCaseShortlist(tx,o,e.id,v,within));expect(ok.code).toBe("SHORTLIST_SELECTED");
    expect(ok.data?.deferredLineIds).toEqual(expanded?lines.slice(covered).map(l=>l.id):[]);
    const {buildPlanPayload}=await import("../src/lib/unattended/planning");
    const {projectCaseShortlist}=await import("../src/lib/procurement/caseShortlist");
    const {sourcingCall,caseRfqPlanDigest}=await import("../src/lib/procurement/responsesSourcing");
    const baselinePlan=await buildPlanPayload(e.id);const p=await db.$transaction(tx=>projectCaseShortlist(tx,o,e.id,v,baselinePlan));
    expect(p.suppliers).toHaveLength(capacity);if(expanded){expect(p.lines).toHaveLength(covered);if(stale){expect(view.find(x=>x.lineId===lines[16].id)?.candidates).toHaveLength(0);expect(p.uncovered.find(x=>x.enquiryItemId===lines[16].id)?.reason).toContain("No current verified");}expect(p.uncovered.map(l=>l.enquiryItemId).sort()).toEqual(lines.slice(covered).map(l=>l.id).sort());}
    const digest=caseRfqPlanDigest(p,v);
    const exactWitness=await db.enquiryItem.findFirstOrThrow({where:{id:lines[0].id},select:{extractedJson:true}});
    await db.enquiryItem.update({where:{id:lines[0].id},data:{extractedJson:null}});
    await expect(sourcingCall(o,j,source.data!,"prepare_and_queue_rfq",{planDigest:digest},digest)).rejects.toThrow("AGENT_COVERAGE_CHANGED");
    expect(await db.sourcingMessage.count({where:{enquiryId:e.id,kind:"RFQ_INITIAL"}})).toBe(0);
    await db.enquiryItem.update({where:{id:lines[0].id},data:{extractedJson:exactWitness.extractedJson}});
    const result=await sourcingCall(o,j,source.data!,"prepare_and_queue_rfq",{planDigest:digest},digest);
    expect(result.code,JSON.stringify(result)).not.toBe("SUPPLIER_SERVICE_RECHECK_REQUIRED");
    // Dispatch outcome depends on the mocked transport; the defect was RFQ preparation throwing before queueing.
    expect(result.code).toBe("RFQ_DISPATCH_PENDING");
    const grants=await db.appSetting.findMany({where:{organizationId:o,key:{startsWith:"procurement.verified-outreach.case.v1:"}}});expect(grants).toHaveLength(1);expect(JSON.parse(grants[0].value).recipients).toHaveLength(capacity);
    const rows=await db.sourcingMessage.findMany({where:{enquiryId:e.id,kind:"RFQ_INITIAL"}});
    expect(rows).toHaveLength(capacity);
   });
  }finally{vi.unstubAllEnvs();sendSpy.mockRestore();s1.mockRestore();fetchSpy.mockRestore();}
 },90000);
});
