import {renderToStaticMarkup} from "react-dom/server";
import {createHash} from "node:crypto";
import EnquiryDetailPage from "@/app/(app)/enquiries/[id]/page";
import {activeEnquiryRows} from "../src/lib/commercial/overview";
import {writeFileSync} from "node:fs";
import path from "node:path";
import ExcelJS from "exceljs";
import PDFDocument from "pdfkit";
import sharp from "sharp";
import {expect,it,vi} from "vitest";
import {db,rawDb} from "../src/lib/db";
import {env} from "../src/lib/env";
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
async function pdf(rows:Row[],title:string){
 const p=new PDFDocument({ size:"A4",compress:false });
 const bytes=new Promise<Buffer>((resolve,reject)=>{
   const chunks:Buffer[]=[];p.on("data",(chunk:Buffer)=>chunks.push(chunk));p.on("end",()=>resolve(Buffer.concat(chunks)));p.on("error",reject);
 });
 p.text(title,65,65);
 const xs=[65,123,381,464,521],ys=[120,...Array.from({length:rows.length+1},(_,i)=>155+i*35)];
 for(const x of xs)p.moveTo(x,ys[0]).lineTo(x,ys.at(-1)!).stroke();
 for(const y of ys)p.moveTo(xs[0],y).lineTo(xs.at(-1)!,y).stroke();
 for(const [i,entry] of [headers,...rows.map((r,i)=>[i+1,...r])].entries()){
   for(const [j,word] of entry.entries())p.text(String(word),xs[j]+8,ys[i]+10,{lineBreak:false});
 }
 p.end();return bytes;
}

