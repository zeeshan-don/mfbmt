import {createHash,randomUUID} from "node:crypto";
import ExcelJS from "exceljs";
import {expect,it,vi} from "vitest";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {saveMailboxConnection} from "../src/lib/email/mailboxes";
import {deriveIntakePolicy} from "../src/lib/procurement/defaultIntakePolicy";
import {setVerifiedOutreachPolicy} from "../src/lib/procurement/durableOutreachOwner";
import {nativeReminderCandidates} from "../src/lib/procurement/nativeSupplierReminder";
import {STANDING_OUTREACH_POLICY_KEY} from "../src/lib/procurement/durableOutreachGrant";
import {ingestInboundMessage,processInboundMessage} from "../src/lib/workflow/enquiry";
import {runNextJob} from "../src/lib/workflow/process";
import {getRecordedTransportMessages,resetRecordedTransportMessages} from "../src/lib/unattended/transport";
import {enqueueJob} from "../src/lib/workflow/jobs";

it("native owner-authorized no-reply reminder wakes same case once, suppresses correlated reply, pause, revocation and expiry",async()=>{
 expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const org=(await rawDb.organization.create({data:{name:"Reminder recording fixture",slug:"reminder-"+randomUUID(),defaultCurrency:"AED"}})).id;
 const sales="sales@reminder-fixture.test",buyer="buyer@reminder-fixture.test",proc="proc@reminder-fixture.test",recipient="quotes@valves-fixture.test",subject="Please quote attached workbook",products=["Gate valve DN25 SS316","Gate valve DN50 SS316"];
 const book=new ExcelJS.Workbook();book.addWorksheet("Request").addRows([["Line","Product description","Quantity","Unit"],[1,products[0],10,"PCS"],[2,products[1],20,"PCS"]]);const bytes=Buffer.from(await book.xlsx.writeBuffer());
 const initialSteps=["read_request","inspect_original_attachment","record_case_disposition","save_extracted_demand","get_inventory_coverage","research_supplier_candidates","inspect_supplier_shortlist","choose_supplier_shortlist","prepare_and_queue_rfq","wait"],calls:string[]=[];let sourceId="",version="",phase="initial",reminderSelected=0;
 for(const [k,v] of Object.entries({ARGUS_RESPONSES_ENABLED:"1",ARGUS_AGENT_FIRST_ENABLED:"1",ARGUS_RESPONSES_MODEL:"gpt-6.2-sol",ARGUS_RESPONSES_API_KEY:"fixture-only",ARGUS_RESPONSES_INPUT_USD_PER_M:"2",ARGUS_RESPONSES_OUTPUT_USD_PER_M:"10",ARGUS_RESPONSES_MAX_TURNS:"16",ARGUS_RESPONSES_MAX_CALLS:"24",ARGUS_RESPONSES_PUBLIC_SEARCH:"0",WEB_SEARCH_PROVIDER:"none"}))vi.stubEnv(k,v);
 vi.stubGlobal("fetch",async(input:RequestInfo|URL,init?:RequestInit)=>{try{
  const u=new URL(typeof input==="string"||input instanceof URL?input.toString():input.url);expect(u.href).toBe("https://api.openai.com/v1/responses");expect(init?.method).toBe("POST");const q=JSON.parse(String(init!.body));expect(q.model).toBe("gpt-6.2-sol");
  const f=JSON.parse(q.input.filter((v:{role?:string;content?:string})=>v.role==="user"&&v.content?.startsWith('{"task"')).at(-1).content),e=f.events[0];sourceId=e.id;version=e.version;
  const action=phase==="initial"?initialSteps[calls.length]:q.tools.some((t:{name:string})=>t.name==="request_send_supplier_followup")?"send_supplier_followup":"wait",name=action==="wait"?"wait_for_case_event":"request_"+action;
  expect(q.tools.some((t:{name:string})=>t.name===name),JSON.stringify({action,phase,tools:q.tools.map((t:{name:string})=>t.name)})).toBe(true);
  const args:Record<string,unknown>={caseEventId:e.id,caseSourceVersion:e.version},att=f.facts.originalInspections[0];
  if(action==="inspect_original_attachment")Object.assign(args,{attachmentId:att.id,sha256:att.sha256});if(action==="record_case_disposition")Object.assign(args,{disposition:"DEMAND",sourceQuote:subject});
  if(action==="save_extracted_demand")Object.assign(args,{sourceId:att.id,worksheetRows:[2,3]});if(action==="get_inventory_coverage"||action==="research_supplier_candidates")Object.assign(args,{lineIds:f.facts.stockRows.map((r:{lineId:string})=>r.lineId)});
  if(action==="choose_supplier_shortlist"||action==="prepare_and_queue_rfq"){const prev=JSON.parse(q.input.filter((v:{type?:string})=>v.type==="function_call_output").at(-1).output);if(action==="choose_supplier_shortlist")Object.assign(args,{evidenceVersion:prev.data.evidenceVersion,lines:prev.data.lines.map((l:{lineId:string;candidates:Array<{candidateId:string;evidence:Array<{evidenceId:string}>}>})=>({lineId:l.lineId,choices:[{candidateId:l.candidates[0].candidateId,evidenceId:l.candidates[0].evidence[0].evidenceId,reasonCodes:["PRODUCT_MATCH"]}]}))});else Object.assign(args,{planDigest:prev.data.planDigest});}
  if(action==="wait"){const d=f.waitDependencies.find((r:{wakeOn:string})=>r.wakeOn===(phase==="initial"?"SUPPLIER_FOLLOWUP_DUE":"SUPPLIER_REPLY_RECEIVED"));expect(d).toBeTruthy();delete args.caseEventId;delete args.caseSourceVersion;Object.assign(args,{dependencyId:d.dependencyId,wakeOn:d.wakeOn});}
  if(action==="send_supplier_followup"){const due=q.tools.find((t:{name:string})=>t.name===name).parameters.properties.requestId.enum;expect(due).toHaveLength(1);Object.assign(args,{requestId:due[0]});reminderSelected++;}
  calls.push(name);return Response.json({id:"fixture-"+calls.length,model:q.model,status:"completed",output:[{type:"function_call",name,arguments:JSON.stringify(args),call_id:"call-"+calls.length}],usage:{input_tokens:1,output_tokens:1}});
 }catch(err){console.error("Reminder fixture decision error",err instanceof Error?err.message:String(err));throw err;}});
 resetRecordedTransportMessages();try{await runWithTenant({organizationId:org,source:"test"},async()=>{
  const owner=await db.user.create({data:{name:"Owner",email:randomUUID()+"@fixture.invalid",passwordHash:"fixture",role:"OWNER",isActive:true}});const actor={id:owner.id,organizationId:org,role:"OWNER"};await db.contact.create({data:{email:buyer,kind:"CUSTOMER",name:"Fixture buyer"}});
  let mailboxId="",procId="";for(const [role,address] of [["SALES",sales],["PROCUREMENT",proc]] as const){const box=await saveMailboxConnection({role,provider:"GMAIL",address,status:"CONNECTED",config:{accountEmail:address,googleSubject:"fixture-"+role,sendingEnabled:role==="PROCUREMENT",grantedScopes:["https://www.googleapis.com/auth/gmail.readonly",...(role==="PROCUREMENT"?["https://www.googleapis.com/auth/gmail.send"]:[])]},secrets:{ACCESS_TOKEN:"fixture-only",REFRESH_TOKEN:"fixture-only",EXPIRES_AT:String(Date.now()+8*3600000)}});if(role==="SALES")mailboxId=box.id;else procId=box.id;}
  const supplier=await db.supplier.create({data:{name:"Fixture valve supplier",email:recipient,domain:"valves-fixture.test",status:"ACTIVE",identityStatus:"VERIFIED"}}),location=await db.inventoryLocation.create({data:{name:"Fixture warehouse",code:"QA"}}),bindings=[];
  for(const [i,description] of products.entries()){const product=await db.product.create({data:{name:description,sku:"QA-"+i,category:"Valves",unit:"pcs"}});await db.inventoryStock.create({data:{productId:product.id,locationId:location.id,quantityOnHand:0,quantityReserved:0,lastUpdatedAt:new Date(Date.now()-1000)}});await db.supplierProduct.create({data:{supplierId:supplier.id,productId:product.id,title:description,sku:"SELLER-"+i,lastSeenAt:new Date(Date.now()-1000),sourceUrl:"https://valves-fixture.test/catalogue/"+i}});bindings.push({buyerAddress:buyer,description,orderUnit:"PCS",productId:product.id,sku:product.sku,validUntil:new Date(Date.now()+7*86400000).toISOString()});}
  const policy={...deriveIntakePolicy({sales,procurement:proc,whatsapp:null,caseCalls:24,monthlyAed:30,research:false,outreach:true})!,agentFirst:{enabled:true,maxCalls:24,maxUsd:.75}};await db.appSetting.create({data:{key:"procurement.agent.v1",value:JSON.stringify(policy)}});
  await db.sourcingPolicy.create({data:{organizationId:org,commercialWorkflow:"OWNER_APPROVAL",outreachEnabled:true,followUpEnabled:true,sourcingMode:"LEGACY_ENQUIRY",escalationJson:JSON.stringify({allowFreshSearch:false,optionInventoryBindings:bindings})}});
  const form=new FormData();for(const [k,v] of Object.entries({mode:"enable",mailboxConnectionId:procId,maxRecipientsPerEnquiry:"3",maxSendsPerEnquiry:"6",maxSendsPerDay:"30",validDays:"1",confirm:"yes",reminder:"yes",reminderDelayHours:"1"}))form.set(k,v);
  // Only fixture consent's clock is earlier; worker/queue leases always use
  // the same true DB/wall clock. The later fixture timestamp shift represents
  // elapsed time without lying to PostgreSQL's lease checks.
  vi.useFakeTimers({toFake:["Date"]});vi.setSystemTime(new Date(Date.now()-2*3600000));expect(await setVerifiedOutreachPolicy(actor,form)).toMatchObject({ok:true});vi.useRealTimers();
  const intake=await ingestInboundMessage({channel:"EMAIL",externalMessageId:randomUUID(),from:buyer,to:sales,subject,body:"",nativeSalesOrigin:{provider:"GMAIL",address:sales,connectionId:mailboxId},attachments:[{filename:"request.xlsx",buffer:bytes}]});const admitted=await processInboundMessage(intake.messageId);expect(admitted.outcome).toBe("neutral_case_created");const id=admitted.enquiryId!;
  expect((await runNextJob("initial-reminder-worker",{organizationId:org,types:["EXTRACT_ENQUIRY"]})).outcome).toBe("completed");
  const state=async()=>JSON.parse((await db.appSetting.findFirstOrThrow({where:{organizationId:org,key:"procurement.case.v2:"+id}})).value);
  expect(calls,JSON.stringify(await state())).toHaveLength(10);expect((await state()).last).toBe("WAITING");expect(getRecordedTransportMessages()).toHaveLength(1);
  const initial=await db.sourcingMessage.findFirstOrThrow({where:{organizationId:org,enquiryId:id,kind:"RFQ_INITIAL",status:"SENT"}}),wake=await db.backgroundJob.findFirstOrThrow({where:{organizationId:org,idempotencyKey:{startsWith:"case-reminder-due:"},status:"QUEUED"}});expect(wake.runAfter.getTime()).toBe(initial.sentAt!.getTime()+3600000);
  const candidates=()=>db.$transaction(tx=>nativeReminderCandidates(tx,org,id,sourceId,version),{timeout:30000});expect(await candidates()).toHaveLength(1);
  // A retained unmatched exact provider thread is enough to suppress a reminder.
  const reply=await db.supplierEmailReply.create({data:{organizationId:org,provider:"GMAIL",externalMessageId:randomUUID(),providerThreadId:initial.providerThreadId,fromAddress:recipient,mailboxRole:"PROCUREMENT",mailboxAddress:proc,receivedAt:new Date(initial.sentAt!.getTime()+100),matchingStatus:"UNMATCHED"}});expect(await candidates()).toHaveLength(0);await db.supplierEmailReply.delete({where:{id:reply.id}});
  await db.sourcingPolicy.update({where:{organizationId:org},data:{pausedAt:new Date()}});expect(await candidates()).toHaveLength(0);await db.sourcingPolicy.update({where:{organizationId:org},data:{pausedAt:null}});
  const grant=await db.appSetting.findFirstOrThrow({where:{organizationId:org,key:STANDING_OUTREACH_POLICY_KEY}});await db.appSetting.update({where:{organizationId_key:{organizationId:org,key:grant.key}},data:{value:JSON.stringify({...JSON.parse(grant.value),enabled:false})}});expect(await candidates()).toHaveLength(0);await db.appSetting.update({where:{organizationId_key:{organizationId:org,key:grant.key}},data:{value:grant.value}});
  // Simulate only the already-used shared durable quota in this isolated
  // recording fixture. The reminder must not create a separate allowance.
  const quotaKey="procurement.verified-outreach.count.v1:"+createHash("sha256").update(JSON.stringify(id)).digest("hex"),dayKey="procurement.verified-outreach.day.v1:"+new Date().toISOString().slice(0,10);
  for(const [key,value] of [[quotaKey,"6"],[dayKey,"30"]]){await db.appSetting.create({data:{organizationId:org,key,value}});expect(await candidates()).toHaveLength(0);await db.appSetting.deleteMany({where:{organizationId:org,key}});}
  expect(await candidates()).toHaveLength(1);
  vi.useFakeTimers({toFake:["Date"]});vi.setSystemTime(new Date(initial.sentAt!.getTime()+25*3600000));expect(await candidates()).toHaveLength(0);vi.useRealTimers();
  const past=new Date(Date.now()-3600000-5000);
  await db.$transaction(async tx=>{await tx.sourcingMessage.update({where:{id:initial.id,organizationId:org},data:{sentAt:past}});await tx.outboundMessage.update({where:{id:initial.outboundMessageId!,organizationId:org},data:{sentAt:past}});await tx.supplierThread.update({where:{id:initial.threadId!,organizationId:org},data:{firstSentAt:past}});await tx.backgroundJob.update({where:{id:wake.id,organizationId:org},data:{runAfter:new Date(past.getTime()+3600000)}});});
  phase="wakeup";
  const resumed=await runNextJob("fresh-reminder-worker",{organizationId:org,types:["EXTRACT_ENQUIRY"]});const wakeAfter=await db.backgroundJob.findFirst({where:{id:wake.id,organizationId:org},select:{lastError:true,status:true}});expect(resumed.outcome,JSON.stringify({resumed,wakeAfter,last:(await state()).last,calls,reminderSelected})).toBe("completed");expect(reminderSelected,JSON.stringify(await state())).toBe(1);
  const reminder=await db.sourcingMessage.findFirstOrThrow({where:{organizationId:org,enquiryId:id,kind:"REMINDER",status:"SENT"}});expect(reminder.threadId).toBe(initial.threadId);expect(reminder.recipient).toBe(recipient);expect(getRecordedTransportMessages()).toHaveLength(2);expect(await candidates()).toHaveLength(0);
  expect((await db.appSetting.findFirstOrThrow({where:{organizationId:org,key:quotaKey}})).value).toBe("1");expect((await db.appSetting.findFirstOrThrow({where:{organizationId:org,key:dayKey}})).value).toBe("1");
  await enqueueJob({type:"EXTRACT_ENQUIRY",payload:{enquiryId:id},idempotencyKey:"reminder-duplicate-wake:"+id});await runNextJob("duplicate-reminder-worker",{organizationId:org,types:["EXTRACT_ENQUIRY"]});expect(reminderSelected).toBe(1);expect(getRecordedTransportMessages()).toHaveLength(2);
  const revoke=new FormData();revoke.set("mode","revoke");expect(await setVerifiedOutreachPolicy(actor,revoke)).toMatchObject({ok:true});expect(await candidates()).toHaveLength(0);expect(await db.sourcingMessage.count({where:{organizationId:org,enquiryId:id,kind:"REMINDER"}})).toBe(1);expect(await db.approval.count({where:{organizationId:org,enquiryId:id}})).toBe(0);expect(await db.purchaseOrder.count({where:{organizationId:org}})).toBe(0);
  console.log("NATIVE_REMINDER_RECEIPT "+JSON.stringify({initials:1,reminders:1,selectedByPlanner:1,delayHours:1,retainedReplyBlocked:true,pauseBlocked:true,expiryBlocked:true,revoked:true,caseQuotaBlocked:true,dayQuotaBlocked:true,sharedQuotaClaims:1,duplicateBlocked:true,recordedSends:2}));
 });}finally{vi.useRealTimers();vi.unstubAllGlobals();vi.unstubAllEnvs();await rawDb.$disconnect();}
},180000);
