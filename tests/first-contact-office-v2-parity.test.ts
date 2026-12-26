import {renderToStaticMarkup} from "react-dom/server";
import EnquiryDetailPage from "@/app/(app)/enquiries/[id]/page";
import {writeFileSync} from "node:fs";
import path from "node:path";
import ExcelJS from "exceljs";
import PDFDocument from "pdfkit";
import sharp from "sharp";
import {expect,it,vi} from "vitest";
import {db,rawDb} from "../src/lib/db";
import {createHash} from "node:crypto";
import {deriveIntakePolicy} from "../src/lib/procurement/defaultIntakePolicy";
import {readOfficeOptionTable} from "../src/lib/unattended/sourceOptionsOfficeTable";
import {runWithTenant} from "../src/lib/tenant";
import {saveMailboxConnection} from "../src/lib/email/mailboxes";
import {syncEmailIntake} from "../src/lib/email/sync";
import {getOwnerWorkQueue} from "../src/lib/workflow/ownerWorkQueue";
import {runNextJob} from "../src/lib/workflow/process";

vi.mock("@/lib/auth",async(o)=>({...await o<typeof import("@/lib/auth")>(),
 requirePermission:async()=>({organizationId:"org_mfbmt",organizationTimezone:"Asia/Dubai",role:"OWNER",id:"fixture-only"})}));
type Row=[string,number,string];
const pdfRows:Row[]=[["Bronze Gate Valve DN50",18,"PCS"],["Steel Bearing 6203",12,"PCS"]];
const xlsxRows:Row[]=[["Copper Pipe Clamp DN80",23,"PCS"],["Rubber Gasket Sheet NBR",4.5,"M"]];
const poRows:Row[]=[["Stainless Steel Pipe DN25",78,"M"]];
const headers=["Line","Description","Quantity","Unit"];
async function workbook(rows:Row[],price=false){
 const book=new ExcelJS.Workbook(),sheet=book.addWorksheet("Piping and seals");
 sheet.addRow(["Bill of Quantities"]);
 sheet.addRow(price?[...headers,"Unit Price"]:headers);for(const [i,row] of rows.entries())sheet.addRow(price?[i+1,...row,91]:[i+1,...row]);
 return Buffer.from(await book.xlsx.writeBuffer());
}
async function pdf(rows:Row[],title:string,options:{price?:boolean;extra?:string;secondPage?:boolean}={}){
 const p=new PDFDocument({ size:"A4",compress:false });
 const bytes=new Promise<Buffer>((resolve,reject)=>{
   const chunks:Buffer[]=[];p.on("data",(chunk:Buffer)=>chunks.push(chunk));p.on("end",()=>resolve(Buffer.concat(chunks)));p.on("error",reject);
 });
 p.text(title,65,65);
 const xs=options.price?[65,115,345,410,460,521]:[65,123,381,464,521],ys=[120,...Array.from({length:rows.length+1},(_,i)=>155+i*35)];
 for(const x of xs)p.moveTo(x,ys[0]).lineTo(x,ys.at(-1)!).stroke();
 for(const y of ys)p.moveTo(xs[0],y).lineTo(xs.at(-1)!,y).stroke();
 for(const [i,entry] of [options.price?[...headers,"Unit Price"]:headers,...rows.map((r,i)=>options.price?[i+1,...r,"91.00"]:[i+1,...r])].entries()){
   for(const [j,word] of entry.entries())p.text(String(word),xs[j]+8,ys[i]+10,{lineBreak:false});
 }
 if(options.extra)p.text(options.extra,65,350);if(options.secondPage){p.addPage();p.text("Separate schedule evidence",65,65);}p.end();return bytes;
}

