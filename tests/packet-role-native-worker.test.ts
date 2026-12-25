import {createHash,randomUUID} from "node:crypto";
import ExcelJS from "exceljs";
import PDFDocument from "pdfkit";
import {expect,it,vi} from "vitest";
import {db,rawDb} from "../src/lib/db";
import {saveMailboxConnection} from "../src/lib/email/mailboxes";
import {syncEmailIntake} from "../src/lib/email/sync";
import {runWithTenant} from "../src/lib/tenant";
import {resolveAuthoredOfficePacket} from "../src/lib/procurement/authoredOfficePacket";
import {caseRequestSource} from "../src/lib/procurement/responsesAgent";
import {runNextJob} from "../src/lib/workflow/process";

const active=[
 ["Bronze Gate Valve DN50",18,"PCS"],
 ["Steel Bearing 6203",12,"PCS"],
 ["EPDM Rubber Gasket DN20",null,"PCS"],
] as const;
const old=[["Stainless Tube DN16",77,"M"],["Steel Eye Bolt M14",43,"PCS"]] as const;
const refs=[["Bronze Gate Valve DN25",200,"PCS"],["Rubber Flange Gasket DN40",56,"PCS"]] as const;
const headings=["Line","Description","Quantity","Unit"];
const body=["Dear team,",'Please quote only the "Site supplies" sheet in "site-order.xlsx".',
 'For reference only: "Old quantities" sheet in "site-order.xlsx".',
 'For reference only: "comparison.pdf".',"Best regards,","Fixture Buyer"].join("\n");
type File={name:string;bytes:Buffer;mime:string};

async function workbook(formula=false){
 const b=new ExcelJS.Workbook();
 for(const [sheetName,rows] of [["Site supplies",active],["Old quantities",old]] as const){
  const s=b.addWorksheet(sheetName);
  s.addRow(["Material Requisition"]);
  s.addRow(headings);
  rows.forEach(([d,q,u],j)=>s.addRow([j+1,d,formula&&sheetName==="Old quantities"&&j===0?{formula:"'Site supplies'!C3",result:18}:q,u]));
 }
 return Buffer.from(await b.xlsx.writeBuffer());
}
async function pdf(){
 const p=new PDFDocument({size:"A4",compress:false});
 const result=new Promise<Buffer>((resolve,reject)=>{
  const chunks:Buffer[]=[];p.on("data",(b:Buffer)=>chunks.push(b));p.on("end",()=>resolve(Buffer.concat(chunks)));p.on("error",reject);
 });
 p.text("Procurement Schedule - comparison",65,65);
 const xx=[65,120,380,463,522],yy=[120,155,190,225];
 for(const x of xx)p.moveTo(x,yy[0]).lineTo(x,yy.at(-1)!).stroke();
 for(const y of yy)p.moveTo(xx[0],y).lineTo(xx.at(-1)!,y).stroke();
 for(const [i,r] of [headings,...refs.map((r,i)=>[i+1,...r])].entries())for(const [j,v] of r.entries())p.text(String(v),xx[j]+7,yy[i]+10,{lineBreak:false});
 p.end();return result;
}

