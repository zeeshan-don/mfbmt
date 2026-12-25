import {createHash,createHmac,randomUUID} from "node:crypto";
import {writeFileSync} from "node:fs";
import path from "node:path";
import sharp from "sharp";
import {expect,it,vi} from "vitest";
import {POST} from "../src/app/api/webhooks/whatsapp/route";
import {env} from "../src/lib/env";
import {db,rawDb} from "../src/lib/db";
import {saveIntegration} from "../src/lib/integrations/store";
import {readAttachment} from "../src/lib/storage";
import {runWithTenant} from "../src/lib/tenant";
import {activeEnquiryRows} from "../src/lib/commercial/overview";
import {getOwnerWorkQueue} from "../src/lib/workflow/ownerWorkQueue";
import {runNextJob} from "../src/lib/workflow/process";
import {authorizedNativeWhatsAppFixture,recordingNativeWaPlanner} from "./fixtures/nativeWaRecording";
import {caseRequestSource} from "../src/lib/procurement/responsesAgent";

const phone="12025550106", accountA="100000000000071",accountB="100000000000072",business="100000000000079";
const providerMedia="100000005071088";
const requestId="wamid.fixture.native.media.1";
const caption="Dear team,\nPlease quote the attached image.";
const fixtures=[["Bronze Gate Valve DN50",26],["Steel Bearing 6210",40]] as const;
const imgRow=(vals:string[],y:number)=>vals.map((v,i)=>'<text x="'+[24,98,505,581][i]+'" y="'+y+'">'+v+'</text>').join("");
const picture=()=>sharp(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="660" height="220">'+
 '<rect width="660" height="220" fill="white"/><g font-family="Arial" font-size="19" fill="#151515">'+
 imgRow(["Line","Description","Qty","Unit"],42)+fixtures.map(([p,q],i)=>imgRow([String(i+1),p,String(q),"PCS"],101+i*58)).join("")+'</g></svg>')).png().toBuffer();