it("independently verifies the original first-contact Office Gmail fixtures on current V2; unsupported sources stay retained and noncommercial",async()=>{
 const dir=process.env.ARGUS_INTEGRATION_RECEIPT_DIR;
 if(!dir||process.env.ARGUS_TRANSPORT!=="recording"||new URL(process.env.DATABASE_URL!).hostname!=="127.0.0.1"||!process.env.NODE_OPTIONS?.includes("integration-net-fence"))throw Error("A disposable local database and recorded transport are required");
 const org="org_mfbmt",sales="sales@office-fixture.invalid",proc="supplier@office-fixture.invalid";
 const makeFile=(filename:string,bytes:Buffer,mimeType:string,cid?:string)=>({filename,bytes,mimeType,cid});
 const sheet=makeFile("quantities.xlsx",await workbook(xlsxRows),"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
 const demand=makeFile("components.pdf",await pdf(pdfRows,"Procurement schedule"),"application/pdf");
 const generic=makeFile("requirements.pdf",await pdf(pdfRows,"Mechanical parts"),"application/pdf");
 const priced=makeFile("priced.xlsx",await workbook(xlsxRows,true),"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
 const order=makeFile("order-4104.pdf",await pdf(poRows,"Purchase Order PO-4104"),"application/pdf");
 const sig=makeFile("brandmark.png",await sharp({create:{width:1,height:1,channels:3,background:"#445566"}}).png().toBuffer(),"image/png","brandmark@office-fixture.invalid");
 const ask="Dear Team,\nPlease quote the items in the attached file.";
 type Exam={id:string;subject:string;body:string;files:ReturnType<typeof makeFile>[];oracle:Row[];html?:string;held?:boolean};
 const samples:Exam[]=[
  {id:"pdf-order-schedule",subject:"Request for quotation",body:ask,files:[demand],oracle:pdfRows},
  {id:"pdf-product-table",subject:"Pricing request for mechanical parts",body:ask,files:[generic],oracle:pdfRows},
  {id:"xlsx-boq",subject:"Request for quotation",body:ask,files:[sheet],oracle:xlsxRows},
  {id:"xlsx-with-signature",subject:"Request for quotation",body:ask+"\n\nBest regards,\nFixture Buyer\n[cid:"+sig.cid+"]",files:[sheet,sig],oracle:xlsxRows,
   html:"<p>Dear Team,</p><p>Please quote the items in the attached file.</p><p>Best regards,<br>Fixture Buyer</p><img src=\"cid:"+sig.cid+"\">"},
  {id:"price-mixed-workbook",subject:"Request for quotation",body:ask,files:[priced],oracle:[],held:true},
  {id:"new-customer-po",subject:"Purchase order PO-4104",body:"Dear Sales,\nPlease find attached our purchase order. Please arrange delivery.\n\nBest regards,\nFixture Buyer",files:[order,sig],oracle:[]},
  {id:"historical-rfq",subject:"Re: Request for quotation",body:"Thank you.\n\nOn Tue, 15 Dec 2026, Fixture Buyer wrote:\n> Please quote the attached file.",files:[sheet],oracle:[]},
 ];
 const originalCount=samples.length;
 // Independent negative documents undergoing the same original Gmail path.
 samples.push(
  {id:"pdf-quote-title",subject:"Request for quotation",body:ask,files:[makeFile("document.pdf",await pdf(pdfRows,"Supplier quotation"),"application/pdf")],oracle:[],held:true},
  {id:"pdf-order-title",subject:"Request for quotation",body:ask,files:[makeFile("document.pdf",await pdf(poRows,"Purchase Order PO-4104"),"application/pdf")],oracle:[],held:true},
  {id:"pdf-extra-terms",subject:"Request for quotation",body:ask,files:[makeFile("document.pdf",await pdf(pdfRows,"Mechanical parts",{extra:"Payment: advance only"}),"application/pdf")],oracle:[],held:true},
  {id:"pdf-priced-columns",subject:"Request for quotation",body:ask,files:[makeFile("document.pdf",await pdf(pdfRows,"Mechanical parts",{price:true}),"application/pdf")],oracle:[],held:true},
  {id:"pdf-multiple-pages",subject:"Request for quotation",body:ask,files:[makeFile("document.pdf",await pdf(pdfRows,"Mechanical parts",{secondPage:true}),"application/pdf")],oracle:[],held:true},
  {id:"pdf-contradictory-subject",subject:"Purchase order PO-4105",body:ask,files:[generic],oracle:[],held:true},
  {id:"pdf-no-current-demand",subject:"Re: Request for quotation",body:"Thank you.\n\nOn Tue, 15 Dec 2026, Fixture Buyer wrote:\n> Please quote the attached file.",files:[generic],oracle:[]},
 );
 // Direct passive-reader negatives prove the additional permission is not
 // silently granted to unscoped callers or even requested on supplier mode.
 for(const f of [demand,generic])expect((await readOfficeOptionTable(f.bytes,"PDF","BUYER_RFQ")).ok).toBe(false);
 const supplierShaped=samples.find(c=>c.id==="pdf-priced-columns")!.files[0].bytes;
 expect((await readOfficeOptionTable(supplierShaped,"PDF")).ok).toBe(false);
 expect((await readOfficeOptionTable(supplierShaped,"PDF","SUPPLIER_QUOTE",true)).ok).toBe(false);
 const hash=(x:Buffer|string)=>createHash("sha256").update(x).digest("hex");
 const unexpected:string[]=[],observed:Array<{id:string;rows:number;expected:number;codes:string[];status:string;caseId:string|null;ownerQueue:string[];caseState:string|null}>=[],modelCalls:Array<{id:string;tool:string;attachmentId?:string}>=[];const governorCalls:string[]=[];let governorSnapshot="";let visible=1;const now=Date.now(),email=(id:string)=>id+"@office-fixture.invalid";
 for(const [k,v] of Object.entries({ARGUS_AGENT_FIRST_ENABLED:"1",ARGUS_RESPONSES_ENABLED:"1",ARGUS_RESPONSES_MODEL:"gpt-6.2-sol",ARGUS_RESPONSES_API_KEY:"fixture-only-office",ARGUS_RESPONSES_INPUT_USD_PER_M:"2",ARGUS_RESPONSES_OUTPUT_USD_PER_M:"10",ARGUS_RESPONSES_MAX_CALLS:"20",ARGUS_RESPONSES_PUBLIC_SEARCH:"0",ARGUS_CASE_GOVERNOR_KEY:"fixture-only-office-governor",ARGUS_CASE_GOVERNOR_INPUT_USD_PER_M:"2",ARGUS_CASE_GOVERNOR_OUTPUT_USD_PER_M:"10"}))vi.stubEnv(k,v);
 const fetch=vi.spyOn(globalThis,"fetch").mockImplementation(async(input,init)=>{
  const url=new URL(typeof input==="string"||input instanceof URL?input.toString():input.url),prefix="/gmail/v1/users/me/",auth=new Headers(init?.headers).get("Authorization");
  if(url.href==="https://api.openai.com/v1/responses"&&auth==="Bearer fixture-only-office-governor"&&init?.method==="POST"){
   try{
    expect(samples[visible-1].id).toBe("price-mixed-workbook");
    const q=JSON.parse(String(init.body));expect(q.model).toBe("gpt-6.3-astra");
    const request=JSON.parse(q.input.find((v:{role?:string;content?:string})=>v.role==="user"&&v.content?.startsWith('{"task"')).content);
    expect(request.trigger).toBe("SOURCE_VALIDATION_FAILED");expect(request.snapshotVersion).toMatch(/^[a-f0-9]{64}$/);
    expect(request.corrections).toEqual([expect.objectContaining({code:"RECHECK_SOURCE"})]);
    const evidence=request.evidenceIndex as {entity:string;kind:string;field:string}[];
    expect(evidence.map(x=>x.field).sort()).toEqual(["ATTEMPT_COUNT","STATUS"]);expect(evidence.every(x=>x.kind==="TOOL_HISTORY")).toBe(true);
    const entity=evidence[0].entity;expect(evidence.every(x=>x.entity===entity)).toBe(true);
    let tool:string,args:Record<string,unknown>;
    if(!governorCalls.length){
     governorSnapshot=request.snapshotVersion;tool="inspect_evidence";args={entity};
     expect(q.tools.find((t:{name:string})=>t.name===tool).parameters.properties.entity.enum).toEqual([entity]);
    }else{
     expect(governorCalls).toEqual(["inspect_evidence"]);expect(request.snapshotVersion).toBe(governorSnapshot);
     const inspection=q.input.find((v:{type?:string})=>v.type==="function_call_output");
     expect(JSON.parse(inspection.output)).toEqual(expect.arrayContaining([expect.objectContaining({field:"STATUS",value:"INCOMPLETE"}),expect.objectContaining({field:"ATTEMPT_COUNT",value:1})]));
     tool="escalate_exception";args={code:"INSUFFICIENT_EVIDENCE"};
     expect(q.tools.find((t:{name:string})=>t.name===tool).parameters.properties.code.enum).toContain("INSUFFICIENT_EVIDENCE");
    }
    governorCalls.push(tool);
    return Response.json({id:"fixture-governor-"+governorCalls.length,model:q.model,status:"completed",output:[{type:"function_call",name:tool,arguments:JSON.stringify(args),call_id:"fixture-governor-"+governorCalls.length}],usage:{input_tokens:1,output_tokens:1}});
   }catch(e){unexpected.push(e instanceof Error?e.message:String(e));throw e;}
  }
  if(url.href==="https://api.openai.com/v1/responses"&&auth==="Bearer fixture-only-office"&&init?.method==="POST"){
   try{const q=JSON.parse(String(init.body));expect(q.model).toBe("gpt-6.2-sol");const frame=JSON.parse(q.input.filter((v:{role?:string;content?:string})=>v.role==="user"&&v.content?.startsWith('{"task"')).at(-1).content),event=frame.events[0],sample=samples[visible-1];
    const actions=modelCalls.filter(x=>x.id===sample.id),files=frame.facts.originalInspections as Array<{id:string;sha256:string;code:string}>,history=frame.facts.recent as Array<{action:string;ok:boolean;code:string}>;
    const available=files.find(f=>!actions.some(a=>a.attachmentId===f.id));
    let tool="wait_for_case_event",args:Record<string,unknown>={dependencyId:"HOLD",wakeOn:"SAFETY_REVIEW"};let attachmentId:string|undefined;
    if(!actions.length){tool="request_read_request";args={};}
    else if(available&&q.tools.some((t:{name:string})=>t.name==="request_inspect_original_attachment")){tool="request_inspect_original_attachment";args={attachmentId:available.id,sha256:available.sha256};attachmentId=available.id;}
    else if(!actions.some(a=>a.tool==="request_record_case_disposition")){
     const complete=files.length>0&&files.every(f=>["ORIGINAL_CELL_EVIDENCE","ORIGINAL_VERIFIED_DECORATION","ORIGINAL_VERIFIED_REFERENCE"].includes(f.code));
     const demandCase=sample.oracle.length>0||sample.held;
     const disposition=complete?(demandCase?"DEMAND":"NON_DEMAND"):"INSUFFICIENT";
     const sourceQuote=["historical-rfq","pdf-no-current-demand"].includes(sample.id)?"Thank you.":sample.id==="new-customer-po"?"Please find attached our purchase order.":"Please quote the items in the attached file.";
     tool="request_record_case_disposition";args={disposition,sourceQuote};
    }else if(history.some(h=>h.code==="TRIAGE_DEMAND"&&h.ok)&&!actions.some(a=>a.tool==="request_save_extracted_demand")){
     const file=files.find(f=>f.sha256===hash(sample.files[0].bytes));expect(file).toBeTruthy();tool="request_save_extracted_demand";args={sourceId:file!.id,sourceVersion:event.version,rows:(sample.held?xlsxRows:sample.oracle).map(([d,q,u],i)=>({sourceLine:i+1,description:d,quantityText:String(q),unitText:u}))};
    }else if(history.some(h=>h.code==="DEMAND_ROWS_STORED"&&h.ok)&&!actions.some(a=>a.tool==="request_get_inventory_coverage")){tool="request_get_inventory_coverage";args={lineIds:frame.facts.stockRows.map((r:{lineId:string})=>r.lineId)};}
    if(tool!=="wait_for_case_event")Object.assign(args,{caseEventId:event.id,caseSourceVersion:event.version});expect(q.tools.some((x:{name:string})=>x.name===tool)).toBe(true);
    modelCalls.push({id:sample.id,tool,...(attachmentId?{attachmentId}:{})});return Response.json({id:"fixture-"+modelCalls.length,model:q.model,status:"completed",output:[{type:"function_call",name:tool,arguments:JSON.stringify(args),call_id:"fixture-"+modelCalls.length}],usage:{input_tokens:1,output_tokens:1}});
   }catch(e){unexpected.push(e instanceof Error?e.message:String(e));throw e;}
  }
  const mailbox=auth==="Bearer office-sales"?sales:auth==="Bearer office-proc"?proc:null;
  if(url.origin!=="https://gmail.googleapis.com"||!url.pathname.startsWith(prefix)||!mailbox||(init?.method??"GET")!=="GET"){unexpected.push(url.hostname);throw Error("Recording only");}
  const route=url.pathname.slice(prefix.length),seen=mailbox===sales?samples.slice(0,visible):[];
  if(route==="profile")return Response.json({emailAddress:mailbox,historyId:String(920+visible)});
  if(route==="history")return Response.json({historyId:String(920+visible),history:[{id:String(920+visible),messagesAdded:seen.filter(({id})=>921+samples.findIndex(e=>e.id===id)>Number(url.searchParams.get("startHistoryId"))).map(e=>({message:{id:e.id,labelIds:["INBOX"]}}))}]});
  if(route==="messages")return Response.json({messages:seen.map(e=>({id:e.id}))});
  const [,id,section,ix]=route.split("/"),c=seen.find(e=>e.id===id);if(!c)throw Error("Unknown test fixture");
  if(section==="attachments"){const f=c.files[Number(ix)];return Response.json({size:f.bytes.length,data:f.bytes.toString("base64url")});}
  return Response.json({id,labelIds:["INBOX"],threadId:"thread-"+id,internalDate:String(now-1000*visible),payload:{mimeType:"multipart/mixed",headers:[{name:"From",value:email(id)},{name:"To",value:sales},{name:"Subject",value:c.subject},{name:"Message-ID",value:"<"+email(id)+">"},{name:"Authentication-Results",value:"fixture.invalid; dmarc=pass"}],parts:[{mimeType:"text/plain",body:{size:Buffer.byteLength(c.body),data:Buffer.from(c.body).toString("base64url")}},...(c.html?[{mimeType:"text/html",body:{size:Buffer.byteLength(c.html),data:Buffer.from(c.html).toString("base64url")}}]:[]),...c.files.map((f,i)=>({mimeType:f.mimeType,filename:f.filename,headers:f.cid?[{name:"Content-ID",value:"<"+f.cid+">"},{name:"Content-Disposition",value:"inline"}]:[],body:{attachmentId:String(i),size:f.bytes.length}}))]}});
 });
 try{await runWithTenant({organizationId:org,source:"test"},async()=>{
  await db.user.create({data:{email:"owner@office-fixture.invalid",name:"Fixture owner",role:"OWNER",passwordHash:"unused"}});
  await db.sourcingPolicy.create({data:{organizationId:org,outreachEnabled:false,commercialWorkflow:"OWNER_APPROVAL"}});
  for(const [role,address,token] of [["SALES",sales,"office-sales"],["PROCUREMENT",proc,"office-proc"]] as const)await saveMailboxConnection({role,provider:"GMAIL",address,status:"CONNECTED",config:{accountEmail:address,googleSubject:"fixture-"+role,grantedScopes:["https://www.googleapis.com/auth/gmail.readonly"]},secrets:{ACCESS_TOKEN:token,EXPIRES_AT:String(now+3600000)}});
  const policy=deriveIntakePolicy({sales,procurement:proc,whatsapp:null,caseCalls:20,monthlyAed:50,research:false,outreach:false})!;await db.appSetting.create({data:{organizationId:org,key:"procurement.agent.v1",value:JSON.stringify(policy)}});
  for(const [i,c] of samples.entries()){
   visible=i+1;expect(await db.contact.count({where:{email:email(c.id)}})).toBe(0);expect(await syncEmailIntake({trigger:"poll"})).toMatchObject({ok:true,processed:1,failed:0});
   expect(await runNextJob("office-v2",{organizationId:org,types:["INGEST_MESSAGE"]})).toMatchObject({ran:true,outcome:"completed"});
   let msg=await db.message.findFirstOrThrow({where:{externalMessageId:"<"+email(c.id)+">"}});
   if(msg.enquiryId)expect(await runNextJob("office-v2",{organizationId:org,types:["EXTRACT_ENQUIRY"]})).toMatchObject({ran:true,outcome:"completed"});
   msg=await db.message.findUniqueOrThrow({where:{id:msg.id}});const row=msg.enquiryId?await db.enquiry.findFirstOrThrow({where:{id:msg.enquiryId},include:{items:{where:{retiredAt:null},orderBy:{lineNo:"asc"}},attachments:true}}):null;
   const files=await db.attachment.findMany({where:{messageId:msg.id}});expect(files).toHaveLength(c.files.length);expect(c.files.every(original=>files.some(f=>f.sha256===hash(original.bytes)&&f.sizeBytes===original.bytes.length))).toBe(true);
   const mem=row?JSON.parse((await db.appSetting.findFirstOrThrow({where:{key:"procurement.case.v2:"+row.id}})).value):null,codes:string[]=(mem?.history??[]).map((h:{code:string})=>h.code),items=row?.items??[];
   const ownerQueue=row?(await getOwnerWorkQueue({limit:100})).items.filter(x=>x.dealKey.includes(row.id)).map(x=>x.kind):[];
   observed.push({id:c.id,rows:items.length,expected:c.oracle.length,codes,status:msg.processingStatus,caseId:row?.id??null,ownerQueue,caseState:mem?.last??null});
   const page=row?renderToStaticMarkup(await EnquiryDetailPage({params:Promise.resolve({id:row.id}),searchParams:Promise.resolve({tab:"products"})})):null;
   expect((await db.contact.findFirst({where:{email:email(c.id)},select:{kind:true}}))?.kind).not.toBe("CUSTOMER");expect(page??"").not.toContain("Locally read document products");
   if(["xlsx-boq","pdf-order-schedule","pdf-product-table"].includes(c.id)){
    expect(row?.publicRef).toMatch(/^CASE-/);expect(items.map(r=>[r.description,r.quantity,r.unit])).toEqual(c.oracle.map(([d,q,u])=>[d,q,u.toLowerCase()]));expect(items.map(r=>JSON.parse(r.extractedJson??"{}").office.locator.addresses[2])).toEqual(c.id==="xlsx-boq"?["C3","C4"]:["column 3, row 2","column 3, row 3"]);if(c.id!=="xlsx-boq")expect(items.every(r=>JSON.parse(r.extractedJson??"{}").office.locator.page===1)).toBe(true);expect(items.every(r=>JSON.parse(r.extractedJson??"{}").office.sha256===hash(c.files[0].bytes))).toBe(true);expect(items.every(r=>JSON.parse(r.matchedStockJson??"{}").coverage.status==="UNKNOWN")).toBe(true);for(const [d] of c.oracle)expect(page).toContain(d);
   }else if(c.id==="xlsx-with-signature"){
    // The opaque signed CID sibling still has no independently verified
    // decorative role; retain it, never silently discard it.
    expect(items).toEqual([]);expect(msg.processingStatus).toBe("NEEDS_REVIEW");expect(row?.requiresReview).toBe(true);
    expect(codes).toContain("ORIGINAL_NO_SAFE_VIEW");expect(codes).toContain("TRIAGE_INSUFFICIENT");
   }else if(c.id==="price-mixed-workbook"){
    expect(items).toEqual([]);expect(codes).toContain("ORIGINAL_ROW_PROOF_INSUFFICIENT");expect(codes).not.toContain("DEMAND_ROWS_STORED");
    expect(governorCalls).toEqual(["inspect_evidence","escalate_exception"]);expect(mem?.last).toBe("GOVERNOR_INSUFFICIENT_EVIDENCE");
    const review=await db.sourcingEvent.findMany({where:{organizationId:org,enquiryId:row!.id,type:"PROC_CASE_GOVERNOR_DIRECTIVE"}});
    expect(review).toHaveLength(1);expect(JSON.parse(review[0].payloadJson)).toMatchObject({snapshot:governorSnapshot,kind:"hold",code:"INSUFFICIENT_EVIDENCE"});
    expect(await db.aiUsage.count({where:{jobType:"procurement.case.case_governor"}})).toBe(2);
   }else if(c.id.startsWith("pdf-")){
    expect(items).toEqual([]);expect(codes).toContain("ORIGINAL_NO_SAFE_VIEW");expect(codes).not.toContain("DEMAND_ROWS_STORED");expect(msg.processingStatus).toBe("NEEDS_REVIEW");
   }else if(c.id==="new-customer-po"){
    expect(items).toEqual([]);expect(msg.classification).not.toBe("RFQ");expect(codes).toContain("TRIAGE_INSUFFICIENT");expect(msg.processingStatus).toBe("NEEDS_REVIEW");
   }else{
    expect(c.id).toBe("historical-rfq");expect(items).toEqual([]);expect(msg.classification).toBe("BUSINESS_OTHER");expect(msg.processingStatus).toBe("PROCESSED");expect(codes).toContain("TRIAGE_NON_DEMAND");
   }
   expect(await db.sourcingMessage.count()).toBe(0);expect(await db.outboundMessage.count()).toBe(0);expect(await db.approval.count()).toBe(0);
   writeFileSync(path.join(dir,"native-first-contact-office-parity.json"),JSON.stringify({observed,modelCalls,governorCalls,unexpected},null,2));
  }
  const counts=async()=>Promise.all([db.message.count(),db.enquiry.count(),db.attachment.count(),db.enquiryItem.count(),db.backgroundJob.count()]);const before=await counts();expect(await syncEmailIntake({trigger:"poll"})).toMatchObject({ok:true,processed:0});expect(await counts()).toEqual(before);expect(unexpected).toEqual([]);expect(originalCount).toBe(7);expect(observed).toHaveLength(samples.length);expect(observed.reduce((n,r)=>n+r.rows,0)).toBe(6);expect(observed.reduce((n,r)=>n+r.expected,0)).toBe(8);
 });}finally{fetch.mockRestore();vi.unstubAllEnvs();await rawDb.$disconnect();}
},300_000);
