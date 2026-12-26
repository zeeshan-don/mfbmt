import {randomUUID} from "node:crypto";
import ExcelJS from "exceljs";
import {expect,it,vi} from "vitest";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {saveWorkspaceAutomationConfig} from "../src/lib/automation/workspaceControls";
import {saveMailboxConnection} from "../src/lib/email/mailboxes";
import {nativeReadingPreview,provisionNativeReading} from "../src/lib/procurement/existingTenantIntakePolicy";
import {setVerifiedOutreachPolicy} from "../src/lib/procurement/durableOutreachOwner";
import {ingestInboundMessage,processInboundMessage} from "../src/lib/workflow/enquiry";
import {runNextJob} from "../src/lib/workflow/process";
import {linkedPublicCatalogues} from "../src/lib/procurement/hostedLeadBridge";
import {setPublicPageFetcherForTests} from "../src/lib/sourcing/pages";
import {buildPlanPayload,dispatchPendingForEnquiry} from "../src/lib/unattended/planning";
import {caseRfqPlanDigest} from "../src/lib/procurement/responsesSourcing";
import {getRecordedTransportMessages,resetRecordedTransportMessages} from "../src/lib/unattended/transport";

it("widens after a settled empty native search, independently verifies six suppliers and groups two lines into at most three exact RFQs",async()=>{
 expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const org=(await rawDb.organization.create({data:{name:"Wider native search fixture",slug:"native-wide-"+randomUUID(),defaultCurrency:"AED",inventoryMode:"SOURCING_FIRST"}})).id;
 const sales="sales@wide-fixture.invalid",proc="proc@wide-fixture.invalid",buyer="buyer@private-fixture.invalid",subject="Please quote attached workbook";
 const description="Gate valve DN25 SS316 API 600",quantities=[10,20];
 const book=new ExcelJS.Workbook();book.addWorksheet("Request").addRows([["Line","Product description","Quantity","Unit"],...quantities.map((qty,i)=>[i+1,description,qty,"PCS"])]);
 const bytes=Buffer.from(await book.xlsx.writeBuffer());
 const domains=["alpha","beta","gamma","delta","epsilon","zeta"].map(x=>x+"-wide-native-valve.test");
 const urls=domains.map(d=>"https://"+d+"/catalogue/dn25");
 const actions=["read_request","inspect_original_attachment","record_case_disposition","save_extracted_demand","get_inventory_coverage","research_public_supplier_leads","research_public_supplier_leads","research_supplier_candidates","inspect_supplier_shortlist","choose_supplier_shortlist","prepare_and_queue_rfq","wait"];
 const calls:string[]=[],searches:string[]=[],pageReads:string[]=[],outcomes:string[]=[];
 let caseId="",version="",ranked="";
 for(const [k,v] of Object.entries({ARGUS_AGENT_FIRST_ENABLED:"1",ARGUS_RESPONSES_ENABLED:"1",ARGUS_RESPONSES_MODEL:"gpt-6.2-sol",ARGUS_RESPONSES_API_KEY:"fixture-only",ARGUS_RESPONSES_INPUT_USD_PER_M:"2",ARGUS_RESPONSES_OUTPUT_USD_PER_M:"10",ARGUS_RESPONSES_MAX_TURNS:"16",ARGUS_RESPONSES_MAX_CALLS:"24",ARGUS_RESPONSES_PUBLIC_SEARCH:"1",ARGUS_RESPONSES_SEARCH_FEE_USD:"0.01",WEB_SEARCH_PROVIDER:"none"}))vi.stubEnv(k,v);
 resetRecordedTransportMessages();
 setPublicPageFetcherForTests(async href=>{
  const u=new URL(href);expect(domains).toContain(u.hostname);pageReads.push(href);
  const email="sales@"+u.hostname,listing=u.pathname==="/catalogue/dn25";
  const text=listing?"We manufacture and supply "+description+". Request a quote.":"Sales contact: "+email;
  return {ok:true,status:"OK",finalUrl:href,text,html:"<p>"+text+"</p>"+(listing?'<a href="/contact">Contact sales</a>':'<a href="mailto:'+email+'">'+email+'</a>'),links:listing?[u.origin+"/contact"]:[]};
 });
 const fake=vi.spyOn(globalThis,"fetch").mockImplementation(async(input,init)=>{
  const url=new URL(typeof input==="string"||input instanceof URL?input.toString():input.url);expect(url.href).toBe("https://api.openai.com/v1/responses");expect(init?.method).toBe("POST");
  const q=JSON.parse(String(init?.body));expect(q.model).toBe("gpt-6.2-sol");expect(q.store).toBe(false);
  if(q.tools.some((x:{type:string})=>x.type==="web_search")){
   searches.push(q.input);expect(q.input).not.toMatch(/DN25|SS316|API 600|private-fixture|@/i);
   expect(await db.sourcingCandidateEvidence.count({where:{enquiryId:caseId}})).toBe(0);
   expect(await db.outboundMessage.count()).toBe(0);expect(pageReads).toHaveLength(0);
   return Response.json({id:"wide-hosted-"+searches.length,status:"completed",usage:{input_tokens:25,output_tokens:10},output:[{type:"web_search_call",status:"completed",action:{type:"search",sources:searches.length===1?[]:urls.map(url=>({type:"url",url}))}}]});
  }
  const frame=JSON.parse(q.input.filter((v:{role?:string;content?:string})=>v.role==="user"&&v.content?.startsWith('{"task"')).at(-1).content),event=frame.events[0];
  version=event.version;
  const previous=q.input.filter((v:{type?:string})=>v.type==="function_call_output").at(-1);
  if(previous?.output)outcomes.push(JSON.parse(previous.output).code);

  const action=actions[calls.length],name=action==="wait"?"wait_for_case_event":"request_"+action;
  expect(q.tools.some((t:{name:string})=>t.name===name),JSON.stringify({name,tools:q.tools.map((t:{name:string})=>t.name),facts:frame.facts})).toBe(true);
  const waiting=frame.waitDependencies?.find((d:{wakeOn:string})=>d.wakeOn==="SUPPLIER_REPLY_RECEIVED");
  if(action==="wait"){expect(waiting,JSON.stringify({facts:frame.facts,previous})).toBeTruthy();if(previous?.output)expect(JSON.parse(previous.output)).toMatchObject({ok:true,code:"RFQ_RECORDED"});}
  const args:Record<string,unknown>=action==="wait"?{dependencyId:waiting.dependencyId,wakeOn:waiting.wakeOn}:{caseEventId:event.id,caseSourceVersion:event.version},attachment=frame.facts.originalInspections[0];
  if(action==="prepare_and_queue_rfq"){
   const run=JSON.parse((await db.appSetting.findFirstOrThrow({where:{organizationId:org,key:"procurement.agent.run.v1:"+caseId}})).value),durable=JSON.parse((await db.appSetting.findFirstOrThrow({where:{organizationId:org,key:"procurement.case.v2:"+caseId}})).value);
   expect(run.ranked).toMatch(/^[a-f0-9]{64}$/);expect(durable.history).toContainEqual(expect.objectContaining({action:"choose_supplier_shortlist",code:"SHORTLIST_SELECTED",ok:true}));
   if(previous?.output)expect(JSON.parse(previous.output)).toMatchObject({ok:true,code:"SHORTLIST_SELECTED",data:{planDigest:run.ranked}});
   ranked=run.ranked;Object.assign(args,{planDigest:ranked});
  }
  if(action==="inspect_original_attachment")Object.assign(args,{attachmentId:attachment.id,sha256:attachment.sha256});
  if(action==="record_case_disposition")Object.assign(args,{disposition:"DEMAND",sourceQuote:subject});
  if(action==="save_extracted_demand")Object.assign(args,{sourceId:attachment.id,worksheetRows:[2,3]});
  if(["get_inventory_coverage","research_public_supplier_leads","research_supplier_candidates"].includes(action))Object.assign(args,{lineIds:frame.facts.stockRows.map((r:{lineId:string})=>r.lineId)});
  if(action==="choose_supplier_shortlist"){
   const proof=JSON.parse(previous.output);expect(proof.code).toBe("SHORTLIST_CANDIDATES_INSPECTED");expect(proof.data.lines).toHaveLength(2);
   const baseline=await buildPlanPayload(caseId);expect(baseline.lines).toHaveLength(2);expect(baseline.lines.every(l=>l.supplierIds.length===3)).toBe(true);expect(new Set(baseline.lines.flatMap(l=>l.supplierIds)).size).toBe(3);
   type Candidate={candidateId:string;evidence:Array<{evidenceId:string;reasonCodes:string[]}>};
   const lines=[];
   for(const line of proof.data.lines as Array<{lineId:string;candidates:Candidate[]}>){
    expect(line.candidates).toHaveLength(6);
    const choices=[],chosen=baseline.lines.find(l=>l.enquiryItemId===line.lineId)!.supplierIds;
    for(const candidate of line.candidates){const ev=candidate.evidence[0],record=await db.sourcingCandidateEvidence.findUniqueOrThrow({where:{id:ev.evidenceId}});if(record.supplierId&&chosen.includes(record.supplierId)){expect(ev.reasonCodes).toContain("FIRST_PARTY_LISTING");expect(ev.reasonCodes).toContain("QUALIFIED_CONTACT");choices.push({candidateId:candidate.candidateId,evidenceId:ev.evidenceId,reasonCodes:["FIRST_PARTY_LISTING","QUALIFIED_CONTACT","PRODUCT_MATCH","PRICE_NEEDS_RFQ"]});}}
    expect(choices).toHaveLength(3);lines.push({lineId:line.lineId,choices});
   }
   Object.assign(args,{evidenceVersion:proof.data.evidenceVersion,lines});
  }
  calls.push(name);return Response.json({id:"wide-model-"+calls.length,model:q.model,status:"completed",output:[{type:"function_call",name,arguments:JSON.stringify(args),call_id:"wide-call-"+calls.length}],usage:{input_tokens:1,output_tokens:1}});
 });
 try{await runWithTenant({organizationId:org,source:"test"},async()=>{
  const owner=await db.user.create({data:{name:"Owner",email:randomUUID()+"@fixture.invalid",role:"OWNER",passwordHash:"fixture",isActive:true}});
  await db.contact.create({data:{email:buyer,kind:"CUSTOMER"}});
  let mailboxId="",procId="";
  for(const [role,address] of [["SALES",sales],["PROCUREMENT",proc]] as const){const box=await saveMailboxConnection({role,provider:"GMAIL",address,status:"CONNECTED",config:{accountEmail:address,googleSubject:"wide-"+role,sendingEnabled:role==="PROCUREMENT",grantedScopes:["https://www.googleapis.com/auth/gmail.readonly",...(role==="PROCUREMENT"?["https://www.googleapis.com/auth/gmail.send"]:[])]},secrets:{ACCESS_TOKEN:"fixture-only",REFRESH_TOKEN:"fixture-only",EXPIRES_AT:String(Date.now()+3600000)}});if(role==="SALES")mailboxId=box.id;else procId=box.id;}
  // Explicit company sourcing-first mode: stock remains unknown, never a fictitious zero inventory.

  await db.sourcingPolicy.create({data:{organizationId:org,commercialWorkflow:"OWNER_APPROVAL",outreachEnabled:true,sourcingMode:"LEGACY_ENQUIRY",escalationJson:JSON.stringify({allowFreshSearch:true,competitionTarget:6,maxContactsPerLine:3})}});
  const configured=await saveWorkspaceAutomationConfig({sourcing:"auto",mail:"auto",negotiation:"off"},{id:owner.id,label:"Fixture owner",role:"OWNER"},org);expect(configured.config.mail).toBe("auto");
  await db.appSetting.create({data:{key:"commercial.limits",value:JSON.stringify({monthlyAiBudgetAed:30,webSearchEnabled:true})}});
  const actor={id:owner.id,organizationId:org,role:"OWNER"},preview=await nativeReadingPreview(actor);expect(preview).toMatchObject({status:"AUTHORIZE",webResearch:true,nonbindingToolEligible:true});expect(await provisionNativeReading(actor,preview!.stamp,true)).toBe("READY");
  const form=new FormData();for(const [k,v] of Object.entries({mode:"enable",mailboxConnectionId:procId,maxRecipientsPerEnquiry:"3",maxSendsPerEnquiry:"3",maxSendsPerDay:"3",validDays:"1",confirm:"yes",negotiation:"no",preliminaryOptions:"yes"}))form.set(k,v);
  expect(await setVerifiedOutreachPolicy(actor,form)).toMatchObject({ok:true,enabled:true});
  const mail=await ingestInboundMessage({channel:"EMAIL",externalMessageId:randomUUID(),from:buyer,to:sales,subject,body:"",nativeSalesOrigin:{provider:"GMAIL",address:sales,connectionId:mailboxId},attachments:[{filename:"schedule.xlsx",buffer:bytes}]});
  const intake=await processInboundMessage(mail.messageId);expect(intake.outcome).toBe("neutral_case_created");caseId=intake.enquiryId!;
  const job=await runNextJob("native-widened-search",{organizationId:org,types:["EXTRACT_ENQUIRY"]});
  const readState=async()=>JSON.parse((await db.appSetting.findFirstOrThrow({where:{organizationId:org,key:"procurement.case.v2:"+caseId}})).value);
  let state=await readState();
  // Each native worker has an explicit ten-turn cap. Verify its actual
  // persisted shortlist and queued same-case continuation before resuming.
  expect(calls,JSON.stringify({job,outcomes,searches,pageReads,caseLast:state.last,caseHeld:state.held,caseHistory:state.history})).toEqual(actions.slice(0,10).map(a=>"request_"+a));
  expect(state.history).toContainEqual(expect.objectContaining({action:"choose_supplier_shortlist",code:"SHORTLIST_SELECTED",ok:true}));
  expect(await db.outboundMessage.count()).toBe(0);
  const continuation=await db.backgroundJob.findFirst({where:{organizationId:org,type:"EXTRACT_ENQUIRY",status:"QUEUED",idempotencyKey:{startsWith:"case-continuation:"+caseId+":"}}});
  expect(continuation,JSON.stringify({caseLast:state.last,caseHistory:state.history})).not.toBeNull();
  await new Promise(resolve=>setTimeout(resolve,Math.max(0,continuation!.runAfter.getTime()-Date.now())+100));
  const resumed=await runNextJob("native-widened-search-continuation",{organizationId:org,types:["EXTRACT_ENQUIRY"]});expect(resumed).toMatchObject({ran:true,jobId:continuation!.id});
  state=await readState();
  expect(calls,JSON.stringify({job,resumed,outcomes,searches,pageReads,caseLast:state.last,caseHeld:state.held,caseHistory:state.history})).toEqual(actions.map(a=>a==="wait"?"wait_for_case_event":"request_"+a));
  expect(outcomes).toContain("PUBLIC_RESEARCH_NO_VERIFIED_SEARCH_RESULTS");expect(outcomes).toContain("PUBLIC_CITATIONS_OBSERVED");
  expect(searches).toHaveLength(2);expect(searches[0]).toContain("official manufacturer or distributor catalogue");expect(searches[1]).toContain("alternative official industrial distributor line cards");
  expect(searches[1]).not.toBe(searches[0]);
  const receipt=await db.appSetting.findFirstOrThrow({where:{key:{startsWith:"procurement.web.v1:"},value:{contains:caseId}}});
  expect(JSON.parse(receipt.value)).toMatchObject({attempt:2,strategy:"distribution",prior:{attempt:1,strategy:"catalogue",settledEmpty:true,responseId:"wide-hosted-1"}});
  const items=await db.enquiryItem.findMany({where:{enquiryId:caseId},orderBy:{lineNo:"asc"}});expect(items.map(r=>[r.description,r.quantity])).toEqual(quantities.map(q=>[description,q]));
  for(const [i,item] of items.entries()){
   expect(JSON.parse(item.matchedStockJson!).coverage).toMatchObject({status:"UNKNOWN",basis:"SOURCING_FIRST_POLICY",fromStock:null,toSource:null,requiredSourcingQty:quantities[i]});
   expect(await linkedPublicCatalogues(db,org,caseId,version,item.id)).toEqual(urls);
   const qualified=await db.sourcingCandidateEvidence.findMany({where:{enquiryItemId:item.id,source:"SEARCH",qualified:true}});
   expect(new Set(qualified.map(r=>r.supplierId)).size).toBe(6);
   for(const row of qualified)expect(JSON.parse(row.evidenceJson).contactProvenance).toMatchObject({verificationStatus:"VERIFIED_PUBLIC_EMAIL",contactCheckStatus:"CHECKED"});
  }
  for(const d of domains){expect(pageReads).toContain("https://"+d+"/catalogue/dn25");expect(pageReads).toContain("https://"+d+"/contact");}
  expect(await db.supplierContact.count()).toBe(6);expect(await db.supplier.count()).toBe(6);
  expect(await db.supplierOffer.count()).toBe(0);expect(await db.outboundMessage.count()).toBe(3);
  expect(JSON.parse((await db.appSetting.findFirstOrThrow({where:{organizationId:org,key:"procurement.agent.run.v1:"+caseId}})).value).ranked).toBe(ranked);
  // Native model-selected, source-digest-bound freeze and dispatch already ran in
  // the actual worker; inspect its immutable plan and its exact sent receipts.
  const plans=await db.sourcingOutreachPlan.findMany({where:{organizationId:org,enquiryId:caseId,status:"FROZEN"}});expect(plans).toHaveLength(1);
  const p=JSON.parse(plans[0].planJson) as Awaited<ReturnType<typeof buildPlanPayload>>;
  expect(caseRfqPlanDigest(p,version)).toBe(ranked);expect(p.suppliers).toHaveLength(3);
  expect(p.lines.map(l=>[l.quantity,l.toSource,l.fromStock])).toEqual(quantities.map(q=>[q,q,0]));
  for(const supplier of p.suppliers)expect(supplier.lines).toHaveLength(2);
  const rfqs=await db.sourcingMessage.findMany({where:{organizationId:org,enquiryId:caseId,kind:"RFQ_INITIAL",status:"SENT"}});expect(rfqs).toHaveLength(3);expect(new Set(rfqs.map(r=>r.recipient)).size).toBe(3);
  for(const row of rfqs){expect(domains.map(d=>"sales@"+d)).toContain(row.recipient);expect(row.senderAddress).toBe(proc);expect(row.outboundMessageId).toBeTruthy();expect(row.providerMessageId).toBeTruthy();expect(row.body).toMatch(/Qty 10 PCS/i);expect(row.body).toMatch(/Qty 20 PCS/i);}
  const exact={exactRfqMessageIds:rfqs.map(r=>r.id)};
  expect(state.last).toBe("WAITING");
  expect(state.history).toContainEqual(expect.objectContaining({action:"prepare_and_queue_rfq",code:"RFQ_RECORDED",ok:true}));
  const modelCount=calls.length;
  await processInboundMessage(mail.messageId);
  await runNextJob("native-widened-duplicate-intake",{organizationId:org,types:["EXTRACT_ENQUIRY"]});
  expect(calls).toHaveLength(modelCount);expect(searches).toHaveLength(2);expect(await db.enquiry.count()).toBe(1);
  expect(await db.sourcingOutreachPlan.findMany({where:{organizationId:org,enquiryId:caseId,status:"FROZEN"},select:{id:true}})).toEqual([{id:plans[0].id}]);
  expect(await dispatchPendingForEnquiry(caseId,exact)).toMatchObject({sent:0});
  expect(await db.sourcingMessage.count({where:{organizationId:org,enquiryId:caseId,kind:"RFQ_INITIAL"}})).toBe(3);
  expect(getRecordedTransportMessages()).toHaveLength(3);
  expect(await db.approval.count()).toBe(0);expect(await db.purchaseOrder.count()).toBe(0);expect(await db.customerQuotation.count()).toBe(0);
 });}finally{fake.mockRestore();setPublicPageFetcherForTests(null);vi.unstubAllEnvs();}
},120_000);