it.skipIf(!process.env.ARGUS_TEST_FIRST_CONTACT_OFFICE)("reads first-buyer native Gmail PDF/XLSX RFQs with exact row evidence and excludes unrelated signature/history/order",async()=>{
 const dir=process.env.ARGUS_INTEGRATION_RECEIPT_DIR;
 if(!dir||process.env.ARGUS_TRANSPORT!=="recording"||new URL(process.env.DATABASE_URL!).hostname!=="127.0.0.1")throw Error("A disposable local database and recorded transport are required");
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
 const unexpected:string[]=[],observed:unknown[]=[];let visible=1,stage="setup",staleEnquiry="",staleAttachment="";const now=Date.now(),email=(id:string)=>id+"@office-fixture.invalid";
 const fetch=vi.spyOn(globalThis,"fetch").mockImplementation(async(input,init)=>{
  const url=new URL(typeof input==="string"||input instanceof URL?input.toString():input.url),prefix="/gmail/v1/users/me/";
  const auth=new Headers(init?.headers).get("Authorization"),mailbox=auth==="Bearer office-sales"?sales:auth==="Bearer office-proc"?proc:null;
  if(url.origin!=="https://gmail.googleapis.com"||!url.pathname.startsWith(prefix)||!mailbox||(init?.method??"GET")!=="GET"){unexpected.push(stage+":"+url.hostname);throw Error("No external provider or mail is allowed");}
  const route=url.pathname.slice(prefix.length),seen=mailbox===sales?samples.slice(0,visible):[];
  if(route==="profile")return Response.json({emailAddress:mailbox,historyId:String(920+visible)});
  if(route==="history")return Response.json({historyId:String(920+visible),history:[{id:String(920+visible),messagesAdded:seen.filter(({id})=>921+samples.findIndex(e=>e.id===id)>Number(url.searchParams.get("startHistoryId"))).map(e=>({message:{id:e.id,labelIds:["INBOX"]}}))}]});
  if(route==="messages")return Response.json({messages:seen.map(e=>({id:e.id}))});
  const [,id,section,ix]=route.split("/"),c=seen.find(e=>e.id===id);
  if(!c)throw Error("Unknown test fixture");
  if(section==="attachments"){const f=c.files[Number(ix)];return Response.json({size:f.bytes.length,data:f.bytes.toString("base64url")});}
  return Response.json({id,labelIds:["INBOX"],threadId:"thread-"+id,internalDate:String(now+1000*visible),payload:{mimeType:"multipart/mixed",
   headers:[{name:"From",value:email(id)},{name:"To",value:sales},{name:"Subject",value:c.subject},{name:"Message-ID",value:"<"+email(id)+">"},{name:"Authentication-Results",value:"fixture.invalid; dmarc=pass"}],
   parts:[{mimeType:"text/plain",body:{size:Buffer.byteLength(c.body),data:Buffer.from(c.body).toString("base64url")}},
    ...(c.html?[{mimeType:"text/html",body:{size:Buffer.byteLength(c.html),data:Buffer.from(c.html).toString("base64url")}}]:[]),
    ...c.files.map((f,i)=>({mimeType:f.mimeType,filename:f.filename,headers:f.cid?[{name:"Content-ID",value:"<"+f.cid+">"},{name:"Content-Disposition",value:"inline"}]:[],
      body:{attachmentId:String(i),size:f.bytes.length}}))]}});
 });
 try{await runWithTenant({organizationId:org,source:"test"},async()=>{
  await db.user.create({data:{email:"owner@office-fixture.invalid",name:"Fixture owner",role:"OWNER",passwordHash:"unused"}});
  await db.sourcingPolicy.create({data:{organizationId:org,outreachEnabled:false,pausedAt:new Date(now),commercialWorkflow:"OWNER_APPROVAL"}});
  for(const [role,address,token] of [["SALES",sales,"office-sales"],["PROCUREMENT",proc,"office-proc"]] as const)
   await saveMailboxConnection({role,provider:"GMAIL",address,status:"CONNECTED",config:{accountEmail:address,googleSubject:"fixture-"+role,grantedScopes:["https://www.googleapis.com/auth/gmail.readonly"]},secrets:{ACCESS_TOKEN:token,EXPIRES_AT:String(now+3_600_000)}});
  for(const [i,c] of samples.entries()){
   visible=i+1;stage=c.id+":poll";
   expect(await db.contact.count({where:{email:email(c.id)}})).toBe(0);
   env.AI_PROVIDER="openai";env.AI_FOR_UNKNOWN_SENDERS="true";env.AI_API_KEY="mock-token-never-used";
   expect(await syncEmailIntake({trigger:"poll"})).toMatchObject({ok:true});
   for(const type of ["INGEST_MESSAGE","EXTRACT_ENQUIRY","CHECK_INVENTORY_BATCH"] as const){
     stage=c.id+":"+type;await runNextJob("office-intake",{organizationId:org,types:[type]});
   }
   const msg=await db.message.findFirstOrThrow({where:{externalMessageId:"<"+email(c.id)+">"}});
   const row=msg.enquiryId?await db.enquiry.findUniqueOrThrow({where:{id:msg.enquiryId},include:{items:{where:{retiredAt:null},orderBy:{lineNo:"asc"}},attachments:true}}):null;
   const evidence=row&&JSON.parse(row.extractedJson??"{}");
   const page=row?renderToStaticMarkup(await EnquiryDetailPage({params:Promise.resolve({id:row.id}),searchParams:Promise.resolve({tab:"products"})})):null;
   const items=row?.items.map(r=>({description:r.description,quantity:r.quantity,unit:r.unit,sourceRef:r.sourceRef,evidence:JSON.parse(r.extractedJson??"{}").procurementEvidence,stock:r.inventoryStatus}))??[];
   const owner=row?(await getOwnerWorkQueue({limit:100})).items.filter(x=>x.dealKey.includes(row.id)).map(x=>x.kind):[];
   const contact=await db.contact.findFirst({where:{email:email(c.id)},select:{kind:true}});
   if(!process.env.ARGUS_OFFICE_OBSERVE_ONLY){
    expect(await db.outboundMessage.count()).toBe(0);expect(contact?.kind).not.toBe("CUSTOMER");
    expect(items).toEqual([]);
    if(c.held){
     expect(evidence?.firstContactOffice).toBeNull();expect(page).not.toContain("Locally read document products");
     expect(owner).toContain("ENQUIRY_REVIEW");
    }else if(c.oracle.length){
     expect(owner).toEqual([]);
     const local=evidence?.firstContactOffice;
     const attachment=local?.files.find((f:{kind:string})=>f.kind!=="DECORATION");
     expect(local?.rows.map((r:{description:string;quantity:number;fields:{unit:{value:string}}})=>[r.description,r.quantity,r.fields.unit.value])).toEqual(c.oracle);
     expect(local?.messageId).toEqual(msg.id);
     expect(local?.rows.map((r:{fields:{quantity:{value:string|number}}})=>typeof r.fields.quantity.value)).toEqual(c.id.startsWith("pdf")?["string","string"]:["number","number"]);
     expect(attachment).toMatchObject({sha256:createHash("sha256").update(c.files[0].bytes).digest("hex"),messageId:msg.id});
     expect(local?.rows.map((r:{catalogue:{available:number|null}})=>r.catalogue.available)).toEqual([null,null]);
     if(c.id.startsWith("pdf")){
      expect(local?.rows[0]).toMatchObject({page:1,row:2,tableId:"pdf:1:1",fields:{description:{address:"column 2, row 2"},quantity:{address:"column 3, row 2"}}});
     }else {
      expect(local?.rows[0]).toMatchObject({sheet:"Piping and seals",row:3,fields:{description:{address:"B3"},quantity:{address:"C3"},unit:{address:"D3"}}});
     }
     expect(page).toContain("Locally read document products");expect(page).toContain("Stock unknown");
     expect((await activeEnquiryRows(20)).find(e=>e.id===row!.id)).toMatchObject({itemCount:2,stageLabel:"Products read locally"});
     if(c.id==="xlsx-boq"){staleEnquiry=row!.id;staleAttachment=row!.attachments[0].id;}
    }else{
     expect(owner).toEqual([]);expect(msg.classification).toBe("FOLLOW_UP");expect(row).toBeNull();
     expect(await db.attachment.count({where:{messageId:msg.id}})).toBeGreaterThan(0);
    }
   }
   observed.push({id:c.id,class:msg.classification,status:msg.processingStatus,reason:row?.reviewReason,items,office:evidence?.firstContactOffice,owner,contact,files:row?.attachments.map(f=>({id:f.id,name:f.filename,sha:f.sha256,processing:f.processingStatus,text:f.textExtract?.slice(0,800),metadata:JSON.parse(f.metadataJson??"{}")})),outbox:await db.outboundMessage.count()});
  }
  if(!process.env.ARGUS_OFFICE_OBSERVE_ONLY){
   await db.attachment.update({where:{id:staleAttachment},data:{contentVersion:{increment:1}}});
   expect((await getOwnerWorkQueue({limit:100})).items.filter(q=>q.dealKey.includes(staleEnquiry)).map(q=>q.kind)).toContain("ENQUIRY_REVIEW");
   const counts=async()=>[await db.message.count(),await db.enquiry.count(),await db.attachment.count(),await db.backgroundJob.count()];
   const before=await counts();expect(await syncEmailIntake({trigger:"poll"})).toMatchObject({ok:true});expect(await counts()).toEqual(before);
   expect(await db.sourcingMessage.count()).toBe(0);expect(await db.outboundMessage.count()).toBe(0);
  }
  writeFileSync(path.join(dir,"first-contact-office-observed.json"),JSON.stringify({head:process.env.ARGUS_INTEGRATION_SHA,observed,unexpected},null,2));
  if(!process.env.ARGUS_OFFICE_OBSERVE_ONLY){
   expect(unexpected).toEqual([]);
   // Checked separately against exact source IDs, cell coordinates and all expected product rows below.
   expect(observed).toHaveLength(samples.length);
  }
 });}finally{fetch.mockRestore();await rawDb.$disconnect();}
},600_000);