it.skipIf(!process.env.ARGUS_TEST_NATIVE_PACKET_SCOPE)("authentically received mixed workbook and reference PDF bind only expressly requested rows, including unresolved blank quantity",async()=>{
 expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");expect(process.env.ARGUS_TRANSPORT).toBe("recording");
 const sheet:File={name:"site-order.xlsx",mime:"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",bytes:await workbook()},ref:File={name:"comparison.pdf",mime:"application/pdf",bytes:await pdf()},formula:File={...sheet,bytes:await workbook(true)};
 const cases=[{id:"exact",body,files:[sheet,ref],positive:true},{id:"wrong-sheet",body:body.replace("Site supplies","Wrong sheet"),files:[sheet,ref],positive:false},{id:"overlap",body:body.replace("Old quantities","Site supplies"),files:[sheet,ref],positive:false},{id:"unassigned",body:body.replace('For reference only: "comparison.pdf".\n',""),files:[sheet,ref],positive:false},{id:"formula",body,files:[formula,ref],positive:false},{id:"duplicate",body,files:[sheet,ref,{...ref,name:"duplicate.pdf"}],positive:false}];
 const now=Date.now();
 try{
 for(const [k,v] of Object.entries({ARGUS_AGENT_FIRST_ENABLED:"1",ARGUS_RESPONSES_ENABLED:"1",ARGUS_RESPONSES_MODEL:"gpt-6.2-sol",ARGUS_RESPONSES_API_KEY:"fixture-only",ARGUS_RESPONSES_INPUT_USD_PER_M:"2",ARGUS_RESPONSES_OUTPUT_USD_PER_M:"10",ARGUS_RESPONSES_MAX_CALLS:"16"}))vi.stubEnv(k,v);
 for(const c of cases){
 const org=(await rawDb.organization.create({data:{slug:"packet-role-"+randomUUID(),name:"Scoped packet fixture"}})).id,sales=c.id+"-sales@fixture.invalid",proc=c.id+"-proc@fixture.invalid",buyer=c.id+"-buyer@fixture.invalid",mid="<"+c.id+"@packet.invalid>",token=c.id+"-sales",ptoken=c.id+"-proc";
 const actions:string[]=[],unexpected:string[]=[],order=["request_read_request",...Array.from({length:c.positive?c.files.length:1},()=>"request_inspect_original_attachment"),"request_record_case_disposition",...(c.positive?["request_save_extracted_demand","request_get_inventory_coverage"]:[]),"wait_for_case_event"];
 const digests=c.files.map(f=>createHash("sha256").update(f.bytes).digest("hex"));
 const fetch=vi.spyOn(globalThis,"fetch").mockImplementation(async(url,init)=>{
 const u=new URL(String(url)),t=new Headers(init?.headers).get("Authorization"),mailbox=t==="Bearer "+token?sales:t==="Bearer "+ptoken?proc:null;
 if(u.origin==="https://gmail.googleapis.com"&&mailbox&&(init?.method??"GET")==="GET"){
 const p=u.pathname.replace(/^\/gmail\/v1\/users\/me\//,"");
 if(p==="profile")return Response.json({emailAddress:mailbox,historyId:"107"});if(p==="messages")return Response.json({messages:mailbox===sales?[{id:c.id}]:[]});if(p==="history")return Response.json({historyId:"107",history:[]});
 for(let i=0;i<c.files.length;i++)if(p==="messages/"+c.id+"/attachments/"+i&&mailbox===sales)return Response.json({size:c.files[i].bytes.length,data:c.files[i].bytes.toString("base64url")});
 if(p==="messages/"+c.id&&mailbox===sales)return Response.json({id:c.id,threadId:"thread-"+c.id,internalDate:String(now),labelIds:["INBOX"],payload:{mimeType:"multipart/mixed",headers:[{name:"From",value:buyer},{name:"To",value:sales},{name:"Subject",value:"Request for quotation"},{name:"Message-ID",value:mid},{name:"Authentication-Results",value:"fixture; dmarc=pass"}],parts:[{mimeType:"text/plain",body:{size:Buffer.byteLength(c.body),data:Buffer.from(c.body).toString("base64url")}},...c.files.map((f,i)=>({mimeType:f.mime,filename:f.name,body:{attachmentId:String(i),size:f.bytes.length}}))]}});
 }
 if(u.origin==="https://api.openai.com"){try{
 expect(u.pathname).toBe("/v1/responses");const q=JSON.parse(String(init?.body));expect(q.model).toBe("gpt-6.2-sol");
 expect(JSON.stringify(q.input)).not.toMatch(/Stainless Tube DN16|Steel Eye Bolt M14|Bronze Gate Valve DN25|Rubber Flange Gasket DN40/);
 const f=JSON.parse(q.input.filter((v:{role?:string;content?:string})=>v.role==="user"&&v.content?.startsWith('{"task"')).at(-1).content),phase=actions.length,name=order[phase];
 const byDigest=(i:number)=>f.facts.originalInspections.find((x:{sha256:string})=>x.sha256===digests[i]);
 const args:Record<string,unknown>=name==="wait_for_case_event"?{dependencyId:"HOLD",wakeOn:"SAFETY_REVIEW"}:{caseEventId:f.events[0].id,caseSourceVersion:f.events[0].version};
 if(name==="request_inspect_original_attachment"){const att=byDigest(phase-1);Object.assign(args,{attachmentId:att.id,sha256:att.sha256});}
 if(name==="request_record_case_disposition")Object.assign(args,{disposition:"DEMAND",sourceQuote:c.body});
 if(name==="request_save_extracted_demand")Object.assign(args,{sourceId:byDigest(0).id,sourceVersion:f.events[0].version,rows:active.map(([d,q,u],j)=>({sourceLine:j+1,description:d,quantityText:q===null?"":String(q),unitText:u}))});
 if(name==="request_get_inventory_coverage")Object.assign(args,{lineIds:f.facts.stockRows.map((l:{lineId:string})=>l.lineId)});
 expect(q.tools.some((t:{name:string})=>t.name===name)).toBe(true);actions.push(name);
 return Response.json({id:"fixture-"+randomUUID(),model:q.model,status:"completed",output:[{type:"function_call",name,arguments:JSON.stringify(args),call_id:randomUUID()}],usage:{input_tokens:1,output_tokens:1}});
 }catch(e){unexpected.push(e instanceof Error?e.message:String(e));throw e;}}
 unexpected.push(u.origin+u.pathname);throw Error("Only local fixture mail and recording Responses permitted.");
 });
 try{await runWithTenant({organizationId:org,source:"test"},async()=>{
 await db.sourcingPolicy.create({data:{organizationId:org,outreachEnabled:false,commercialWorkflow:"OWNER_APPROVAL",sourcingMode:"LEGACY_ENQUIRY"}});
 for(const [role,address,tok] of [["SALES",sales,token],["PROCUREMENT",proc,ptoken]] as const)await saveMailboxConnection({role,provider:"GMAIL",address,status:"CONNECTED",config:{accountEmail:address,googleSubject:role+c.id,grantedScopes:["https://www.googleapis.com/auth/gmail.readonly"]},secrets:{ACCESS_TOKEN:tok,EXPIRES_AT:String(now+3600000)}});
 await db.appSetting.create({data:{organizationId:org,key:"procurement.agent.v1",value:JSON.stringify({enabled:true,processor:"OPENAI_RESPONSES",allowFirstContactTriage:true,allowSalesText:true,allowSalesDocuments:true,scopedOriginalsAtIntake:true,mailbox:sales,agentFirst:{enabled:true,maxCalls:16,maxUsd:2,governor:false}})}});
 expect(await syncEmailIntake({trigger:"poll"})).toMatchObject({ok:true,processed:1,failed:0});expect((await runNextJob("gmail-packet",{organizationId:org,types:["INGEST_MESSAGE"]})).outcome).toBe("completed");
 const msg=await db.message.findFirstOrThrow({where:{organizationId:org,externalMessageId:mid},include:{attachments:true}});if(c.id==="duplicate"&&!msg.enquiryId){expect(actions).toEqual([]);expect(await db.enquiryItem.count()).toBe(0);expect(await db.outboundMessage.count()).toBe(0);expect(await db.supplierThread.count()).toBe(0);expect(await db.approval.count()).toBe(0);expect(unexpected).toEqual([]);return;}
 expect(msg.enquiryId).toBeTruthy();
 const current=await caseRequestSource(db,org,{enquiryId:msg.enquiryId!,jobId:"",workerId:"",attempt:0});expect(current.data).toBeTruthy();const proof=await resolveAuthoredOfficePacket(org,msg.enquiryId!,current.data!);expect(proof.kind,JSON.stringify(proof)).toBe(c.positive?"verified":"blocked");
 const job=await runNextJob("native-packet",{organizationId:org,types:["EXTRACT_ENQUIRY"]});expect(job.outcome).toBe("completed");
 const mem=JSON.parse((await db.appSetting.findUniqueOrThrow({where:{organizationId_key:{organizationId:org,key:"procurement.case.v2:"+msg.enquiryId}}})).value);
 const rows=await db.enquiryItem.findMany({where:{organizationId:org,enquiryId:msg.enquiryId!},orderBy:{lineNo:"asc"}});
 if(c.positive){expect(actions,JSON.stringify({last:mem.last,unexpected,history:mem.history})).toEqual(order);expect(rows.map(r=>[r.description,r.quantity,r.unit])).toEqual(active.map(([d,q])=>[d,q,"pcs"]));expect(rows.map(r=>JSON.parse(r.extractedJson!).office.locator)).toMatchObject([{sheet:"Site supplies",row:3},{sheet:"Site supplies",row:4},{sheet:"Site supplies",row:5}]);expect(JSON.parse(rows[2].missingFields!)).toContain("quantity");expect(JSON.parse(rows[2].matchedStockJson!).coverage).toMatchObject({status:"UNKNOWN",fromStock:null,toSource:null});expect(mem.history).toEqual(expect.arrayContaining([expect.objectContaining({code:"ORIGINAL_VERIFIED_REFERENCE",ok:true}),expect.objectContaining({code:"DEMAND_ROWS_STORED",ok:true}),expect.objectContaining({code:"INVENTORY_OBSERVED",ok:true})]));}
 else{expect(rows).toEqual([]);expect(mem.history.some((h:{code:string;ok:boolean})=>h.ok&&["ORIGINAL_VERIFIED_REFERENCE","ORIGINAL_CELL_EVIDENCE","TRIAGE_DEMAND"].includes(h.code))).toBe(false);}
 expect(await db.outboundMessage.count()).toBe(0);expect(await db.supplierThread.count()).toBe(0);expect(await db.approval.count()).toBe(0);expect(unexpected).toEqual([]);
 });}finally{fetch.mockRestore();}
 }
 }finally{vi.unstubAllEnvs();await rawDb.$disconnect();}
},300_000);
