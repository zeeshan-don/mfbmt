import {randomUUID,createHash} from "node:crypto";
import {afterAll,describe,expect,it,vi} from "vitest";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {saveSourcingPolicy} from "../src/lib/unattended/policy";
import {discoverEnquiryLines} from "../src/lib/unattended/discovery";
import {buildPlanPayload} from "../src/lib/unattended/planning";
import {mandatoryLineManufacturer,supplierCoversManufacturer,knownManufacturerLabels} from "../src/lib/unattended/manufacturerEligibility";
import {caseRequestSource} from "../src/lib/procurement/responsesAgent";
import {driveProcurementCase,type CaseFrame,type CasePorts} from "../src/lib/procurement/casePlanner";

const orgs:string[]=[];
async function org(label:string){const id="org_ae2v2_"+label+"_"+randomUUID().slice(0,8);await rawDb.organization.create({data:{id,slug:id.replace(/_/g,"-"),name:"AE2 v2 "+label,country:"AE",timezone:"Asia/Dubai",defaultCurrency:"AED",status:"ACTIVE"}});orgs.push(id);return id;}
afterAll(async()=>{for(const id of orgs)await rawDb.organization.deleteMany({where:{id}}).catch(()=>undefined);});

describe("v2 finding 1: manufacturer segregation in discovery and planning",()=>{
 it("never qualifies or plans a single-brand distributor for another mandatory manufacturer's line, while a declared multi-brand supplier keeps its eligible lines",async()=>{
  const o=await org("mfr");
  const search=vi.spyOn((await import("../src/lib/sourcing/adapters/web")).webSearchAdapter,"search").mockResolvedValue({adapter:"PUBLIC_WEB",label:"Public web search",status:"OK",queries:[{query:"q",status:"OK",resultCount:0}],candidates:[]} as never);
  const avail=vi.spyOn((await import("../src/lib/sourcing/adapters/web")).webSearchAdapter,"available").mockReturnValue(true);
  try{await runWithTenant({organizationId:o,source:"test"},async()=>{
   await saveSourcingPolicy({outreachEnabled:true,followUpEnabled:false,negotiationEnabled:false,customerQuotingEnabled:false,purchasingEnabled:false,resaleMode:false,maxItemsPerEnquiry:20,maxNegotiationRounds:0,maxOrderValueAed:null,maxEnquiryExposureAed:null,maxOrdersPerSupplier:5,allowSplitFulfilment:true,allowSurplusPurchases:false,planningDeadlineHours:4,quoteValidityDays:30,markupPct:20,marginFloorPct:0,escalationJson:JSON.stringify({allowFreshSearch:false,competitionTarget:3,maxSearchQueries:2}),paused:false},{label:"AE2"});
   const now=new Date();
   const mk=(name:string,email:string,brands:string[])=>db.supplier.create({data:{name,email,domain:email.split("@")[1],website:"https://"+email.split("@")[1],status:"ACTIVE",identityStatus:"VERIFIED",lastVerifiedAt:now,brands:JSON.stringify(brands)}});
   // Fictional manufacturers; the rule is generic and reads declared Supplier.brands only.
   const alphaDist=await mk("Alfa Distribution LLC","sales@alpha-dist.invalid",["Alfa"]);
   const betaDist=await mk("Beta Trading LLC","sales@beta-dist.invalid",["Beta"]);
   const multi=await mk("Multi-brand Valve Supply","quotes@multi-brand.invalid",["Alfa","Beta"]);
   const catalog=async(supplierId:string,title:string,sku:string)=>db.supplierProduct.create({data:{supplierId,title,sku,specs:JSON.stringify({material:"stainless steel",size:"1/4 in"}),lastSeenAt:now}});
   await catalog(alphaDist.id,"Alfa AB-810-6 stainless steel tube fitting 1/2 in tube OD x 3/8 in male NPT","AB-810-6");
   await catalog(alphaDist.id,"Alfa SS-43GS4 stainless steel ball valve 1/4 in tube OD","AB-43GS4");
   await catalog(multi.id,"Alfa AB-810-6 stainless steel tube fitting 1/2 in tube OD x 3/8 in male NPT","AB-810-6");
   await catalog(multi.id,"Alfa SS-43GS4 stainless steel ball valve 1/4 in tube OD","AB-43GS4");
   await catalog(betaDist.id,"Beta 4A-B4LJ2-SS ball valve 1/4 in tube OD stainless steel","BB-4A-B4LJ2");
   await catalog(multi.id,"Beta 4A-B4LJ2-SS ball valve 1/4 in tube OD stainless steel","BB-4A-B4LJ2");
   const e=await db.enquiry.create({data:{publicRef:"AE2V2-"+randomUUID().slice(0,6),channel:"MANUAL",rawText:"benchmark",status:"SOURCING",currency:"AED"}});
   const line=async(n:number,description:string)=>db.enquiryItem.create({data:{enquiryId:e.id,lineNo:n,description,quantity:10,unit:"pcs",quantityToSource:10,missingFields:"[]",reviewStatus:"CONFIRMED",inventoryStatus:"NONE",inventoryCheckedAt:now,stockIsStale:false,quantityFromStock:0,stockMatchStatus:"NO_MATCH"}});
   const l1=await line(1,"Alfa AB-810-6 stainless steel tube fitting, 1/2 in. tube OD x 3/8 in. male NPT");
   const l2=await line(2,"Beta 4A-B4LJ2-SS ball valve, 1/4 in. tube OD, stainless steel");
   expect(await db.$transaction(async tx=>mandatoryLineManufacturer(tx,l2,await knownManufacturerLabels(tx)))).toBe("BETA");
   expect(supplierCoversManufacturer(alphaDist.brands,"Beta")).toBe(false);
   expect(supplierCoversManufacturer(multi.brands,"Beta")).toBe(true);
   expect(supplierCoversManufacturer("[]","Beta")).toBe(true);
   await discoverEnquiryLines(e.id,{lineIds:[l1.id,l2.id]});
   const qualified=async(itemId:string)=>(await db.sourcingCandidateEvidence.findMany({where:{enquiryItemId:itemId,qualified:true},select:{supplierId:true}})).map(x=>x.supplierId);
   const q1=await qualified(l1.id),q2=await qualified(l2.id);
   expect(q1).toContain(alphaDist.id);expect(q1).toContain(multi.id);expect(q1).not.toContain(betaDist.id);
   // The Alfa catalogue ball valve overlaps the Beta ball valve wording, but the Alfa-only distributor is refused.
   expect(q2).toContain(betaDist.id);expect(q2).toContain(multi.id);expect(q2).not.toContain(alphaDist.id);
         const refused=await db.sourcingCandidateEvidence.findMany({where:{enquiryItemId:l2.id,supplierId:alphaDist.id}});
   expect(refused.length).toBeGreaterThan(0);expect(refused.every(r=>!r.qualified&&/mandatory manufacturer/.test(r.reason??""))).toBe(true);

   // Simulate evidence qualified before this rule existed: planning must still refuse it.
   await db.sourcingCandidateEvidence.updateMany({where:{enquiryItemId:l2.id,supplierId:alphaDist.id},data:{qualified:true,reason:null}});
   const dl=await db.sourcingDiscoveryLine.findFirstOrThrow({where:{enquiryItemId:l2.id}});
   const result=JSON.parse(dl.resultJson);
   result.qualified=[...(result.qualified??[]),{supplierId:alphaDist.id,supplierName:alphaDist.name,supplierEmail:alphaDist.email,vendorType:"APPROVED",score:0.9,sources:["INTERNAL_CATALOG"]}];
   await db.sourcingDiscoveryLine.update({where:{id:dl.id},data:{resultJson:JSON.stringify(result)}});
   let observed:string[]=[];
   const plan=await db.$transaction(tx=>buildPlanPayload(e.id,tx,{observe:(lineId,_limit,c)=>{if(lineId===l2.id)observed=c.map(x=>x.supplierId);}}));
   const p2=plan.lines.find(l=>l.enquiryItemId===l2.id)!;
   expect(p2.supplierIds).not.toContain(alphaDist.id);
   expect(p2.supplierIds).toEqual(expect.arrayContaining([betaDist.id,multi.id]));
   expect(observed).not.toContain(alphaDist.id);
   const alphaPlan=plan.suppliers.find(s=>s.supplierId===alphaDist.id);
   expect(alphaPlan?.lines.map(l=>l.lineNo)??[]).toEqual([1]);
   const multiPlan=plan.suppliers.find(s=>s.supplierId===multi.id)!;
   expect(multiPlan.lines.map(l=>l.lineNo).sort()).toEqual([1,2]);
  });}finally{search.mockRestore();avail.mockRestore();}
 },90000);
});

