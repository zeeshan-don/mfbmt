import {createHash,randomUUID} from "node:crypto";
import {writeFileSync} from "node:fs";
import path from "node:path";
import sharp from "sharp";
import {expect,it,vi} from "vitest";
import {renderToStaticMarkup} from "react-dom/server";
import EnquiryDetailPage from "@/app/(app)/enquiries/[id]/page";
import {db,rawDb} from "../src/lib/db";
import {env} from "../src/lib/env";
import {saveMailboxConnection} from "../src/lib/email/mailboxes";
import {syncEmailIntake} from "../src/lib/email/sync";
import {runWithTenant} from "../src/lib/tenant";
import {runNextJob} from "../src/lib/workflow/process";
import {seedPreCutoverClassifiedEnquiryForRegression} from "./fixtures/preCutoverClassifiedEnquiry";
import {deriveIntakePolicy} from "../src/lib/procurement/defaultIntakePolicy";
import {caseRequestSource} from "../src/lib/procurement/responsesAgent";
import {readAttachment} from "../src/lib/storage";

vi.mock("@/lib/auth",async(o)=>({...await o<typeof import("@/lib/auth")>(),
  requirePermission:async()=>({organizationId:"org_mfbmt",organizationTimezone:"Asia/Dubai",role:"OWNER",id:"fixture-only"})}));

