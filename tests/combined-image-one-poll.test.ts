import {createHash} from "node:crypto";
import {writeFileSync} from "node:fs";
import path from "node:path";
import sharp from "sharp";
import {it, expect, vi} from "vitest";
import {db} from "../src/lib/db";
import {env} from "../src/lib/env";
import {runWithTenant} from "../src/lib/tenant";
import {saveMailboxConnection} from "../src/lib/email/mailboxes";
import {syncEmailIntake} from "../src/lib/email/sync";
import {runNextJob} from "../src/lib/workflow/process";
import {getOwnerWorkQueue} from "../src/lib/workflow/ownerWorkQueue";
const h=(s:Buffer|string)=>createHash("sha256").update(s).digest("hex");
it.skipIf(process.env.ARGUS_QA_IMAGE_PAIR!=="1")("reads a named card and separate ordered table through the same two-mailbox poll without duplicate or owner decisions", async()=>{
 const dir=process.env.ARGUS_INTEGRATION_RECEIPT_DIR, training=process.env.OCR_LANG_PATH;
 if(!dir||!training||!process.env.ARGUS_LOCAL_TABLE_OCR_DATA||process.env.ARGUS_TRANSPORT!=="recording"||new URL(process.env.DATABASE_URL!).hostname!=="127.0.0.1")throw Error("Local loopback, recorder, and offline trained data required");
 const prior={ocr:env.OCR_PROVIDER,lang:env.OCR_LANG_PATH,ai:env.AI_PROVIDER};
 env.OCR_PROVIDER="auto";env.OCR_LANG_PATH=training;env.AI_PROVIDER="none";vi.stubEnv("ARGUS_ORDERED_TABLE_OCR","true");
 const title="Hex Bolt M8X18MM SS316 DIN 933";
 const cardSvg='<svg xmlns="http://www.w3.org/2000/svg" width="1750" height="440"><rect width="1750" height="440" fill="#fff"/>'+['Material No. MW123 Material List. '+title,'Description: '+title,'Unit: EA','End of material card.'].map((l,i)=>'<text x="25" y="'+(68+96*i)+'" fill="#000" font-family="Arial" font-size="40">'+l+'</text>').join("")+'</svg>';
 const tableSvg='<svg xmlns="http://www.w3.org/2000/svg" width="660" height="220"><rect width="660" height="220" fill="#fff"/><g font-family="Arial" font-size="19" fill="#151515"><text y="42"><tspan x="24">Line</tspan><tspan x="98">Description</tspan><tspan x="504">Qty</tspan><tspan x="580">Unit</tspan></text><text y="101"><tspan x="26">1</tspan><tspan x="98">M18 x 85 Hex Bolt DIN 933 A4-80</tspan><tspan x="505">26</tspan><tspan x="581">PCS</tspan></text><text y="159"><tspan x="26">2</tspan><tspan x="98">M12 Hex Nut DIN 934 A4-80</tspan><tspan x="505">60</tspan><tspan x="581">PCS</tspan></text></g></svg>';
 const cases=[{id:"pair-card",name:"item-card.png",body:"Please quote the following:\nMaterial No: MW123\nDescription: "+title+"\nQty: 17 Nos\nAttachment: item-card.png",bytes:await sharp(Buffer.from(cardSvg)).png().toBuffer()},{id:"pair-table",name:"materials.png",body:"Please quote the 2 line items in the attached table: materials.png.",bytes:await sharp(Buffer.from(tableSvg)).png().toBuffer()}];
 const sales="sales@pair-fixture.invalid",proc="proc@pair-fixture.invalid",buyer="buyer@pair-fixture.invalid",organizationId="org_mfbmt",now=Date.now(),bad:string[]=[];
 const mock=vi.spyOn(globalThis,"fetch").mockImplementation(async(x,init)=>{
   const u=new URL(typeof x==="string"||x instanceof URL?x.toString():x.url), token=new Headers(init?.headers).get("Authorization");
   const box=token==="Bearer pairSales"?sales:token==="Bearer pairProc"?proc:null;
   if(!box||u.origin!=="https://gmail.googleapis.com"||!u.pathname.startsWith("/gmail/v1/users/me/")||(init?.method??"GET")!=="GET"){bad.push("nonfixture-request");throw Error("No provider access")}
   const k=u.pathname.slice("/gmail/v1/users/me/".length), messages=box===sales?cases:[];
   if(k==="profile")return Response.json({emailAddress:box,historyId:"900"});
   if(k==="messages")return Response.json({messages:messages.map(c=>({id:c.id}))});
   if(k==="history")return Response.json({historyId:"900",history:[{id:"900",messagesAdded:messages.map(c=>({message:{id:c.id,labelIds:["INBOX"]}}))}]});
   const [part,id,branch,key]=k.split("/"),c=messages.find(v=>v.id===id);
   if(part!=="messages"||!c)throw Error("Unexpected fixture key");
   if(branch==="attachments"&&key==="0")return Response.json({size:c.bytes.length,data:c.bytes.toString("base64url")});
   return Response.json({id:c.id,threadId:"thread-"+c.id,internalDate:String(now),labelIds:["INBOX"],payload:{mimeType:"multipart/mixed",headers:[{name:"From",value:buyer},{name:"To",value:sales},{name:"Subject",value:"RFQ / "+c.id},{name:"Message-ID",value:"<"+c.id+"@pair-fixture.invalid>"}],parts:[{mimeType:"text/plain",body:{size:Buffer.byteLength(c.body),data:Buffer.from(c.body).toString("base64url")}},{mimeType:"image/png",filename:c.name,body:{attachmentId:"0",size:c.bytes.length}}]}});
 });
 try{await runWithTenant({organizationId,source:"test"},async()=>{
   await db.contact.create({data:{email:buyer,kind:"CUSTOMER"}});await db.user.create({data:{name:"Fixture",role:"OWNER",email:"owner@pair-fixture.invalid",passwordHash:"fixture-only"}});
   await db.sourcingPolicy.create({data:{organizationId,outreachEnabled:false,pausedAt:new Date(now),commercialWorkflow:"OWNER_APPROVAL"}});
   for(const [role,address,token] of [["SALES",sales,"pairSales"],["PROCUREMENT",proc,"pairProc"]] as const)await saveMailboxConnection({role,address,provider:"GMAIL",status:"CONNECTED",config:{accountEmail:address,googleSubject:"pair-"+role,grantedScopes:["https://www.googleapis.com/auth/gmail.readonly"]},secrets:{ACCESS_TOKEN:token,EXPIRES_AT:String(now+3600000)}});
   const drain=async()=>{for(const type of ["INGEST_MESSAGE","EXTRACT_ENQUIRY","CHECK_INVENTORY_BATCH","SOURCING_ENQUIRY"] as const)for(let i=0;i<8;i++){const j=await runNextJob("paired-source-worker",{organizationId,types:[type]});if(!j.ran)break;}};
   const counts=async()=>Promise.all([db.message.count(),db.enquiry.count(),db.enquiryItem.count({where:{retiredAt:null}}),db.backgroundJob.count(),db.outboundMessage.count(),db.customerQuotation.count(),db.purchaseOrder.count()]);
   expect((await syncEmailIntake({trigger:"poll"})).ok).toBe(true);await drain();
   const out=[];for(const c of cases){
     const msg=await db.message.findFirstOrThrow({where:{externalMessageId:"<"+c.id+"@pair-fixture.invalid>"}});expect(msg.enquiryId).toBeTruthy();
     const e=await db.enquiry.findUniqueOrThrow({where:{id:msg.enquiryId!}}),items=await db.enquiryItem.findMany({where:{enquiryId:e.id,retiredAt:null},orderBy:{lineNo:"asc"}}),files=await db.attachment.findMany({where:{messageId:msg.id}});
     expect(files).toHaveLength(1);expect(files[0].sha256).toBe(h(c.bytes));expect(files[0].sizeBytes).toBe(c.bytes.length);expect(msg.body).toBe(c.body);
     const proof=JSON.parse(e.extractedJson??"{}").procurement,owner=(await getOwnerWorkQueue({limit:120})).items.filter(i=>i.dealKey.includes(e.id)).map(x=>x.kind),notices=(await db.notification.findMany({where:{link:"/enquiries/"+e.id}})).map(n=>n.type);
     const table=proof?.orderedRasterVerification,card=proof?.cardDemandVerification;
     { const meta=JSON.parse(e.extractedJson??"{}"),mm=JSON.parse(msg.rawMeta??"{}"); writeFileSync(path.join(dir,"pair-stage-"+c.id+".json"),JSON.stringify({ref:c.id,classification:msg.classification,confidence:e.classificationConfidence,hasBuyer:!!e.contactId,bodyRetained:msg.bodyRetained,claimedHashMatches:files[0]?.sha256===h(c.bytes),bodyMatches:msg.body===c.body,sourceFlags:{truncated:mm.bodyTruncated??false,historic:mm.hasHistoricalBody??false,fetchIncomplete:mm.attachmentFetchIncomplete??false},rows:items.map(i=>({qty:Number(i.quantity),unit:i.unit})),owner,notices,metaKeys:Object.keys(meta),procurementKeys:Object.keys(proof??{}),roles:proof?.roles??null,issues:proof?.issues??null,scope:meta.argusCardEvidence?.kind??meta.argusImageIntakePending?.kind??null,tablePresent:!!table,cardPresent:!!card,files:files.map(f=>({status:f.extractionStatus,processing:f.processingStatus,role:JSON.parse(f.metadataJson??"{}").role??null,chars:f.textExtract?.length??0,table:!!f.tablesJson}))},null,2));}
     if(c.id==="pair-card"){expect(card).toMatchObject({filename:c.name,sha256:h(c.bytes),materialNumber:"MW123"});expect(table??null).toBeNull();expect(items.map(x=>[x.description,Number(x.quantity)])).toEqual([[title,17]])}
     else{expect(table).toMatchObject({kind:"ORIGINAL_ORDERED_SINGLE_PNG",count:2,sha256:h(c.bytes),attachmentId:files[0].id,messageId:msg.id});expect(card??null).toBeNull();expect(items.map(x=>[x.description,Number(x.quantity),x.unit])).toEqual([["M18 x 85 Hex Bolt DIN 933 A4-80",26,"pcs"],["M12 Hex Nut DIN 934 A4-80",60,"pcs"]]);for(const x of items)expect(JSON.parse(x.extractedJson??"{}").procurementEvidence.raster.sha256).toBe(h(c.bytes))}
     expect(owner).toEqual([]);expect(notices).toEqual([]);out.push({id:c.id,source:h(c.bytes),body:h(c.body),qty:items.map(i=>Number(i.quantity)),owner,notices,mode:card?"authored-card":"ordered-table"});
   }
   const before=await counts();expect((await syncEmailIntake({trigger:"poll"})).ok).toBe(true);await drain();const after=await counts();expect(after).toEqual(before);expect(before.slice(0,3)).toEqual([2,2,3]);expect(before.slice(4)).toEqual([0,0,0]);expect(bad).toEqual([]);
   writeFileSync(path.join(dir,"two-image-one-poll.json"),JSON.stringify({sha:process.env.ARGUS_INTEGRATION_SHA,cases:out,before,after,attempts:bad}));
 });}finally{mock.mockRestore();vi.unstubAllEnvs();env.OCR_PROVIDER=prior.ocr;env.OCR_LANG_PATH=prior.lang;env.AI_PROVIDER=prior.ai}
},180000);
