import {createHash} from "node:crypto";
import {writeFileSync} from "node:fs";
import path from "node:path";
import ExcelJS from "exceljs";
import {expect,it,vi} from "vitest";
import {db,rawDb} from "../src/lib/db";
import {env} from "../src/lib/env";
import {saveMailboxConnection} from "../src/lib/email/mailboxes";
import {syncEmailIntake} from "../src/lib/email/sync";
import {runWithTenant} from "../src/lib/tenant";
import {runNextJob} from "../src/lib/workflow/process";
import {getOwnerWorkQueue} from "../src/lib/workflow/ownerWorkQueue";

const expected={known:[["Bronze Stop Valve DN32",17,"PCS"],["Steel Bearing 6207",23,"PCS"]],
 first:[["Copper Pipe Clamp DN50",38,"PCS"],["NBR Gasket Sheet",3.5,"M"]],
 wrong:[["Steel Bearing 6304",59,"PCS"]]} as const;
type Label=keyof typeof expected;
async function xlsx(id:Label){
 const b=new ExcelJS.Workbook(),s=b.addWorksheet("Metal supplies");
 s.addRow(["Bill of Quantities"]);s.addRow(["Line","Description","Quantity","Unit"]);
 expected[id].forEach((e,j)=>s.addRow([j+1,...e]));
 return Buffer.from(await b.xlsx.writeBuffer());
}
it.skipIf(process.env.ARGUS_TEST_NATIVE_GRAPH_SALES!=="1")("reads Outlook Sales through native Graph and the worker without duplicate or cross-mailbox demand",async()=>{
 const dir=process.env.ARGUS_INTEGRATION_RECEIPT_DIR;
 if(!dir||process.env.ARGUS_TRANSPORT!=="recording"||new URL(process.env.DATABASE_URL!).hostname!=="127.0.0.1")throw Error("Fenced local fixture required");
 const org="org_mfbmt",sales="sales@graph-native.invalid",proc="procurement@graph-native.invalid";
 const api="https://graph.microsoft.com",base="/v1.0/me/",delta="mailFolders/inbox/messages/delta";
 const cursor=(role:string,round:number)=>api+base+delta+"?fixture="+role+"-"+round;
 const sender=(id:Label)=>id+"@graph-native.invalid",external=(id:Label)=>"<"+id+"-request@graph-native.invalid>";
 const files={known:await xlsx("known"),first:await xlsx("first"),wrong:await xlsx("wrong")};
 const mime="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",now=Date.now();
 const attempts:string[]=[],calls:string[]=[],receipts:unknown[]=[];let round=1;
 const prior=[env.AI_PROVIDER,env.AI_API_KEY,env.AI_FOR_UNKNOWN_SENDERS] as const;
 env.AI_PROVIDER="openai";env.AI_API_KEY="fake-model-token-never-used";env.AI_FOR_UNKNOWN_SENDERS="true";
 const watcher=vi.spyOn(globalThis,"fetch").mockImplementation(async(input,init)=>{
  const url=new URL(typeof input==="string"||input instanceof URL?input.toString():input.url);
  const token=new Headers(init?.headers).get("Authorization");
  const role=token==="Bearer graph-fixture-sales"?"SALES":token==="Bearer graph-fixture-proc"?"PROCUREMENT":null;
  const route=url.pathname.slice(base.length);
  if(url.origin!==api||!url.pathname.startsWith(base)||!role||(init?.method??"GET")!=="GET"){
   attempts.push(url.hostname+url.pathname);throw Error("External transport blocked.");
  }
  calls.push(role+":"+route);
  const keys:Label[]=role==="SALES"?["known","first"]:["wrong"];
  if(route===delta){
   expect(url.searchParams.get("fixture")).toBe(role+"-"+(round-1));
   return Response.json({value:keys.map(id=>({id,conversationId:"thread-"+id,internetMessageId:external(id),subject:"Request for quotation",
   from:{emailAddress:{address:sender(id),name:"Fixture Buyer"}},toRecipients:[{emailAddress:{address:role==="SALES"?sales:proc}}],
   receivedDateTime:new Date(now-30_000).toISOString(),hasAttachments:true,body:{contentType:"text",content:"Dear Team,\nPlease quote the items in the attached file."},
   internetMessageHeaders:[{name:"Authentication-Results",value:"office.fixture.invalid; dmarc=pass smtp.mailfrom="+sender(id)},
     {name:"Date",value:"Mon, 21 Dec 2099 02:00:00 GMT"}]})),"@odata.deltaLink":cursor(role,round)});
  }
  const id=/^messages\/(known|first|wrong)\/attachments$/.exec(route)?.[1] as Label|undefined;
  if(id&&keys.includes(id)){
   const bytes=files[id];return Response.json({value:[{"@odata.type":"#microsoft.graph.fileAttachment",id:"xlsx-"+id,name:"outlook-quantity-list.xlsx",
    contentType:mime,isInline:false,size:bytes.length,contentBytes:bytes.toString("base64")}]});
  }
  attempts.push(route);throw Error("Unexpected Graph fixture route");
 });
 const evidence=(extra:object={})=>writeFileSync(path.join(dir,"outlook-sales-worker.json"),JSON.stringify({head:process.env.ARGUS_INTEGRATION_SHA,receipts,attempts,calls,...extra},null,2));
 try{await runWithTenant({organizationId:org,source:"test"},async()=>{
  const known=await db.contact.create({data:{email:sender("known"),kind:"CUSTOMER"}});
  await db.sourcingPolicy.create({data:{organizationId:org,outreachEnabled:false,pausedAt:new Date(now),commercialWorkflow:"OWNER_APPROVAL"}});
  for(const [role,address,token] of [["SALES",sales,"graph-fixture-sales"],["PROCUREMENT",proc,"graph-fixture-proc"]] as const)
   await saveMailboxConnection({role,provider:"MICROSOFT365",address,status:"CONNECTED",config:{accountEmail:address,graphUserId:"fixture-"+role,deltaLink:cursor(role,0),grantedScopes:["Mail.Read"]},secrets:{ACCESS_TOKEN:token,EXPIRES_AT:String(now+3_600_000)}});
  const result=await syncEmailIntake({trigger:"poll"});evidence({result});
  expect(result,result.detail).toMatchObject({ok:true,processed:2});
  for(let i=0;i<2;i++)for(const type of ["INGEST_MESSAGE","EXTRACT_ENQUIRY","CHECK_INVENTORY_BATCH"] as const)
   await runNextJob("graph-native-sales",{organizationId:org,types:[type]});
  for(const id of ["known","first"] as const){
   const m=await db.message.findFirstOrThrow({where:{externalMessageId:external(id)}});
   const r=await db.enquiry.findUniqueOrThrow({where:{id:m.enquiryId!},include:{attachments:true,items:{where:{retiredAt:null},orderBy:{lineNo:"asc"}}}});
   const contact=await db.contact.findUniqueOrThrow({where:{id:r.contactId!},select:{id:true,kind:true}});
   const local=JSON.parse(r.extractedJson??"{}").firstContactOffice;
   const owner=(await getOwnerWorkQueue({limit:100})).items.filter(o=>o.dealKey.includes(r.id)).map(o=>o.kind);
   const lines=id==="known"?r.items.map(x=>[x.description,x.quantity,x.unit]):local?.rows?.map((x:{description:string;quantity:number;unit:string})=>[x.description,x.quantity,x.unit]);
   const source=id==="known"?r.items.map(x=>JSON.parse(x.extractedJson??"{}").procurementEvidence):local?.rows;
   receipts.push({id,message:m.processingStatus,receivedAt:m.receivedAt,contact,lines,owner,reason:r.reviewReason,source,
     files:r.attachments.map(f=>({filename:f.filename,sha:f.sha256,size:f.sizeBytes,id:f.id})),headers:JSON.parse(m.rawMeta??"{}").emailHeaders});
   evidence({result});
   expect(m.classification).toBe("RFQ");expect(m.receivedAt.toISOString()).toBe(new Date(now-30_000).toISOString());
   expect(contact.kind).toBe(id==="known"?"CUSTOMER":"UNKNOWN");
   expect(lines).toEqual(expected[id].map(([d,q,u])=>[d,q,u.toLowerCase()]));
   expect(r.attachments.map(f=>f.sha256)).toEqual([createHash("sha256").update(files[id]).digest("hex")]);
   expect(source.map((s:{fields:{quantity:{address:string}}})=>s.fields.quantity.address)).toEqual(["C3","C4"]);
   if(id==="known"){
    expect(contact.id).toBe(known.id);expect(m.processingStatus).toBe("PROCESSED");
    expect(r.items.map(x=>x.inventoryStatus)).toEqual(["NOT_CONFIGURED","NOT_CONFIGURED"]);
   }else{
    expect(r.items).toEqual([]);expect(owner).toEqual([]);expect(local.messageId).toBe(m.id);expect(m.processingStatus).toBe("NEEDS_REVIEW");
    expect(local.rows.map((x:{catalogue:{available:number|null}})=>x.catalogue.available)).toEqual([null,null]);
   }
  }
  expect(await db.message.count({where:{externalMessageId:external("wrong")}})).toBe(0);
  expect(await db.auditLog.count({where:{action:"email.wrong_inbox_quarantined",entityId:"PROCUREMENT:"+proc}})).toBe(1);
  const counts=async()=>[await db.message.count(),await db.enquiry.count(),await db.enquiryItem.count(),await db.attachment.count(),await db.backgroundJob.count()];
  const before=await counts();round=2;expect(await syncEmailIntake({trigger:"poll"})).toMatchObject({ok:true,processed:0});expect(await counts()).toEqual(before);
  expect(calls.filter(c=>c==="SALES:"+delta)).toHaveLength(2);
  expect(calls.filter(c=>c==="PROCUREMENT:"+delta)).toHaveLength(2);
  expect(await db.outboundMessage.count()).toBe(0);expect(await db.sourcingMessage.count()).toBe(0);expect(attempts).toEqual([]);
  evidence({countsBefore:before,countsAfter:await counts(),outbox:0,otherMailboxQuarantined:true});
 });}finally{watcher.mockRestore();[env.AI_PROVIDER,env.AI_API_KEY,env.AI_FOR_UNKNOWN_SENDERS]=prior;await rawDb.$disconnect();}
},300_000);