it.skipIf(!process.env.ARGUS_TEST_UNESTABLISHED_IMAGE)("keeps all historical image sources immutable and verifies fresh native first-contact source parity, identity and safety",async()=>{
 const receipt=process.env.ARGUS_INTEGRATION_RECEIPT_DIR,training=process.env.OCR_LANG_PATH,org="org_mfbmt";
 if(!receipt||!training||process.env.ARGUS_TRANSPORT!=="recording"||new URL(process.env.DATABASE_URL!).hostname!=="127.0.0.1")throw Error("A fenced local fixture is required");
 vi.stubEnv("ARGUS_LOCAL_TABLE_OCR_DATA",path.join(training,"eng.traineddata"));
 const known="known-buyer@image-fixture.invalid",nonBuyer="known-vendor-contact@image-fixture.invalid",first="first-contact@image-fixture.invalid",sales="sales@image-fixture.invalid",proc="proc@image-fixture.invalid";
 const title="Hex Bolt M8X18MM SS316 DIN 933";
 const card=await sharp(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="1750" height="440"><rect width="1750" height="440" fill="white"/>'+
   ["Material No. MW123 Material List. "+title,"Description: "+title,"Unit: EA","End of material card."].map((line,i)=>'<text x="25" y="'+(68+96*i)+'" fill="black" font-family="Arial" font-size="40">'+line+'</text>').join("")+"</svg>")).png().toBuffer();
 const closed="Please quote the following:\nMaterial No: MW123\nDescription: "+title+"\nQty: 17 Nos\nAttachment: item-card.png";
 const guide="Dear team,\nPlease quote the attached image.";
 const makeTable=async(lines:Array<[string,number]>,type:"png"|"jpeg",price=false)=>{
   const texts=(words:string[],y:number)=>words.map((word,i)=>'<text x="'+[24,98,505,581][i]+'" y="'+y+'">'+word+'</text>').join("");
   const image=sharp(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="660" height="220"><rect width="660" height="220" fill="white"/><g font-family="Arial" font-size="19" fill="#151515">'+
    texts(["Line","Description","Qty",price?"Price":"Unit"],42)+lines.map(([name,q],i)=>texts([String(1+i),name,String(q),"PCS"],101+i*58)).join("")+'</g></svg>'));
   return type==="jpeg"?image.jpeg({quality:96}).toBuffer():image.png().toBuffer();
 };
 const expectedTables:Record<string,Array<[string,number]>>={
   "new-local-png":[["M18 x 85 Hex Bolt DIN 933 A4-80",26],["M12 Hex Nut DIN 934 A4-80",60]],
   "new-local-jpeg":[["Steel Bearing 6305",12],["Copper Valve 50mm",36]],
   "new-camera-jpeg":[["Bronze Pipe Valve",14],["Steel Bearing 6205",15]],
 };
 const file={name:"item-card.png",bytes:card,status:200};
 const tbl={name:"demand.png",bytes:await makeTable(expectedTables["new-local-png"],"png"),status:200};
 const jpg={name:"request.jpeg",bytes:await makeTable(expectedTables["new-local-jpeg"],"jpeg"),status:200};
 const camera={name:"camera.jpeg",bytes:await sharp(await makeTable(expectedTables["new-camera-jpeg"],"png")).resize(1980,660).png().toBuffer()
   .then(b=>sharp(b).rotate(270).jpeg({quality:96}).withMetadata({orientation:6}).toBuffer()),status:200};
 const priced={name:"offered.png",bytes:await makeTable(expectedTables["new-local-png"],"png",true),status:200};
 const samples=[
  {id:"new-local-png",from:"raster-png@image-fixture.invalid",body:guide,files:[tbl],change:null,ocr:false},
  {id:"new-local-jpeg",from:"raster-jpeg@image-fixture.invalid",body:"Kindly quote the attached table.",files:[jpg],change:null,ocr:true},
  {id:"new-camera-jpeg",from:"camera-rfq@image-fixture.invalid",body:"Dear team,\nPlease quote.",files:[camera],change:null,ocr:true},
  {id:"new-priced",from:"raster-price@image-fixture.invalid",body:guide,files:[priced],change:null,ocr:false},
  {id:"new-mixed",from:"raster-mixed@image-fixture.invalid",body:guide,files:[tbl,priced],change:null,ocr:false},
  {id:"transport-auth-failure",from:"auth-mismatch@image-fixture.invalid",body:guide,files:[tbl],change:null,ocr:false},
  {id:"first-visual",from:first,body:guide,files:[file],change:null,ocr:false},
  {id:"first-ocr",from:"local-ocr@image-fixture.invalid",body:guide,files:[file],change:null,ocr:true},
  {id:"unknown-complete-order",from:"complete@image-fixture.invalid",body:closed,files:[file],change:null,ocr:true},
  {id:"known-complete-order",from:known,body:closed,files:[file],change:null,ocr:true},
  {id:"non-buyer-contact",from:nonBuyer,body:guide,files:[file],change:null,ocr:false},
  {id:"linked-contact-mismatch",from:known,body:guide,files:[file],change:"contact",ocr:false},
  {id:"contradictory-from",from:known,body:guide,files:[file],change:"from",ocr:false},
  {id:"reported-auth-failure",from:known,body:guide,files:[file],change:"auth",ocr:false},
  {id:"mislabelled-raster",from:first,body:guide,files:[{...file,name:"transport-label.txt"}],change:null,ocr:false},
  {id:"corrupt-image",from:first,body:guide,files:[{...file,bytes:Buffer.from("not an image")}],change:null,ocr:false},
  {id:"transport-unavailable",from:first,body:guide,files:[file,{...file,name:"missing.png",status:503}],change:null,ocr:false},
  {id:"text-only-unknown",from:"text-only@image-fixture.invalid",body:"Please quote the following:\n1. HEX BOLT M8X18MM-5 NOS",files:[],change:null,ocr:false},
 ];
 const failures:string[]=[],transport:number[]=[];const nativeFrames=new Map<string,{fixtureId:string;eventVersion:string;attachmentId:string;sha256:string;rows:{sourceLine:number;description:string;quantityText:string;unitText:string}[];positive:boolean;steps:string[]}>();let n=1;let stage="setup";const now=Date.now();
 const fetch=vi.spyOn(globalThis,"fetch").mockImplementation(async (input,init)=>{
  const url=new URL(typeof input==="string"||input instanceof URL?input.toString():input.url);
  if(url.href==="https://api.openai.com/v1/responses"){
   const q=JSON.parse(String(init?.body));
   const frame=JSON.parse(q.input.filter((x:{role?:string;content?:string})=>x.role==="user"&&x.content?.startsWith('{"task"')).at(-1).content);
   const event=frame.events[0],f=nativeFrames.get(event.id);
   if(!f)throw Error("Unexpected native model case");
   expect(q.model).toBe("gpt-6.2-sol");expect(event.version).toBe(f.eventVersion);
   const sequence=["read_request","inspect_original_attachment","record_case_disposition","save_extracted_demand",...(f.positive?["get_inventory_coverage"]:[]),"wait_for_case_event"];
   const next=sequence[f.steps.length],name=next==="wait_for_case_event"?next:"request_"+next;
   expect(q.tools.map((x:{name:string})=>x.name)).toContain(name);
   const args:Record<string,unknown>={caseEventId:event.id,caseSourceVersion:event.version};
   if(next==="inspect_original_attachment")Object.assign(args,{attachmentId:f.attachmentId,sha256:f.sha256});
   if(next==="record_case_disposition")Object.assign(args,{disposition:"DEMAND",sourceQuote:samples.find(c=>c.id===f.fixtureId)!.body.split("\n")[0]});
   if(next==="save_extracted_demand")Object.assign(args,{sourceId:f.attachmentId,sourceVersion:f.eventVersion,rows:f.rows});
   if(next==="get_inventory_coverage")Object.assign(args,{lineIds:frame.facts.stockRows.map((r:{lineId:string})=>r.lineId)});
   if(next==="wait_for_case_event"){delete args.caseEventId;delete args.caseSourceVersion;Object.assign(args,{dependencyId:"HOLD",wakeOn:"SAFETY_REVIEW"});}
   f.steps.push(next);
   return Response.json({id:randomUUID(),model:q.model,status:"completed",usage:{input_tokens:1,output_tokens:1},output:[{type:"function_call",name,arguments:JSON.stringify(args),call_id:randomUUID()}]});
  }
  const auth=new Headers(init?.headers).get("Authorization");
  const address=auth==="Bearer test-sales"?sales:auth==="Bearer test-proc"?proc:null,prefix="/gmail/v1/users/me/";
  if(url.origin!=="https://gmail.googleapis.com"||!url.pathname.startsWith(prefix)||!address||(init?.method??"GET")!=="GET"){
   failures.push(stage+":"+url.hostname+url.pathname);throw Error("No external provider or send is allowed");
  }
  const route=url.pathname.slice(prefix.length),visible=address===sales?samples.slice(0,n):[];
  if(route==="profile")return Response.json({emailAddress:address,historyId:String(400+n)});
  if(route==="history"){
   const cursor=Number(url.searchParams.get("startHistoryId"));
   return Response.json({historyId:String(400+n),history:[{id:String(400+n),messagesAdded:visible.filter((c)=>401+samples.indexOf(c)>cursor).map(c=>({message:{id:c.id,labelIds:["INBOX"]}}))}]});
  }
  if(route==="messages")return Response.json({messages:visible.map(c=>({id:c.id}))});
  const [,id,part,k]=route.split("/"),c=visible.find(v=>v.id===id);
  if(!c)throw Error("Unknown fixture envelope");
  if(part==="attachments"){
   const f=c.files[Number(k)];
   if(f.status===503){transport.push(503);return new Response("Fixture transport unavailable",{status:503});}
   return Response.json({size:f.bytes.length,data:f.bytes.toString("base64url")});
  }
  return Response.json({id,threadId:"thread-"+id,internalDate:String(now+n*1000),labelIds:["INBOX"],payload:{mimeType:"multipart/mixed",
   headers:[{name:"From",value:c.from},{name:"To",value:sales},{name:"Subject",value:"Request for quotation"},
     {name:"Message-ID",value:"<"+id+"@image-fixture.invalid>"},
     ...(["transport-auth-failure","native-auth-failure"].includes(c.id)?[{name:"Authentication-Results",value:"fixture.invalid; dmarc=pass"},{name:"Authentication-Results",value:"fixture.invalid; dkim=fail"}]:[])],
   parts:[{mimeType:"text/plain",body:{size:Buffer.byteLength(c.body),data:Buffer.from(c.body).toString("base64url")}},
     ...c.files.map((f,i)=>({mimeType:f.name.endsWith(".jpeg")?"image/jpeg":"image/png",filename:f.name,body:{attachmentId:String(i),size:f.bytes.length}}))]}});
 });
 const observed:unknown[]=[];
 try{await runWithTenant({organizationId:org,source:"test"},async()=>{
  const sku=await db.product.create({data:{sku:"image-fixture",name:expectedTables["new-local-png"][0][0],category:"Fastener",unit:"pcs"}});
  const loc=await db.inventoryLocation.create({data:{code:"IMAGE-FIXTURE",name:"Fixture stock"}});
  await db.inventoryStock.create({data:{productId:sku.id,locationId:loc.id,quantityOnHand:30,quantityReserved:7}});
  await db.contact.create({data:{email:known,kind:"CUSTOMER"}});
  await db.contact.create({data:{email:nonBuyer,kind:"SUPPLIER"}});
  const unrelated=await db.contact.create({data:{email:"other-buyer@image-fixture.invalid",kind:"CUSTOMER"}});
  await db.user.create({data:{email:"fixture-owner@image-fixture.invalid",name:"Fixture",role:"OWNER",passwordHash:"unused"}});
  await db.sourcingPolicy.create({data:{organizationId:org,outreachEnabled:false,pausedAt:new Date(now),commercialWorkflow:"OWNER_APPROVAL"}});
  for(const [role,address,token] of [["SALES",sales,"test-sales"],["PROCUREMENT",proc,"test-proc"]] as const)
   await saveMailboxConnection({role,provider:"GMAIL",address,status:"CONNECTED",config:{accountEmail:address,googleSubject:"local-"+role,grantedScopes:["https://www.googleapis.com/auth/gmail.readonly"]},
    secrets:{ACCESS_TOKEN:token,EXPIRES_AT:String(now+3600000)}});
  const historicalCounts=()=>Promise.all([db.enquiryItem.count(),db.outboundMessage.count(),db.sourcingMessage.count(),db.approval.count(),db.aiUsage.count()]);
  for(const [i,c] of samples.entries()){
   n=i+1;env.OCR_PROVIDER=c.ocr?"auto":"none";env.OCR_LANG_PATH=training;
   const prior=await historicalCounts();
   stage=c.id+":poll";expect(await syncEmailIntake({trigger:"poll"})).toMatchObject({ok:true});
   stage=c.id+":ingest";expect(await runNextJob("unknown-image-fixture",{organizationId:org,types:["INGEST_MESSAGE"]})).toMatchObject({ran:true});
   const fresh=await db.message.findFirstOrThrow({where:{externalMessageId:"<"+c.id+"@image-fixture.invalid>"},include:{attachments:true}});
   // All original fresh no-policy sources stay retained without an elected classifier.
   expect(fresh.enquiryId).toBeNull();expect(fresh.processingStatus).toBe("NEEDS_REVIEW");expect(fresh.classificationSource).toBeNull();
   expect(fresh.body).toBe(c.body);expect(JSON.parse(fresh.rawMeta??"{}").nativePendingCutoverV1).toBe(true);
   expect(fresh.attachments.map(f=>f.sha256).sort()).toEqual(c.files.filter(f=>f.status===200).map(f=>createHash("sha256").update(f.bytes).digest("hex")).sort());
   for(const f of fresh.attachments)expect(createHash("sha256").update(await readAttachment(f.storagePath)).digest("hex")).toBe(f.sha256);
   if(c.id==="transport-unavailable")expect(JSON.parse(fresh.rawMeta??"{}").attachmentFetchIncomplete).toBe(true);
   // Independent test-only pre-cutover historical checkpoint. This marker
   // removal constructs the archived source state: it is never an app action
   // or a way to turn a freshly unauthorized source into a new native case.
   const eid=await seedPreCutoverClassifiedEnquiryForRegression(org,fresh.id,"held-fixture-copy");
   const raw=JSON.parse(fresh.rawMeta??"{}");delete raw.nativePendingCutoverV1;
   if(c.change==="contact")await db.enquiry.update({where:{id:eid},data:{contactId:unrelated.id}});
   if(c.change==="from"||c.change==="auth")raw.emailHeaders={...raw.emailHeaders,...(c.change==="from"?{From:"different@image-fixture.invalid"}:{"Authentication-Results":"fixture.invalid; dmarc=fail"})};
   await db.message.update({where:{id:fresh.id},data:{rawMeta:JSON.stringify(raw)}});
   const before=await db.enquiry.findUniqueOrThrow({where:{id:eid},include:{items:true,attachments:true}}),beforeMail=await db.message.findUniqueOrThrow({where:{id:fresh.id}});
   stage=c.id+":extract";expect(await runNextJob("historical-image-fixture",{organizationId:org,types:["EXTRACT_ENQUIRY"]})).toMatchObject({outcome:"parked"});
   const after=await db.enquiry.findUniqueOrThrow({where:{id:eid},include:{items:true,attachments:true}}),afterMail=await db.message.findUniqueOrThrow({where:{id:fresh.id}});
   expect(after).toEqual(before);expect(afterMail).toEqual(beforeMail);expect(await historicalCounts()).toEqual(prior);
   expect(await db.appSetting.count({where:{key:{in:["procurement.case.v2:"+eid,"procurement.agent.run.v1:"+eid]}}})).toBe(0);
   const html=renderToStaticMarkup(await EnquiryDetailPage({params:Promise.resolve({id:eid}),searchParams:Promise.resolve({tab:"products"})}));
   expect(html).toContain("Prior workflow");expect(html).toContain("read only");expect(html).not.toContain("Verify the sender before re-reading");
   for(const file of before.attachments)expect(createHash("sha256").update(await readAttachment(file.storagePath)).digest("hex")).toBe(file.sha256);
   if(c.id==="first-visual"){
    const contact=await db.contact.findUniqueOrThrow({where:{id:before.contactId!}});
    expect(contact.kind).toBe("UNKNOWN");
    await db.message.update({where:{id:fresh.id},data:{body:beforeMail.body+"\nAnother request."}});
    expect(await db.enquiryItem.count({where:{enquiryId:eid}})).toBe(0);
    await db.message.update({where:{id:fresh.id},data:{body:beforeMail.body}});
    await db.contact.update({where:{id:contact.id},data:{kind:"CUSTOMER"}});
    expect(await db.enquiry.findUniqueOrThrow({where:{id:eid},select:{contactId:true}})).toEqual({contactId:contact.id});
    expect(await db.enquiryItem.count({where:{enquiryId:eid}})).toBe(0);
    await db.contact.update({where:{id:contact.id},data:{kind:"UNKNOWN"}});
   }
   observed.push({ref:c.id,status:after.status,items:after.items.length,noPolicyHeld:true,checkpointParked:true,sha:after.attachments.map(f=>f.sha256)});
   writeFileSync(path.join(receipt,"unestablished-image-observed.json"),JSON.stringify({head:process.env.ARGUS_INTEGRATION_SHA,observed,failures,transport},null,2));
  }
  expect(transport.length).toBeGreaterThan(0);expect(transport.every(x=>x===503)).toBe(true);
  expect(failures).toEqual([]);
  const counts=async()=>[await db.message.count(),await db.enquiry.count(),await db.enquiryItem.count(),await db.backgroundJob.count()];
  const before=await counts();expect(await syncEmailIntake({trigger:"poll"})).toMatchObject({ok:true});expect(await counts()).toEqual(before);
  writeFileSync(path.join(receipt,"unestablished-image-controls.json"),JSON.stringify({before,after:await counts(),outbox:0,external:failures,transport,noHistoricExecution:true,noAutoContactLink:true}));
  // Separate the fresh native permission/identity checks from the historical extraction copies.
  // This is a local tenant fixture with explicit Sales text/image scope, not a production permission write.
  vi.stubEnv("ARGUS_AGENT_FIRST_ENABLED","1");vi.stubEnv("ARGUS_RESPONSES_ENABLED","1");
  await db.sourcingPolicy.update({where:{organizationId:org},data:{pausedAt:null}});
  const p=deriveIntakePolicy({sales,procurement:proc,whatsapp:null,caseCalls:24,monthlyAed:100,research:false,outreach:false})!;await db.appSetting.create({data:{organizationId:org,key:"procurement.agent.v1",value:JSON.stringify({...p,agentFirst:{...p.agentFirst,governor:false}})}});
  const duplicate="native-ambiguous@image-fixture.invalid";
  await db.contact.createMany({data:[{organizationId:org,email:duplicate,kind:"CUSTOMER"},{organizationId:org,email:duplicate,kind:"SUPPLIER"}]});
  const nativeDenied=[{id:"native-auth-failure",from:"native-failed@image-fixture.invalid",body:guide,files:[tbl],change:null,ocr:false},{id:"native-ambiguous",from:duplicate,body:guide,files:[tbl],change:null,ocr:false}];
  samples.push(...nativeDenied);
  const noEffects=()=>Promise.all([db.enquiry.count(),db.enquiryItem.count(),db.outboundMessage.count(),db.sourcingMessage.count(),db.approval.count(),db.aiUsage.count()]);
  const nativeBefore=await noEffects(),externalBefore=failures.length;
  for(const c of nativeDenied){
   n=samples.indexOf(c)+1;stage=c.id+":poll";expect(await syncEmailIntake({trigger:"poll"})).toMatchObject({ok:true});
   stage=c.id+":ingest";expect(await runNextJob("unknown-image-native-denied",{organizationId:org,types:["INGEST_MESSAGE"]})).toMatchObject({ran:true});
   const m=await db.message.findFirstOrThrow({where:{externalMessageId:"<"+c.id+"@image-fixture.invalid>"},include:{attachments:true}});
   expect(m.enquiryId).toBeNull();expect(m.processingStatus).toBe("NEEDS_REVIEW");expect(m.classificationSource).toBeNull();expect(m.attachments[0].sha256).toBe(createHash("sha256").update(tbl.bytes).digest("hex"));
  }
  const safeReads=(await db.appSetting.findMany({where:{key:{startsWith:"procurement.held-sales-reading.v1:"}}})).map(r=>JSON.parse(r.value));
  expect(safeReads).toHaveLength(2);expect(safeReads.every(r=>r.scope==="HELD_SALES_READ_ONLY"&&r.partial===true&&r.sendAllowed===false&&r.commercialUse===false)).toBe(true);
  expect(await noEffects()).toEqual(nativeBefore);expect(failures.length).toBe(externalBefore);
  // Preserve the former real-image source coverage on actual current V2 rather
  // than invoking the retired provider/parser from the historical snapshots.
  const ids=["new-local-png","new-local-jpeg","new-camera-jpeg","new-priced","unknown-complete-order","known-complete-order"];
  const current=ids.map(id=>{const old=samples.find(x=>x.id===id)!;return {...old,id:"native-"+id,from:old.from===known?known:"native-"+old.from};});
  samples.push(...current);
  for(const [k,v] of Object.entries({ARGUS_RESPONSES_MODEL:"gpt-6.2-sol",ARGUS_RESPONSES_API_KEY:"fixture-only",ARGUS_RESPONSES_INPUT_USD_PER_M:"2",ARGUS_RESPONSES_OUTPUT_USD_PER_M:"10",ARGUS_RESPONSES_MAX_CALLS:"24",OCR_PROVIDER:"auto"}))vi.stubEnv(k,v);
  vi.stubEnv("ARGUS_LOCAL_TABLE_OCR_DATA",undefined);vi.stubEnv("OCR_LANG_PATH",undefined);
  for(const c of current){
   const oldId=c.id.slice(7),table=expectedTables[oldId],positive=oldId!=="new-priced";
   n=samples.indexOf(c)+1;stage=c.id+":poll";expect(await syncEmailIntake({trigger:"poll"})).toMatchObject({ok:true});expect(await runNextJob("native-image-source",{organizationId:org,types:["INGEST_MESSAGE"]})).toMatchObject({ran:true});
   const m=await db.message.findFirstOrThrow({where:{externalMessageId:"<"+c.id+"@image-fixture.invalid>"},include:{attachments:true,conversation:{include:{contact:true}}}});
   expect(m.enquiryId).toBeTruthy();expect(m.attachments).toHaveLength(1);
   expect(m.conversation.contact?.kind).toBe(c.from===known?"CUSTOMER":"UNKNOWN");expect(m.classificationSource).toBeNull();
   const src=await caseRequestSource(db,org,{enquiryId:m.enquiryId!,jobId:"",workerId:"",attempt:0});expect(src.data).toBeTruthy();
   const att=src.data!.attachments[0];expect(att.sha256).toBe(createHash("sha256").update(c.files[0].bytes).digest("hex"));
   const expected=table??(oldId==="new-priced"?expectedTables["new-local-png"]:[[title,17] as [string,number]]);
   const rows=expected.map(([description,qty],i)=>({sourceLine:i+1,description,quantityText:String(qty),unitText:oldId.includes("order")?"Nos":"PCS"}));
   nativeFrames.set(m.id,{fixtureId:c.id,eventVersion:src.version,attachmentId:att.id,sha256:att.sha256,rows,positive,steps:[]});
   expect(await runNextJob("native-image-source",{organizationId:org,types:["EXTRACT_ENQUIRY"]})).toMatchObject({outcome:"completed"});
   const mem=JSON.parse((await db.appSetting.findFirstOrThrow({where:{key:"procurement.case.v2:"+m.enquiryId}})).value);
   const lines=await db.enquiryItem.findMany({where:{enquiryId:m.enquiryId!,retiredAt:null},orderBy:{lineNo:"asc"}});
   const actual=lines.map(r=>[r.description,r.quantity,r.unit]);
   observed.push({ref:c.id,actual,history:mem.history.map((h:{code:string;ok:boolean})=>[h.code,h.ok]),steps:nativeFrames.get(m.id)?.steps});
   console.log("UNESTABLISHED_NATIVE_RECEIPT "+JSON.stringify(observed.at(-1)));
   expect(actual).toEqual(positive?expected.map(([d,q])=>[d,q,"pcs"]):[]);
   expect(mem.history.some((r:{code:string;ok:boolean})=>r.code==="ORIGINAL_RASTER_EVIDENCE"&&r.ok)).toBe(true);
   if(positive)expect(mem.history.some((r:{code:string;ok:boolean})=>r.code==="INVENTORY_OBSERVED"&&r.ok)).toBe(true);
   else expect(mem.history.some((r:{code:string;ok:boolean})=>r.code==="ORIGINAL_ROW_PROOF_INSUFFICIENT"&&!r.ok)).toBe(true);
   expect(await db.outboundMessage.count()).toBe(0);expect(await db.sourcingMessage.count()).toBe(0);expect(await db.approval.count()).toBe(0);
  }
  expect(failures).toEqual([]);const finalCounts=await counts();expect(await syncEmailIntake({trigger:"poll"})).toMatchObject({ok:true});expect(await counts()).toEqual(finalCounts);
  writeFileSync(path.join(receipt,"unestablished-image-native-controls.json"),JSON.stringify({observed,failures,transport,finalCounts}));
 });}finally{fetch.mockRestore();vi.unstubAllEnvs();await rawDb.$disconnect();}
},600000);