describe("v2 finding 2: RFQ dispatch pending parks deterministically",()=>{
 const frame=(facts:Record<string,unknown>):CaseFrame=>({revision:1,events:[{id:"ev1",version:"v1",lane:"request"}],operations:[{eventId:"ev1",spec:{type:"function",name:"read_request",description:"r",strict:true,parameters:{type:"object",properties:{},required:[],additionalProperties:false}},effect:"read"}],facts});
 it("closes as RFQ_DISPATCH_PENDING without a model call when queued RFQs were not accepted by transport",async()=>{
  const infer=vi.fn(),close=vi.fn(async()=>undefined),execute=vi.fn();
  const ports={snapshot:async()=>frame({rfqDispatchPending:true}),reserve:async()=>"claim",infer,settle:async()=>undefined,interrupt:async()=>undefined,execute,close} as unknown as CasePorts;
  const verdict=await driveProcurementCase({tenant:"t",enquiry:"e"},ports,10);
  expect(verdict).toBe("RFQ_DISPATCH_PENDING");
  expect(infer).not.toHaveBeenCalled();expect(execute).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledWith({tenant:"t",enquiry:"e"},"claim","RFQ_DISPATCH_PENDING");
 });
 it("does not park when no dispatch is pending",async()=>{
  const infer=vi.fn(async()=>({issue:"MODEL_RESPONSE_INVALID",calls:[],items:[],id:"x",usage:null}));
  const ports={snapshot:async()=>frame({}),reserve:async()=>"claim",infer,settle:async()=>undefined,interrupt:async()=>undefined,execute:vi.fn(),close:async()=>undefined} as unknown as CasePorts;
  expect(await driveProcurementCase({tenant:"t",enquiry:"e"},ports,10)).toBe("NO_ACTION");
  expect(infer).toHaveBeenCalledTimes(1);
 });
});
void createHash;

