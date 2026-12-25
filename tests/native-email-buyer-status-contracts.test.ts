import {expect,it,vi} from "vitest";
import {randomUUID} from "node:crypto";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {deriveIntakePolicy} from "../src/lib/procurement/defaultIntakePolicy";
import {ingestInboundMessage} from "../src/lib/workflow/enquiry";
import {runNextJob,processJob} from "../src/lib/workflow/process";
import {claimJob,enqueueJob} from "../src/lib/workflow/jobs";
import {parsePlaintextDemandTable} from "../src/lib/procurement/responsesPlaintextTable";
import {caseRequestSource} from "../src/lib/procurement/responsesAgent";
const intro="Please quote the following items.",head=intro+"\nManufacturer\nPart number\nDescription\nQty",clear="Acme Works\nAX-2024-B\nBlue interconnect module\n4 EA",held="TBC\nZX-57-A\nBolt M10 x 35\n3 EA",simple=head+"\n\n"+clear,mixed=simple+"\n\n"+held;
const addr=()=>randomUUID()+"@fixture.invalid";
const modes=["known-mixed","reply-to-thread","foreign-exact","sender-disagreement","stale-contact","duplicate-contact","explicit-review","lost-lease","concurrent-job","source-direction","config-missing","provider-uncertain"] as const;
it.each(modes)("native current buyer provenance and email status: %s",async mode=>{
 expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const org=(await rawDb.organization.create({data:{name:"Native provenance",slug:"native-provenance-"+randomUUID()}})).id,other=(await rawDb.organization.create({data:{name:"Separate workspace",slug:"other-provenance-"+randomUUID()}})).id;
 const sales=addr(),from=addr(),formerAddress=addr(),body=mode==="known-mixed"?mixed:simple,parsed=parsePlaintextDemandTable(body);
 expect(parsed.scope).toBe("recognized");
 for(const [k,v] of Object.entries({ARGUS_AGENT_FIRST_ENABLED:"1",ARGUS_RESPONSES_ENABLED:"1",ARGUS_RESPONSES_API_KEY:"fixture-only",ARGUS_RESPONSES_MODEL:"gpt-6.2-sol",ARGUS_RESPONSES_INPUT_USD_PER_M:"2",ARGUS_RESPONSES_OUTPUT_USD_PER_M:"10",ARGUS_RESPONSES_REASONING:"low",ARGUS_CASE_GOVERNOR_KEY:"fixture-only",ARGUS_CASE_GOVERNOR_INPUT_USD_PER_M:"8",ARGUS_CASE_GOVERNOR_OUTPUT_USD_PER_M:"40",ARGUS_RESPONSES_PUBLIC_SEARCH:"0",WEB_SEARCH_PROVIDER:"none"}))vi.stubEnv(k,v);
 try{await runWithTenant({organizationId:org,source:"test"},async()=>{
  const box=await db.mailboxConnection.create({data:{organizationId:org,role:"SALES",provider:"GMAIL",status:"CONNECTED",address:sales}});
  await db.sourcingPolicy.create({data:{organizationId:org,commercialWorkflow:"OWNER_APPROVAL",outreachEnabled:false}});
  const p=deriveIntakePolicy({sales,procurement:null,whatsapp:null,caseCalls:24,monthlyAed:100,research:false,outreach:false})!;
  await db.appSetting.create({data:{organizationId:org,key:"procurement.agent.v1",value:JSON.stringify(p)}});
  const former=await db.contact.create({data:{organizationId:org,kind:mode==="known-mixed"?"UNKNOWN":"CUSTOMER",email:formerAddress}});
  const thread=await db.conversation.create({data:{organizationId:org,channel:"EMAIL",externalId:randomUUID(),contactId:former.id}});
  const known=["known-mixed","sender-disagreement","duplicate-contact"].includes(mode)?await db.contact.create({data:{organizationId:org,kind:"CUSTOMER",email:from}}):null;
  if(mode==="duplicate-contact")await db.contact.create({data:{organizationId:org,kind:"UNKNOWN",email:from}});
  if(mode==="foreign-exact")await runWithTenant({organizationId:other,source:"test"},()=>db.contact.create({data:{organizationId:other,kind:"CUSTOMER",email:from}}));
  let foreignMessage:string|undefined;
  if(mode==="source-direction")foreignMessage=(await runWithTenant({organizationId:other,source:"test"},()=>ingestInboundMessage({channel:"EMAIL",externalMessageId:randomUUID(),from:addr(),to:addr(),subject:"Request for quotation",body:simple}))).messageId;
  const mail=await ingestInboundMessage({channel:"EMAIL",externalMessageId:randomUUID(),from,to:sales,subject:"Request for quotation",body,conversationExternalId:["known-mixed","reply-to-thread"].includes(mode)?thread.externalId!:undefined,headers:{From:mode==="sender-disagreement"?formerAddress:from,...(["known-mixed","reply-to-thread"].includes(mode)?{"Reply-To":formerAddress}:{})},nativeSalesOrigin:{provider:"GMAIL",address:sales,connectionId:box.id}});
  const state=()=>db.message.findUniqueOrThrow({where:{id:mail.messageId}});
  let calls=0;const actions:string[]=[];
  let jobId="",enquiryId="",newerId="";const worker="native-provenance-"+mode;
  const wire=vi.fn(async(url:RequestInfo|URL,init?:RequestInit)=>{
   expect(String(url)).toBe("https://api.openai.com/v1/responses");const q=JSON.parse(String(init?.body));expect(q.model).toBe("gpt-6.2-sol");calls++;if(mode==="provider-uncertain")throw new DOMException("Recorded timeout","TimeoutError");
   const f=JSON.parse(q.input.filter((x:{role?:string;content?:string})=>x.role==="user"&&x.content?.startsWith('{"task"')).at(-1).content),e=f.events[0];expect(e.id).toBe(mail.messageId);
   if(mode==="lost-lease"&&calls===1)await db.backgroundJob.update({where:{id:jobId},data:{lockedBy:"replacement-worker",attempts:{increment:1}}});
   if(mode==="source-direction"&&calls===1)await db.message.update({where:{id:mail.messageId},data:{direction:"OUTBOUND"}});
   if(mode==="concurrent-job"&&calls===1){
    newerId=(await enqueueJob({type:"EXTRACT_ENQUIRY",payload:{enquiryId},idempotencyKey:"independent:"+enquiryId})).id;
    const newer=await claimJob("newer-worker",{organizationId:org,types:["EXTRACT_ENQUIRY"]});expect(newer?.id).toBe(newerId);
    expect((await processJob(newerId,"newer-worker")).ok).toBe(false);
    expect((await state()).processingStatus).toBe("PROCESSING");
   }
   const next=!actions.length?"read_request":actions.length===1?"record_case_disposition":actions.length===2?"save_extracted_demand":actions.length===3?"get_inventory_coverage":"wait";
   if(mode==="explicit-review"&&next==="save_extracted_demand")await db.message.update({where:{id:mail.messageId},data:{processingStatus:"NEEDS_REVIEW",classificationReason:"Explicit retained source review"}});
   const name=next==="wait"?"wait_for_case_event":"request_"+next,args:Record<string,unknown>=next==="wait"?{dependencyId:"HOLD",wakeOn:"SAFETY_REVIEW"}:{caseEventId:e.id,caseSourceVersion:e.version};
   if(next==="record_case_disposition")Object.assign(args,{disposition:"DEMAND",sourceQuote:intro});
   if(next==="save_extracted_demand")Object.assign(args,{sourceId:e.id,bodyRows:parsed.rows.map(r=>r.sourceLine)});
   if(next==="get_inventory_coverage")Object.assign(args,{lineIds:f.facts.stockRows.map((r:{lineId:string})=>r.lineId)});
   expect(q.tools.some((t:{name:string})=>t.name===name)).toBe(true);actions.push(next);
   return Response.json({id:"fixture-"+calls,model:q.model,status:"completed",output:[{type:"function_call",name,arguments:JSON.stringify(args),call_id:"call-"+calls}],usage:{input_tokens:1,output_tokens:1}});
  });vi.stubGlobal("fetch",wire);
  expect((await runNextJob(worker,{organizationId:org,types:["INGEST_MESSAGE"]})).outcome).toBe("completed");
  const m=await state();
  if(mode==="sender-disagreement"||mode==="duplicate-contact"){
   expect(m).toMatchObject({enquiryId:null,processingStatus:"NEEDS_REVIEW",bodyRetained:true});expect(m.body).toBe(body);expect(calls).toBe(0);
  }else{
   expect(m.enquiryId).toBeTruthy();enquiryId=m.enquiryId!;jobId=(await db.backgroundJob.findFirstOrThrow({where:{organizationId:org,type:"EXTRACT_ENQUIRY",payloadJson:{contains:enquiryId}}})).id;
   if(mode==="stale-contact")await db.enquiry.update({where:{id:enquiryId},data:{contactId:former.id}});
   const before=(await db.$transaction(tx=>caseRequestSource(tx,org,{enquiryId,jobId:"",workerId:"",attempt:0}))).data;
   if(mode==="stale-contact")expect(before).toBeNull();else expect(before).not.toBeNull();
   if(mode==="config-missing")vi.stubEnv("ARGUS_RESPONSES_API_KEY","");
   const result=await runNextJob(worker,{organizationId:org,types:["EXTRACT_ENQUIRY"]});
   const e=await db.enquiry.findUniqueOrThrow({where:{id:enquiryId}}),rows=await db.enquiryItem.findMany({where:{organizationId:org,enquiryId},orderBy:{lineNo:"asc"}}),end=await state();
   if(mode==="config-missing"||mode==="provider-uncertain"){expect(calls).toBe(mode==="config-missing"?0:1);expect(rows).toHaveLength(0);expect(end.processingStatus).toBe(mode==="config-missing"?"PROCESSING":"NEEDS_REVIEW");expect(result.outcome).toBe(mode==="config-missing"?"retry":"completed");if(mode==="provider-uncertain")expect(end.classificationReason).toContain("MODEL_UNCERTAIN");}
   else if(mode==="stale-contact"){expect(calls).toBe(0);expect(rows).toHaveLength(0);expect(e.customerEmail).toBeNull();}
   else if(mode==="lost-lease"||mode==="source-direction"){expect(calls).toBe(1);expect(rows).toHaveLength(0);expect(end.processingStatus).toBe("PROCESSING");if(mode==="lost-lease")expect(result.outcome).toBe("lost");if(foreignMessage)expect(await runWithTenant({organizationId:other,source:"test"},()=>db.message.findUniqueOrThrow({where:{id:foreignMessage!}}))).toMatchObject({direction:"INBOUND",enquiryId:null,body:simple});}
   else{
    expect(result.outcome).toBe("completed");expect(e.classification).toBe("RFQ");expect(rows.map(r=>[r.quantity,r.unit])).toEqual(mode==="known-mixed"?[[4,"pcs"],[3,"pcs"]]:[[4,"pcs"]]);
    expect(rows.every(r=>r.sourceKey?.startsWith("responses:"+mail.messageId+":")&&!!r.inventoryCheckedAt)).toBe(true);
    if(mode==="known-mixed"){expect(e).toMatchObject({contactId:known!.id,customerEmail:from});expect(rows[1].description).toContain("TBC");}
    else {const local=await db.contact.findFirstOrThrow({where:{organizationId:org,email:from}});expect(local.kind).toBe("UNKNOWN");expect(e).toMatchObject({contactId:local.id,customerEmail:null});}
    if(mode==="explicit-review")expect(end).toMatchObject({processingStatus:"NEEDS_REVIEW",classificationReason:"Explicit retained source review"});
    else if(mode!=="concurrent-job")expect(end.processingStatus).toBe("PROCESSED");
    if(mode==="concurrent-job"){expect(end.processingStatus).toBe("PROCESSING");expect(newerId).toBeTruthy();expect(await db.backgroundJob.findUniqueOrThrow({where:{id:newerId}})).toMatchObject({lockedBy:"newer-worker",status:"PROCESSING"});expect(actions.filter(a=>a==="save_extracted_demand")).toHaveLength(1);}
   }
   console.log("NATIVE_SOURCE_PROVENANCE "+JSON.stringify({mode,calls,actions,outcome:result.outcome,bound:rows.length,sourceStatus:end.processingStatus,currentCustomer:e.customerEmail===from,stock:rows.map(r=>JSON.parse(r.matchedStockJson??"{}").coverage?.status??null),review:rows.map(r=>r.reviewStatus)}));
  }
  expect(await db.outboundMessage.count()).toBe(0);expect(await db.supplierThread.count()).toBe(0);expect(await db.customerQuotation.count()).toBe(0);expect(await db.approval.count()).toBe(0);
 });}finally{vi.unstubAllGlobals();vi.unstubAllEnvs();}
},90000);
