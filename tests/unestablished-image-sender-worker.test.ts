import {createHash} from "node:crypto";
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
import {getOwnerWorkQueue} from "../src/lib/workflow/ownerWorkQueue";
import {unknownImageDetail,unknownImageTitle} from "../src/lib/workflow/unknownSenderImageHold";

vi.mock("@/lib/auth",async(o)=>({...await o<typeof import("@/lib/auth")>(),
  requirePermission:async()=>({organizationId:"org_mfbmt",organizationTimezone:"Asia/Dubai",role:"OWNER",id:"fixture-only"})}));

it.skipIf(!process.env.ARGUS_TEST_UNESTABLISHED_IMAGE)("contains first-time image cases locally, revalidates the passive marker and leaves true source faults actionable",async()=>{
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
 const failures:string[]=[],transport:number[]=[];let n=1;let stage="setup";const now=Date.now();
 const fetch=vi.spyOn(globalThis,"fetch").mockImplementation(async (input,init)=>{
  const url=new URL(typeof input==="string"||input instanceof URL?input.toString():input.url);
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
     ...(c.id==="transport-auth-failure"?[{name:"Authentication-Results",value:"fixture.invalid; dmarc=pass"},{name:"Authentication-Results",value:"fixture.invalid; dkim=fail"}]:[])],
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
  const queue=async(id:string)=>(await getOwnerWorkQueue({limit:100})).items.filter(x=>x.dealKey.includes(id)).map(x=>x.kind);
  let savedId="",savedMessage="";
  for(const [i,c] of samples.entries()){
   n=i+1;env.OCR_PROVIDER=c.ocr?"auto":"none";env.OCR_LANG_PATH=training;
   // JPEG case uses the shipped language data, not an extra experimental flag.
   if(c.id==="new-local-jpeg"){delete process.env.ARGUS_LOCAL_TABLE_OCR_DATA;env.OCR_LANG_PATH="";}
   else process.env.ARGUS_LOCAL_TABLE_OCR_DATA=path.join(training,"eng.traineddata");env.OCR_LANGUAGES="eng";
   // Deliberately configure model and opt-in for unknown text. No real API may be attempted.
   const fakeProvider=c.from!==known && c.from!==nonBuyer && c.id!=="text-only-unknown";
   env.AI_PROVIDER=fakeProvider?"openai":"none";env.AI_API_KEY=fakeProvider?"synthetic-token-never-used":"";env.AI_FOR_UNKNOWN_SENDERS="true";
   stage=c.id+":poll";expect(await syncEmailIntake({trigger:"poll"})).toMatchObject({ok:true});
   stage=c.id+":ingest";expect(await runNextJob("unknown-image-fixture",{organizationId:org,types:["INGEST_MESSAGE"]})).toMatchObject({ran:true});
   const msg=await db.message.findFirstOrThrow({where:{externalMessageId:"<"+c.id+"@image-fixture.invalid>"}});
   expect(msg.enquiryId).toBeTruthy();
   if(c.change==="contact")await db.enquiry.update({where:{id:msg.enquiryId!},data:{contactId:unrelated.id}});
   if(c.change==="from"||c.change==="auth"){
    const raw=JSON.parse(msg.rawMeta??"{}");
    const emailHeaders={...raw.emailHeaders,...(c.change==="from"?{From:"different@image-fixture.invalid"}:{"Authentication-Results":"fixture.invalid; dmarc=fail"})};
    await db.message.update({where:{id:msg.id},data:{rawMeta:JSON.stringify({...raw,emailHeaders})}});
   }
   // Known-order control has genuine local OCR and deterministic card corroboration
   // even when image vision is configured. Other known mutations never get there.
   env.AI_PROVIDER=c.id==="text-only-unknown"?"none":"openai";env.AI_API_KEY=c.id==="text-only-unknown"?"":"synthetic-token-never-used";
   stage=c.id+":extract";await runNextJob("unknown-image-fixture",{organizationId:org,types:["EXTRACT_ENQUIRY"]});
   env.AI_PROVIDER="none";env.AI_API_KEY="";
   stage=c.id+":stock";await runNextJob("unknown-image-fixture",{organizationId:org,types:["CHECK_INVENTORY_BATCH"]});
   const row=await db.enquiry.findUniqueOrThrow({where:{id:msg.enquiryId!},include:{items:true,attachments:true}});
   const final=await db.message.findUniqueOrThrow({where:{id:msg.id}});
   const jobs=await queue(row.id);
   stage=c.id+":page";const html=renderToStaticMarkup(await EnquiryDetailPage({params:Promise.resolve({id:row.id}),searchParams:Promise.resolve({tab:"products"})}));
   const passive=html.includes(unknownImageDetail);
   const heldReviews=await db.notification.count({where:{link:"/enquiries/"+row.id,type:"ENQUIRY_REVIEW"}});
   observed.push({ref:c.id,status:row.status,reason:row.reviewReason,attachmentCount:row.attachments.length,heldReviews,queue:jobs,passive,
    classification:final.classification,classificationSource:final.classificationSource,confidence:final.classificationConfidence,
    proof:!!JSON.parse(row.extractedJson??"{}").argusUnknownImageHold,fileStatus:row.attachments.map(f=>({status:f.processingStatus,extraction:f.extractionStatus,metadata:JSON.parse(f.metadataJson??"{}")})),
    items:row.items.length,qty:row.items[0]?.quantity??null,messageStatus:final.processingStatus,transportIncomplete:!!JSON.parse(final.rawMeta??"{}").attachmentFetchIncomplete});
   writeFileSync(path.join(receipt,"unestablished-image-observed.json"),JSON.stringify({head:process.env.ARGUS_INTEGRATION_SHA,observed,failures,transport},null,2));
   if(expectedTables[c.id]){
    // Updated: the CUSTOMER-only image reading hold was removed, so a first-time sender's
    // image goes through the normal AI reading path instead of a local-only read.
    expect(row.reviewReason ?? "").not.toContain("did not send them to AI");
    expect(JSON.parse(row.extractedJson!).firstContactProducts ?? null).toBeNull();
    expect(await db.contact.findUniqueOrThrow({where:{id:row.contactId!},select:{kind:true}})).toEqual({kind:"UNKNOWN"});
    // Local reading can now produce lines and an internal owner review notification; nothing may go to anyone else.
    expect(await db.outboundMessage.count({where:{OR:[{relatedType:{not:"Notification"}},{recipient:{not:"fixture-owner@image-fixture.invalid"}}]}})).toBe(0);
    expect(row.items.map(item=>[item.description,item.quantity])).toEqual(expectedTables[c.id]);
   } else if(["new-priced","new-mixed"].includes(c.id)){
    expect(JSON.parse(row.extractedJson!).firstContactProducts ?? null).toBeNull();expect(html).not.toContain("Locally read products");
   } else if(["first-visual","first-ocr"].includes(c.id)){
    expect((await db.contact.findUniqueOrThrow({where:{id:row.contactId!},select:{kind:true}})).kind).toBe("UNKNOWN");// Updated: no passive "sender not established" hold; the image went through normal reading.
    expect(row.reviewReason).not.toBe(unknownImageTitle);expect(passive).toBe(false);expect(jobs).toContain("ENQUIRY_REVIEW");
    expect(heldReviews).toBe(0);expect(html).not.toContain("Verify the sender before re-reading");expect(html).not.toContain("Review the original request");
    expect(row.attachments[0].sha256).toBe(createHash("sha256").update(card).digest("hex"));
    expect(final.processingStatus).toBe("NEEDS_REVIEW");
    if(c.id==="first-visual"){savedId=row.id;savedMessage=msg.id;}
   } else if(c.id==="known-complete-order"){expect(row.items.map(item=>item.quantity)).toEqual([17]);expect(jobs).toEqual([]);}
   else if(c.id==="text-only-unknown"){expect(final.classification).toBe("RFQ");expect(row.attachments).toEqual([]);expect(passive).toBe(false);}
   else {
    // Updated: an UNKNOWN sender's complete body order is now read into product lines (still held for sender confirmation before sourcing).
    if(c.id==="unknown-complete-order") expect(row.items.map(item=>item.quantity)).toEqual([17]); else expect(row.items).toEqual([]);
    expect(passive).toBe(false);
    if(c.id==="transport-auth-failure"){
     expect(row.reviewReason).toContain("authentication failure");expect(JSON.parse(final.rawMeta??"{}").emailHeaders["Authentication-Results"]).toBe("dkim=fail");
     expect(JSON.parse(row.extractedJson!).firstContactProducts).toBeNull();
    }
    if(c.id!=="unknown-complete-order")expect(jobs).toContain("ENQUIRY_REVIEW");
    if(c.id==="transport-unavailable")expect(JSON.parse(final.rawMeta??"{}").attachmentFetchIncomplete).toBe(true);
   }
  }
  expect(transport).toEqual([503,503]);
  const source=await db.message.findUniqueOrThrow({where:{id:savedMessage}});
  await db.message.update({where:{id:savedMessage},data:{body:source.body+"\nAnother request."}});
  expect(await queue(savedId)).toContain("ENQUIRY_REVIEW");
  await db.message.update({where:{id:savedMessage},data:{body:source.body}});
  // Updated: the case is an ordinary review item now, not a quiet passive hold.
  expect(await queue(savedId)).toContain("ENQUIRY_REVIEW");
  const contact=await db.contact.findFirstOrThrow({where:{email:first}});
  expect(contact.kind).toBe("UNKNOWN");
  await db.contact.update({where:{id:contact.id},data:{kind:"CUSTOMER"}});
  expect(await queue(savedId)).toContain("ENQUIRY_REVIEW");
  expect(await db.enquiry.findUniqueOrThrow({where:{id:savedId},select:{contactId:true}})).toEqual({contactId:contact.id});
  expect(await db.enquiryItem.count({where:{enquiryId:savedId}})).toBe(0);
  await db.contact.update({where:{id:contact.id},data:{kind:"UNKNOWN"}});
  expect(await queue(savedId)).toContain("ENQUIRY_REVIEW");
  expect(await db.sourcingMessage.count()).toBe(0);
  // Updated: first-time UNKNOWN sender images are now sent to the AI reader like a known buyer's.
  // This fenced fixture blocks that provider call, so each attempt is recorded here. Only those
  // reading attempts may appear: never a send, and never a read for an integrity-held case.
  const aiReadCases=new Set(["new-local-png","new-local-jpeg","new-camera-jpeg","new-priced","new-mixed","first-visual","first-ocr","mislabelled-raster"]);
  expect(failures.length).toBeGreaterThan(0);
  for(const f of failures){const [id,phase,target]=f.split(":");expect(aiReadCases.has(id),f).toBe(true);expect(phase,f).toBe("extract");expect(target,f).toMatch(/chat\/completions$/);}
  for(const id of aiReadCases)expect(failures.some(f=>f.startsWith(id+":extract:")),id).toBe(true);
  const counts=async()=>[await db.message.count(),await db.enquiry.count(),await db.enquiryItem.count(),await db.backgroundJob.count()];
  const before=await counts();expect(await syncEmailIntake({trigger:"poll"})).toMatchObject({ok:true});
  expect(await counts()).toEqual(before);
  writeFileSync(path.join(receipt,"unestablished-image-controls.json"),JSON.stringify({before,after:await counts(),outbox:0,external:failures,transport,
    staleBodyAndContactRemainActionable:true,noAutoContactLink:true}));
 });}finally{fetch.mockRestore();vi.unstubAllEnvs();await rawDb.$disconnect();}
},600000);
