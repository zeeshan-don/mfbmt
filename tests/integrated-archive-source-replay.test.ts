// Opt-in isolated evaluation; only counts and source hashes are emitted, never raw customer text or addresses.
import {it,expect,vi} from "vitest";import {createHash} from "node:crypto";import {readFileSync,writeFileSync} from "node:fs";import path from "node:path";
import {rawDb,db} from "../src/lib/db";import {runWithTenant} from "../src/lib/tenant";import {saveMailboxConnection} from "../src/lib/email/mailboxes";import {syncEmailIntake} from "../src/lib/email/sync";import {runNextJob} from "../src/lib/workflow/process";import {getOwnerWorkQueue} from "../src/lib/workflow/ownerWorkQueue";import {hasPassiveProductRouting} from "../src/lib/workflow/passiveProductRouting";import {renderToStaticMarkup} from "react-dom/server";import EnquiryDetailPage from "@/app/(app)/enquiries/[id]/page";
vi.mock("@/lib/auth",async(o)=>({...await o<typeof import("@/lib/auth")>(), requirePermission:async()=>({organizationId:"org_mfbmt",organizationTimezone:"Asia/Dubai",role:"OWNER",id:"archived-fixture-viewer"})}));
const sha=(b:string|Buffer)=>createHash("sha256").update(b).digest("hex");
type RecordRow={ref:string;originalText:string;attachmentRefs:string[]};
type FileRow={url:string;bytes:number;sha256:string;originalName:string;relativePath:string};
it.skipIf(!process.env.ARGUS_ARCHIVED_FIXTURE_ROOT)("observes a retained snapshot corpus in local synthetic Gmail, never rebadging it as original MIME",async()=>{
 const root=path.resolve(process.env.ARGUS_ARCHIVED_FIXTURE_ROOT!); const rr=process.env.ARGUS_INTEGRATION_RECEIPT_DIR!;
 if(!rr||process.env.ARGUS_TRANSPORT!=="recording"||new URL(process.env.DATABASE_URL!).hostname!=="127.0.0.1")throw Error("Requires local integration fixture");
 const docs=(JSON.parse(readFileSync(path.join(root,"hamza-visible-enquiries.json"),"utf8").replace(/^\uFEFF/,"")) as {records:RecordRow[]}).records;
 const manifest=(JSON.parse(readFileSync(path.join(root,"hamza-attachment-manifest.json"),"utf8").replace(/^\uFEFF/,"")) as {attachments:FileRow[]}).attachments;
 const refs=(process.env.ARGUS_ARCHIVED_CASE_REFS??"").split(",").map(s=>s.trim());if(refs.some(s=>!/^\d{4}$/.test(s))||refs.length>16)throw Error("Expected bounded list of archive references.");
 const cases=refs.map((code,i)=>{const match=docs.filter(x=>x.ref.endsWith("-"+code));if(match.length!==1)throw Error("No single source result");const row=match[0];const files=row.attachmentRefs.map(u=>{
 const m=manifest.find(x=>x.url===u)!;if(!m)throw Error("Absent original attachment record");const p=path.resolve(root,m.relativePath);if(!p.startsWith(path.join(root,"original-attachments")+path.sep))throw Error("Outside attachment scope");const bytes=readFileSync(p);if(bytes.length!==m.bytes||sha(bytes)!==m.sha256.toLowerCase())throw Error("Attachment evidence mismatch");return {sha:sha(bytes),bytes,filename:m.originalName};});return {n:i+1,ref:code,id:"archive-case-"+code,body:row.originalText,files};});
 const now=Date.now();let visible=1;const organizationId="org_mfbmt",sales="sales@archive-test.invalid",proc="proc@archive-test.invalid",buyer="known-buyer@archive-test.invalid";const failedRequests:string[]=[];
 const mock=vi.spyOn(globalThis,"fetch").mockImplementation(async(x,init)=>{
  const url=new URL(typeof x==="string"||x instanceof URL?x.toString():x.url);const a=new Headers(init?.headers).get("Authorization");const to=a==="Bearer archived-sales"?sales:a==="Bearer archived-proc"?proc:null;
  if(url.origin!=="https://gmail.googleapis.com"||!to||!url.pathname.startsWith("/gmail/v1/users/me/")||(init?.method??"GET")!=="GET"){failedRequests.push(url.hostname);throw Error("No provider access allowed");}
  const p=url.pathname.slice("/gmail/v1/users/me/".length);const available=to===sales?cases.slice(0,visible):[];
  if(p==="profile")return Response.json({emailAddress:to,historyId:String(900+visible)});
  if(p==="history")return Response.json({historyId:String(900+visible),history:[{id:String(900+visible),messagesAdded:available.map(c=>({message:{id:c.id,labelIds:["INBOX"]}}))}]});
  if(p==="messages")return Response.json({messages:available.map(c=>({id:c.id}))});
  const [,id,att,k]=p.split("/");const c=available.find(r=>r.id===id);if(!c)throw Error("Unknown fixture id");
  if(att==="attachments"){const f=c.files[Number(k)];return Response.json({size:f.bytes.length,data:f.bytes.toString("base64url")});}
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
   for(const type of ["INGEST_MESSAGE","EXTRACT_ENQUIRY","CHECK_INVENTORY_BATCH","SOURCING_ENQUIRY"] as const)for(let j=0;j<3;j++){const job=await runNextJob("archive-observer",{organizationId,types:[type]});if(!job.ran)break;}
   const msg=await db.message.findFirst({where:{externalMessageId:"<"+c.id+"@archive-test.invalid>"}});const e=msg?.enquiryId?await db.enquiry.findUnique({where:{id:msg.enquiryId}}):null;
   const lines=e?await db.enquiryItem.findMany({where:{enquiryId:e.id,retiredAt:null},orderBy:{lineNo:"asc"}}):[];
   const queue=e?(await getOwnerWorkQueue({limit:120})).items.filter(x=>x.dealKey.includes(e.id)).map(x=>x.kind):[];
   const notes=e?(await db.notification.findMany({where:{link:"/enquiries/"+e.id}})).map(x=>x.type):[];
   let views:string[]=[];if(e){const page=await EnquiryDetailPage({params:Promise.resolve({id:e.id}),searchParams:Promise.resolve({tab:"products"})}); const html=renderToStaticMarkup(page);views=[...html.matchAll(/>([^<>]*(?:Review products|Confirm before sourcing|Prepare buyer clarification|Ask the buyer|Confirm product)[^<>]*)</gi)].map(m=>m[1].trim());}
   const att=msg?await db.attachment.findMany({where:{messageId:msg.id},select:{extractionStatus:true,mimeType:true,sizeBytes:true,sha256:true}}):[];
   observed.push({n:c.n,ref:c.ref,sourceSha:sha(c.body),originalAttachments:c.files.map(f=>f.sha),pollOk:poll.ok,attached:att,role:msg?.classification??null,skip:msg?.processingStatus??null,enquiryId:e?.id??null,passive:e?hasPassiveProductRouting(e):null,queue,notes,views,
    rows:lines.map(x=>{const ex=JSON.parse(x.extractedJson||"{}");const ev=ex.procurementEvidence??{};const spec=JSON.parse(x.fastenerSpecJson||"null");return {id:x.id,no:x.lineNo,descriptionSha:sha(x.description),qty:x.quantity,unit:x.unit,rawUnit:ev?.fields?.unit?.value??ev.unit??null,ownSourceHash:typeof ev.description==="string"?sha(ev.description):null,review:x.reviewStatus,stock:x.inventoryStatus,flags:ex.rowReview?.flags??null,source:x.sourceKey,issue:ex.procurementIssues??null,diameter:spec?.diameter??null,length:spec?.lengthMm??null,pitch:spec?.pitchMm??null};})});
   writeFileSync(path.join(rr,"archive-observed.json"),JSON.stringify({sha:process.env.ARGUS_INTEGRATION_SHA,shape:"archived body and original file bytes / synthetic known buyer envelope / providers off",cases:observed,external:failedRequests},null,2));
  }
  const before=[await db.message.count(),await db.enquiry.count(),await db.enquiryItem.count(),await db.backgroundJob.count()];const dup=await syncEmailIntake({trigger:"poll"});const after=[await db.message.count(),await db.enquiry.count(),await db.enquiryItem.count(),await db.backgroundJob.count()];writeFileSync(path.join(rr,"archive-duplicate.json"),JSON.stringify({before,after,duplicatePollOk:dup.ok,ledger:await db.sourcingMessage.count(),external:failedRequests},null,2));expect(dup.ok).toBe(true);expect(after).toEqual(before);expect(failedRequests).toEqual([]);
 });}finally{mock.mockRestore();await rawDb.$disconnect();}
},600000);
