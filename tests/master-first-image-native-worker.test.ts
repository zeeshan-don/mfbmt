import {createHash} from "node:crypto";
import {writeFileSync} from "node:fs";
import {join,dirname} from "node:path";
import sharp from "sharp";
import {expect,it,vi} from "vitest";
import {db} from "../src/lib/db";
import {env} from "../src/lib/env";
import {saveMailboxConnection} from "../src/lib/email/mailboxes";
import {syncEmailIntake} from "../src/lib/email/sync";
import {runWithTenant} from "../src/lib/tenant";
import {runNextJob} from "../src/lib/workflow/process";
import {getOwnerWorkQueue} from "../src/lib/workflow/ownerWorkQueue";
import { assertIsolatedTestEnvironment } from "./acceptance/isolated-environment";
import {deriveIntakePolicy} from "../src/lib/procurement/defaultIntakePolicy";
import {ingestInboundMessage} from "../src/lib/workflow/enquiry";
import {seedPreCutoverClassifiedEnquiryForRegression} from "./fixtures/preCutoverClassifiedEnquiry";
import {recordingNativeWaPlanner} from "./fixtures/nativeWaRecording";
const expected=[["Copper Pipe Clamp",34,"PCS"],["Rubber Flat Washer",72,"PCS"]] as const;
it.runIf(process.env.ARGUS_QA_NEW_IMAGE==="1")("reads two quantities present only in an independent first-contact JPEG; no identity upgrade, commercial send or duplicate",async()=>{
 assertIsolatedTestEnvironment();expect(process.env.ARGUS_TRANSPORT).toBe("recording");
 const dir=process.env.ARGUS_INTEGRATION_RECEIPT_DIR,lang=process.env.ARGUS_LOCAL_TABLE_OCR_DATA;
 if(!dir||!lang)throw Error("Local receipt directory and OCR assets required");
 const now=Date.now(),auth="first@new-industrial.test",sales="sales@qa.test",proc="proc@qa.test",mid="<qa-first-image-01@new-industrial.test>",name="order-sheet.jpg";
 const body="Dear team,\nPlease quote the attached image.";
 let phase:"held"|"native"|"replay"="held";const nativeAddress="fresh@new-industrial.test",nativeMid="<qa-current-image-02@new-industrial.test>";
 // The e-mail deliberately contains neither product names nor numbers. An exact pass requires reading the pixels.
 const svg='<svg xmlns="http://www.w3.org/2000/svg" width="680" height="210"><rect width="680" height="210" fill="#fff"/><g fill="#111" font-family="Arial" font-size="20">'+
  [["Line","Description","Qty","Unit"],["1","Copper Pipe Clamp","34","PCS"],["2","Rubber Flat Washer","72","PCS"]].map((row,i)=>'<text y="'+(40+i*60)+'">'+row.map((v,j)=>'<tspan x="'+[22,98,528,605][j]+'">'+v+'</tspan>').join("")+"</text>").join("")+"</g></svg>";
 const bytes=await sharp(Buffer.from(svg)).jpeg({quality:96,chromaSubsampling:"4:4:4"}).toBuffer(),h=createHash("sha256").update(bytes).digest("hex");
 const unsimulated:string[]=[];const original={ocr:env.OCR_PROVIDER,lang:env.OCR_LANG_PATH};
 env.OCR_PROVIDER="auto";env.OCR_LANG_PATH=dirname(lang);vi.stubEnv("ARGUS_ORDERED_TABLE_OCR","true");
 const mock=vi.spyOn(globalThis,"fetch").mockImplementation(async(x,init)=>{
  const u=new URL(typeof x==="string"||x instanceof URL?x.toString():x.url),tok=new Headers(init?.headers).get("Authorization");
  const box=tok==="Bearer im-sales"?sales:tok==="Bearer im-proc"?proc:null,p=u.pathname.replace(/^\/gmail\/v1\/users\/me\//,"");
  if(u.origin==="https://gmail.googleapis.com"&&box&&(init?.method??"GET")==="GET"){
   if(p==="profile")return Response.json({emailAddress:box,historyId:phase==="held"?"107":"108"});
   if(p==="messages")return Response.json({messages:box===sales&&phase!=="replay"?[{id:phase==="held"?"image-01":"image-02"}]:[]});
   if(p==="history")return Response.json({historyId:phase==="held"?"107":"108",history:box===sales&&phase==="native"?[{id:"108",messagesAdded:[{message:{id:"image-02",threadId:"image-qa-02"}}]}]:[]});
   if(/^messages\/image-0[12]\/attachments\/a$/.test(p)&&box===sales)return Response.json({size:bytes.length,data:bytes.toString("base64url")});
   if(/^messages\/image-0[12]$/.test(p)&&box===sales){const fresh=p.endsWith("02");return Response.json({id:fresh?"image-02":"image-01",threadId:fresh?"image-qa-02":"image-qa-01",internalDate:String(now+(fresh?1:0)),labelIds:["INBOX"],payload:{mimeType:"multipart/mixed",headers:[
    {name:"From",value:fresh?nativeAddress:auth},{name:"To",value:sales},{name:"Subject",value:"Request for quotation"},{name:"Message-ID",value:fresh?nativeMid:mid},
    {name:"Authentication-Results",value:"mx.google.com; dkim=pass header.d=new-industrial.test; dmarc=pass header.from=new-industrial.test"}],
    parts:[{mimeType:"text/plain",body:{size:Buffer.byteLength(body),data:Buffer.from(body).toString("base64url")}},{mimeType:"image/jpeg",filename:name,body:{attachmentId:"a",size:bytes.length}}]}}); }
  }
  unsimulated.push(u.origin+":"+p);throw Error("Unknown test boundary");
 });
 try{await runWithTenant({organizationId:"org_mfbmt",source:"test"},async()=>{
  expect(await db.contact.findFirst({where:{email:auth}})).toBeNull();
  await db.sourcingPolicy.create({data:{organizationId:"org_mfbmt",outreachEnabled:false,commercialWorkflow:"OWNER_APPROVAL"}});
  for(const [role,address,token] of [["SALES",sales,"im-sales"],["PROCUREMENT",proc,"im-proc"]] as const)
   await saveMailboxConnection({role,provider:"GMAIL",address,status:"CONNECTED",config:{accountEmail:address,googleSubject:role+"-im",grantedScopes:["https://www.googleapis.com/auth/gmail.readonly"]},secrets:{ACCESS_TOKEN:token,EXPIRES_AT:String(now+3600000)}});
  // A genuinely new provider arrival without explicit native processor consent must
  // stay retained without an invented old owner, product rows or commercial work.
  expect(await syncEmailIntake({trigger:"poll"})).toMatchObject({ok:true,processed:1,failed:0});
  expect(await runNextJob("qa-held-image",{organizationId:"org_mfbmt",types:["INGEST_MESSAGE"]})).toMatchObject({outcome:"completed"});
  const held=await db.message.findFirstOrThrow({where:{externalMessageId:mid}});
  expect(held).toMatchObject({enquiryId:null,processingStatus:"NEEDS_REVIEW"});
  expect(held.classification).toBeNull();expect(await db.enquiry.count()).toBe(0);
  expect(await db.enquiryItem.count()).toBe(0);expect(await db.outboundMessage.count()).toBe(0);

  // Separate synthetic pre-cutover source. Preserve the old original and
  // already classified case, but the retired OCR executor cannot create new
  // rows or owner/financial side effects. The genuine current JPEG positive
  // below still independently reads the very same pixels through native V2.
  const oldAddress="archive@new-industrial.test";
  const archived=await ingestInboundMessage({channel:"EMAIL",externalMessageId:"archive-image-before-cutover",from:oldAddress,to:sales,subject:"Request for quotation",body,attachments:[{filename:name,buffer:bytes}]});
  const oldId=await seedPreCutoverClassifiedEnquiryForRegression("org_mfbmt",archived.messageId,"previously-classified");
  const oldBefore=await db.enquiry.findUniqueOrThrow({where:{id:oldId},include:{items:true,attachments:true}}),oldSource=await db.message.findUniqueOrThrow({where:{id:archived.messageId}});
  const priorOwner=(await getOwnerWorkQueue({limit:100})).items.filter(i=>i.dealKey.includes(oldId)).map(i=>i.kind);
  const archivedJob=await runNextJob("qa-archived-owner",{organizationId:"org_mfbmt",types:["EXTRACT_ENQUIRY"]});expect(archivedJob).toMatchObject({outcome:"parked"});
  const old=await db.enquiry.findUniqueOrThrow({where:{id:oldId},include:{items:true,attachments:true}});
  const oldBuyer=await db.contact.findFirstOrThrow({where:{email:oldAddress}});
  const oldOwner=(await getOwnerWorkQueue({limit:100})).items.filter(i=>i.dealKey.includes(old.id)).map(i=>i.kind);
  expect(oldBuyer.kind).toBe("UNKNOWN");expect(oldOwner).toEqual(priorOwner);
  expect(old.items).toEqual(oldBefore.items);expect(old.items).toHaveLength(0);expect(old.extractedJson).toBe(oldBefore.extractedJson);expect(old.status).toBe(oldBefore.status);
  expect(old.attachments).toHaveLength(1);expect(old.attachments[0]).toMatchObject({sha256:h,filename:name,sizeBytes:bytes.length,storagePath:oldBefore.attachments[0].storagePath});
  const {readAttachment}=await import("../src/lib/storage");expect(await readAttachment(old.attachments[0].storagePath)).toEqual(bytes);
  expect(await db.message.findUniqueOrThrow({where:{id:oldSource.id}})).toMatchObject({enquiryId:oldId,body:oldSource.body,bodyHash:oldSource.bodyHash,classification:oldSource.classification});
  expect(await db.appSetting.count({where:{key:"procurement.case.v2:"+oldId}})).toBe(0);
  expect(await db.outboundMessage.count()+await db.customerQuotation.count()+await db.purchaseOrder.count()).toBe(0);

  // A separate freshly authenticated Gmail message under recorded source scope,
  // no customer identity promotion, source-specific grant and actual local OCR.
  const policy=deriveIntakePolicy({sales,procurement:proc,whatsapp:null,caseCalls:24,monthlyAed:50,research:false,outreach:false})!;
  await db.appSetting.create({data:{organizationId:"org_mfbmt",key:"procurement.agent.v1",value:JSON.stringify(policy)}});
  // Consume the old fixture's otherwise queued historical ingress job first.
  await runNextJob("qa-archive-ingest",{organizationId:"org_mfbmt",types:["INGEST_MESSAGE"]});
  phase="native";
  const model=recordingNativeWaPlanner(new Map([[body,{body,disposition:"DEMAND",rows:expected.map(([description,q,unitText],i)=>({sourceLine:i+1,description,quantityText:String(q),unitText}))}]]),(input,init)=>mock.getMockImplementation()!(input,init));
  try{
    vi.stubEnv("ARGUS_LOCAL_TABLE_OCR_DATA",lang!);
    expect(await syncEmailIntake({trigger:"poll"})).toMatchObject({ok:true,processed:1,failed:0});
    expect(await runNextJob("qa-new-image",{organizationId:"org_mfbmt",types:["INGEST_MESSAGE"]})).toMatchObject({outcome:"completed"});
    await model.run("org_mfbmt");
    const m=await db.message.findFirstOrThrow({where:{externalMessageId:nativeMid}}),e=await db.enquiry.findUniqueOrThrow({where:{id:m.enquiryId!},include:{items:{orderBy:{lineNo:"asc"}},attachments:true}});
    const buyer=await db.contact.findFirstOrThrow({where:{email:nativeAddress}}),owner=(await getOwnerWorkQueue({limit:100})).items.filter(i=>i.dealKey.includes(e.id)).map(i=>i.kind);
    const counts=()=>Promise.all([db.enquiry.count(),db.enquiryItem.count(),db.attachment.count(),db.outboundMessage.count(),db.customerQuotation.count(),db.purchaseOrder.count()]);
    const before=await counts();phase="replay";await syncEmailIntake({trigger:"poll"});const after=await counts();
    const record={pin:process.env.ARGUS_INTEGRATION_SHA,sha256:h,heldMessage:held.id,archivedCase:old.id,archivedOwnerReview:oldOwner,archivedJob:archivedJob.outcome,archivedSourcePreserved:true,classification:m.classification,contactKind:buyer.kind,owner,normalRows:e.items.map(x=>({description:x.description,quantity:x.quantity,unit:x.unit})),modelFixtureTrace:model.trace,before,after,unsafeHttpRequests:unsimulated,elapsedMs:Date.now()-now};
    writeFileSync(join(dir,"independent-first-image.json"),JSON.stringify(record,null,2));
    expect(m.body).toBe(body);expect(e.attachments).toHaveLength(1);expect(e.attachments[0]).toMatchObject({sha256:h,filename:name,sizeBytes:bytes.length});
    expect(buyer.kind).toBe("UNKNOWN");expect(unsimulated).toEqual([]);expect(owner).toEqual([]);expect(before).toEqual(after);expect(before.slice(3)).toEqual([0,0,0]);
    expect(e.items.map(r=>[r.description,r.quantity,r.unit?.toUpperCase()])).toEqual(expected);
    expect(e.items.every(x=>x.inventoryCheckedAt&&JSON.parse(x.extractedJson??"{}").raster?.sha256===h)).toBe(true);
    expect((await db.message.findUniqueOrThrow({where:{id:held.id}})).enquiryId).toBeNull();
  }finally{model.restore();}
 });}finally{mock.mockRestore();vi.unstubAllEnvs();env.OCR_PROVIDER=original.ocr;env.OCR_LANG_PATH=original.lang}
},120000);
