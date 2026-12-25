import {createHash,generateKeyPairSync,randomUUID} from "node:crypto";
import {Resolver} from "node:dns/promises";
import {dkimSign} from "mailauth";
import ExcelJS from "exceljs";
import {expect,it,vi} from "vitest";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {saveMailboxConnection} from "../src/lib/email/mailboxes";
import {syncEmailIntake} from "../src/lib/email/sync";
import {nativeReadingPreview,provisionNativeReading,pausedSalesReadingPreview,provisionPausedSalesReading} from "../src/lib/procurement/existingTenantIntakePolicy";
import {nativeCommercialPreview,provisionNativeCommercialConsent,revokeNativeCommercialConsent} from "../src/lib/procurement/nativeCommercialConsent";
import {readCurrentNativeBuyerRecipient} from "../src/lib/procurement/nativeBuyerRecipient";
import {runNextJob} from "../src/lib/workflow/process";

it("binds an ordinary domain-authenticated first-time buyer only to the exact native Sales enquiry and leaves other senders unqualified without extra raw reads",async()=>{
 expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 for(const [k,v] of Object.entries({ARGUS_AGENT_FIRST_ENABLED:"1",ARGUS_RESPONSES_ENABLED:"1",ARGUS_RESPONSES_MODEL:"gpt-6.2-sol",ARGUS_RESPONSES_API_KEY:"fixture-only",ARGUS_RESPONSES_INPUT_USD_PER_M:"2",ARGUS_RESPONSES_OUTPUT_USD_PER_M:"10",ARGUS_RESPONSES_MAX_CALLS:"24",ARGUS_CASE_GOVERNOR_KEY:"fixture-only",ARGUS_CASE_GOVERNOR_INPUT_USD_PER_M:"8",ARGUS_CASE_GOVERNOR_OUTPUT_USD_PER_M:"40"}))vi.stubEnv(k,v);
 const org=(await rawDb.organization.create({data:{name:"First customer fixture",slug:"native-recipient-"+randomUUID(),address:"Fixture warehouse",defaultCurrency:"AED",minMarginPct:0,taxEnabled:false}})).id;
 const sales="sales@argus-fixture.test",proc="proc@argus-fixture.test",domain="buyer-fixture.test",buyer="new@"+domain,known="known@"+domain;
 const qtyBody="Please quote this item.\n1. M6 hex nut DIN 934, 10 PCS\nPlease quote AED delivered to Fixture warehouse, lead time and validity.",cover="Dear sir, please quote the following items at your best price",book=new ExcelJS.Workbook();
 book.addWorksheet("Demand").addRows([["Line","Product description","Quantity","Unit"],[1,"M6 hex nut DIN 934",10,"PCS"]]);const spreadsheet=Buffer.from(await book.xlsx.writeBuffer()),mimeType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
 const now=Date.now()-1000;
 type Example={nativeId:string;from:string;subject:string;body:string;workbook?:boolean;wrongRaw?:boolean;nonDemand?:boolean;paused?:boolean;conflict?:boolean};
 const samples:Example[]=[{nativeId:"plainbuyer",from:buyer,subject:"Request for quotation",body:qtyBody},{nativeId:"workbookbuyer",from:buyer,subject:"Request for quotation",body:cover,workbook:true},{nativeId:"badbodybuyer",from:buyer,subject:"Request for quotation",body:qtyBody,wrongRaw:true},{nativeId:"records",from:buyer,subject:"For records",body:"Thank you. For your records only.",nonDemand:true},{nativeId:"knownbuyer",from:known,subject:"Request for quotation",body:qtyBody},{nativeId:"conflictbuyer",from:buyer,subject:"Request for quotation",body:qtyBody,conflict:true},{nativeId:"pausedbuyer",from:buyer,subject:"Request for quotation",body:qtyBody,paused:true}];
 const internet=(x:Example)=>`<${x.nativeId}@${domain}>`,thread=(x:Example)=>"thread-"+x.nativeId;
 const {privateKey,publicKey}=generateKeyPairSync("rsa",{modulusLength:2048}),selector="recipientfixture",txt="v=DKIM1; k=rsa; p="+publicKey.export({format:"der",type:"spki"}).toString("base64");
 const dkim=vi.spyOn(Resolver.prototype,"resolveTxt").mockImplementation(async name=>{expect(name).toBe(selector+"._domainkey."+domain);return [[txt]];});
 async function signed(x:Example){
  const body=x.wrongRaw?x.body+"\nAltered by fixture.":x.body;
  const payload=x.workbook?["Content-Type: multipart/mixed; boundary=source-boundary","","--source-boundary","Content-Type: text/plain; charset=utf-8","",body,"--source-boundary","Content-Type: "+mimeType,"Content-Disposition: attachment; filename=request.xlsx","Content-Transfer-Encoding: base64","",spreadsheet.toString("base64"),"--source-boundary--",""]:["Content-Type: text/plain; charset=utf-8","",body,""];
  const bytes=Buffer.from(["From: "+x.from,"To: "+sales,"Subject: "+x.subject,"Date: "+new Date(now).toUTCString(),"Message-ID: "+internet(x),"MIME-Version: 1.0",...payload].join("\r\n").replace(/(?<!\r)\n/g,"\r\n"));
  const s=await dkimSign(bytes,{headerList:"from:to:subject:date:message-id:mime-version:content-type",signatureData:[{signingDomain:domain,selector,privateKey:privateKey.export({format:"pem",type:"pkcs8"})}]});expect(s.errors).toEqual([]);return Buffer.concat([Buffer.from(s.signatures),bytes]);
 }
 const raw=new Map<string,Buffer>();for(const sample of samples)raw.set(sample.nativeId,await signed(sample));
 const rawReads:string[]=[],identityReads:string[]=[],unexpected:string[]=[],actions=new Map<string,string[]>();let visible=0;
 vi.stubGlobal("fetch",vi.fn(async(input:RequestInfo|URL,init?:RequestInit)=>{
  const url=new URL(typeof input==="string"||input instanceof URL?input.toString():input.url),token=new Headers(init?.headers).get("authorization"),address=token==="Bearer recipient-sales"?sales:token==="Bearer recipient-proc"?proc:null;
  if(url.href==="https://api.openai.com/v1/responses"&&init?.method==="POST"){
   const q=JSON.parse(String(init.body)),frame=JSON.parse(q.input.filter((v:{role?:string;content?:string})=>v.role==="user"&&v.content?.startsWith('{"task"')).at(-1).content),event=frame.events[0];
   expect(q.model).toBe("gpt-6.2-sol");const original=await db.message.findUniqueOrThrow({where:{id:event.id}}),sample=samples.find(x=>internet(x)===original.externalMessageId)!;
   const prior=actions.get(sample.nativeId)??[],a=frame.facts.originalInspections[0];let name:string,args:Record<string,unknown>={caseEventId:event.id,caseSourceVersion:event.version};
   if(!prior.length)name="request_read_request";
   else if(sample.workbook&&!prior.includes("request_inspect_original_attachment")){name="request_inspect_original_attachment";Object.assign(args,{attachmentId:a.id,sha256:a.sha256});}
   else if(!prior.includes("request_record_case_disposition")){name="request_record_case_disposition";Object.assign(args,{disposition:sample.nonDemand?"NON_DEMAND":"DEMAND",sourceQuote:sample.body.split("\n")[0]});}
   else if(sample.workbook&&!prior.includes("request_save_extracted_demand")){name="request_save_extracted_demand";expect(q.tools.find((t:{name:string})=>t.name===name).parameters.properties.worksheetRows).toBeTruthy();Object.assign(args,{sourceId:a.id,worksheetRows:[2]});}
   else {name="wait_for_case_event";args={dependencyId:"HOLD",wakeOn:"SAFETY_REVIEW"};}
   expect(q.tools.some((t:{name:string})=>t.name===name)).toBe(true);actions.set(sample.nativeId,[...prior,name]);return Response.json({id:"fixture-"+randomUUID(),model:q.model,status:"completed",output:[{type:"function_call",name,arguments:JSON.stringify(args),call_id:randomUUID()}],usage:{input_tokens:1,output_tokens:1}});
  }
  if(url.href==="https://openidconnect.googleapis.com/v1/userinfo"&&address===sales){identityReads.push(address);return Response.json({sub:"recipient-sales-subject",email:sales,email_verified:true});}
  const prefix="/gmail/v1/users/me/";
  if(url.origin!=="https://gmail.googleapis.com"||!url.pathname.startsWith(prefix)||!address||(init?.method??"GET")!=="GET"){unexpected.push(url.hostname);throw Error("Fixture prohibits external and send transport");}
  const route=url.pathname.slice(prefix.length),allowed=address===sales?samples.slice(0,visible):[];
  if(route==="profile")return Response.json({emailAddress:address,historyId:String(100+visible)});
  if(route==="history"){const cursor=Number(url.searchParams.get("startHistoryId"));return Response.json({historyId:String(100+visible),history:[{id:String(100+visible),messagesAdded:allowed.filter((_x,i)=>101+i>cursor).map(x=>({message:{id:x.nativeId,labelIds:["INBOX"]}}))}]});}
  if(route==="messages")return Response.json({messages:allowed.map(x=>({id:x.nativeId}))});
  const [,id,segment]=route.split("/"),sample=allowed.find(x=>x.nativeId===id);if(!sample){unexpected.push(route);throw Error("Unknown fixture message");}
  if(segment==="attachments"&&sample.workbook)return Response.json({data:spreadsheet.toString("base64url"),size:spreadsheet.length});
  if(url.searchParams.get("format")==="raw"){rawReads.push(id);return Response.json({id,raw:raw.get(id)!.toString("base64url")});}
  return Response.json({id,threadId:thread(sample),internalDate:String(now),labelIds:["INBOX"],payload:{mimeType:sample.workbook?"multipart/mixed":"text/plain",headers:[{name:"From",value:sample.from},{name:"To",value:sales},{name:"Subject",value:sample.subject},{name:"Message-ID",value:internet(sample)}],...(sample.workbook?{parts:[{mimeType:"text/plain",body:{data:Buffer.from(sample.body).toString("base64url")}},{filename:"request.xlsx",mimeType,body:{attachmentId:"workbook",size:spreadsheet.length},headers:[{name:"Content-Disposition",value:"attachment; filename=request.xlsx"}]}]}:{body:{data:Buffer.from(sample.body).toString("base64url")}})}});
 }));
 try{await runWithTenant({organizationId:org,source:"test"},async()=>{
  const owner=await db.user.create({data:{organizationId:org,name:"Fixture owner",role:"OWNER",email:randomUUID()+"@fixture.test",passwordHash:"fixture",isActive:true}}),actor={id:owner.id,organizationId:org,role:"OWNER"};
  for(const [role,address,token] of [["SALES",sales,"recipient-sales"],["PROCUREMENT",proc,"recipient-proc"]] as const)await saveMailboxConnection({role,provider:"GMAIL",address,status:"CONNECTED",config:{accountEmail:address,googleSubject:token+"-subject",grantedScopes:["https://www.googleapis.com/auth/gmail.readonly","https://www.googleapis.com/auth/gmail.send"],sendingEnabled:true,historyId:"100"},secrets:{ACCESS_TOKEN:token,REFRESH_TOKEN:"fixture-only",EXPIRES_AT:String(Date.now()+3600000)}});
  await db.sourcingPolicy.create({data:{organizationId:org,outreachEnabled:false,commercialWorkflow:"OWNER_APPROVAL"}});
  await db.pricingRule.create({data:{organizationId:org,type:"PERCENT_MARKUP",value:20}});
  await db.contact.create({data:{organizationId:org,kind:"CUSTOMER",email:known}});
  const reading=await nativeReadingPreview(actor);expect(reading?.status).toBe("AUTHORIZE");expect(await provisionNativeReading(actor,reading!.stamp,true)).toBe("READY");
  const commercial=await nativeCommercialPreview(actor);expect(commercial?.status).toBe("AUTHORIZE");const form=new FormData();for(const [k,v] of Object.entries({commercialScope:commercial!.stamp,authorizeCommercial:"yes",receivingLocation:"Fixture warehouse",supplierPayments:"NET 30",customerPayment:"NET 30",customerDelivery:"Delivery calendar days",customerLocation:"Fixture warehouse",customerExtraDays:"1",customerValidityDays:"7",stockEnabled:"no",negotiationTiming:"no"}))form.set(k,v);
  expect(await provisionNativeCommercialConsent(actor,form)).toBe("READY");
  const cases=new Map<string,string>();
  for(let i=0;i<samples.length;i++){
   const sample=samples[i];if(sample.paused){await db.sourcingPolicy.update({where:{organizationId:org},data:{pausedAt:new Date()}});const p=await pausedSalesReadingPreview(actor);expect(p).not.toBeNull();expect(await provisionPausedSalesReading(actor,p!.stamp,true)).toBe("READY");}
   visible=i+1;const before=rawReads.length;expect(await syncEmailIntake({trigger:"poll"})).toMatchObject({ok:true,failed:0});expect(rawReads.length).toBe(before);
   const source=await db.message.findFirstOrThrow({where:{organizationId:org,externalMessageId:internet(sample)}});expect(JSON.parse(source.rawMeta!).nativeBuyerObservation).toMatchObject({nativeId:sample.nativeId,internetId:internet(sample),threadId:thread(sample),from:sample.from,to:sales});
   expect((await runNextJob("recipient-ingress-"+i,{organizationId:org,types:["INGEST_MESSAGE"]})).outcome).toBe("completed");
   const claimed=await db.message.findUniqueOrThrow({where:{id:source.id}}),enquiryId=claimed.enquiryId!;cases.set(sample.nativeId,enquiryId);expect(enquiryId).toBeTruthy();
   if(sample.conflict)await db.enquiry.update({where:{id:enquiryId},data:{currency:"USD"}});
   expect((await runNextJob("recipient-case-"+i,{organizationId:org,types:["EXTRACT_ENQUIRY"]})).outcome).toBe("completed");
   const e=await db.enquiry.findUniqueOrThrow({where:{id:enquiryId}}),verified=sample.nativeId==="plainbuyer"||sample.nativeId==="workbookbuyer";
   expect(e.customerEmail).toBe(verified?buyer:sample.from===known?known:null);
   if(sample.nativeId==="plainbuyer")expect(e).toMatchObject({currency:"AED",deliveryLocation:"Fixture warehouse"});
   if(sample.conflict)expect(e.currency).toBe("USD");
   if(sample.workbook){const items=await db.enquiryItem.findMany({where:{organizationId:org,enquiryId}});expect(items).toHaveLength(1);expect(items[0]).toMatchObject({description:"M6 hex nut DIN 934",quantity:10,unit:"pcs"});expect(items[0].sourceKey?.startsWith("responses:"+source.id+":")).toBe(true);}
   if(sample.nonDemand){expect(e.status).toBe("IGNORED");expect(await db.message.findUniqueOrThrow({where:{id:source.id},select:{body:true,bodyRetained:true,processingStatus:true}})).toEqual({body:sample.body,bodyRetained:true,processingStatus:"PROCESSED"});expect(await db.billableEnquiryUsage.count({where:{organizationId:org,enquiryId}})).toBe(0);expect(await db.enquiryItem.count({where:{organizationId:org,enquiryId}})).toBe(0);}
   const address=await db.$transaction(tx=>readCurrentNativeBuyerRecipient(tx,org,enquiryId,source.id));expect(address).toBe(verified?buyer:null);
   expect(await db.contact.findUniqueOrThrow({where:{id:e.contactId!}})).toMatchObject({kind:sample.from===known?"CUSTOMER":"UNKNOWN"});
   expect(rawReads.length-before).toBe(verified||sample.wrongRaw?1:0);
   expect(await db.appSetting.count({where:{organizationId:org,key:"procurement.buyer-recipient.v1:"+enquiryId}})).toBe(verified?1:0);
  }
  expect(rawReads).toEqual(["plainbuyer","workbookbuyer","badbodybuyer"]);expect(identityReads).toHaveLength(3);expect(unexpected).toEqual([]);expect(dkim).toHaveBeenCalled();
  // A previous positive recipient receipt is never authority while paused or
  // after the organization revokes its commercial consent. Original records stay.
  const first=cases.get("plainbuyer")!;expect(await db.$transaction(tx=>readCurrentNativeBuyerRecipient(tx,org,first))).toBeNull();
  await db.sourcingPolicy.update({where:{organizationId:org},data:{pausedAt:null}});expect(await db.$transaction(tx=>readCurrentNativeBuyerRecipient(tx,org,first))).toBe(buyer);
  const firstMsg=await db.message.findFirstOrThrow({where:{organizationId:org,enquiryId:first}});await db.message.update({where:{id:firstMsg.id},data:{bodyHash:createHash("sha256").update("changed").digest("hex")}});expect(await db.$transaction(tx=>readCurrentNativeBuyerRecipient(tx,org,first))).toBeNull();
  await db.message.update({where:{id:firstMsg.id},data:{bodyHash:firstMsg.bodyHash}});expect(await db.$transaction(tx=>readCurrentNativeBuyerRecipient(tx,org,first))).toBe(buyer);
  expect(await revokeNativeCommercialConsent(actor)).toBe(true);expect(await db.$transaction(tx=>readCurrentNativeBuyerRecipient(tx,org,first))).toBeNull();
  expect(await db.sourcingMessage.count()).toBe(0);expect(await db.outboundMessage.count()).toBe(0);expect(await db.customerQuotation.count()).toBe(0);expect(await db.purchaseOrder.count()).toBe(0);expect(await db.approval.count()).toBe(0);
 });}finally{vi.restoreAllMocks();vi.unstubAllGlobals();vi.unstubAllEnvs();await rawDb.$disconnect();}
},240000);
