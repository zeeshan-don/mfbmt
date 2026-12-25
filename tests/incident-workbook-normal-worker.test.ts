import { readFileSync } from "node:fs";
import { createHash,randomUUID } from "node:crypto";
import {expect,it,vi} from "vitest";
import {db} from "../src/lib/db";
import {ingestInboundMessage,processInboundMessage} from "../src/lib/workflow/enquiry";
import {runNextJob} from "../src/lib/workflow/process";
import {deriveIntakePolicy} from "../src/lib/procurement/defaultIntakePolicy";
import {readNativeWorkbookPresentation} from "../src/lib/enquiries/native-workbook-presentation";
import {procurementReadiness} from "../src/lib/workflow/procurementReadiness";
import {boundedBuyerWorkbook} from "../src/lib/procurement/buyerWorkbookCells";
it.skipIf(process.env.ARGUS_INCIDENT_WORKER_TEST!=="1")("normal case worker binds inspected physical rows, observes inventory and groups preliminary questions without sending",async()=>{
 expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const b=readFileSync(process.env.ARGUS_VERIFIED_SAMPLE_XLSX!);expect(createHash("sha256").update(b).digest("hex")).toBe(process.env.ARGUS_VERIFIED_SAMPLE_SHA);const source=await boundedBuyerWorkbook(b);expect(source).toHaveLength(19);
 let displayed:{proven:number;routine:number;specification:number;actualCommercialReady:number;otherReasons:Array<{line:number;reasons:string[]}>}|null=null;
 const org="org_mfbmt",sales="sales@local.invalid",proc="proc@local.invalid";const journey=["read_request","inspect_original_attachment","record_case_disposition","save_extracted_demand","get_inventory_coverage","research_supplier_candidates","wait"],available:string[][]=[],judged:string[]=[];
 try{
 for(const [k,v] of Object.entries({ARGUS_RESPONSES_ENABLED:"1",ARGUS_RESPONSES_MODEL:"gpt-6.2-sol",ARGUS_RESPONSES_API_KEY:"fixture-only-sol",ARGUS_RESPONSES_INPUT_USD_PER_M:"2",ARGUS_RESPONSES_OUTPUT_USD_PER_M:"10",ARGUS_RESPONSES_MAX_TURNS:"8",ARGUS_RESPONSES_MAX_CALLS:"16",ARGUS_CASE_GOVERNOR_KEY:"fixture-only-governor",ARGUS_CASE_GOVERNOR_INPUT_USD_PER_M:"8",ARGUS_CASE_GOVERNOR_OUTPUT_USD_PER_M:"40"}))vi.stubEnv(k,v);
 vi.stubGlobal("fetch",async(_url:unknown,init?:RequestInit)=>{
 const q=JSON.parse(String(init?.body));expect(q.model).toBe("gpt-6.2-sol");
 const frame=JSON.parse(q.input.filter((v:{role?:string;content?:string})=>v.role==="user"&&v.content?.startsWith('{"task"')).at(-1).content);
 const next=journey[judged.length],name=next==="wait"?"wait_for_case_event":"request_"+next;available.push(q.tools.map((x:{name:string})=>x.name));expect(available.at(-1)).toContain(name);
 const args:Record<string,unknown>=next==="wait"?{dependencyId:"HOLD",wakeOn:"SAFETY_REVIEW"}:{caseEventId:frame.events[0].id,caseSourceVersion:frame.events[0].version};
 const att=frame.facts.originalInspections[0];if(next==="inspect_original_attachment")Object.assign(args,{attachmentId:att.id,sha256:att.sha256});
 if(next==="record_case_disposition")Object.assign(args,{disposition:"DEMAND",sourceQuote:"Please quote the following"});
 if(next==="save_extracted_demand"){const props=q.tools.find((x:{name:string})=>x.name===name).parameters.properties;expect(props.sourceId.enum).toEqual([att.id]);expect(props.worksheetRows).toBeTruthy();Object.assign(args,{sourceId:att.id,worksheetRows:source!.map(r=>r.locator.row)});}
 if(next==="research_supplier_candidates"){const carry=frame.facts.currentWorkbookProgress;expect(carry.boundAndStockChecked).toBe(19);expect(carry.orderUnitUnstated).toBe(19);expect(carry.productFamilies).toContain("Valves");expect(carry.pendingCatalogueLineIds).toEqual(frame.facts.stockRows.map((l:{lineId:string})=>l.lineId));expect(carry.sendAuthorizedByThisSummary).toBe(false);}
 if(next==="get_inventory_coverage"||next==="research_supplier_candidates")Object.assign(args,{lineIds:frame.facts.stockRows.map((l:{lineId:string})=>l.lineId)});
 if(next==="wait"){const message=await db.message.findFirstOrThrow({where:{id:frame.events[0].id,organizationId:org}});const id=message.enquiryId!;const rows=await db.enquiryItem.findMany({where:{organizationId:org,enquiryId:id,retiredAt:null},orderBy:{lineNo:"asc"}});const view=await readNativeWorkbookPresentation(org,id,rows,false);
  displayed={proven:view.size,routine:[...view.values()].filter(r=>r.routineUnitOnly).length,specification:[...view.values()].filter(r=>r.specificationFromWorkbook).length,actualCommercialReady:rows.filter(r=>procurementReadiness(r).canRequest).length,otherReasons:rows.map(r=>({line:r.lineNo,reasons:procurementReadiness(r).reasons.filter(x=>x!=="missing:unit")})).filter(r=>r.reasons.length)};
  const prev=q.input.filter((v:{type?:string})=>v.type==="function_call_output").at(-1);const research=JSON.parse(prev.output);expect(research.code).toBe("PRELIMINARY_RESEARCH_ONLY");expect(research.data.groupedClarificationDrafts.length).toBe(1);expect(research.data.sendAllowed).toBe(false);}
 judged.push(name);return Response.json({id:"fixture_"+judged.length,model:q.model,status:"completed",output:[{type:"function_call",name,arguments:JSON.stringify(args),call_id:"call_"+judged.length}],usage:{input_tokens:1,output_tokens:1}});
 });
 await db.sourcingPolicy.upsert({where:{organizationId:org},create:{organizationId:org,outreachEnabled:true,commercialWorkflow:"OWNER_APPROVAL",sourcingMode:"LEGACY_ENQUIRY"},update:{outreachEnabled:true,commercialWorkflow:"OWNER_APPROVAL",sourcingMode:"LEGACY_ENQUIRY"}});
 const policy=deriveIntakePolicy({sales,procurement:proc,whatsapp:null,caseCalls:16,monthlyAed:50,research:false,outreach:true})!;await db.appSetting.create({data:{organizationId:org,key:"procurement.agent.v1",value:JSON.stringify(policy)}});
 const con=await db.mailboxConnection.create({data:{provider:"GMAIL",role:"SALES",status:"CONNECTED",address:sales}});const supplier=await db.supplier.create({data:{organizationId:org,name:"Local catalogue only",status:"ACTIVE"}});await db.supplierProduct.create({data:{organizationId:org,supplierId:supplier.id,title:"Gate valve, globe valve, check valve, butterfly valve and ball valve capability"}});
 const msg=await ingestInboundMessage({channel:"EMAIL",externalMessageId:randomUUID(),from:"buyer@local.invalid",to:sales,subject:"Please quote the following",body:"",nativeSalesOrigin:{provider:"GMAIL",address:sales,connectionId:con.id},attachments:[{filename:"technical.xlsx",buffer:b}]});
 const intake=await processInboundMessage(msg.messageId);expect(intake.outcome).toBe("neutral_case_created");const id=intake.enquiryId!;
 const job=await runNextJob("offline-case-worker",{organizationId:org,types:["EXTRACT_ENQUIRY"]});expect(job.outcome).toBe("completed");const mem=JSON.parse((await db.appSetting.findFirstOrThrow({where:{organizationId:org,key:"procurement.case.v2:"+id}})).value);
 expect(judged,JSON.stringify({last:mem.last,history:mem.history,available})).toHaveLength(7);
 const stored=await db.enquiryItem.findMany({where:{organizationId:org,enquiryId:id},orderBy:{lineNo:"asc"}});expect(stored).toHaveLength(19);for(const [i,r] of stored.entries()){expect([r.description,r.quantity,r.unit]).toEqual([source![i].cells[1],Number(source![i].cells[2]),null]);expect(JSON.parse(r.matchedStockJson!).coverage.status).toBe("UNKNOWN");}
 const currentLever=stored.filter(r=>/\blever[\s-]+op(?:\.|\b|erated)/i.test(r.description));expect(currentLever).toHaveLength(5);expect(currentLever.every(r=>JSON.parse(r.industrialSpecJson??"{}").attributes?.operation==="Lever"&&JSON.parse(r.industrialSpecJson??"{}").attributeProvenance?.operation?.source==="DOCUMENT_EXTRACTED")).toBe(true);
 console.log("NATIVE_WORKBOOK_DISPLAY_RECEIPT "+JSON.stringify(displayed));expect(displayed).toMatchObject({proven:19,routine:19,actualCommercialReady:0,otherReasons:[]});
 const safetyHeld=await readNativeWorkbookPresentation(org,id,stored,false);expect(safetyHeld.size).toBe(19);expect([...safetyHeld.values()].filter(x=>x.routineUnitOnly)).toHaveLength(0);expect([...safetyHeld.values()].every(x=>x.unitUnstated&&x.sourceUnitOnly&&x.caseHeld&&!x.researchAllowed&&x.caseDetail?.includes("separate recorded processing hold")&&!x.unitDetail.includes("processing hold"))).toBe(true);
 const pause=new Date();await db.sourcingPolicy.update({where:{organizationId:org},data:{pausedAt:pause}});
 const paused=await readNativeWorkbookPresentation(org,id,stored,false);expect(paused.size).toBe(19);expect([...paused.values()].every(x=>x.paused&&!x.researchAllowed&&x.caseDetail?.includes("Automation is paused")&&!x.unitDetail.includes("Automation is paused"))).toBe(true);
 expect(await db.sourcingPolicy.findFirst({where:{organizationId:org}})).toMatchObject({pausedAt:pause});
 expect((await readNativeWorkbookPresentation(org,id,stored.map((r,i)=>i===0?{...r,quantity:999}:r),false)).size).toBe(18);
 const receipts=await db.sourcingEvent.findMany({where:{organizationId:org,enquiryId:id,type:"PRELIMINARY_CLARIFICATION_DRAFT"}});expect(receipts).toHaveLength(1);
 const durable=JSON.parse(receipts[0].payloadJson);expect(durable).toMatchObject({kind:"UNSENT_CATALOGUE_CLARIFICATION",qualifiedRecipients:0,sendAllowed:false,commercialUse:false,unmatchedLineIds:[]});expect(durable.groups).toHaveLength(1);expect(durable.groups[0].lines).toHaveLength(19);
 expect(durable.groups[0].lines.every((l:{lineId:string;confirmOrderUnit?:boolean})=>l.confirmOrderUnit===true&&stored.some(r=>r.id===l.lineId))).toBe(true);expect(mem.history.find((h:{action:string})=>h.action==="research_supplier_candidates")?.refs).toContain(receipts[0].id);expect(receipts[0].payloadJson).not.toContain("@");
 expect(await db.outboundMessage.count({where:{organizationId:org}})).toBe(0);expect(await db.approval.count({where:{organizationId:org}})).toBe(0);
 }finally{vi.unstubAllEnvs();vi.unstubAllGlobals();}
},120000);
