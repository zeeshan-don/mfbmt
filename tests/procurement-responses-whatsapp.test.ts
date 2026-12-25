import {seedPreCutoverResponsesOwnershipForRegression} from "./fixtures/preCutoverClassifiedEnquiry";
import {it,expect,vi} from "vitest";
import {randomUUID,createHash,createHmac} from "node:crypto";
import sharp from "sharp";
import {resolve} from "node:path";
import {POST} from "../src/app/api/webhooks/whatsapp/route";
import {env} from "../src/lib/env";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {saveIntegration} from "../src/lib/integrations/store";
import {runNextJob} from "../src/lib/workflow/process";
it.each(["text","image","wrong-company-grant","case-text","case-image","case-governor","case-known-alias"] as const)("uses only the granted WhatsApp company receipt on the native procurement worker: %s",async mode=>{
 const testUrl=new URL(process.env.DATABASE_URL??"invalid://missing");if(testUrl.hostname!=="127.0.0.1"||!testUrl.pathname.includes("_test_")||process.env.ARGUS_TRANSPORT!=="recording"||!process.env.NODE_OPTIONS?.includes("integration-net-fence"))throw Error("Recording-only loopback required");
 const nonce=randomUUID().replace(/-/g,""),acct="16000"+String(BigInt("0x"+nonce.slice(0,7))),user="12025550404",business="13000000000012",caseMode=mode.startsWith("case-"),isImage=mode==="image"||mode==="case-image",deny=mode==="wrong-company-grant";
 const secret="wa-recording-"+nonce,prev=env.META_APP_SECRET;env.META_APP_SECRET=secret;
 const org=await rawDb.organization.create({data:{slug:"agent-wa-"+nonce,name:"Controlled business"}});
 const now=Math.floor(Date.now()/1000)-5,id="wamid."+nonce,buyer="Please quote these items.\n1. Copper Pipe Clamp | 34 PCS\n2. Rubber Flat Washer | 72 PCS";
 const caption="Please quote all items in the attached image.",mid="1100044321";
 const rule=(vals:string[],y:number)=>vals.map((v,i)=>'<text x="'+[22,98,528,605][i]+'" y="'+y+'">'+v+'</text>').join("");
 const original=await sharp(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="680" height="210"><rect width="680" height="210" fill="white"/><g fill="#111" font-family="Arial" font-size="20">'+rule(["Line","Description","Qty","Unit"],40)+rule(["1","Copper Pipe Clamp","34","PCS"],100)+rule(["2","Rubber Flat Washer","72","PCS"],160)+'</g></svg>')).jpeg({quality:96,chromaSubsampling:"4:4:4"}).toBuffer();
 const sum=createHash("sha256").update(original).digest("base64"),remote="https://lookaside.fbsbx.com/whatsapp_business/attachments?mid="+mid;
 const raw=JSON.stringify({object:"whatsapp_business_account",entry:[{id:business,changes:[{field:"messages",value:{messaging_product:"whatsapp",metadata:{phone_number_id:acct},contacts:[{wa_id:user,profile:{name:"Recorded buyer"}}],messages:[{id,from:user,timestamp:String(now),...(isImage?{type:"image",image:{id:mid,mime_type:"image/jpeg",sha256:sum,caption}}:{type:"text",text:{body:buyer}})}]}}]}]});
 const deliver=async()=>{const r=await POST(new Request("http://127.0.0.1/api/webhooks/whatsapp",{method:"POST",body:raw,headers:{"content-type":"application/json","x-hub-signature-256":"sha256="+createHmac("sha256",secret).update(raw).digest("hex")}}));expect(r.status).toBe(200);return r.json();};
 const govCase=mode==="case-governor";let triage=0,inspection=0,govTurns=0;let sourceData:any;let savedIds:string[]=[];
 const observed:string[]=[];let calls=0,media=0;const token="wa-private-fake-"+nonce;
 vi.stubEnv("ARGUS_RESPONSES_ENABLED","1");vi.stubEnv("ARGUS_RESPONSES_API_KEY","mock-private-api");vi.stubEnv("ARGUS_RESPONSES_INPUT_USD_PER_M","1");vi.stubEnv("ARGUS_RESPONSES_OUTPUT_USD_PER_M","2");vi.stubEnv("ARGUS_LOCAL_TABLE_OCR_DATA",resolve("eng.traineddata"));
 if(caseMode){vi.stubEnv("ARGUS_AGENT_FIRST_ENABLED","1");vi.stubEnv("ARGUS_RESPONSES_MODEL","gpt-6.2-sol");if(govCase){vi.stubEnv("ARGUS_CASE_GOVERNOR_KEY","mock-private-api");vi.stubEnv("ARGUS_CASE_GOVERNOR_INPUT_USD_PER_M","1");vi.stubEnv("ARGUS_CASE_GOVERNOR_OUTPUT_USD_PER_M","2")}}
 const mock=vi.spyOn(globalThis,"fetch").mockImplementation(async(i,init)=>{const url=typeof i==="string"?i:i instanceof URL?i.href:i.url;
  if(isImage&&new Headers(init?.headers).get("authorization")==="Bearer "+token){
   if(url==="https://graph.facebook.com/"+env.META_GRAPH_API_VERSION+"/"+mid){media++;return Response.json({id:mid,url:remote,mime_type:"image/jpeg",sha256:sum,file_size:original.length});}
   if(url===remote){media++;return new Response(Uint8Array.from(original),{headers:{"Content-Type":"image/jpeg","Content-Length":String(original.length)}});}
  }
  if(url!=="https://api.openai.com/v1/responses"||new Headers(init?.headers).get("authorization")!=="Bearer mock-private-api"){observed.push(new URL(url).hostname);throw Error("Unrecorded request");}
  const data=JSON.parse(String(init?.body));expect(JSON.stringify(data)).not.toContain(user);expect(JSON.stringify(data)).not.toContain(acct);expect(JSON.stringify(data)).not.toContain(token);const prior=data.input.findLast((x:{type:string})=>x.type==="function_call_output"),pixels=Array.isArray(prior?.output)?prior.output:null;
  const out=prior?JSON.parse(pixels?pixels.find((x:{type:string})=>x.type==="input_text").text:prior.output):null;
  if(govCase&&data.model==="gpt-6.3-astra"){govTurns++;const ctx=JSON.parse(data.input[0].content),c=ctx.corrections.find((v:any)=>v.code==="RECHECK_INVENTORY");expect(c).toBeTruthy();const e=ctx.evidenceIndex.find((v:any)=>v.id===c.observationIds[0]);const name=govTurns===1?"inspect_evidence":"direct_corrective_action",args=govTurns===1?{entity:e.entity}:{actionId:c.id,snapshotVersion:ctx.snapshotVersion,evidenceIds:c.observationIds};if(govTurns===2){const obs=JSON.parse(data.input.findLast((v:any)=>v.type==="function_call_output").output);expect(obs.some((v:any)=>v.kind==="TOOL_HISTORY"&&v.field==="INPUT_FAILURE"&&v.value==="DUPLICATE_INVENTORY_LINE_ID"&&v.entity===e.entity)).toBe(true);expect(obs.some((v:any)=>v.kind==="EXTRACTION"&&v.field==="QUANTITY"&&v.value===34)).toBe(true)}return Response.json({id:"gov_"+govTurns,model:data.model,status:"completed",usage:{input_tokens:21,output_tokens:8},output:[{type:"function_call",name,arguments:JSON.stringify(args),call_id:"g_"+govTurns}]});}
  const ctx=caseMode?JSON.parse(data.input.filter((x:{role?:string})=>x.role==="user").map((x:any)=>x.content).findLast((x:string)=>JSON.parse(x).events)):null;
  const event=ctx?.events?.find((x:{lane:string})=>x.lane==="request");
  if(caseMode&&ctx.facts.triage==="PENDING"&&calls===1){
   const e=event;let name:string,args:any;if(isImage&&!inspection){expect(out.data.attachments).toHaveLength(1);sourceData=out.data;const a=out.data.attachments[0];name="inspect_original_attachment";args={attachmentId:a.id,sha256:a.sha256};inspection++;}
   else{if(!isImage)sourceData=out.data;else{expect(out).toMatchObject({code:"ORIGINAL_RASTER_EVIDENCE"});expect(pixels.some((x:any)=>x.type==="input_image")).toBe(true)}name="record_case_disposition";args={disposition:"DEMAND",sourceQuote:isImage?caption:"Please quote these items."};triage++;}
   return Response.json({id:"role_"+name,model:data.model,status:"completed",usage:{input_tokens:22,output_tokens:8},output:[{type:"function_call",call_id:"ct_"+name,name:"request_"+name,arguments:JSON.stringify({caseEventId:e.id,caseSourceVersion:e.version,...args})}]});}
  const n=++calls;
  const fn=(name:string,args:Record<string,unknown>)=>[{type:"function_call",id:"wa_fn_"+n,call_id:"wa_c_"+n,name:caseMode?"request_"+name:name,arguments:JSON.stringify(caseMode?{caseEventId:event.id,caseSourceVersion:event.version,...args}:args)}];let output:unknown[]=[];
  if(n===1)output=fn("read_request",{});if(n===2){const d=caseMode?sourceData:out.data;expect(d?.body).toBe(isImage?caption:buyer);if(isImage&&!caseMode)expect(pixels?.some((x:{type:string})=>x.type==="input_image")).toBe(true);output=fn("save_extracted_demand",{sourceId:isImage?d.attachments[0].id:d.sourceId,sourceVersion:d.sourceVersion,rows:[{sourceLine:isImage?1:2,description:"Copper Pipe Clamp",quantityText:"34",unitText:"PCS"},{sourceLine:isImage?2:3,description:"Rubber Flat Washer",quantityText:"72",unitText:"PCS"}]});}
  if(n===3){expect(out.recordIds).toHaveLength(2);savedIds=out.recordIds;output=fn("get_inventory_coverage",{lineIds:govCase?[savedIds[0],savedIds[0]]:savedIds});}
  if(govCase&&n===4){const directive=JSON.parse(data.input.findLast((v:any)=>v.role==="user").content).governorDirective;expect(directive.action).toBe("request_get_inventory_coverage");expect(data.tools.map((v:any)=>v.name).sort()).toEqual(["request_get_inventory_coverage","wait_for_case_event"]);output=fn("get_inventory_coverage",{lineIds:[directive.lineId]});}
  if(govCase&&n===5)output=fn("get_inventory_coverage",{lineIds:savedIds});
  if(caseMode&&n===(govCase?6:4))output=fn("schedule_warehouse_recheck",{});
  if(caseMode&&n===(govCase?7:5)){const d=ctx.waitDependencies.find((v:any)=>v.wakeOn==="WAREHOUSE_JOB_DUE");expect(d?.dueAt).toBeTruthy();output=[{type:"function_call",call_id:"case-wait",name:"wait_for_case_event",arguments:JSON.stringify({dependencyId:d.dependencyId,wakeOn:d.wakeOn})}]}
  return Response.json({id:"wa_mock_"+n,model:"gpt-6.2-sol",status:"completed",usage:{input_tokens:20,output_tokens:9},output});
 });
 try{await runWithTenant({organizationId:org.id,source:"test"},async()=>{
  await saveIntegration({key:"WHATSAPP",status:"CONNECTED",config:{source:"LOCAL_FIXTURE"},secrets:{PHONE_NUMBER_ID:acct,WABA_ID:business,ACCESS_TOKEN:token}});
  await db.sourcingPolicy.create({data:{organizationId:org.id,commercialWorkflow:"OWNER_APPROVAL",outreachEnabled:false}});
  const aliasCase=mode==="case-known-alias",alias="buyer-editable-alias@example.invalid",sales="wa-sales@example.invalid";
  if(aliasCase){await db.contact.create({data:{phone:"+"+user,email:alias,kind:"CUSTOMER",name:"Editable paired contact"}});await db.mailboxConnection.create({data:{organizationId:org.id,address:sales,provider:"GMAIL",role:"SALES",status:"CONNECTED"}});}
  if(caseMode&&isImage)await db.contact.create({data:{phone:"+"+user,kind:"CUSTOMER"}});
  await db.appSetting.create({data:{key:"procurement.agent.v1",value:JSON.stringify({enabled:true,processor:"OPENAI_RESPONSES",...(caseMode?{allowFirstContactTriage:true,agentFirst:{enabled:true,maxCalls:24,maxUsd:100,governor:govCase}}:{}),allowWhatsAppText:true,allowWhatsAppImages:isImage,whatsAppNumberId:deny?"190000007999":acct,allowSalesText:aliasCase,allowSalesImages:false,...(aliasCase?{mailbox:sales,allowCommercialData:true,stockQuotationTerms:{paymentTerms:"NET 30",deliveryTerms:"Collect at warehouse",collectionLocation:"Fixture warehouse",readyInDays:3,validDays:7}}:{})})}});
  expect(await deliver()).toMatchObject({processed:[{outcome:"accepted",organizationId:org.id}]});expect(await deliver()).toMatchObject({processed:[{outcome:"duplicate"}]});
  expect(await runNextJob("wa-entry",{organizationId:org.id,types:["INGEST_MESSAGE"]})).toMatchObject({outcome:"completed"});
  if(!caseMode){const m=await db.message.findFirstOrThrow({where:{externalMessageId:id}});expect(m.enquiryId).toBeNull();expect(m.processingStatus).toBe("NEEDS_REVIEW");await seedPreCutoverResponsesOwnershipForRegression(org.id,m.id);}
  if(caseMode&&isImage){const m=await db.message.findFirstOrThrow({where:{externalMessageId:id}});const {caseRequestSource}=await import("../src/lib/procurement/responsesAgent");const v=await caseRequestSource(db,org.id,{enquiryId:m.enquiryId!,jobId:"",workerId:"",attempt:0});expect(v.data,"native source grant before fixture inspection: "+v.code).toBeTruthy();await db.appSetting.create({data:{key:"procurement.original-evidence.v1:"+m.id,value:JSON.stringify({processor:"OPENAI_RESPONSES",sourceVersion:v.version,attachments:v.data!.attachments.map(a=>({id:a.id,sha256:a.sha256,scope:"CURRENT_ENQUIRY_ORIGINAL_WITH_EMBEDDED_DATA"}))})}})}expect(await runNextJob("wa-agent",{organizationId:org.id,types:["EXTRACT_ENQUIRY"]})).toMatchObject({outcome:"completed"});
  const message=await db.message.findFirstOrThrow({where:{externalMessageId:id}});expect(message.channel).toBe("WHATSAPP");expect(await db.webhookEvent.count({where:{externalId:id}})).toBe(1);
  const items=await db.enquiryItem.findMany({orderBy:{lineNo:"asc"}});const state=await db.appSetting.findFirst({where:{key:"procurement.agent.run.v1:"+message.enquiryId}});
  if(deny){expect(calls).toBe(0);expect(items).toHaveLength(0);expect(JSON.parse(state!.value).lastCode).toBe("UNVERIFIED_WHATSAPP_CHANNEL");}else{expect(calls,JSON.stringify({state:state?JSON.parse(state.value).lastCode:null,intent:message.classification,govTurns,triage})).toBe(caseMode?(govCase?7:5):4);expect(items.map(r=>[r.description,r.quantity,r.unit])).toEqual([["Copper Pipe Clamp",34,"pcs"],["Rubber Flat Washer",72,"pcs"]]);expect(items.every(r=>r.inventoryCheckedAt&&r.sourceRef)).toBe(true);if(isImage)expect(items.every(r=>JSON.parse(r.extractedJson!).raster?.sha256===createHash("sha256").update(original).digest("hex"))).toBe(true);}
  if(caseMode){const m=await db.appSetting.findFirstOrThrow({where:{key:"procurement.case.v2:"+message.enquiryId}});expect(triage).toBe(1);expect(inspection).toBe(Number(isImage));expect(govTurns).toBe(govCase?2:0);const budgeted=calls+triage+inspection+govTurns;expect(JSON.parse(m.value)).toMatchObject({calls:budgeted,last:"WAITING"});expect(await db.sourcingEvent.count({where:{type:"PROC_CASE_TOOL_RESULT"}})).toBe(calls-1+triage+inspection);expect(await db.aiUsage.count({where:{jobType:"procurement.case.case_planner"}})).toBe(budgeted-govTurns);if(govCase){expect(await db.sourcingEvent.count({where:{type:"PROC_CASE_GOVERNOR_DIRECTIVE"}})).toBe(1);expect(await db.aiUsage.count({where:{jobType:"procurement.case.case_governor"}})).toBe(2);expect(JSON.parse(m.value).history.map((x:any)=>x.code)).toContain("INVALID_DUPLICATE_INVENTORY_LINE_ID");}}
  if(aliasCase){
   const e=await db.enquiry.findUniqueOrThrow({where:{id:message.enquiryId!}});
   const c=await db.contact.findFirstOrThrow({where:{organizationId:org.id,phone:"+"+user,email:alias,kind:"CUSTOMER"}});
   expect(e).toMatchObject({contactId:c.id,customerEmail:null,classification:"RFQ"});
   const {caseRequestSource}=await import("../src/lib/procurement/responsesAgent");
   const {prepareStockQuotation}=await import("../src/lib/procurement/stockDraftEvidence");
   const current=(await caseRequestSource(db,org.id,{enquiryId:e.id,jobId:"",workerId:"",attempt:0})).data!;
   expect(current).toMatchObject({sourceId:message.id,allowCommercialData:true});
   const digest="a".repeat(64);
   expect(await db.$transaction(tx=>prepareStockQuotation(tx,org.id,e.id,current,{planDigest:digest},digest))).toMatchObject({ok:false,code:"CUSTOMER_RECIPIENT_NOT_VERIFIED"});
   // Model a stale editable alias carried into this enquiry. It still cannot
   // turn the signed WA message into authenticated Email source evidence.
   await db.enquiry.update({where:{id:e.id},data:{customerEmail:alias}});
   expect(await db.$transaction(tx=>prepareStockQuotation(tx,org.id,e.id,current,{planDigest:digest},digest))).toMatchObject({ok:false,code:"CUSTOMER_RECIPIENT_NOT_VERIFIED"});
   expect(await db.customerQuotation.count()).toBe(0);expect(await db.approval.count()).toBe(0);expect(await db.salesOrder.count()+await db.purchaseOrder.count()).toBe(0);
   console.log("NATIVE_WA_ALIAS_RECEIPT "+JSON.stringify({source:"WHATSAPP",sourceRows:items.length,verifiedCurrentNumber:true,editableEmailAliasDenied:true,staleEmailDenied:true,quote:0,approval:0,outbound:0}));
  }
  expect(await db.contact.count({where:{kind:"CUSTOMER"}})).toBe(caseMode&&isImage||aliasCase?1:0);expect(await db.outboundMessage.count()).toBe(0);expect(media).toBe(isImage?2:0);expect(observed).toEqual([]);
 });}finally{env.META_APP_SECRET=prev;mock.mockRestore();vi.unstubAllEnvs();}
},90000);