it.skipIf(process.env.ARGUS_TEST_WHATSAPP_MEDIA!=="1")("keeps a native first-time WhatsApp buyer image bound to the original tenant through worker handoff and duplicate webhook delivery",async()=>{
 const dir=process.env.ARGUS_INTEGRATION_RECEIPT_DIR;
 if(!dir||process.env.ARGUS_TRANSPORT!=="recording"||new URL(process.env.DATABASE_URL!).hostname!=="127.0.0.1")throw Error("Isolated fenced DB required");
 const original=await picture(),sum=createHash("sha256").update(original).digest("hex"),declared=Buffer.from(sum,"hex").toString("base64");
 const now=Math.floor(Date.now()/1000)-20;
 const prior={META_APP_SECRET:env.META_APP_SECRET,OCR_PROVIDER:env.OCR_PROVIDER,OCR_LANG_PATH:env.OCR_LANG_PATH,OCR_LANGUAGES:env.OCR_LANGUAGES,AI_PROVIDER:env.AI_PROVIDER,AI_API_KEY:env.AI_API_KEY,AI_FOR_UNKNOWN_SENDERS:env.AI_FOR_UNKNOWN_SENDERS};
 const secret="local-whatsapp-only-"+randomUUID();
 Object.assign(env,{META_APP_SECRET:secret,OCR_PROVIDER:"auto",OCR_LANG_PATH:process.cwd(),OCR_LANGUAGES:"eng",AI_PROVIDER:"openai",AI_API_KEY:"fake-never-contact-a-provider",AI_FOR_UNKNOWN_SENDERS:"true"});
 const attempts:string[]=[],fetches:string[]=[];
 const mediaMeta="https://graph.facebook.com/"+env.META_GRAPH_API_VERSION+"/"+providerMedia,mediaURL="https://lookaside.fbsbx.com/whatsapp_business/attachments?mid="+providerMedia;
 const stub=vi.spyOn(globalThis,"fetch").mockImplementation(async(input,init)=>{
   const u=typeof input==="string"?input:input instanceof URL?input.href:input.url;
   if(new Headers(init?.headers).get("Authorization")!=="Bearer tenant-b-media-test"||(init?.method??"GET")!=="GET"){
     attempts.push(new URL(u).hostname);throw Error("Only local fake media reads are authorised");
   }
   if(u===mediaMeta){fetches.push("metadata");return Response.json({id:providerMedia,url:mediaURL,mime_type:"image/png",sha256:declared,file_size:original.length});}
   if(u===mediaURL){fetches.push("bytes");return new Response(Uint8Array.from(original),{headers:{"Content-Type":"image/png","Content-Length":String(original.length)}});}
   attempts.push(new URL(u).hostname);throw Error("Unrecognised provider request");
 });
 const planner=recordingNativeWaPlanner(new Map([[caption,{body:caption,disposition:"DEMAND",rows:fixtures.map(([description,q],i)=>({sourceLine:i+1,description,quantityText:String(q),unitText:"PCS"}))}]]),(input,init)=>stub.getMockImplementation()!(input,init));
 vi.stubEnv("ARGUS_LOCAL_TABLE_OCR_DATA",path.resolve("eng.traineddata"));
 const tenant=(organizationId:string)=>({organizationId,source:"test" as const});
 const setup=async(label:string,num:string,known:boolean)=>{
  const org=await rawDb.organization.create({data:{name:"Media "+label,slug:"fixture-media-"+label+"-"+randomUUID(),country:"AE",inventoryMode:"STOCK_FIRST"}});
  await runWithTenant(tenant(org.id),async()=>{
   await saveIntegration({key:"WHATSAPP",status:"CONNECTED",config:{source:"SYNTHETIC_QA"},secrets:{ACCESS_TOKEN:"tenant-"+label+"-media-test",PHONE_NUMBER_ID:num,WABA_ID:business}});
   await authorizedNativeWhatsAppFixture(org.id,num);
   if(known)await db.contact.create({data:{phone:"+"+phone,kind:"CUSTOMER",name:"Account A buyer"}});
  });
  return org.id;
 };
 const raw=JSON.stringify({object:"whatsapp_business_account",entry:[{id:business,changes:[{field:"messages",value:{
   messaging_product:"whatsapp",metadata:{display_phone_number:"+1 202 555 0113",phone_number_id:accountB},
   contacts:[{wa_id:phone,profile:{name:"First-time account B buyer"}}],
   messages:[{id:requestId,from:phone,type:"image",timestamp:String(now),image:{id:providerMedia,mime_type:"image/png",sha256:declared,caption}}],
 }}]}]});
 const deliver=async()=>{
  const response=await POST(new Request("http://127.0.0.1/api/webhooks/whatsapp",{method:"POST",body:raw,
   headers:{"content-type":"application/json","x-hub-signature-256":"sha256="+createHmac("sha256",secret).update(raw).digest("hex")}}));
  expect(response.status).toBe(200);return response.json();
 };
 try{
  const A=await setup("a",accountA,true),B=await setup("b",accountB,false);
  expect(await deliver()).toMatchObject({processed:[{id:requestId,outcome:"accepted",organizationId:B}]});
  expect(await deliver()).toMatchObject({processed:[{id:requestId,outcome:"duplicate"}]});
  const pre=await runWithTenant(tenant(B),async()=>{
   const m=await db.message.findFirstOrThrow({where:{externalMessageId:requestId}});
   return {id:m.id,role:m.toPhoneNumberId,text:m.body,from:m.fromAddress,
    refs:JSON.parse(m.rawMeta??"{}").pendingMedia,files:await db.attachment.count({where:{messageId:m.id}})};
  });
  expect(pre).toMatchObject({text:caption,role:accountB,from:"+"+phone,refs:[{id:providerMedia,sha256:declared,mimeType:"image/png"}],files:0});
  expect(fetches).toEqual([]);
  const ingested=await runNextJob("media-receipt-worker-replacement",{organizationId:B,types:["INGEST_MESSAGE"]});
  const extracted=await runNextJob("media-extract-worker-replacement",{organizationId:B,types:["EXTRACT_ENQUIRY"]});
  const snapshot=()=>runWithTenant(tenant(B),async()=>{
   const m=await db.message.findUniqueOrThrow({where:{id:pre.id}});
   const enquiry=await db.enquiry.findUniqueOrThrow({where:{id:m.enquiryId!},include:{attachments:true,items:{where:{retiredAt:null},orderBy:{lineNo:"asc"}}}});
   const [file]=enquiry.attachments;
   const persisted=file?await readAttachment(file.storagePath):null;
   const c=await db.contact.findUniqueOrThrow({where:{id:enquiry.contactId!}});
   return {enquiry:enquiry.id,message:m.id,role:m.toPhoneNumberId,status:m.processingStatus,reason:enquiry.reviewReason,intent:m.classification,
    contact:{id:c.id,kind:c.kind},nativeReceipt:JSON.parse(m.rawMeta??"{}").whatsappNativeImageReceipt,files:enquiry.attachments.map(f=>({id:f.id,m:f.messageId,e:f.enquiryId,digest:f.sha256,size:f.sizeBytes,mimeType:f.mimeType,
     detectedFormat:f.detectedFormat,text:f.textExtract,metadata:JSON.parse(f.metadataJson??"{}")})),
    sameBytes:persisted?.equals(original)??false,items:enquiry.items.map(r=>[r.description,r.quantity,r.unit]),proofs:enquiry.items.map(r=>JSON.parse(r.extractedJson??"{}")),stock:enquiry.items.map(r=>JSON.parse(r.matchedStockJson??"{}").coverage?.status),extracted:JSON.parse(enquiry.extractedJson??"{}"),
    owner:(await getOwnerWorkQueue({limit:100})).items.map(q=>q.kind),
    counts:[await db.enquiry.count(),await db.attachment.count(),await db.backgroundJob.count(),await db.webhookEvent.count(),await db.outboundMessage.count(),await db.sourcingMessage.count()]};
  });
  const after=await snapshot();
  expect(await deliver()).toMatchObject({processed:[{id:requestId,outcome:"duplicate"}]});
  const replay=await snapshot();
  const unrelated=await runWithTenant(tenant(A),async()=>({messages:await db.message.count(),files:await db.attachment.count(),
   contact:await db.contact.findFirst({select:{id:true,kind:true}})}));
  writeFileSync(path.join(dir,"whatsapp-first-contact-media.json"),JSON.stringify({pin:process.env.ARGUS_INTEGRATION_SHA,
   pre,after,replay,unrelated,fetches,attempts,ingested,extracted,modelFixtureTrace:planner.trace},null,2));
  expect(ingested).toMatchObject({outcome:"completed"});expect(extracted).toMatchObject({outcome:"completed"});
  expect(after).toMatchObject({intent:"RFQ",contact:{kind:"UNKNOWN"},sameBytes:true,
   files:[{m:pre.id,e:after.enquiry,digest:sum,size:original.length,mimeType:"image/png"}]});
  expect(unrelated).toMatchObject({messages:0,files:0,contact:{kind:"CUSTOMER"}});
  expect(unrelated.contact?.id).not.toBe(after.contact.id);
  expect(fetches).toEqual(["metadata","bytes"]);expect(attempts).toEqual([]);expect(replay).toEqual(after);
  expect(after.counts.slice(-2)).toEqual([0,0]);
  expect(after.owner).toEqual([]);expect(after.items).toEqual(fixtures.map(([description,q])=>[description,q,"pcs"]));
  expect(after.nativeReceipt).toMatchObject({mediaId:providerMedia,sha256:sum,attachmentId:after.files[0].id});
  expect(after.proofs).toEqual(fixtures.map((_,i)=>expect.objectContaining({engine:"RESPONSES",sourceId:after.message,sourceLine:i+1,unitText:"PCS",raster:expect.objectContaining({attachmentId:after.files[0].id,sha256:sum,frame:1})})));
  expect(after.stock).toEqual(["UNKNOWN","UNKNOWN"]);
  const panel=await runWithTenant(tenant(B),()=>activeEnquiryRows(10));
  expect(panel.find(r=>r.id===after.enquiry)).toMatchObject({itemCount:2});
  // Revocation of the exact signed provider receipt prevents further source use,
  // even when the prior local OCR proof is still stored.
  await runWithTenant(tenant(B),async()=>{
   await db.webhookEvent.updateMany({where:{provider:"WHATSAPP",externalId:requestId},data:{status:"FAILED"}});
   const denied=await caseRequestSource(db,B,{enquiryId:after.enquiry,jobId:"",workerId:"",attempt:0});expect(denied.data).toBeNull();
   await db.webhookEvent.updateMany({where:{provider:"WHATSAPP",externalId:requestId},data:{status:"QUEUED"}});
  });
 }finally{planner.restore();stub.mockRestore();Object.assign(env,prior);await rawDb.$disconnect();}
},300_000);
