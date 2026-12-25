import {randomUUID} from "node:crypto";
import {expect,it,vi} from "vitest";
import {burn,type Entry} from "@kenjiuno/msgreader/lib/Burner";
import {TypeEnum} from "@kenjiuno/msgreader/lib/Reader";
import {detectDocumentFormat} from "../src/lib/intake/formats";
import {db} from "../src/lib/db";
import {ingestInboundMessage,processInboundMessage} from "../src/lib/workflow/enquiry";
import {runNextJob} from "../src/lib/workflow/process";
import {deriveIntakePolicy} from "../src/lib/procurement/defaultIntakePolicy";
import {boundedMsgDemand} from "../src/lib/procurement/boundedMsgDemand";
import {caseRequestSource} from "../src/lib/procurement/responsesAgent";
import {inspectCaseOriginal,caseOriginalGrantKey} from "../src/lib/procurement/caseOriginalEvidence";
import {approvedOfficeDemand} from "../src/lib/procurement/responsesDemandOffice";

const product="Controller board, model: TEST-42 P/N: XX-1001";
const product2="Seal repair kit, P/N: TEST-KIT-88";
const lead="Dear Sir,\n\nPlease quote the following items.";
const header="NO.\n\nDescription\n\nUnit\n\nQty\n\nUnit Price\n\nDelivery Period";
const footer="1. General Terms:\n\nPlease submit prices to hidden-buyer@example.invalid.\nPayment terms: AED 999.00";
const body=[lead,header,"1\n\n"+product+"\n\nEACH\n\n01\n\n\n\n2\n\n"+product2+"\n\nKIT\n\n02\n\n\n\n"+footer].join("\n\n");
function syntheticMsg(text:string,options:{html?:boolean;nested?:boolean}={}){
 const stream=(name:string,value:string):Entry=>{const b=Buffer.from(value+"\0","utf16le");return {name,type:TypeEnum.DOCUMENT,length:b.length,binaryProvider:()=>Uint8Array.from(b)};};
 const entries:Entry[]=[{name:"Root Entry",type:TypeEnum.ROOT,length:0,children:[1,2,3,4]},
 {name:"__substg1.0_001A001E",type:TypeEnum.DOCUMENT,length:9,binaryProvider:()=>Uint8Array.from(Buffer.from("IPM.Note\0","ascii"))},stream("__substg1.0_1000001F",text),stream("__substg1.0_0037001F","Private synthetic subject"),stream("__substg1.0_0C1F001F","embedded-person@example.invalid")];
 if(options.html){entries[0].children!.push(entries.length);entries.push(stream("__substg1.0_1013001F","<p>unverified HTML alternative</p>"));}
 if(options.nested){entries[0].children!.push(entries.length);const n=entries.length;entries.push({name:"__attach_version1.0_#00000000",type:TypeEnum.DIRECTORY,length:0,children:[n+1]},stream("__substg1.0_3704001F","unverified.doc"));}
 return Buffer.from(burn(entries));
}
it("inspects one verified Outlook request as exact technical cells; omits footer and embedded identities; refuses unsafe payloads",async()=>{
 expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const raw=syntheticMsg(body),proof=await boundedMsgDemand(raw);
 expect(detectDocumentFormat(raw,"").format).toBe("MSG");
 for(const name of ["WordDocument","Workbook","Generic"]){
  const payload=Uint8Array.from(Buffer.from("IPM.Note fake marker only","ascii"));
  const other=Buffer.from(burn([{name:"Root Entry",type:TypeEnum.ROOT,length:0,children:[1]},{name,type:TypeEnum.DOCUMENT,length:payload.length,binaryProvider:()=>payload}]));
  expect(detectDocumentFormat(other,"").format).not.toBe("MSG");
 }
 const corrupted=Buffer.from(raw),dir=(corrupted.readUInt32LE(48)+1)*2**corrupted.readUInt16LE(30);corrupted.writeUInt16LE(127,dir+64);
 expect(detectDocumentFormat(corrupted,"").format).not.toBe("MSG");
 expect(proof?.map(r=>r.cells)).toEqual([["1",product,"01","EACH"],["2",product2,"02","KIT"]]);
 expect(JSON.stringify(proof)).not.toMatch(/embedded-person|hidden-buyer|AED 999|Private synthetic subject/);
 for(const b of [syntheticMsg(body,{nested:true}),syntheticMsg(body.replace("P/N: XX-1001","P/N: XX-1001 send to hacked@example.invalid")),syntheticMsg(body.replace("01\n\n\n\n2","01\n\n100\n\n2")),syntheticMsg(body+"\n\n----- Original Message -----\nPlease quote 999 old items."),syntheticMsg(body.replace(lead,"Please find our quotation below.")),syntheticMsg(body.replace("\n\nEACH\n\n01","\n\n\n\n01"))])expect(await boundedMsgDemand(b)).toBeNull();
 const org="org_mfbmt",sales="msg-sales@local.invalid";
 const route=await db.mailboxConnection.create({data:{organizationId:org,role:"SALES",address:sales,provider:"GMAIL",status:"CONNECTED"}});
 await db.sourcingPolicy.upsert({where:{organizationId:org},create:{organizationId:org,commercialWorkflow:"OWNER_APPROVAL",sourcingMode:"LEGACY_ENQUIRY",outreachEnabled:false},update:{commercialWorkflow:"OWNER_APPROVAL",sourcingMode:"LEGACY_ENQUIRY",outreachEnabled:false,pausedAt:null}});
 const policy=deriveIntakePolicy({sales,procurement:null,whatsapp:null,caseCalls:16,monthlyAed:50,research:false,outreach:false})!;
 await db.appSetting.create({data:{organizationId:org,key:"procurement.agent.v1",value:JSON.stringify(policy)}});
 const outer="Dear Sir, please find our RFQ in the attached message.";
 async function fresh(authored:string,attachments:Array<{filename:string;buffer:Buffer}>){
  const externalMessageId=randomUUID(),from="msg-"+externalMessageId+"@local.invalid";
  const m=await ingestInboundMessage({channel:"EMAIL",externalMessageId,from,to:sales,subject:"Test RFQ",body:authored,nativeSalesOrigin:{provider:"GMAIL",address:sales,connectionId:route.id},attachments});
  const accepted=await processInboundMessage(m.messageId);expect(accepted.outcome).toBe("neutral_case_created");
  const id=accepted.enquiryId!,s=await db.$transaction(tx=>caseRequestSource(tx,org,{enquiryId:id,jobId:"",workerId:"",attempt:0}));expect(s.code).toBe("CURRENT_REQUEST");return {id,src:s.data!};
 }
 const file={filename:"schedule.msg",buffer:raw},p=await fresh(outer,[file]),a=p.src.attachments[0];
 const req={attachmentId:a.id,sha256:a.sha256},view=await inspectCaseOriginal(org,p.id,p.src,req);
 expect(view.code).toBe("ORIGINAL_CELL_EVIDENCE");
 expect(JSON.stringify(view.output)).not.toMatch(/embedded-person|hidden-buyer|AED 999|Private synthetic subject/);
 expect(await approvedOfficeDemand(org,p.id,p.src)).toBeNull();
 expect((await approvedOfficeDemand(org,p.id,p.src,true))?.rows.map(r=>r.cells)).toEqual(proof!.map(r=>r.cells));
 const journey=["read_request","inspect_original_attachment","record_case_disposition","save_extracted_demand","get_inventory_coverage","wait"],called:string[]=[];
 try{
 for(const [k,v] of Object.entries({ARGUS_RESPONSES_ENABLED:"1",ARGUS_RESPONSES_MODEL:"gpt-6.2-sol",ARGUS_RESPONSES_API_KEY:"fixture-only-sol",ARGUS_RESPONSES_INPUT_USD_PER_M:"2",ARGUS_RESPONSES_OUTPUT_USD_PER_M:"10",ARGUS_RESPONSES_MAX_TURNS:"8",ARGUS_RESPONSES_MAX_CALLS:"16",ARGUS_CASE_GOVERNOR_KEY:"fixture-only-governor",ARGUS_CASE_GOVERNOR_INPUT_USD_PER_M:"8",ARGUS_CASE_GOVERNOR_OUTPUT_USD_PER_M:"40"}))vi.stubEnv(k,v);
 vi.stubGlobal("fetch",async(_url:unknown,init?:RequestInit)=>{
  const q=JSON.parse(String(init?.body)),frame=JSON.parse(q.input.filter((v:{role?:string;content?:string})=>v.role==="user"&&v.content?.startsWith('{"task"')).at(-1).content);
  expect(q.model).toBe("gpt-6.2-sol");expect(JSON.stringify(q.input)).not.toMatch(/embedded-person|hidden-buyer|AED 999|Private synthetic subject/);
  const next=journey[called.length],name=next==="wait"?"wait_for_case_event":"request_"+next;
  expect(q.tools.map((x:{name:string})=>x.name)).toContain(name);
  const args:Record<string,unknown>=next==="wait"?{dependencyId:"HOLD",wakeOn:"SAFETY_REVIEW"}:{caseEventId:frame.events[0].id,caseSourceVersion:frame.events[0].version};
  const att=frame.facts.originalInspections[0];if(next==="inspect_original_attachment")Object.assign(args,{attachmentId:att.id,sha256:att.sha256});
  if(next==="record_case_disposition")Object.assign(args,{disposition:"DEMAND",sourceQuote:outer});
  if(next==="save_extracted_demand")Object.assign(args,{sourceId:att.id,sourceVersion:frame.events[0].version,rows:proof!.map((r,i)=>({sourceLine:i+1,description:r.cells[1],quantityText:r.cells[2],unitText:r.cells[3]}))});
  if(next==="get_inventory_coverage")Object.assign(args,{lineIds:frame.facts.stockRows.map((l:{lineId:string})=>l.lineId)});
  called.push(name);return Response.json({id:"fixture_"+called.length,model:q.model,status:"completed",output:[{type:"function_call",name,arguments:JSON.stringify(args),call_id:"call_"+called.length}],usage:{input_tokens:1,output_tokens:1}});
 });
 const job=await runNextJob("offline-msg-worker",{organizationId:org,types:["EXTRACT_ENQUIRY"]});expect(job.outcome).toBe("completed");
 const mem=JSON.parse((await db.appSetting.findFirstOrThrow({where:{organizationId:org,key:"procurement.case.v2:"+p.id}})).value);expect(called,JSON.stringify({last:mem.last,history:mem.history})).toHaveLength(6);
 const stored=await db.enquiryItem.findMany({where:{organizationId:org,enquiryId:p.id},orderBy:{lineNo:"asc"}});expect(stored.map(x=>[x.description,x.quantity,x.unit])).toEqual([[product,1,"pcs"],[product2,2,"kit"]]);
 }finally{vi.unstubAllEnvs();vi.unstubAllGlobals();}
 async function blocked(authored:string,files:Array<{filename:string;buffer:Buffer}>){
  const n=await fresh(authored,files);const att=n.src.attachments[0];expect((await inspectCaseOriginal(org,n.id,n.src,{attachmentId:att.id,sha256:att.sha256})).ok).toBe(false);expect(await approvedOfficeDemand(org,n.id,n.src,true)).toBeNull();
 }
 await blocked("Attached for reference only.",[file]);
 await blocked(outer+"\n\n----- Original Message -----\nEarlier request",[file]);
 await blocked(outer,[file,{filename:"another.msg",buffer:syntheticMsg(body.replace(product,product+" Extra"))}]);
 await blocked(outer,[{filename:"nested.msg",buffer:syntheticMsg(body,{nested:true})}]);
 const revoke=await fresh(outer,[file]);const att=revoke.src.attachments[0];
 await db.appSetting.delete({where:{organizationId_key:{organizationId:org,key:caseOriginalGrantKey(revoke.src.sourceId)}}});
 expect((await inspectCaseOriginal(org,revoke.id,revoke.src,{attachmentId:att.id,sha256:att.sha256})).ok).toBe(false);
 expect(await db.outboundMessage.count({where:{organizationId:org}})).toBe(0);expect(await db.approval.count({where:{organizationId:org}})).toBe(0);
},120000);

