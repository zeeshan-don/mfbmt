import {readFileSync} from "node:fs";
import {createHash,randomUUID} from "node:crypto";
import {expect,it} from "vitest";
import {db} from "../src/lib/db";
import {boundedBuyerWorkbook} from "../src/lib/procurement/buyerWorkbookCells";
import {valveTypeFromLine} from "../src/lib/catalog/valveIntake";
import {sourcingCall} from "../src/lib/procurement/responsesSourcing";
import {preliminarySupplierResearch} from "../src/lib/procurement/preliminarySupplierResearch";
const h=(v:unknown)=>createHash("sha256").update(JSON.stringify(v)).digest("hex");
it.skipIf(process.env.ARGUS_INCIDENT_WORKER_TEST!=="1")("matches all exact workbook valve types to an explicitly named local fixture catalogue, and keeps read-only lead research distinct from RFQ authorization",async()=>{
 expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const bytes=readFileSync(process.env.ARGUS_VERIFIED_SAMPLE_XLSX!);expect(createHash("sha256").update(bytes).digest("hex")).toBe(process.env.ARGUS_VERIFIED_SAMPLE_SHA);
 const source=await boundedBuyerWorkbook(bytes);expect(source).toHaveLength(19);
 expect(source!.map(x=>valveTypeFromLine(x.cells[1]))).toEqual(["gate","gate","gate","gate","gate","gate","gate","gate","globe","ball","ball","butterfly","butterfly","butterfly","check","check","check","check","check"]);
 const org="org_mfbmt",sourceId="controlled-source",sourceVersion=h(["controlled",bytes.length]);
 const enq=await db.enquiry.create({data:{organizationId:org,publicRef:"LOCAL-CATALOGUE-TYPES",rawText:"",channel:"EMAIL",classification:"RFQ"}});
 const rows=[];for(const [i,r] of source!.entries()){rows.push(await db.enquiryItem.create({data:{organizationId:org,enquiryId:enq.id,lineNo:i+1,description:r.cells[1],quantity:Number(r.cells[2]),unit:null,sourceKey:"responses:"+sourceId+":d:controlled:"+String(i+1),reviewStatus:"PENDING",extractedJson:JSON.stringify({sourceVersion}),matchedStockJson:JSON.stringify({engine:"RESPONSES",sourceVersion,coverage:{status:"UNKNOWN",toSource:null,fromStock:null,checkedAt:new Date().toISOString()}})}}));}
 const ids=rows.map(r=>r.id);
 const sup=await db.supplier.create({data:{organizationId:org,name:"Synthetic multi-type capability fixture",status:"ACTIVE"}});
 const catalogue=await db.supplierProduct.create({data:{organizationId:org,supplierId:sup.id,title:"Gate valve, globe valve, check valve, butterfly valve and ball valve capability"}});
 const generic=await db.supplier.create({data:{organizationId:org,name:"Synthetic generic only",status:"ACTIVE"}});
 await db.supplierProduct.create({data:{organizationId:org,supplierId:generic.id,title:"Industrial valve supplies"}});
 // The explicitly named type fixture contains no pressure/material/size/stock/quote proof.
 const local=await preliminarySupplierResearch(db,org,rows);
 expect(local.groupedClarificationDrafts.map(g=>g.supplierId)).toEqual([sup.id]);
 expect(local.groupedClarificationDrafts[0].lines.map(x=>x.lineId).sort()).toEqual([...ids].sort());
 expect(local.groupedClarificationDrafts[0].lines.every(x=>x.catalogueEvidence===catalogue.id&&x.matchBasis==="EXPLICIT_VALVE_TYPE")).toBe(true);
 expect(local.unmatchedLineIds).toEqual([]);expect(local.qualifiedRecipients).toBe(0);expect(local.sendAllowed).toBe(false);
 expect(local.coverage.every(x=>x.status==="LOCAL_CATALOGUE_CAPABILITY_ONLY"&&x.localCatalogueLeads===1)).toBe(true);
 // Without actual stored type evidence, report a genuine gap, not generic supplier invention.
 await db.supplierProduct.update({where:{id:catalogue.id},data:{title:"Globe valve capability"}});
 const oneType=await preliminarySupplierResearch(db,org,rows);expect(oneType.groupedClarificationDrafts[0].lines.map(x=>x.lineId)).toEqual([ids[8]]);
 expect(oneType.unmatchedLineIds).toHaveLength(18);expect(oneType.coverage.filter(x=>x.status==="NO_LOCAL_CATALOGUE_MATCH")).toHaveLength(18);
 await db.supplierProduct.update({where:{id:catalogue.id},data:{title:"Gate valve, globe valve, check valve, butterfly valve and ball valve capability"}});
 await db.sourcingPolicy.upsert({where:{organizationId:org},create:{organizationId:org,outreachEnabled:false,commercialWorkflow:"OWNER_APPROVAL",sourcingMode:"LEGACY_ENQUIRY"},update:{outreachEnabled:false,commercialWorkflow:"OWNER_APPROVAL",sourcingMode:"LEGACY_ENQUIRY"}});
 await db.appSetting.create({data:{organizationId:org,key:"procurement.agent.v1",value:JSON.stringify({enabled:true,processor:"OPENAI_RESPONSES",allowPublicResearch:true,allowNonbindingRfq:false})}});
 await db.appSetting.upsert({where:{organizationId_key:{organizationId:org,key:"commercial.limits"}},create:{organizationId:org,key:"commercial.limits",value:JSON.stringify({webSearchEnabled:true})},update:{value:JSON.stringify({webSearchEnabled:true})}});
 const job=await db.backgroundJob.create({data:{organizationId:org,type:"EXTRACT_ENQUIRY",payloadJson:JSON.stringify({enquiryId:enq.id}),idempotencyKey:randomUUID(),status:"PROCESSING",lockedBy:"local-only",leaseExpiresAt:new Date(Date.now()+120000),attempts:1}});
 const j={enquiryId:enq.id,jobId:job.id,workerId:"local-only",attempt:1},src={sourceId,sourceVersion,allowNonbindingRfq:false,allowPublicResearch:true};
 // Synthetic pre-existing successful public receipt, not a paid API or a real supplier claim.
 const usage=await db.aiUsage.create({data:{organizationId:org,enquiryId:enq.id,model:"local-fixture",provider:"openai",jobType:"procurement.web.responses",inputTokens:0,outputTokens:0,estimatedCostUsd:0,success:true}});
 const receipt="procurement.web.v1:"+h(["controlled"]);
 await db.appSetting.createMany({data:[{organizationId:org,key:receipt,value:JSON.stringify({status:"OBSERVED",enquiryId:enq.id,sourceVersion,usage:usage.id,lineIds:[ids[0]],sources:[{url:"https://fixture-vendor.example/catalogue",domain:"fixture-vendor.example",retrievedAt:new Date().toISOString()},{url:"https://stale-vendor.example/catalogue",domain:"stale-vendor.example",retrievedAt:new Date(Date.now()-90000000).toISOString()}]})},{organizationId:org,key:"procurement.web.line.v1:"+h([enq.id,sourceVersion,ids[0]]),value:JSON.stringify({key:receipt})}]});
 const before=await db.aiUsage.count({where:{organizationId:org}}),got=await sourcingCall(org,j,src,"research_supplier_candidates",{lineIds:ids});
 expect(got.code).toBe("PRELIMINARY_RESEARCH_ONLY");expect(got.data).toMatchObject({sendAllowed:false,commercialUse:false,qualifiedRecipients:0,stockAssumed:false,orderUnitAssumed:false,unmatchedLineIds:[],cachedPublicCitations:[{lineId:ids[0],url:"https://fixture-vendor.example/catalogue",origin:"EXISTING_CASE_PUBLIC_CITATION_ONLY",qualification:"NOT_VERIFIED_SUPPLIER"}]});
 expect((await sourcingCall(org,j,src,"rank_supplier_candidates",{lineIds:ids})).code).toBe("SUPPLIER_AUTOMATION_NOT_PERMITTED");
 expect((await sourcingCall(org,j,{...src,allowPublicResearch:false},"research_supplier_candidates",{lineIds:ids})).code).toBe("SUPPLIER_AUTOMATION_NOT_PERMITTED");
 // Even a contradictory stale-derived quantity cannot become a confirmed shortage.
 await db.enquiryItem.update({where:{id:ids[0]},data:{unit:"pcs",matchedStockJson:JSON.stringify({engine:"RESPONSES",sourceVersion,coverage:{status:"UNKNOWN",toSource:999,checkedAt:new Date().toISOString()}})}});
 await db.sourcingPolicy.update({where:{organizationId:org},data:{outreachEnabled:true}});
 await db.appSetting.update({where:{organizationId_key:{organizationId:org,key:"procurement.agent.v1"}},data:{value:JSON.stringify({enabled:true,processor:"OPENAI_RESPONSES",allowPublicResearch:true,allowNonbindingRfq:true})}});
 const outreach={...src,allowNonbindingRfq:true};
 await db.appSetting.create({data:{organizationId:org,key:"workspace.automation.controls.v1",value:JSON.stringify({sourcing:"off",mail:"auto",negotiation:"auto"})}});
 expect((await sourcingCall(org,j,outreach,"research_supplier_candidates",{lineIds:ids})).code).toBe("SUPPLIER_AUTOMATION_NOT_PERMITTED");
 expect((await sourcingCall(org,j,src,"research_supplier_candidates",{lineIds:ids})).code).toBe("SUPPLIER_AUTOMATION_NOT_PERMITTED");
 await db.appSetting.update({where:{organizationId_key:{organizationId:org,key:"workspace.automation.controls.v1"}},data:{value:JSON.stringify({sourcing:"auto",mail:"auto",negotiation:"auto"})}});
 expect((await sourcingCall(org,j,outreach,"research_supplier_candidates",{lineIds:ids})).code).toBe("PRELIMINARY_RESEARCH_ONLY");
 expect((await sourcingCall(org,j,outreach,"rank_supplier_candidates",{lineIds:ids})).code).toBe("NO_VERIFIED_SHORTAGE_FOR_THIS_GROUP");
 await db.sourcingPolicy.update({where:{organizationId:org},data:{pausedAt:new Date()}});
 expect((await sourcingCall(org,j,src,"research_supplier_candidates",{lineIds:ids})).code).toBe("SUPPLIER_AUTOMATION_NOT_PERMITTED");
 expect((await sourcingCall(org,j,outreach,"research_supplier_candidates",{lineIds:ids})).code).toBe("SUPPLIER_AUTOMATION_NOT_PERMITTED");
 expect(await db.aiUsage.count({where:{organizationId:org}})).toBe(before);expect(await db.sourcingCandidateEvidence.count({where:{enquiryId:enq.id}})).toBe(0);expect(await db.sourcingOutreachPlan.count({where:{enquiryId:enq.id}})).toBe(0);expect(await db.outboundMessage.count({where:{organizationId:org}})).toBe(0);expect(await db.approval.count({where:{organizationId:org}})).toBe(0);
},120000);
