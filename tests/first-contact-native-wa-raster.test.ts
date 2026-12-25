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
it.each(["case-image","case-image-denied","case-image-wrong-number","case-image-bad-checksum","case-image-tampered-receipt","case-image-denied-first-contact","case-image-missing-grant"] as const)("reads an explicitly authorized first-contact WhatsApp raster or holds invalid evidence: %s",async mode=>{
 const testUrl=new URL(process.env.DATABASE_URL??"invalid://missing");if(testUrl.hostname!=="127.0.0.1"||!testUrl.pathname.includes("_test_")||process.env.ARGUS_TRANSPORT!=="recording"||!process.env.NODE_OPTIONS?.includes("integration-net-fence"))throw Error("Recording-only loopback required");
 const nonce=randomUUID().replace(/-/g,""),acct="16000"+String(BigInt("0x"+nonce.slice(0,7))),user="12025550404",business="13000000000012",deny=mode!=="case-image";
 const secret="wa-recording-"+nonce,prev=env.META_APP_SECRET;env.META_APP_SECRET=secret;
 const org=await rawDb.organization.create({data:{slug:"agent-wa-"+nonce,name:"Controlled business"}});
 const now=Math.floor(Date.now()/1000)-5,id="wamid."+nonce;
 const caption="Please quote all items in the attached image.",mid="1100044321";
 const rule=(vals:string[],y:number)=>vals.map((v,i)=>'<text x="'+[22,98,528,605][i]+'" y="'+y+'">'+v+'</text>').join("");
 const original=await sharp(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="680" height="210"><rect width="680" height="210" fill="white"/><g fill="#111" font-family="Arial" font-size="20">'+rule(["Line","Description","Qty","Unit"],40)+rule(["1","Copper Pipe Clamp","34","PCS"],100)+rule(["2","Rubber Flat Washer","72","PCS"],160)+'</g></svg>')).jpeg({quality:96,chromaSubsampling:"4:4:4"}).toBuffer();
 const sum=createHash("sha256").update(original).digest("base64"),remote="https://lookaside.fbsbx.com/whatsapp_business/attachments?mid="+mid;
 const raw=JSON.stringify({object:"whatsapp_business_account",entry:[{id:business,changes:[{field:"messages",value:{messaging_product:"whatsapp",metadata:{phone_number_id:acct},contacts:[{wa_id:user,profile:{name:"Recorded buyer"}}],messages:[{id,from:user,timestamp:String(now),type:"image",image:{id:mid,mime_type:"image/jpeg",sha256:mode==="case-image-bad-checksum"?Buffer.alloc(32).toString("base64"):sum,caption}}]}}]}]});
 const deliver=async()=>{const r=await POST(new Request("http://127.0.0.1/api/webhooks/whatsapp",{method:"POST",body:raw,headers:{"content-type":"application/json","x-hub-signature-256":"sha256="+createHmac("sha256",secret).update(raw).digest("hex")}}));expect(r.status).toBe(200);return r.json();};
 let triage=0,inspection=0;let sourceData:{body:string;sourceId:string;sourceVersion:string;attachments:Array<{id:string;sha256:string}>};
 const observed:string[]=[];let calls=0,media=0;const token="wa-private-fake-"+nonce;
 vi.stubEnv("ARGUS_RESPONSES_ENABLED","1");vi.stubEnv("ARGUS_RESPONSES_API_KEY","mock-private-api");vi.stubEnv("ARGUS_RESPONSES_INPUT_USD_PER_M","1");vi.stubEnv("ARGUS_RESPONSES_OUTPUT_USD_PER_M","2");vi.stubEnv("ARGUS_LOCAL_TABLE_OCR_DATA",resolve("eng.traineddata"));
 vi.stubEnv("ARGUS_AGENT_FIRST_ENABLED","1");vi.stubEnv("ARGUS_RESPONSES_MODEL","gpt-6.2-sol");
 const mock=vi.spyOn(globalThis,"fetch").mockImplementation(async(i,init)=>{const url=typeof i==="string"?i:i instanceof URL?i.href:i.url;
  if(new Headers(init?.headers).get("authorization")==="Bearer "+token){
   if(url==="https://graph.facebook.com/"+env.META_GRAPH_API_VERSION+"/"+mid){media++;return Response.json({id:mid,url:remote,mime_type:"image/jpeg",sha256:sum,file_size:original.length});}
   if(url===remote){media++;return new Response(Uint8Array.from(original),{headers:{"Content-Type":"image/jpeg","Content-Length":String(original.length)}});}
  }
  if(url!=="https://api.openai.com/v1/responses"||new Headers(init?.headers).get("authorization")!=="Bearer mock-private-api"){observed.push(new URL(url).hostname);throw Error("Unrecorded request");}
  const data=JSON.parse(String(init?.body));expect(JSON.stringify(data)).not.toContain(user);expect(JSON.stringify(data)).not.toContain(acct);expect(JSON.stringify(data)).not.toContain(token);const prior=data.input.findLast((x:{type:string})=>x.type==="function_call_output"),pixels=Array.isArray(prior?.output)?prior.output:null;
  const out=prior?JSON.parse(pixels?pixels.find((x:{type:string})=>x.type==="input_text").text:prior.output):null;
  const ctx=JSON.parse(data.input.filter((x:{role?:string})=>x.role==="user").map((x:{content:string})=>x.content).findLast((x:string)=>JSON.parse(x).events));
  const event=ctx.events.find((x:{lane:string})=>x.lane==="request");
  if(ctx.facts.triage==="PENDING"&&calls===1){
   let name:string,args:Record<string,unknown>;
   if(!inspection){expect(out.data.attachments).toHaveLength(1);sourceData=out.data;const a=sourceData.attachments[0];name="inspect_original_attachment";args={attachmentId:a.id,sha256:a.sha256};inspection++;}
   else{expect(out).toMatchObject({code:"ORIGINAL_RASTER_EVIDENCE"});expect(pixels.some((x:{type:string})=>x.type==="input_image")).toBe(true);name="record_case_disposition";args={disposition:"DEMAND",sourceQuote:caption};triage++;}
   return Response.json({id:"role_"+name,model:data.model,status:"completed",usage:{input_tokens:22,output_tokens:8},output:[{type:"function_call",call_id:"ct_"+name,name:"request_"+name,arguments:JSON.stringify({caseEventId:event.id,caseSourceVersion:event.version,...args})}]});}
  const n=++calls;
  const fn=(name:string,args:Record<string,unknown>)=>[{type:"function_call",id:"wa_fn_"+n,call_id:"wa_c_"+n,name:"request_"+name,arguments:JSON.stringify({caseEventId:event.id,caseSourceVersion:event.version,...args})}];let output:unknown[]=[];
  if(n===1)output=fn("read_request",{});
  if(n===2){expect(sourceData?.body).toBe(caption);output=fn("save_extracted_demand",{sourceId:sourceData.attachments[0].id,sourceVersion:sourceData.sourceVersion,rows:[{sourceLine:1,description:"Copper Pipe Clamp",quantityText:"34",unitText:"PCS"},{sourceLine:2,description:"Rubber Flat Washer",quantityText:"72",unitText:"PCS"}]});}
  if(n===3){expect(out.recordIds).toHaveLength(2);output=fn("get_inventory_coverage",{lineIds:out.recordIds});}
  if(n===4)output=fn("schedule_warehouse_recheck",{});
  if(n===5){const d=ctx.waitDependencies.find((v:{wakeOn:string})=>v.wakeOn==="WAREHOUSE_JOB_DUE");expect(d?.dueAt).toBeTruthy();output=[{type:"function_call",call_id:"case-wait",name:"wait_for_case_event",arguments:JSON.stringify({dependencyId:d.dependencyId,wakeOn:d.wakeOn})}]}
  return Response.json({id:"wa_mock_"+n,model:"gpt-6.2-sol",status:"completed",usage:{input_tokens:20,output_tokens:9},output});
 });
 try{await runWithTenant({organizationId:org.id,source:"test"},async()=>{
  await saveIntegration({key:"WHATSAPP",status:"CONNECTED",config:{source:"LOCAL_FIXTURE"},secrets:{PHONE_NUMBER_ID:acct,WABA_ID:business,ACCESS_TOKEN:token}});
  await db.sourcingPolicy.create({data:{organizationId:org.id,commercialWorkflow:"OWNER_APPROVAL",outreachEnabled:false}});
  expect(await db.contact.count({where:{kind:"CUSTOMER"}})).toBe(0);
  await db.appSetting.create({data:{key:"procurement.agent.v1",value:JSON.stringify({enabled:true,processor:"OPENAI_RESPONSES",allowFirstContactTriage:mode!=="case-image-denied-first-contact",agentFirst:{enabled:true,maxCalls:24,maxUsd:100,governor:false},allowWhatsAppText:true,allowWhatsAppImages:mode!=="case-image-denied",scopedOriginalsAtIntake:true,whatsAppNumberId:mode==="case-image-wrong-number"?"190000007999":acct,allowSalesText:false,allowSalesImages:false})}});
  expect(await deliver()).toMatchObject({processed:[{outcome:"accepted",organizationId:org.id}]});expect(await deliver()).toMatchObject({processed:[{outcome:"duplicate"}]});
  expect(await runNextJob("wa-entry",{organizationId:org.id,types:["INGEST_MESSAGE"]})).toMatchObject({outcome:"completed"});const m=await db.message.findFirstOrThrow({where:{externalMessageId:id}});
  if(mode==="case-image-tampered-receipt"){
    expect(m.enquiryId).toBeTruthy();
    const rawMeta=JSON.parse(m.rawMeta!);delete rawMeta.whatsappNativeImageReceipt;
    await db.message.update({where:{id:m.id},data:{rawMeta:JSON.stringify(rawMeta)}});
    expect(await runNextJob("wa-agent",{organizationId:org.id,types:["EXTRACT_ENQUIRY"]})).toMatchObject({outcome:"completed"});
  }
  if(mode==="case-image-missing-grant"){
    expect(m.enquiryId).toBeTruthy();
    await db.appSetting.delete({where:{organizationId_key:{organizationId:org.id,key:"procurement.original-evidence.v1:"+m.id}}});
    const {caseRequestSource}=await import("../src/lib/procurement/responsesAgent");
    const src=await caseRequestSource(db,org.id,{enquiryId:m.enquiryId!,jobId:"",workerId:"",attempt:0});
    const {authorizeCaseOriginalSelection}=await import("../src/lib/procurement/caseOriginalEvidence");
    expect(src.data).toBeTruthy();expect(await authorizeCaseOriginalSelection(org.id,m.enquiryId!,src.data!,src.data!.attachments[0])).toBeNull();
  }
  if(deny){
    if(!["case-image-tampered-receipt","case-image-missing-grant"].includes(mode))expect(m.enquiryId).toBeNull();
    expect(calls).toBe(0);expect(await db.enquiryItem.count()).toBe(0);expect(await db.outboundMessage.count()).toBe(0);expect(await db.approval.count()).toBe(0);expect(await db.aiUsage.count()).toBe(0);expect(observed).toEqual([]);return;
  }
  const {caseRequestSource}=await import("../src/lib/procurement/responsesAgent");
  expect(m.enquiryId).toBeTruthy();const v=await caseRequestSource(db,org.id,{enquiryId:m.enquiryId!,jobId:"",workerId:"",attempt:0});
  expect(v.data,"native source grant before inspection: "+v.code).toBeTruthy();
  const originalGrant=await db.appSetting.findFirstOrThrow({where:{key:"procurement.original-evidence.v1:"+m.id}});
  expect(JSON.parse(originalGrant.value)).toMatchObject({sourceVersion:v.version,attachments:[{id:v.data!.attachments[0].id,sha256:v.data!.attachments[0].sha256,scope:"CURRENT_ENQUIRY_ORIGINAL_WITH_EMBEDDED_DATA"}]});
  expect(await runNextJob("wa-agent",{organizationId:org.id,types:["EXTRACT_ENQUIRY"]})).toMatchObject({outcome:"completed"});
  const message=await db.message.findFirstOrThrow({where:{externalMessageId:id}});expect(message.channel).toBe("WHATSAPP");expect(await db.webhookEvent.count({where:{externalId:id}})).toBe(1);
  const items=await db.enquiryItem.findMany({orderBy:{lineNo:"asc"}});const state=await db.appSetting.findFirst({where:{key:"procurement.agent.run.v1:"+message.enquiryId}});
  expect(calls,JSON.stringify({state:state?JSON.parse(state.value).lastCode:null,intent:message.classification,triage})).toBe(5);
  expect(items.map(r=>[r.description,r.quantity,r.unit])).toEqual([["Copper Pipe Clamp",34,"pcs"],["Rubber Flat Washer",72,"pcs"]]);
  expect(items.every(r=>r.inventoryCheckedAt&&r.sourceRef)).toBe(true);
  expect(items.every(r=>JSON.parse(r.extractedJson!).raster?.sha256===createHash("sha256").update(original).digest("hex"))).toBe(true);
  const mem=await db.appSetting.findFirstOrThrow({where:{key:"procurement.case.v2:"+message.enquiryId}});
  expect(triage).toBe(1);expect(inspection).toBe(1);const budgeted=calls+triage+inspection;
  expect(JSON.parse(mem.value)).toMatchObject({calls:budgeted,last:"WAITING"});
  expect(await db.sourcingEvent.count({where:{type:"PROC_CASE_TOOL_RESULT"}})).toBe(budgeted-1);
  expect(await db.aiUsage.count({where:{jobType:"procurement.case.case_planner"}})).toBe(budgeted);
  expect(await db.contact.count({where:{kind:"CUSTOMER"}})).toBe(0);expect(await db.outboundMessage.count()).toBe(0);expect(media).toBe(2);expect(await db.approval.count()).toBe(0);expect(observed).toEqual([]);
 });}finally{env.META_APP_SECRET=prev;mock.mockRestore();vi.unstubAllEnvs();}
},90000);