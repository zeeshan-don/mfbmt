import sharp from "sharp";
import { passiveCardExceptionDetail, passiveCardExceptionReason } from "../src/lib/workflow/passiveImageIntake";
import { env } from "../src/lib/env";
// Opt-in isolated evaluation; only counts and source hashes are emitted, never raw customer text or addresses.
import {it,expect,vi} from "vitest";import {createHash} from "node:crypto";import {writeFileSync} from "node:fs";import path from "node:path";
import {rawDb,db} from "../src/lib/db";import {runWithTenant} from "../src/lib/tenant";import {saveMailboxConnection} from "../src/lib/email/mailboxes";import {syncEmailIntake} from "../src/lib/email/sync";import {runNextJob} from "../src/lib/workflow/process";import {getOwnerWorkQueue} from "../src/lib/workflow/ownerWorkQueue";import {hasPassiveProductRouting} from "../src/lib/workflow/passiveProductRouting";import {renderToStaticMarkup} from "react-dom/server";import EnquiryDetailPage from "@/app/(app)/enquiries/[id]/page";
vi.mock("@/lib/auth",async(o)=>({...await o<typeof import("@/lib/auth")>(), requirePermission:async()=>({organizationId:"org_mfbmt",organizationTimezone:"Asia/Dubai",role:"OWNER",id:"archived-fixture-viewer"})}));
const sha=(b:string|Buffer)=>createHash("sha256").update(b).digest("hex");
it.skipIf(!process.env.ARGUS_TEST_LOCAL_CARD_OCR)("binds only the named single PNG card in the normal local Gmail intake worker",async()=>{
 const rr=process.env.ARGUS_INTEGRATION_RECEIPT_DIR!, training=process.env.OCR_LANG_PATH;
 if(!rr||!training||process.env.ARGUS_TRANSPORT!=="recording"||new URL(process.env.DATABASE_URL!).hostname!=="127.0.0.1")throw Error("Requires local fenced integration fixture with offline training");
 env.OCR_PROVIDER="auto";env.OCR_LANG_PATH=training;env.OCR_LANGUAGES="eng";
 const title="Hex Bolt M8X18MM SS316 DIN 933";
 const portrait=async (material:string,title:string)=>sharp(Buffer.from(
   '<svg xmlns="http://www.w3.org/2000/svg" width="1750" height="440"><rect width="1750" height="440" fill="#fff"/>'+
   ['Material No. MW123 Material List. '+title,'Description: '+material,'Unit: EA','End of material card.'].map((line,i)=>'<text x="25" y="'+(68+96*i)+'" fill="#000" font-family="Arial" font-size="40">'+line+'</text>').join("")+'</svg>')).png().toBuffer();
 const bytes=await portrait(title,title),alternate=await portrait("Hex Bolt M9X18MM SS316 DIN 933",title);
 const extraVision=process.env.ARGUS_TEST_CARD_VISION_MODE==="true";
 const body="Please quote the following:\nMaterial No: MW123\nDescription: "+title+"\nQty: 17 Nos\nAttachment: item-card.png";
 const file={bytes,sha:sha(bytes),filename:"item-card.png"}, conflict={bytes:alternate,sha:sha(alternate),filename:file.filename};
 const corrupt=Buffer.from("Not a PNG payload; image decoding must fail.");
 const cases=[
  {ref:"positive",body,files:[file]},
  {ref:"positive-configured-vision",body:body.replace("Qty: 17","Qty: 21"),files:[file]},
  {ref:"missing-quantity",body:body.replace("Qty: 17 Nos\n",""),files:[file]},
  {ref:"unknown-companion",body,files:[file,{...conflict,filename:"extra.png"}]},
  {ref:"unmatched-name",body,files:[{...file,filename:"unmatched.png"}]},
  {ref:"spec-conflict",body,files:[conflict]},
  {ref:"corrupt-attachment",body,files:[{filename:file.filename,bytes:corrupt,sha:sha(corrupt)}]},
  {ref:"transport-unavailable",body:body.replace("Qty: 17 Nos\n",""),files:[file,{...conflict,filename:"unavailable.png"}]},
 ].map((c,i)=>({...c,id:"bound-card-"+i,n:i+1}));
 const now=Date.now();let visible=1;const organizationId="org_mfbmt",sales="sales@archive-test.invalid",proc="proc@archive-test.invalid",buyer="known-buyer@archive-test.invalid";const failedRequests:string[]=[];const transportStatuses:number[]=[];
 const mock=vi.spyOn(globalThis,"fetch").mockImplementation(async(x,init)=>{
  const url=new URL(typeof x==="string"||x instanceof URL?x.toString():x.url);const a=new Headers(init?.headers).get("Authorization");const to=a==="Bearer archived-sales"?sales:a==="Bearer archived-proc"?proc:null;
  if(url.origin!=="https://gmail.googleapis.com"||!to||!url.pathname.startsWith("/gmail/v1/users/me/")||(init?.method??"GET")!=="GET"){failedRequests.push(url.hostname);throw Error("No provider access allowed");}
  const p=url.pathname.slice("/gmail/v1/users/me/".length);const available=to===sales?cases.slice(0,visible):[];
  if(p==="profile")return Response.json({emailAddress:to,historyId:String(900+visible)});
  if(p==="history"){const cursor=Number(url.searchParams.get("startHistoryId"));return Response.json({historyId:String(900+visible),
    history:[{id:String(900+visible),messagesAdded:available.filter(c=>900+c.n>cursor).map(c=>({message:{id:c.id,labelIds:["INBOX"]}}))}]});}
  if(p==="messages")return Response.json({messages:available.map(c=>({id:c.id}))});
  const [,id,att,k]=p.split("/");const c=available.find(r=>r.id===id);if(!c)throw Error("Unknown fixture id");
  if(att==="attachments"){
    if(c.ref==="transport-unavailable" && k==="1"){transportStatuses.push(503);return new Response("Fixture attachment service unavailable",{status:503});}
    const f=c.files[Number(k)];return Response.json({size:f.bytes.length,data:f.bytes.toString("base64url")});}
  return Response.json({id:c.id,threadId:"thread-"+c.id,internalDate:String(now+c.n*1000),labelIds:["INBOX"],payload:{mimeType:"multipart/mixed",
     headers:[{name:"From",value:buyer},{name:"To",value:sales},{name:"Subject",value:"Local archived message "+c.n},{name:"Message-ID",value:"<"+id+"@archive-test.invalid>"}],
     parts:[{mimeType:"text/plain",body:{size:Buffer.byteLength(c.body),data:Buffer.from(c.body).toString("base64url")}},...c.files.map((f,i)=>({mimeType:/\.png$/i.test(f.filename)?"image/png":"image/jpeg",filename:f.filename,body:{attachmentId:String(i),size:f.bytes.length}}))]}});
 });
 try{await runWithTenant({organizationId,source:"test"},async()=>{
  await db.contact.create({data:{email:buyer,kind:"CUSTOMER"}});await db.user.create({data:{email:"owner@archive-test.invalid",name:"Fixture",role:"OWNER",passwordHash:"unused"}});
  await db.sourcingPolicy.create({data:{organizationId,outreachEnabled:false,pausedAt:new Date(now),commercialWorkflow:"OWNER_APPROVAL"}});
  for(const [role,address,token] of [["SALES",sales,"archived-sales"],["PROCUREMENT",proc,"archived-proc"]] as const){await saveMailboxConnection({role,provider:"GMAIL",address,status:"CONNECTED",config:{accountEmail:address,googleSubject:"local-"+role,grantedScopes:["https://www.googleapis.com/auth/gmail.readonly"]},secrets:{ACCESS_TOKEN:token,EXPIRES_AT:String(now+3600000)}});}
  const observed:unknown[]=[];
  for(const c of cases){
   visible=c.n;const poll=await syncEmailIntake({trigger:"poll"});
   for(const type of ["INGEST_MESSAGE","EXTRACT_ENQUIRY","CHECK_INVENTORY_BATCH","SOURCING_ENQUIRY"] as const){
    const enableFixtureVision=type==="EXTRACT_ENQUIRY" && (c.ref==="positive-configured-vision" ||
      extraVision && ["missing-quantity","unknown-companion","unmatched-name","spec-conflict"].includes(c.ref));
    env.AI_PROVIDER=enableFixtureVision?"openai":"none";env.AI_API_KEY=enableFixtureVision?"fake-local-fixture":"";
    try { for(let j=0;j<3;j++){const job=await runNextJob("archive-observer",{organizationId,types:[type]});if(!job.ran)break;} }
    finally{env.AI_PROVIDER="none";env.AI_API_KEY="";}
   }
   const msg=await db.message.findFirst({where:{externalMessageId:"<"+c.id+"@archive-test.invalid>"}});const e=msg?.enquiryId?await db.enquiry.findUnique({where:{id:msg.enquiryId}}):null;
   const lines=e?await db.enquiryItem.findMany({where:{enquiryId:e.id,retiredAt:null},orderBy:{lineNo:"asc"}}):[];
   const queue=e?(await getOwnerWorkQueue({limit:120})).items.filter(x=>x.dealKey.includes(e.id)).map(x=>x.kind):[];
   const notes=e?(await db.notification.findMany({where:{link:"/enquiries/"+e.id}})).map(x=>x.type):[];
   let views:string[]=[], rendered="";if(e){const page=await EnquiryDetailPage({params:Promise.resolve({id:e.id}),searchParams:Promise.resolve({tab:"products"})}); const html=renderToStaticMarkup(page);rendered=html;views=[...html.matchAll(/>([^<>]*(?:Review products|Confirm before sourcing|Prepare buyer clarification|Ask the buyer|Confirm product)[^<>]*)</gi)].map(m=>m[1].trim());}
   const att=msg?await db.attachment.findMany({where:{messageId:msg.id},select:{extractionStatus:true,mimeType:true,sizeBytes:true,sha256:true,textExtract:true,metadataJson:true}}):[];
   observed.push({n:c.n,ref:c.ref,sourceSha:sha(c.body),originalAttachments:c.files.map(f=>f.sha),pollOk:poll.ok,attached:att,role:msg?.classification??null,skip:msg?.processingStatus??null,enquiryId:e?.id??null,cardProof:JSON.parse(e?.extractedJson??"{}").procurement?.cardDemandVerification??null,enquiryReviewReason:e?.reviewReason??null,resolution:JSON.parse(e?.extractedJson??"{}").argusImageIntakePending?.resolution??null,
    messageId:msg?.id??null,transportIncomplete:JSON.parse(msg?.rawMeta??"{}")?.attachmentFetchIncomplete===true,reasonVisible:rendered.includes(passiveCardExceptionReason),passive:e?hasPassiveProductRouting(e):null,queue,notes,views,
    rows:lines.map(x=>{const ex=JSON.parse(x.extractedJson||"{}");const ev=ex.procurementEvidence??{};const spec=JSON.parse(x.fastenerSpecJson||"null");return {id:x.id,no:x.lineNo,descriptionSha:sha(x.description),qty:x.quantity,unit:x.unit,rawUnit:ev?.fields?.unit?.value??ev.unit??null,ownSourceHash:typeof ev.description==="string"?sha(ev.description):null,review:x.reviewStatus,stock:x.inventoryStatus,flags:ex.rowReview?.flags??null,source:x.sourceKey,issue:ex.procurementIssues??null,diameter:spec?.diameter??null,length:spec?.lengthMm??null,pitch:spec?.pitchMm??null};})});
   writeFileSync(path.join(rr,"single-card-observed.json"),JSON.stringify({sha:process.env.ARGUS_INTEGRATION_SHA,shape:"generated image bytes / synthetic known buyer envelope / no external providers",visionSimulatedForExceptions:extraVision,cases:observed,external:failedRequests},null,2));
  }
  expect(observed).toHaveLength(8);
  const replay=observed as {ref:string;rows:{qty:number;unit:string;rawUnit:string;source:string;descriptionSha:string;stock:string}[];cardProof:unknown;queue:unknown[];views:unknown[];notes:unknown[];messageId:string;enquiryId:string;resolution:string|null;
    enquiryReviewReason:string;reasonVisible:boolean;transportIncomplete:boolean}[];
  const [one,two,...rest]=replay;
  for(const [row,qty] of [[one,17],[two,21]] as const){
   expect(row.cardProof).toMatchObject({filename:file.filename,sha256:file.sha,materialNumber:"MW123",amountSourceLine:4});
   expect(row.rows).toHaveLength(1);expect(row.rows[0]).toMatchObject({qty,unit:"pcs",rawUnit:"Nos",descriptionSha:sha(title)});
   expect(row.rows[0].stock).not.toBe("UNCHECKED");
   expect(row.queue).toEqual([]);expect(row.views).toEqual([]);expect(row.notes).toEqual([]);
  }
  const reasons=new Map([["missing-quantity","ORDER_QUANTITY_NOT_STATED"],["unknown-companion","ADDITIONAL_CARD_UNASSIGNED"],["unmatched-name","NAMED_CARD_NOT_MATCHED"],["spec-conflict","CARD_DETAILS_CONFLICT"]]);
  for(const rejected of rest) {
   expect(rejected.cardProof).toBeNull();expect(rejected.rows).toEqual([]);
   if(["corrupt-attachment","transport-unavailable"].includes(rejected.ref)){
    expect(rejected.resolution).toBeNull();expect(rejected.enquiryReviewReason).not.toBe(passiveCardExceptionReason);expect(rejected.queue).toContain("ENQUIRY_REVIEW");
    if(rejected.ref==="transport-unavailable"){
     expect(rejected.transportIncomplete).toBe(true);
     expect(rejected.enquiryReviewReason).toMatch(/did not supply the complete attachment set/);
    }
    continue;
   }
   expect(rejected.enquiryReviewReason).toBe(passiveCardExceptionReason);expect(rejected.resolution).toBe(reasons.get(rejected.ref));expect(rejected.reasonVisible).toBe(true);
   expect(rejected.queue).toEqual([]);expect(rejected.views).toEqual([]);expect(rejected.notes).toEqual([]);
  }
  const missing=rest[0];
  const enqueueVisible=async()=> (await getOwnerWorkQueue({limit:120})).items.some(x=>x.dealKey.includes(missing.enquiryId)&&x.kind==="ENQUIRY_REVIEW");
  const source=await db.message.findUniqueOrThrow({where:{id:missing.messageId}});
  const card=await db.attachment.findFirstOrThrow({where:{messageId:source.id}});
  const page=await EnquiryDetailPage({params:Promise.resolve({id:missing.enquiryId}),searchParams:Promise.resolve({tab:"products"})});
  expect(renderToStaticMarkup(page)).toContain(passiveCardExceptionDetail("ORDER_QUANTITY_NOT_STATED").split(". ")[0]);
  await db.message.update({where:{id:source.id},data:{body:source.body+"\nQuantity: 99 Nos"}});
  expect(await enqueueVisible()).toBe(true);
  await db.message.update({where:{id:source.id},data:{body:source.body}});
  expect(await enqueueVisible()).toBe(false);
  await db.attachment.update({where:{id:card.id},data:{textExtract:"An updated OCR result"}});
  expect(await enqueueVisible()).toBe(true);
  await db.attachment.update({where:{id:card.id},data:{textExtract:card.textExtract}});
  expect(await enqueueVisible()).toBe(false);
  await db.attachment.update({where:{id:card.id},data:{processingStatus:"FAILED"}});
  expect(await enqueueVisible()).toBe(true);
  await db.attachment.update({where:{id:card.id},data:{processingStatus:card.processingStatus}});
  expect(await enqueueVisible()).toBe(false);
  writeFileSync(path.join(rr,"single-card-invalidation.json"),JSON.stringify({bodyAlteredRestoresReview:true,ocrTextAlteredRestoresReview:true,operationalFailureRestoresReview:true,restoredEvidenceDefersAgain:true}));
  expect(await db.sourcingMessage.count()).toBe(0);
  expect(transportStatuses).toEqual([503,503]);
  writeFileSync(path.join(rr,"single-card-transport.json"),JSON.stringify({attachmentServiceResponseCodes:transportStatuses,remainedActionable:true}));
  const before=[await db.message.count(),await db.enquiry.count(),await db.enquiryItem.count(),await db.backgroundJob.count()];const dup=await syncEmailIntake({trigger:"poll"});const after=[await db.message.count(),await db.enquiry.count(),await db.enquiryItem.count(),await db.backgroundJob.count()];writeFileSync(path.join(rr,"single-card-duplicate.json"),JSON.stringify({before,after,duplicatePollOk:dup.ok,ledger:await db.sourcingMessage.count(),external:failedRequests},null,2));expect(dup.ok).toBe(true);expect(after).toEqual(before);expect(failedRequests).toEqual([]);
 });}finally{mock.mockRestore();await rawDb.$disconnect();}
},600000);
