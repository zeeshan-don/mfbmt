import {createHash} from "node:crypto";
import {writeFileSync} from "node:fs";
import path from "node:path";
import ExcelJS from "exceljs";
import {expect,it,vi} from "vitest";
import {db,rawDb} from "../src/lib/db";
import {deriveIntakePolicy} from "../src/lib/procurement/defaultIntakePolicy";
import {saveMailboxConnection} from "../src/lib/email/mailboxes";
import {syncEmailIntake} from "../src/lib/email/sync";
import {runWithTenant} from "../src/lib/tenant";
import {runNextJob} from "../src/lib/workflow/process";
import {getOwnerWorkQueue} from "../src/lib/workflow/ownerWorkQueue";
import {readAttachment} from "../src/lib/storage";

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
 const modelCalls:Array<{id:string;tool:string}>=[];
 for(const [k,v] of Object.entries({ARGUS_AGENT_FIRST_ENABLED:"1",ARGUS_RESPONSES_ENABLED:"1",ARGUS_RESPONSES_MODEL:"gpt-6.2-sol",ARGUS_RESPONSES_API_KEY:"fixture-only-graph",ARGUS_RESPONSES_INPUT_USD_PER_M:"2",ARGUS_RESPONSES_OUTPUT_USD_PER_M:"10",ARGUS_RESPONSES_MAX_CALLS:"16",ARGUS_RESPONSES_PUBLIC_SEARCH:"0"}))vi.stubEnv(k,v);
 const watcher=vi.spyOn(globalThis,"fetch").mockImplementation(async(input,init)=>{
  const url=new URL(typeof input==="string"||input instanceof URL?input.toString():input.url);
  const token=new Headers(init?.headers).get("Authorization");
  if(url.href==="https://api.openai.com/v1/responses"&&token==="Bearer fixture-only-graph"&&init?.method==="POST"){
   try{const q=JSON.parse(String(init.body));expect(q.model).toBe("gpt-6.2-sol");const f=JSON.parse(q.input.filter((v:{role?:string;content?:string})=>v.role==="user"&&v.content?.startsWith('{"task"')).at(-1).content),e=f.events[0];
   const a=f.facts.originalInspections[0],id=(["known","first"] as const).find(i=>createHash("sha256").update(files[i]).digest("hex")===a.sha256);expect(id).toBeTruthy();
   const seen=(n:string)=>(f.facts.recent as Array<{action:string;ok:boolean}>).some(r=>r.action===n&&r.ok);
   const stage=!seen("read_request")?"read_request":!seen("inspect_original_attachment")?"inspect_original_attachment":!seen("record_case_disposition")?"record_case_disposition":!seen("save_extracted_demand")?"save_extracted_demand":!seen("get_inventory_coverage")?"get_inventory_coverage":"wait";
   const tool=stage==="wait"?"wait_for_case_event":"request_"+stage,args:Record<string,unknown>=stage==="wait"?{dependencyId:"HOLD",wakeOn:"SAFETY_REVIEW"}:{caseEventId:e.id,caseSourceVersion:e.version};
   if(stage==="inspect_original_attachment")Object.assign(args,{attachmentId:a.id,sha256:a.sha256});
   if(stage==="record_case_disposition")Object.assign(args,{disposition:"DEMAND",sourceQuote:"Please quote the items in the attached file."});
   if(stage==="save_extracted_demand")Object.assign(args,{sourceId:a.id,sourceVersion:e.version,rows:expected[id!].map(([d,q,u],i)=>({sourceLine:i+1,description:d,quantityText:String(q),unitText:u}))});
   if(stage==="get_inventory_coverage")Object.assign(args,{lineIds:f.facts.stockRows.map((r:{lineId:string})=>r.lineId)});
   expect(q.tools.some((x:{name:string})=>x.name===tool)).toBe(true);modelCalls.push({id:id!,tool});return Response.json({id:"fixture-"+modelCalls.length,model:q.model,status:"completed",output:[{type:"function_call",name:tool,arguments:JSON.stringify(args),call_id:"fixture-"+modelCalls.length}],usage:{input_tokens:1,output_tokens:1}});
   }catch(e){attempts.push(e instanceof Error?e.message:String(e));throw e;}
  }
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
  await db.sourcingPolicy.create({data:{organizationId:org,outreachEnabled:false,commercialWorkflow:"OWNER_APPROVAL"}});
  for(const [role,address,token] of [["SALES",sales,"graph-fixture-sales"],["PROCUREMENT",proc,"graph-fixture-proc"]] as const)
   await saveMailboxConnection({role,provider:"MICROSOFT365",address,status:"CONNECTED",config:{accountEmail:address,graphUserId:"fixture-"+role,deltaLink:cursor(role,0),grantedScopes:["Mail.Read"]},secrets:{ACCESS_TOKEN:token,EXPIRES_AT:String(now+3_600_000)}});
  const policy=deriveIntakePolicy({sales,procurement:proc,whatsapp:null,caseCalls:16,monthlyAed:50,research:false,outreach:false})!;
  await db.appSetting.create({data:{organizationId:org,key:"procurement.agent.v1",value:JSON.stringify(policy)}});
  const result=await syncEmailIntake({trigger:"poll"});evidence({result});
  expect(result,result.detail).toMatchObject({ok:true,processed:3});
  for(let i=0;i<2;i++)for(const type of ["INGEST_MESSAGE","EXTRACT_ENQUIRY"] as const)
   expect(await runNextJob("graph-native-sales",{organizationId:org,types:[type]})).toMatchObject({ran:true,outcome:"completed"});
  for(const id of ["known","first"] as const){
   const m=await db.message.findFirstOrThrow({where:{externalMessageId:external(id)}});
   const r=await db.enquiry.findUniqueOrThrow({where:{id:m.enquiryId!},include:{attachments:true,items:{where:{retiredAt:null},orderBy:{lineNo:"asc"}}}});
   const contact=await db.contact.findUniqueOrThrow({where:{id:r.contactId!},select:{id:true,kind:true}});
   const local=JSON.parse(r.extractedJson??"{}").firstContactOffice;
   const owner=(await getOwnerWorkQueue({limit:100})).items.filter(o=>o.dealKey.includes(r.id)).map(o=>o.kind);
   // Updated: a first-time UNKNOWN sender's workbook is now extracted into product lines like a known buyer's.
    const lines=r.items.map(x=>[x.description,x.quantity,x.unit]);
   const source=r.items.map(x=>JSON.parse(x.extractedJson??"{}").office);
   receipts.push({id,message:m.processingStatus,receivedAt:m.receivedAt,contact,lines,owner,reason:r.reviewReason,source,
     files:r.attachments.map(f=>({filename:f.filename,sha:f.sha256,size:f.sizeBytes,id:f.id})),headers:JSON.parse(m.rawMeta??"{}").emailHeaders});
   evidence({result});
   expect(m.classification).toBe("RFQ");expect(m.receivedAt.toISOString()).toBe(new Date(now-30_000).toISOString());
   expect(contact.kind).toBe(id==="known"?"CUSTOMER":"UNKNOWN");
   expect(lines).toEqual(expected[id].map(([d,q,u])=>[d,q,u.toLowerCase()]));
   expect(r.attachments.map(f=>f.sha256)).toEqual([createHash("sha256").update(files[id]).digest("hex")]);
   expect(source.map((s:{locator:{addresses:string[]}})=>s.locator.addresses[2])).toEqual(["C3","C4"]);
   expect(r.items.map(x=>JSON.parse(x.matchedStockJson??"{}").coverage)).toMatchObject([{status:"UNKNOWN",fromStock:null,toSource:null},{status:"UNKNOWN",fromStock:null,toSource:null}]);
   expect(r.publicRef).toMatch(/^CASE-/);expect(modelCalls.filter(c=>c.id===id).map(c=>c.tool)).toEqual(["request_read_request","request_inspect_original_attachment","request_record_case_disposition","request_save_extracted_demand","request_get_inventory_coverage","wait_for_case_event"]);
   if(id==="known"){
    expect(contact.id).toBe(known.id);expect(r.customerEmail).toBe(sender("known"));
   }else{
    expect(r.items).toHaveLength(2);expect(local ?? null).toBeNull();expect(r.customerEmail).toBeNull();
   }
  }
  // Wrong mailbox content is retained exactly once, not treated as demand or an offer.
  const wrong=await db.message.findFirstOrThrow({where:{externalMessageId:external("wrong")},include:{attachments:true}});
  const body="Dear Team,\nPlease quote the items in the attached file.",sha=(v:string|Buffer)=>createHash("sha256").update(v).digest("hex"),box=await db.mailboxConnection.findFirstOrThrow({where:{role:"PROCUREMENT"}});
  const when=new Date(now-30000).toISOString(),attachmentDigest=sha(files.wrong);
  const packetDigest=sha(JSON.stringify(["MICROSOFT365",external("wrong"),"wrong",box.id,"thread-wrong",external("wrong"),null,null,"PROCUREMENT",proc,sender("wrong"),"Request for quotation",when,when,sha(body),null,[["outlook-quantity-list.xlsx",files.wrong.length,attachmentDigest]]]));
  expect(wrong).toMatchObject({organizationId:org,fromAddress:sender("wrong"),body,bodyRetained:true,bodyHash:sha(body),classification:null,classificationSource:null,processingStatus:"NEEDS_REVIEW",enquiryId:null,receivedAt:new Date(when)});
  const parked=JSON.parse(wrong.rawMeta!).parkedProcurementReceipt;
  expect(parked).toMatchObject({provider:"MICROSOFT365",nativeId:"wrong",connectionId:box.id,providerThreadId:"thread-wrong",internetMessageId:external("wrong"),inReplyTo:null,references:null,mailboxRole:"PROCUREMENT",mailboxAddress:proc,relatedEnquiryId:null,packetComplete:true,packetDigest});
  expect(wrong.attachments).toHaveLength(1);const a=wrong.attachments[0];
  expect(a).toMatchObject({organizationId:org,messageId:wrong.id,enquiryId:null,filename:"outlook-quantity-list.xlsx",sizeBytes:files.wrong.length,sha256:attachmentDigest});
  expect(await readAttachment(a.storagePath)).toEqual(files.wrong);
  const index=await db.supplierEmailReply.findFirstOrThrow({where:{externalMessageId:external("wrong")}});
  expect(index).toMatchObject({supplierId:null,matchingStatus:"UNMATCHED",extractionStatus:"SOURCE_ONLY"});
  expect(JSON.parse(index.correlationJson!)).toMatchObject({nativeOriginal:packetDigest,sourceMessageId:wrong.id,historicalParent:null});
  expect(await db.enquiry.count()).toBe(2);expect(await db.enquiryItem.count()).toBe(4);
  expect(await db.backgroundJob.count({where:{payloadJson:{contains:wrong.id}}})).toBe(0);
  expect(await db.supplierQuote.count()).toBe(0);expect(await db.supplierOffer.count()).toBe(0);expect(await db.sourcingOfferVersion.count()).toBe(0);expect(await db.approval.count()).toBe(0);
  const foreign=await rawDb.organization.create({data:{name:"Graph foreign fixture",slug:"graph-foreign-retention-fixture"}});
  await runWithTenant({organizationId:foreign.id,source:"test"},async()=>{expect(await db.message.findFirst({where:{id:wrong.id}})).toBeNull();expect(await db.attachment.findFirst({where:{id:a.id}})).toBeNull();expect(await db.supplierEmailReply.findFirst({where:{id:index.id}})).toBeNull();});
  receipts.push({id:"wrong",sourceOnly:true,packetDigest,attachmentDigest,commercialLink:null});
  const counts=async()=>[await db.message.count(),await db.enquiry.count(),await db.enquiryItem.count(),await db.attachment.count(),await db.backgroundJob.count()];
  const before=await counts();round=2;expect(await syncEmailIntake({trigger:"poll"})).toMatchObject({ok:true,processed:0});expect(await counts()).toEqual(before);expect(await db.message.count({where:{externalMessageId:external("wrong")}})).toBe(1);expect(await db.supplierEmailReply.count({where:{externalMessageId:external("wrong")}})).toBe(1);expect(await db.message.findUniqueOrThrow({where:{id:wrong.id},include:{attachments:true}})).toEqual(wrong);expect(await db.supplierEmailReply.findUniqueOrThrow({where:{id:index.id}})).toEqual(index);expect(modelCalls).toHaveLength(12);
  expect(calls.filter(c=>c==="SALES:"+delta)).toHaveLength(2);
  expect(calls.filter(c=>c==="PROCUREMENT:"+delta)).toHaveLength(2);
  expect(await db.outboundMessage.count()).toBe(0);expect(await db.sourcingMessage.count()).toBe(0);expect(attempts).toEqual([]);
  evidence({countsBefore:before,countsAfter:await counts(),outbox:0,otherMailboxQuarantined:true,modelCalls});
 });}finally{watcher.mockRestore();vi.unstubAllEnvs();await rawDb.$disconnect();}
},300_000);
