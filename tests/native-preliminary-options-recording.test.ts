import {saveWorkspaceAutomationConfig} from "../src/lib/automation/workspaceControls";
import {expect,it,vi} from "vitest";
import {randomUUID,createHash} from "node:crypto";
import ExcelJS from "exceljs";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {saveMailboxConnection} from "../src/lib/email/mailboxes";
import {nativeReadingPreview,provisionNativeReading} from "../src/lib/procurement/existingTenantIntakePolicy";
import {setVerifiedOutreachPolicy} from "../src/lib/procurement/durableOutreachOwner";
import {STANDING_OUTREACH_POLICY_KEY} from "../src/lib/procurement/durableOutreachGrant";
import {ingestInboundMessage,processInboundMessage} from "../src/lib/workflow/enquiry";
import {runNextJob} from "../src/lib/workflow/process";
import {dispatchPendingForEnquiry} from "../src/lib/unattended/planning";
import {preliminaryRfqBody,preliminaryRfqRow,preliminaryRfqSubject,sentPreliminaryParent,validatePreliminaryDispatch,inspectPreliminaryOptions} from "../src/lib/procurement/nativePreliminaryOptions";
import {configureRecordingTransport,getRecordedTransportMessages,resetRecordedTransportMessages} from "../src/lib/unattended/transport";
const form=(v:Record<string,string>)=>{const f=new FormData();for(const [k,x] of Object.entries(v))f.set(k,x);return f;};
it.each(["record","uncertain","old-consent","unverified","budget","revoked","paused","preliminary-reminder"] as const)("native grouped preliminary options under explicit owner consent: %s",async mode=>{
 expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const org=(await rawDb.organization.create({data:{name:"Native preliminary fixture",slug:"native-preliminary-"+randomUUID()}})).id;
 const sales="sales@preliminary.invalid",proc="procurement@preliminary.invalid",buyer="buyer@private-fixture.invalid",recipient="sales@vendor.invalid",subject="Please quote attached workbook";
 const b=new ExcelJS.Workbook(),s=b.addWorksheet("Requested items");s.addRows([["Line","Product description","Quantity","Unit"],[1,"M6 hex nut DIN 934 zinc-plated steel",10,""],[2,"M8 hex nut DIN 934 zinc-plated steel",20,"PCS"]]);const bytes=Buffer.from(await b.xlsx.writeBuffer());
 const calls:string[]=[],receipts:unknown[]=[];const steps=["read_request","inspect_original_attachment","record_case_disposition","save_extracted_demand","get_inventory_coverage","research_supplier_candidates"];
 for(const [k,v] of Object.entries({ARGUS_RESPONSES_ENABLED:"1",ARGUS_AGENT_FIRST_ENABLED:"1",ARGUS_RESPONSES_MODEL:"gpt-6.2-sol",ARGUS_RESPONSES_API_KEY:"fixture-only",ARGUS_RESPONSES_INPUT_USD_PER_M:"2",ARGUS_RESPONSES_OUTPUT_USD_PER_M:"10",ARGUS_RESPONSES_MAX_TURNS:"16",ARGUS_RESPONSES_MAX_CALLS:"24",ARGUS_RESPONSES_PUBLIC_SEARCH:"0",WEB_SEARCH_PROVIDER:"none"}))vi.stubEnv(k,v);
 resetRecordedTransportMessages();configureRecordingTransport({mode:mode==="uncertain"?"uncertain":"record"});
 try{await runWithTenant({organizationId:org,source:"test"},async()=>{
  const owner=await db.user.create({data:{name:"Fixture owner",email:randomUUID()+"@fixture.invalid",role:"OWNER",isActive:true,passwordHash:"fixture"}}),actor={id:owner.id,organizationId:org,role:"OWNER"};
  const boxes=[];for(const [role,address] of [["SALES",sales],["PROCUREMENT",proc]] as const)boxes.push(await saveMailboxConnection({role,provider:"GMAIL",address,status:"CONNECTED",config:{accountEmail:address,googleSubject:"fixture-"+role,grantedScopes:["https://www.googleapis.com/auth/gmail.readonly",...(role==="PROCUREMENT"?["https://www.googleapis.com/auth/gmail.send"]:[])],sendingEnabled:role==="PROCUREMENT"},secrets:{ACCESS_TOKEN:"fixture-only",REFRESH_TOKEN:"fixture-only",EXPIRES_AT:String(Date.now()+3600000)}}));
  await db.sourcingPolicy.create({data:{organizationId:org,commercialWorkflow:"OWNER_APPROVAL",outreachEnabled:true}});await db.appSetting.create({data:{organizationId:org,key:"commercial.limits",value:JSON.stringify({monthlyAiBudgetAed:30,webSearchEnabled:false})}});
  expect((await saveWorkspaceAutomationConfig({sourcing:"auto",mail:"auto",negotiation:"off"},{id:owner.id,label:"Fixture owner",role:"OWNER"},org)).config.mail).toBe("auto");
  const preview=await nativeReadingPreview(actor);expect(preview).toMatchObject({status:"AUTHORIZE"});expect(await provisionNativeReading(actor,preview!.stamp,true)).toBe("READY");
  const v={mode:"enable",mailboxConnectionId:boxes[1].id,maxRecipientsPerEnquiry:"3",maxSendsPerEnquiry:"3",maxSendsPerDay:"3",validDays:"1",confirm:"yes",negotiation:"no",...(mode==="old-consent"?{}:{preliminaryOptions:"yes"}),...(mode==="preliminary-reminder"?{reminder:"yes",reminderDelayHours:"1",preliminaryReminder:"yes",activateSupplierAutomation:"yes"}:{})};if(mode==="preliminary-reminder"){vi.useFakeTimers({toFake:["Date"]});vi.setSystemTime(new Date(Date.now()-2*3600000));}expect(await setVerifiedOutreachPolicy(actor,form(v))).toMatchObject({ok:true,enabled:true});vi.useRealTimers();
  const vendor=await db.supplier.create({data:{name:"Verified industrial supplier",email:recipient,status:"ACTIVE",identityStatus:mode==="unverified"?"UNVERIFIED":"VERIFIED",lastVerifiedAt:new Date(Date.now()-1000)}});
  await db.supplierProduct.create({data:{organizationId:org,supplierId:vendor.id,title:"M6 M8 zinc plated steel hex nut DIN 934 industrial fasteners"}});
  const intake=await ingestInboundMessage({channel:"EMAIL",externalMessageId:randomUUID(),from:buyer,to:sales,subject,body:"",nativeSalesOrigin:{provider:"GMAIL",connectionId:boxes[0].id,address:sales},attachments:[{filename:"fixture.xlsx",buffer:bytes}]});
  const admitted=await processInboundMessage(intake.messageId);expect(admitted.outcome).toBe("neutral_case_created");const id=admitted.enquiryId!;
  if(mode==="budget")await db.appSetting.create({data:{organizationId:org,key:"procurement.verified-outreach.count.v1:"+createHash("sha256").update(JSON.stringify(id)).digest("hex"),value:"3"}});
  vi.stubGlobal("fetch",async(input:RequestInfo|URL,init?:RequestInit)=>{
   const url=new URL(typeof input==="string"||input instanceof URL?input.toString():input.url);expect(url.href).toBe("https://api.openai.com/v1/responses");expect(init?.method).toBe("POST");const q=JSON.parse(String(init?.body));expect(q.model).toBe("gpt-6.2-sol");
   const frame=JSON.parse(q.input.filter((v:{role?:string;content?:string})=>v.role==="user"&&v.content?.startsWith('{"task"')).at(-1).content),e=frame.events[0],offered=q.tools.map((x:{name:string})=>x.name);
   const allowed=!['old-consent','unverified','budget'].includes(mode),next=steps[calls.length]??(calls.length===steps.length&&allowed?"prepare_and_queue_preliminary_options":"wait");const name=next==="wait"?"wait_for_case_event":"request_"+next;
   expect(offered,JSON.stringify({calls,next,offered,recent:frame.facts.recent,preliminaryOptions:frame.facts.preliminaryOptions})).toContain(name);
   const args:Record<string,unknown>=next==="wait"?{dependencyId:"HOLD",wakeOn:"SAFETY_REVIEW"}:{caseEventId:e.id,caseSourceVersion:e.version},a=frame.facts.originalInspections?.[0];
   if(next==="inspect_original_attachment")Object.assign(args,{attachmentId:a.id,sha256:a.sha256});if(next==="record_case_disposition")Object.assign(args,{disposition:"DEMAND",sourceQuote:subject});if(next==="save_extracted_demand")Object.assign(args,{sourceId:a.id,worksheetRows:[2,3]});
   if(next==="get_inventory_coverage"||next==="research_supplier_candidates")Object.assign(args,{lineIds:frame.facts.stockRows.map((r:{lineId:string})=>r.lineId)});
   if(next==="prepare_and_queue_preliminary_options"){const options=frame.facts.preliminaryOptions;expect(options.groups).toHaveLength(1);expect(options.groups[0].lineIds).toHaveLength(2);expect(JSON.stringify(options)).not.toContain(recipient);Object.assign(args,{snapshot:options.snapshot,groupIds:[options.groups[0].groupId]});if(mode==="revoked")await setVerifiedOutreachPolicy(actor,form({mode:"revoke"}));if(mode==="paused")await db.sourcingPolicy.update({where:{organizationId:org},data:{pausedAt:new Date()}});}
   if(next==="wait")expect(offered).not.toContain("request_prepare_and_queue_preliminary_options");
   const last=q.input.filter((x:{type?:string})=>x.type==="function_call_output").at(-1);if(last&&typeof last.output==="string")receipts.push(JSON.parse(last.output));calls.push(name);return Response.json({id:"fixture-"+calls.length,model:q.model,status:"completed",output:[{type:"function_call",name,arguments:JSON.stringify(args),call_id:"fixture-"+calls.length}],usage:{input_tokens:1,output_tokens:1}});
  });
  const job=await runNextJob("native-preliminary",{organizationId:org,types:["EXTRACT_ENQUIRY"]});
  const lines=await db.enquiryItem.findMany({where:{organizationId:org,enquiryId:id},orderBy:{lineNo:"asc"}});expect(lines.map(r=>[r.quantity,r.unit,JSON.parse(r.matchedStockJson!).coverage.status])).toEqual([[10,null,"UNKNOWN"],[20,"pcs","UNKNOWN"]]);
  const sends=getRecordedTransportMessages(),actual=await db.sourcingMessage.findMany({where:{organizationId:org,enquiryId:id}});expect(await db.supplierOffer.count()).toBe(0);expect(await db.sourcingOfferVersion.count()).toBe(0);expect(await db.approval.count()).toBe(0);expect(await db.supplierThread.count()).toBe(0);expect(await db.purchaseOrder.count()).toBe(0);expect(await db.customerQuotation.count()).toBe(0);expect(await db.salesOrder.count()).toBe(0);
  if(mode==="record"||mode==="uncertain"||mode==="preliminary-reminder"){
   expect(sends,JSON.stringify({mode,job,calls,receipts,actual})).toHaveLength(1);expect(actual).toHaveLength(1);expect(actual[0]).toMatchObject({kind:"CLARIFICATION",status:mode==="uncertain"?"UNCERTAIN":"SENT",recipient,threadId:null,batchId:null});expect(sends[0]).toMatchObject({from:proc,to:recipient,mailboxRole:"PROCUREMENT",kind:"CLARIFICATION",attachments:[]});expect(sends[0].text).toContain("M6 hex nut DIN 934 zinc-plated steel");expect(sends[0].text).toContain("M8 hex nut DIN 934 zinc-plated steel");expect(sends[0].text).toContain("1 | 10 | Not stated | M6 hex nut DIN 934 zinc-plated steel");expect(sends[0].text).toContain("2 | 20 | PCS | M8 hex nut DIN 934 zinc-plated steel");expect(sends[0].text.match(/This request is non-binding and does not constitute a purchase order\./g)).toHaveLength(1);expect(sends[0].text).not.toContain(buyer);
   const ledger=await db.outboundMessage.findUniqueOrThrow({where:{id:actual[0].outboundMessageId!}});expect(ledger.attempts).toBe(1);
   await dispatchPendingForEnquiry(id,{exactPreliminaryMessageIds:[actual[0].id]});expect(getRecordedTransportMessages()).toHaveLength(1);expect(await db.outboundMessage.count()).toBe(1);expect((await db.outboundMessage.findUniqueOrThrow({where:{id:ledger.id}})).attempts).toBe(1);
   if(mode==="preliminary-reminder"){
    const {nativeReminderCandidates,queueNativeSupplierReminder,dispatchNativeSupplierReminder}=await import("../src/lib/procurement/nativeSupplierReminder"),memory=JSON.parse((await db.appSetting.findFirstOrThrow({where:{organizationId:org,key:"procurement.case.v2:"+id}})).value),source={sourceId:intake.messageId,sourceVersion:memory.version};
    const candidates=()=>db.$transaction(tx=>nativeReminderCandidates(tx,org,id,source.sourceId,source.sourceVersion));expect(await candidates()).toHaveLength(1);
    const standing=await db.appSetting.findFirstOrThrow({where:{organizationId:org,key:STANDING_OUTREACH_POLICY_KEY}}),saved=JSON.parse(standing.value),without={...saved};delete without.preliminaryReminder;
    await db.appSetting.update({where:{organizationId_key:{organizationId:org,key:standing.key}},data:{value:JSON.stringify(without)}});expect(await candidates()).toHaveLength(0);
    await db.appSetting.update({where:{organizationId_key:{organizationId:org,key:standing.key}},data:{value:standing.value}});expect(await candidates()).toHaveLength(1);
    const shifted=new Date(Date.now()-3605000);await db.sourcingMessage.update({where:{id:actual[0].id},data:{sentAt:shifted}});await db.outboundMessage.update({where:{id:ledger.id},data:{sentAt:shifted}});
    const lease=await db.backgroundJob.create({data:{organizationId:org,type:"EXTRACT_ENQUIRY",payloadJson:JSON.stringify({enquiryId:id}),status:"PROCESSING",attempts:1,lockedBy:"reminder-fixture",lockedAt:new Date(),leaseExpiresAt:new Date(Date.now()+60000),idempotencyKey:"fixture-preliminary-reminder-lease"}}),j={enquiryId:id,jobId:lease.id,workerId:"reminder-fixture",attempt:1};
    const incoming=await db.supplierEmailReply.create({data:{organizationId:org,provider:"GMAIL",externalMessageId:randomUUID(),providerThreadId:actual[0].providerThreadId,fromAddress:recipient,mailboxRole:"PROCUREMENT",mailboxAddress:proc,receivedAt:new Date(shifted.getTime()+100),matchingStatus:"UNMATCHED"}});expect(await candidates()).toHaveLength(0);await db.supplierEmailReply.delete({where:{id:incoming.id}});
    expect(await candidates()).toHaveLength(1);const reminder=await db.$transaction(tx=>queueNativeSupplierReminder(tx,org,j,source,actual[0].id));expect(reminder).toBeTruthy();expect(await dispatchNativeSupplierReminder(id,reminder!)).toMatchObject({ok:true});
    const recorded=getRecordedTransportMessages();expect(recorded).toHaveLength(2);expect(recorded[1]).toMatchObject({kind:"REMINDER",to:recipient,from:proc,threadId:actual[0].providerThreadId,inReplyTo:actual[0].providerMessageId,references:actual[0].providerMessageId,attachments:[]});expect(recorded[1].text).toContain("nonbinding request");expect(await candidates()).toHaveLength(0);expect(await db.$transaction(tx=>queueNativeSupplierReminder(tx,org,j,source,actual[0].id))).toBeNull();
    expect(await db.outboundMessage.count()).toBe(2);expect(await db.approval.count()).toBe(0);expect(await db.purchaseOrder.count()).toBe(0);expect(await setVerifiedOutreachPolicy(actor,form({mode:"revoke"}))).toMatchObject({ok:true});expect(await candidates()).toHaveLength(0);
    console.log("PRELIMINARY_REMINDER_RECEIPT "+JSON.stringify({recorded:2,exactProviderParent:true,defaultDenied:true,retainedReplyDenied:true,duplicateDenied:true,revoked:true,commercialEffects:0}));
   }
   if(mode==="record"){
    // Historical legacy format fixture: restore exactly the prior immutable
    // version, not arbitrary text. Both historical reply correlation and
    // zero-attempt pending verification must continue using that format.
    const grantKey="procurement.verified-outreach.options.v1:"+createHash("sha256").update(JSON.stringify(id)).digest("hex");
    const grantRow=await db.appSetting.findFirstOrThrow({where:{organizationId:org,key:grantKey}});
    const grant=JSON.parse(grantRow.value);expect(grant.formatVersion).toBe("RFQ_V2");
    const g=grant.groups[0],legacyLines=lines.map(row=>{const ev=JSON.parse(row.extractedJson!);return preliminaryRfqRow({lineNo:row.lineNo,description:row.description,quantityText:ev.quantityText,unitText:ev.unitText},"legacy")});
    const oldSubject=preliminaryRfqSubject(g.groupId,"",2,"legacy"),oldBody=preliminaryRfqBody(legacyLines,"legacy");
    delete grant.formatVersion;Object.assign(g,{subject:oldSubject,body:oldBody});
    await db.appSetting.updateMany({where:{organizationId:org,key:grantKey},data:{value:JSON.stringify(grant)}});
    const decision=JSON.parse(actual[0].decisionJson!);delete decision.outboundGovernor;
    await db.sourcingMessage.updateMany({where:{organizationId:org,id:actual[0].id},data:{subject:oldSubject,body:oldBody,decisionJson:JSON.stringify(decision)}});
    await db.outboundMessage.updateMany({where:{organizationId:org,id:ledger.id},data:{subject:oldSubject,body:oldBody}});
    const legacySent=await db.sourcingMessage.findFirstOrThrow({where:{organizationId:org,id:actual[0].id}});
    expect(await sentPreliminaryParent(db,org,legacySent)).toBeTruthy();
    await dispatchPendingForEnquiry(id,{exactPreliminaryMessageIds:[legacySent.id]});expect(getRecordedTransportMessages()).toHaveLength(1);
    // Even an apparent zero-attempt reset of a formerly sent fixture must
    // not restore dispatch authority. Durable effects survive status edits.
    await db.sourcingMessage.updateMany({where:{organizationId:org,id:legacySent.id},data:{status:"QUEUED",providerMessageId:null,providerThreadId:null,sentAt:null,error:null}});
    await db.outboundMessage.updateMany({where:{organizationId:org,id:ledger.id},data:{status:"PENDING",attempts:0,claimToken:null,claimedAt:null,leaseExpiresAt:null,providerMessageId:null,providerThreadId:null,sentAt:null,reconciledAt:null,lastError:null}});
    expect(await validatePreliminaryDispatch(db,{org,enquiryId:id,recipient,sender:proc})).toBeNull();
    expect(await inspectPreliminaryOptions(db,org,id)).toBeNull(); // no formatting-only replacement
    await db.sourcingMessage.updateMany({where:{organizationId:org,id:legacySent.id},data:{body:oldBody+"\nChanged terms"}});
    expect(await validatePreliminaryDispatch(db,{org,enquiryId:id,recipient,sender:proc})).toBeNull();
    expect(await db.outboundMessage.count()).toBe(1);expect(getRecordedTransportMessages()).toHaveLength(1);
   }
  }else{expect(sends,JSON.stringify({mode,job,calls,receipts,actual})).toHaveLength(0);expect(await db.outboundMessage.count()).toBe(0);expect(actual).toHaveLength(0);}
  console.log("NATIVE_PRELIMINARY_OPTIONS_RECEIPT "+JSON.stringify({mode,job:job.outcome,calls,groups:actual.length,recorded:sends.length,status:actual.map(x=>x.status),commercialOffers:0,unknownStock:2,unstatedUnit:1}));
  if(mode==="revoked")expect(JSON.parse((await db.appSetting.findFirstOrThrow({where:{organizationId:org,key:STANDING_OUTREACH_POLICY_KEY}})).value).enabled).toBe(false);
 });}finally{vi.unstubAllGlobals();vi.unstubAllEnvs();configureRecordingTransport(null);}
},180000);
