import {createHash} from "node:crypto";
import {writeFileSync} from "node:fs";
import path from "node:path";
import ExcelJS from "exceljs";
import PDFDocument from "pdfkit";
import {expect,it,vi} from "vitest";
import {db,rawDb} from "../src/lib/db";
import {saveMailboxConnection} from "../src/lib/email/mailboxes";
import {syncEmailIntake} from "../src/lib/email/sync";
import {runWithTenant} from "../src/lib/tenant";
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

async function workbook(){
 const b=new ExcelJS.Workbook();
 for(const [sheetName,rows] of [["Site supplies",active],["Old quantities",old]] as const){
  const s=b.addWorksheet(sheetName);
  s.addRow(["Material Requisition"]);
  s.addRow(headings);
  rows.forEach(([d,q,u],j)=>s.addRow([j+1,d,q,u]));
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

it.skipIf(!process.env.ARGUS_TEST_NATIVE_PACKET_SCOPE)("assigns current vs reference-only workbook sheets and PDF from authored Gmail text without losing independent good rows",async()=>{
 const receipt=process.env.ARGUS_INTEGRATION_RECEIPT_DIR;
 if(!receipt||process.env.ARGUS_TRANSPORT!=="recording"||new URL(process.env.DATABASE_URL!).hostname!=="127.0.0.1")throw Error("Disposable fenced database required");
 const org="org_mfbmt",sales="sales@packet-role-fixture.invalid",proc="proc@packet-role-fixture.invalid",buyer="buyer@packet-role-fixture.invalid";
 const now=Date.now();
 const files:File[]=[{name:"site-order.xlsx",mime:"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",bytes:await workbook()},
   {name:"comparison.pdf",mime:"application/pdf",bytes:await pdf()}];
 const samples=[
   {id:"precise-scope",body},
   {id:"wrong-sheet",body:body.replace("Site supplies","Wrong sheet")},
   {id:"overlapping",body:body.replace("Old quantities","Site supplies")},
 ];
 let visible=1;const attempts:string[]=[],report:unknown[]=[];
 const fetch=vi.spyOn(globalThis,"fetch").mockImplementation(async(input,init)=>{
  const url=new URL(typeof input==="string"||input instanceof URL?input.toString():input.url);
  const token=new Headers(init?.headers).get("Authorization"),mailbox=token==="Bearer pseudo-sales"?sales:token==="Bearer pseudo-proc"?proc:null;
  const pref="/gmail/v1/users/me/";
  if(url.origin!=="https://gmail.googleapis.com"||!url.pathname.startsWith(pref)||!mailbox||(init?.method??"GET")!=="GET"){attempts.push(url.hostname);throw Error("No external I/O or mail.");}
  const route=url.pathname.slice(pref.length),seen=mailbox===sales?samples.slice(0,visible):[];
  if(route==="profile")return Response.json({emailAddress:mailbox,historyId:String(1600+visible)});
  if(route==="history")return Response.json({historyId:String(1600+visible),history:[{id:String(1600+visible),messagesAdded:seen.filter(s=>1601+samples.indexOf(s)>Number(url.searchParams.get("startHistoryId"))).map(s=>({message:{id:s.id,labelIds:["INBOX"]}}))}]});
  if(route==="messages")return Response.json({messages:seen.map(s=>({id:s.id}))});
  const [,id,section,idx]=route.split("/"),sample=seen.find(s=>s.id===id);
  if(!sample)throw Error("Unrecognised synthetic sample");
  if(section==="attachments"){const f=files[Number(idx)];return Response.json({size:f.bytes.length,data:f.bytes.toString("base64url")});}
  return Response.json({id,threadId:"thread-"+id,labelIds:["INBOX"],internalDate:String(now-30_000+samples.indexOf(sample)*1000),
   payload:{mimeType:"multipart/mixed",headers:[{name:"From",value:buyer},{name:"To",value:sales},{name:"Subject",value:"Request for quote"},{name:"Message-ID",value:"<"+id+"@packet-role-fixture.invalid>"}],
   parts:[{mimeType:"text/plain",body:{size:Buffer.byteLength(sample.body),data:Buffer.from(sample.body).toString("base64url")}},
     ...files.map((f,i)=>({filename:f.name,mimeType:f.mime,body:{attachmentId:String(i),size:f.bytes.length}}))]}});
 });
 try{await runWithTenant({organizationId:org,source:"test"},async()=>{
   await db.contact.create({data:{email:buyer,kind:"CUSTOMER"}});
   await db.sourcingPolicy.create({data:{organizationId:org,outreachEnabled:false,pausedAt:new Date(now),commercialWorkflow:"OWNER_APPROVAL"}});
   for(const [role,address,access] of [["SALES",sales,"pseudo-sales"],["PROCUREMENT",proc,"pseudo-proc"]] as const){
    await saveMailboxConnection({role,provider:"GMAIL",address,status:"CONNECTED",config:{accountEmail:address,googleSubject:"local-"+role,grantedScopes:["https://www.googleapis.com/auth/gmail.readonly"]},secrets:{ACCESS_TOKEN:access,EXPIRES_AT:String(now+3600_000)}});
   }
   for(const [i,s] of samples.entries()){
    visible=i+1;expect(await syncEmailIntake({trigger:"poll"})).toMatchObject({ok:true});
    for(const type of ["INGEST_MESSAGE","EXTRACT_ENQUIRY","CHECK_INVENTORY_BATCH"] as const)
     await runNextJob("packet-role-worker",{organizationId:org,types:[type]});
    const msg=await db.message.findFirstOrThrow({where:{externalMessageId:"<"+s.id+"@packet-role-fixture.invalid>"}});
    const enq=msg.enquiryId?await db.enquiry.findUniqueOrThrow({where:{id:msg.enquiryId},include:{items:{where:{retiredAt:null},orderBy:{lineNo:"asc"}},attachments:true}}):null;
    const items=enq?.items.map(it=>({description:it.description,quantity:it.quantity,unit:it.unit,source:it.sourceRef,inventory:it.inventoryStatus,evidence:JSON.parse(it.extractedJson??"{}").procurementEvidence,review:it.reviewStatus}))??[];
    const pp=JSON.parse(enq?.extractedJson??"{}").procurement;
    report.push({id:s.id,msg:msg.processingStatus,class:msg.classification,enquiry:enq?.status,reason:enq?.reviewReason,items,
     files:enq?.attachments.map(f=>({id:f.id,name:f.filename,sha256:f.sha256,processing:f.processingStatus})),packet:JSON.parse(enq?.extractedJson??"{}").procurement});
    writeFileSync(path.join(receipt,"native-packet-role-worker.json"),JSON.stringify({head:process.env.ARGUS_INTEGRATION_SHA,report,attempts},null,2));
    if(!process.env.ARGUS_NATIVE_PACKET_OBSERVE_ONLY){
     if(i===0){
      expect(items.map(x=>[x.description,x.quantity,x.unit])).toEqual(active.map(([d,q])=>[d,q,"pcs"]));
      expect(items.slice(0,2).map(x=>x.inventory)).toEqual(["NOT_CONFIGURED","NOT_CONFIGURED"]);
      expect(items.every(x=>x.evidence.sheet==="Site supplies")).toBe(true);
      expect(items[2].inventory).toBe("CLARIFY");
      expect(items[2].evidence.issues).toContain("quantity_missing_or_invalid");
      expect(items.slice(0,2).map(x=>x.evidence.fields.quantity.address)).toEqual(["C3","C4"]);
      expect(pp.authoredPacketScope).toMatchObject({kind:"VERIFIED_EXPLICIT_PACKET_SCOPE",messageId:msg.id,
       files:files.map(f=>({filename:f.name,sha256:createHash("sha256").update(f.bytes).digest("hex")}))});
     }else{
      expect(items).toEqual([]);
      expect(pp.authoredPacketScope).toMatchObject({kind:"UNVERIFIED_EXPLICIT_PACKET_SCOPE"});
      expect(pp.authoredPacketScope.reason).toMatch(i===1?/named sheets do not match/:/worksheet assignment is missing/);
      expect(enq?.reviewReason).toContain("names specific attachment sections");
     }
     expect(enq?.attachments).toHaveLength(2);
     expect(await db.outboundMessage.count()).toBe(0);
    }
   }
   expect(attempts).toEqual([]);
   expect(await db.sourcingMessage.count()).toBe(0);
 });}finally{fetch.mockRestore();await rawDb.$disconnect();}
},300_000);
