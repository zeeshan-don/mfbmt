import {randomUUID,createHash} from "node:crypto";
import {expect,it,vi} from "vitest";
import {rawDb,db} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {runNextJob} from "../src/lib/workflow/process";
import {caseRequestSource} from "../src/lib/procurement/responsesAgent";
import {buildPlanPayload,freezeOutreachPlan} from "../src/lib/unattended/planning";
import {inspectCaseShortlist,selectCaseShortlist,projectCaseShortlist} from "../src/lib/procurement/caseShortlist";
const enabled=process.env.ARGUS_SHORTLIST_TEST==="1";
it.skipIf(!enabled)("lets different explicit selections choose a verified subset beyond the original top three, freezes only the choice, and blocks stale or unauthorized choices",async()=>{
 const u=new URL(process.env.DATABASE_URL??"invalid://none");if(u.hostname!=="127.0.0.1"||!/^\/argus_vt_[0-9a-f]{12}_test_/.test(u.pathname)||process.env.ARGUS_TRANSPORT!=="recording"||!process.env.NODE_OPTIONS?.includes("integration-net-fence.cjs"))throw Error("Fenced disposable DB required");
 const prev=process.env.ARGUS_AGENT_FIRST_ENABLED;process.env.ARGUS_AGENT_FIRST_ENABLED="1";const fetch=vi.spyOn(globalThis,"fetch").mockImplementation(async()=>{throw Error("No network permitted")});
 const org=(await rawDb.organization.create({data:{slug:"selection-"+randomUUID(),name:"Selection fixture"}})).id;
 try{await runWithTenant({organizationId:org,source:"test"},async()=>{
  const address="sales@buyer.invalid";
  const mailbox=await db.mailboxConnection.create({data:{organizationId:org,status:"CONNECTED",provider:"GMAIL",role:"SALES",address}});
  const customer=await db.contact.create({data:{email:"buyer@a.invalid",kind:"CUSTOMER"}});
  await db.sourcingPolicy.create({data:{organizationId:org,outreachEnabled:true,commercialWorkflow:"OWNER_APPROVAL",sourcingMode:"LEGACY_ENQUIRY"}});
  await db.appSetting.create({data:{organizationId:org,key:"procurement.agent.v1",value:JSON.stringify({enabled:true,processor:"OPENAI_RESPONSES",allowSalesText:true,allowNonbindingRfq:true,mailbox:address,agentFirst:{enabled:true,maxCalls:20,maxUsd:2},receivingLocation:"Dubai"})}});
  const body="Please quote 10 units of each valve",from=customer.email!,subject="Price request",bodyHash=createHash("sha256").update(body).digest("hex");
  const sup:Array<{id:string;email:string|null;name:string}>=[];for(const n of ["alpha","beta","delta","epsilon","restricted"])sup.push(await db.supplier.create({data:{name:"Industrial "+n,email:"sales@"+n+".invalid",status:"ACTIVE",identityStatus:"VERIFIED",doNotContact:n==="restricted"}}));
  for(let attempt=0;attempt<2;attempt++){
   const conv=await db.conversation.create({data:{channel:"EMAIL",externalId:randomUUID(),contactId:customer.id}});
   const e=await db.enquiry.create({data:{publicRef:"ENQ-"+randomUUID(),channel:"EMAIL",conversationId:conv.id,contactId:customer.id,customerEmail:from,rawText:body,status:"SOURCING",classification:"RFQ"}});
   const m=await db.message.create({data:{conversationId:conv.id,channel:"EMAIL",externalMessageId:randomUUID(),fromAddress:from,toAddress:address,subject,body,bodyHash,classification:"RFQ",enquiryId:e.id,rawMeta:JSON.stringify({nativeSalesOrigin:{address,provider:"GMAIL",connectionId:mailbox.id}})}});
   const j={enquiryId:e.id,jobId:"fixture",attempt:1,workerId:"fixture"};const scope=await db.$transaction(tx=>caseRequestSource(tx,org,j));expect(scope.data).not.toBeNull();const v=scope.version;
   await db.appSetting.create({data:{organizationId:org,key:"procurement.case.v2:"+e.id,value:JSON.stringify({version:v,revision:1,calls:0,charge:0,last:"FIXTURE_SCOPE",history:[]})}});
   await db.appSetting.create({data:{organizationId:org,key:"procurement.agent.run.v1:"+e.id,value:JSON.stringify({version:1,engine:"RESPONSES",sourceVersion:v,phase:"READING",calls:0,read:true,demand:true,stock:true,lastCode:"AGENT_FIRST_OWNS_CASE"})}});
   let lineNo=0;const eids=new Map<string,string>();
   for(const size of ["DN25","DN50"]){
    const l=await db.enquiryItem.create({data:{enquiryId:e.id,lineNo:++lineNo,description:"Gate valve "+size,size,material:"SS316",quantity:10,unit:"pcs",sourceKey:"responses:"+m.id+":"+size,matchedStockJson:JSON.stringify({engine:"RESPONSES",sourceVersion:v,coverage:{toSource:10,checkedAt:new Date().toISOString()}})}});
    const qualified=[];for(const [k,s] of sup.entries()){
     const ev=await db.sourcingCandidateEvidence.create({data:{enquiryId:e.id,enquiryItemId:l.id,supplierId:s.id,supplierName:s.name,qualified:true,createdAt:new Date(Date.now()-60_000),source:"INTERNAL_CATALOG",score:10-k,evidenceJson:JSON.stringify({capabilityText:l.description+" SS316",compoundConfirmed:true,priceOnRequest:true})}});
     eids.set(l.id+":"+k,ev.id);qualified.push({supplierId:s.id,supplierName:s.name,supplierEmail:s.email,vendorType:"APPROVED",score:10-k,sources:["INTERNAL_CATALOG"]});
    }
    await db.sourcingDiscoveryLine.create({data:{enquiryId:e.id,enquiryItemId:l.id,status:"DONE",resultJson:JSON.stringify({action:"DISCOVER",toSource:10,qualified})}});
   }
   const inspect=await db.$transaction(tx=>inspectCaseShortlist(tx,org,e.id,v));expect(inspect.ok).toBe(true);
   type View={lineId:string;candidates:Array<{candidateId:string;evidenceIds:string[]}>};
   const view=inspect.data!.lines as View[];expect(view.map(l=>l.candidates.length)).toEqual([4,4]);expect(JSON.stringify(inspect)).not.toContain("sales@");
   vi.stubEnv("ARGUS_TRANSPORT","off");try{expect((await db.$transaction(tx=>inspectCaseShortlist(tx,org,e.id,v))).code).toBe("SHORTLIST_OUTREACH_GRANT_REQUIRED");}finally{vi.unstubAllEnvs()}
   const k=attempt===0?3:1;function sels(line:View,index:number){const evidenceId=eids.get(line.lineId+":"+index)!;const c=line.candidates.find(o=>o.evidenceIds.includes(evidenceId))!;return {candidateId:c.candidateId,evidenceId,reasonCodes:["INTERNAL_CATALOG","PRICE_NEEDS_RFQ","DELIVERY_NEEDS_RFQ"]}}
   const a={evidenceVersion:inspect.data!.evidenceVersion,lines:view.map(l=>({lineId:l.lineId,choices:[sels(l,k)]}))};
   const choose=(a:unknown)=>db.$transaction(tx=>selectCaseShortlist(tx,org,e.id,v,a));
   expect((await choose({...a,evidenceVersion:"a".repeat(64)})).ok).toBe(false);
   expect((await choose({...a,lines:a.lines.slice(1)})).ok).toBe(false);
   const bad=(options:unknown[])=>choose({...a,lines:[{lineId:view[0].lineId,choices:options},a.lines[1]]});
   expect((await bad([sels(view[1],0)])).ok).toBe(false);
   expect((await bad([sels(view[0],0),sels(view[0],0)])).ok).toBe(false);
   expect((await bad([0,1,2,3].map(i=>sels(view[0],i)))).ok).toBe(false);
   expect((await bad([{...sels(view[0],0),evidenceId:eids.get(view[0].lineId+":4")}])).ok).toBe(false);
   expect((await bad([{...sels(view[0],0),reasonCodes:["VERIFIED_LOWEST_PRICE"]}])).ok).toBe(false);
   expect((await db.$transaction(tx=>selectCaseShortlist(tx,"other",e.id,v,a))).ok).toBe(false);
   await expect(freezeOutreachPlan(e.id)).rejects.toThrow("SHORTLIST_SELECTION_REQUIRED");
   expect((await choose(a)).code).toBe("SHORTLIST_SELECTED");expect((await choose(a)).ok).toBe(true);expect((await bad([sels(view[0],2)])).code).toBe("SHORTLIST_ALREADY_SELECTED");
   const def=await buildPlanPayload(e.id);if(k===3)expect(def.lines[0].supplierIds).not.toContain(sup[k].id);
   const projected=await db.$transaction(tx=>projectCaseShortlist(tx,org,e.id,v,def));expect(projected.suppliers.map(s=>s.supplierId)).toEqual([sup[k].id]);expect(projected.suppliers[0].lines).toHaveLength(2);
   await expect(db.$transaction(tx=>projectCaseShortlist(tx,org,e.id,"1".repeat(64),def))).rejects.toThrow("SHORTLIST_SELECTION_REQUIRED");
   if(attempt===0){
    const f=await freezeOutreachPlan(e.id,null,async(_,plan)=>{expect(plan.suppliers.map(x=>x.supplierId)).toEqual([sup[k].id])},"recording",v);expect(f.createdMessages).toBe(1);
    const out=await db.sourcingMessage.findMany({where:{enquiryId:e.id,kind:"RFQ_INITIAL"}});expect(out.map(x=>x.recipient)).toEqual([sup[k].email]);expect(out[0].status).toBe("QUEUED");expect(out[0].body).toContain("DN25");expect(out[0].body).toContain("DN50");
    const retired=await db.backgroundJob.create({data:{organizationId:org,type:"SOURCING_ENQUIRY",payloadJson:JSON.stringify({enquiryId:e.id}),idempotencyKey:"retired-amend-"+e.id}});
    expect(await runNextJob("retired-amend",{organizationId:org,types:["SOURCING_ENQUIRY"]})).toMatchObject({jobId:retired.id,outcome:"parked"});
    expect(await db.sourcingMessage.findMany({where:{enquiryId:e.id,kind:"RFQ_INITIAL"}})).toEqual(out);
   }else{
    const chosenId=eids.get(view[0].lineId+":"+k)!;await db.sourcingCandidateEvidence.update({where:{id:chosenId},data:{createdAt:new Date(Date.now()-60*60*1000*72)}});
    await expect(db.$transaction(tx=>projectCaseShortlist(tx,org,e.id,v,def))).rejects.toThrow("SHORTLIST_STALE");
    expect(await db.sourcingMessage.count({where:{enquiryId:e.id}})).toBe(0);
   }
  }expect(fetch).not.toHaveBeenCalled();
 });}finally{if(prev===undefined)delete process.env.ARGUS_AGENT_FIRST_ENABLED;else process.env.ARGUS_AGENT_FIRST_ENABLED=prev;fetch.mockRestore();await rawDb.organization.delete({where:{id:org}})}
},60000);