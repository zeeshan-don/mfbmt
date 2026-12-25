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
import {assertIsolatedTestEnvironment} from "./acceptance/argus-flow";
const expected=[["Copper Pipe Clamp",34,"PCS"],["Rubber Flat Washer",72,"PCS"]] as const;
it.runIf(process.env.ARGUS_QA_NEW_IMAGE==="1")("reads two quantities present only in an independent first-contact JPEG; no identity upgrade, commercial send or duplicate",async()=>{
 assertIsolatedTestEnvironment();expect(process.env.ARGUS_TRANSPORT).toBe("recording");
 const dir=process.env.ARGUS_INTEGRATION_RECEIPT_DIR,lang=process.env.ARGUS_LOCAL_TABLE_OCR_DATA;
 if(!dir||!lang)throw Error("Local receipt directory and OCR assets required");
 const now=Date.now(),auth="first@new-industrial.test",sales="sales@qa.test",proc="proc@qa.test",mid="<qa-first-image-01@new-industrial.test>",name="order-sheet.jpg";
 const body="Dear team,\nPlease quote the attached image.";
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
   if(p==="profile")return Response.json({emailAddress:box,historyId:"107"});
   if(p==="messages")return Response.json({messages:box===sales?[{id:"image-01"}]:[]});
   if(p==="history")return Response.json({historyId:"107",history:[]});
   if(p==="messages/image-01/attachments/a"&&box===sales)return Response.json({size:bytes.length,data:bytes.toString("base64url")});
   if(p==="messages/image-01"&&box===sales)return Response.json({id:"image-01",threadId:"image-qa-01",internalDate:String(now),labelIds:["INBOX"],payload:{mimeType:"multipart/mixed",headers:[
    {name:"From",value:auth},{name:"To",value:sales},{name:"Subject",value:"Request for quotation"},{name:"Message-ID",value:mid},
    {name:"Authentication-Results",value:"mx.google.com; dkim=pass header.d=new-industrial.test; dmarc=pass header.from=new-industrial.test"}],
    parts:[{mimeType:"text/plain",body:{size:Buffer.byteLength(body),data:Buffer.from(body).toString("base64url")}},{mimeType:"image/jpeg",filename:name,body:{attachmentId:"a",size:bytes.length}}]}});
  }
  unsimulated.push(u.origin+":"+p);throw Error("Unknown test boundary");
 });
 try{await runWithTenant({organizationId:"org_mfbmt",source:"test"},async()=>{
  expect(await db.contact.findFirst({where:{email:auth}})).toBeNull();
  await db.sourcingPolicy.create({data:{organizationId:"org_mfbmt",outreachEnabled:false,commercialWorkflow:"OWNER_APPROVAL"}});
  for(const [role,address,token] of [["SALES",sales,"im-sales"],["PROCUREMENT",proc,"im-proc"]] as const)
   await saveMailboxConnection({role,provider:"GMAIL",address,status:"CONNECTED",config:{accountEmail:address,googleSubject:role+"-im",grantedScopes:["https://www.googleapis.com/auth/gmail.readonly"]},secrets:{ACCESS_TOKEN:token,EXPIRES_AT:String(now+3600000)}});
  expect(await syncEmailIntake({trigger:"poll"})).toMatchObject({ok:true,processed:1,failed:0});
  const jobs=[];for(const type of ["INGEST_MESSAGE","EXTRACT_ENQUIRY","CHECK_INVENTORY_BATCH","SOURCING_ENQUIRY"] as const)jobs.push({type,...await runNextJob("qa-new-image",{organizationId:"org_mfbmt",types:[type]})});
  const m=await db.message.findFirstOrThrow({where:{externalMessageId:mid}}),e=await db.enquiry.findUniqueOrThrow({where:{id:m.enquiryId!},include:{items:true,attachments:true}});
  const buyer=await db.contact.findFirstOrThrow({where:{email:auth}}),owner=(await getOwnerWorkQueue({limit:100})).items.filter(i=>i.dealKey.includes(e.id)).map(i=>i.kind);
  const extracted=JSON.parse(e.extractedJson??"{}"),provisional=extracted.firstContactProducts??null;
  const counts=()=>Promise.all([db.enquiry.count(),db.enquiryItem.count(),db.attachment.count(),db.outboundMessage.count(),db.customerQuotation.count(),db.purchaseOrder.count()]);
  const before=await counts();await syncEmailIntake({trigger:"poll"});const after=await counts();
  const record={pin:process.env.ARGUS_INTEGRATION_SHA,sha256:h,classification:m.classification,contactKind:buyer.kind,owner,firstContactProducts:provisional,normalRows:e.items.map(x=>({description:x.description,quantity:x.quantity,unit:x.unit})),jobs,before,after,unsafeHttpRequests:unsimulated,elapsedMs:Date.now()-now};
  writeFileSync(join(dir,"independent-first-image.json"),JSON.stringify(record,null,2));
  expect(m.body).toBe(body);expect(e.attachments).toHaveLength(1);expect(e.attachments[0]).toMatchObject({sha256:h,filename:name,sizeBytes:bytes.length});
  expect(buyer.kind).toBe("UNKNOWN");expect(unsimulated).toEqual([]);// Updated: the image is read into product lines for an UNKNOWN sender, and the case stays an owner review item until the sender is confirmed. It is no longer a quiet passive hold.
   expect(owner).toContain("ENQUIRY_REVIEW");expect(owner.every(kind=>kind==="ENQUIRY_REVIEW")).toBe(true);expect(before).toEqual(after);expect(before.slice(3)).toEqual([0,0,0]);
  // May be durable noncommercial rows because the sender is new; do not miscount these as active enquiry, supplier or offer rows.
  const products=e.items.length?e.items:provisional?.rows??[];
  expect(products.map((r:{description:string;quantity:number;unit:string})=>[r.description,r.quantity,r.unit.toUpperCase()])).toEqual(expected);
 });}finally{mock.mockRestore();vi.unstubAllEnvs();env.OCR_PROVIDER=original.ocr;env.OCR_LANG_PATH=original.lang}
},120000);