describe("v2 finding 2: case frame marks RFQ dispatch pending only while no initial RFQ was accepted",()=>{
 it("flags a case whose queued RFQs all failed safe, and clears once an RFQ is recorded/sent or the RFQ stage completed",async()=>{
  const u=new URL(process.env.DATABASE_URL??"invalid://none");if(u.hostname!=="127.0.0.1"||!/^\/argus_vt_[0-9a-f]{12}_test_/.test(u.pathname)||process.env.ARGUS_TRANSPORT!=="recording"||!process.env.NODE_OPTIONS?.includes("integration-net-fence.cjs"))throw Error("Fenced disposable DB required");
  const o=await org("dispatch");const sales="sales@buyer.invalid";
  await runWithTenant({organizationId:o,source:"test"},async()=>{
   const mbox=await db.mailboxConnection.create({data:{organizationId:o,status:"CONNECTED",provider:"GMAIL",role:"SALES",address:sales}});
   const buyer=await db.contact.create({data:{email:"buyer@a.invalid",kind:"CUSTOMER"}});
   await db.sourcingPolicy.create({data:{organizationId:o,outreachEnabled:true,commercialWorkflow:"OWNER_APPROVAL",sourcingMode:"LEGACY_ENQUIRY",maxItemsPerEnquiry:20}});
   await db.appSetting.create({data:{organizationId:o,key:"procurement.agent.v1",value:JSON.stringify({enabled:true,processor:"OPENAI_RESPONSES",allowSalesText:true,allowProcurementText:true,allowNonbindingRfq:true,mailbox:sales,agentFirst:{enabled:true,maxCalls:24,maxUsd:3}})}});
   const body="Please quote one industrial line.",bh=createHash("sha256").update(body).digest("hex");
   const conv=await db.conversation.create({data:{channel:"EMAIL",externalId:randomUUID(),contactId:buyer.id}});
   const e=await db.enquiry.create({data:{publicRef:"ENQ-"+randomUUID(),channel:"EMAIL",conversationId:conv.id,contactId:buyer.id,customerEmail:buyer.email,rawText:body,status:"SOURCING",classification:"RFQ"}});
   const m=await db.message.create({data:{conversationId:conv.id,channel:"EMAIL",externalMessageId:randomUUID(),fromAddress:buyer.email!,toAddress:sales,subject:"Price request",body,bodyHash:bh,classification:"RFQ",enquiryId:e.id,rawMeta:JSON.stringify({nativeSalesOrigin:{address:sales,provider:"GMAIL",connectionId:mbox.id}})}});
   const job=await db.backgroundJob.create({data:{organizationId:o,type:"EXTRACT_ENQUIRY",payloadJson:JSON.stringify({enquiryId:e.id}),status:"PROCESSING",attempts:1,lockedBy:"fixture",leaseExpiresAt:new Date(Date.now()+600000),idempotencyKey:randomUUID()}});
   const j={enquiryId:e.id,jobId:job.id,attempt:1,workerId:"fixture"};
   const fingerprint=createHash("sha256").update(JSON.stringify([m.organizationId,m.id,m.conversationId,m.channel,m.externalMessageId,m.fromAddress,m.toPhoneNumberId,m.receivedAt.toISOString(),m.bodyHash,m.subject,m.rawMeta,[]])).digest("hex");
   const {buildCaseFrame}=await import("../src/lib/procurement/caseActions");
   const v0=(await db.$transaction(tx=>caseRequestSource(tx,o,j))).version;
   await db.appSetting.create({data:{organizationId:o,key:"procurement.case.triage.v1:"+e.id,value:JSON.stringify({v:1,sourceId:m.id,organizationId:o,enquiryId:e.id,fingerprint,state:"DEMAND",sourceVersion:v0,quoteHash:bh})}});
   const v=(await db.$transaction(tx=>caseRequestSource(tx,o,j))).version;
   await db.appSetting.create({data:{organizationId:o,key:"procurement.case.v2:"+e.id,value:JSON.stringify({version:v})}});
   const runKey="procurement.agent.run.v1:"+e.id;
   const run=(rfq:boolean)=>db.appSetting.upsert({where:{organizationId_key:{organizationId:o,key:runKey}},create:{organizationId:o,key:runKey,value:JSON.stringify({version:1,engine:"RESPONSES",sourceVersion:v,phase:"READING",calls:1,read:true,demand:true,stock:true,researched:true,rfq})},update:{value:JSON.stringify({version:1,engine:"RESPONSES",sourceVersion:v,phase:"READING",calls:1,read:true,demand:true,stock:true,researched:true,rfq})}});
   await run(false);
   const mem={revision:1,version:v,calls:1,charge:0,last:"SHORTLIST_SELECTED",history:[]};
   const frame=()=>db.$transaction(tx=>buildCaseFrame(tx,{tenant:o,enquiry:e.id},j,mem));
   const before=await frame();expect(before).not.toBeNull();expect(before!.facts.rfqDispatchPending).toBeUndefined();
   const sup=await db.supplier.create({data:{name:"Fixture supplier",email:"sales@fixture-supplier.invalid",status:"ACTIVE",identityStatus:"VERIFIED"}});
   const thread=await db.supplierThread.create({data:{enquiryId:e.id,supplierId:sup.id,supplierEmail:sup.email!,status:"OPEN",token:randomUUID(),correlationToken:randomUUID()}});
   const msg=await db.sourcingMessage.create({data:{enquiryId:e.id,threadId:thread.id,kind:"RFQ_INITIAL",status:"FAILED_SAFE",recipient:sup.email!,subject:"RFQ",body:"RFQ",operationKey:"rfq:"+randomUUID(),error:"Outbound email is disabled in this test environment."}});
   const pending=await frame();expect(pending!.facts.rfqDispatchPending).toBe(true);
   const verdict=await driveProcurementCase({tenant:o,enquiry:e.id},{snapshot:async()=>pending,reserve:async()=>"c",infer:async()=>{throw Error("model must not be called")},settle:async()=>undefined,interrupt:async()=>undefined,execute:async()=>{throw Error("tool must not run")},close:async()=>undefined} as never,10);
   expect(verdict).toBe("RFQ_DISPATCH_PENDING");
   await db.sourcingMessage.update({where:{id:msg.id},data:{status:"SIMULATED"}});
   expect((await frame())!.facts.rfqDispatchPending).toBeUndefined();
   await db.sourcingMessage.update({where:{id:msg.id},data:{status:"FAILED_SAFE"}});
   await run(true);
   expect((await frame())!.facts.rfqDispatchPending).toBeUndefined();
  });
 },90000);
});

