import {randomUUID} from "node:crypto";
import {spawnSync} from "node:child_process";
import {resolve} from "node:path";
import ExcelJS from "exceljs";
import {expect,it,vi} from "vitest";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {saveMailboxConnection} from "../src/lib/email/mailboxes";
import {nativeReadingPreview,provisionNativeReading} from "../src/lib/procurement/existingTenantIntakePolicy";
import {ingestInboundMessage,processInboundMessage} from "../src/lib/workflow/enquiry";
import {runNextJob} from "../src/lib/workflow/process";
import {supplierSourcePurpose} from "../src/lib/sourcing/sourcePurpose";
import {linkedPublicCatalogues} from "../src/lib/procurement/hostedLeadBridge";
import {setPublicPageFetcherForTests} from "../src/lib/sourcing/pages";
import {buildPlanPayload,freezeOutreachPlan,type PlanPayload} from "../src/lib/unattended/planning";
import {caseRfqPlanDigest} from "../src/lib/procurement/responsesSourcing";
import {outreachPlanningAllowed,currentOutreachGrant} from "../src/lib/procurement/outreachGrant";
import {getRecordedTransportMessages,resetRecordedTransportMessages} from "../src/lib/unattended/transport";

it.each(["verified","no verified contacts","reference-only"] as const)("native public supplier contact research: %s",async mode=>{
 expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const org=(await rawDb.organization.create({data:{name:"Public contact QA",slug:"public-shortlist-"+randomUUID(),defaultCurrency:"AED"}})).id;
 const sales="sales@public-owner.invalid",proc="proc@public-owner.invalid",buyer="buyer@public-owner.invalid";
 const products=["Gate valve DN25 SS316 API 600","Gate valve DN50 SS316 API 600"],subject="Please quote attached workbook";
 const book=new ExcelJS.Workbook();book.addWorksheet("Request").addRows([["Line","Product description","Quantity","Unit"],[1,products[0],10,"PCS"],[2,products[1],20,"PCS"]]);
 const bytes=Buffer.from(await book.xlsx.writeBuffer()),domains=["alpha","beta","gamma","delta","unverified"].map(x=>x+"-valve-fixture.test");
 const actions=["read_request","inspect_original_attachment","record_case_disposition","save_extracted_demand","get_inventory_coverage","research_public_supplier_leads","research_public_supplier_leads","research_supplier_candidates","inspect_supplier_shortlist","choose_supplier_shortlist"],calls:string[]=[],pageReads:string[]=[];
 let hosted=0,caseId="",version="",rankedDigest="",selectedIds:string[][]=[];
 const outcomes:Array<{ok:boolean;code:string;data?:unknown}>=[];
 for(const [k,v] of Object.entries({ARGUS_AGENT_FIRST_ENABLED:"1",ARGUS_RESPONSES_ENABLED:"1",ARGUS_RESPONSES_MODEL:"gpt-6.2-sol",ARGUS_RESPONSES_API_KEY:"fixture-only",ARGUS_RESPONSES_INPUT_USD_PER_M:"2",ARGUS_RESPONSES_OUTPUT_USD_PER_M:"10",ARGUS_RESPONSES_MAX_TURNS:"16",ARGUS_RESPONSES_MAX_CALLS:"24",ARGUS_RESPONSES_PUBLIC_SEARCH:"1",ARGUS_RESPONSES_SEARCH_FEE_USD:"0.01",ARGUS_CASE_GOVERNOR_KEY:"fixture-only",ARGUS_CASE_GOVERNOR_INPUT_USD_PER_M:"8",ARGUS_CASE_GOVERNOR_OUTPUT_USD_PER_M:"40",WEB_SEARCH_PROVIDER:"none"}))vi.stubEnv(k,v);
 resetRecordedTransportMessages();
 setPublicPageFetcherForTests(async href=>{
  const u=new URL(href);expect(domains).toContain(u.hostname);pageReads.push(href);
  const email=mode==="no verified contacts"||u.hostname===domains[4]?"no-reply@"+u.hostname:"sales@"+u.hostname;
  const product=/^\/catalogue\/(dn25|dn50)$/.exec(u.pathname);
  const text=product?(mode==="reference-only"?"Technical comparison index, for reference only. This dealer does not sell the examples below. "+products[product[1]==="dn25"?0:1]:"We manufacture and supply "+products[product[1]==="dn25"?0:1]+". Request a quote."):"Sales contact: "+email;
  return {ok:true,status:"OK",finalUrl:href,text,html:"<p>"+text+"</p>"+(product?'<a href="/contact">Contact sales</a>':'<a href="mailto:'+email+'">'+email+'</a>'),links:product?[u.origin+"/contact"]:[]};
 });
 const fake=vi.spyOn(globalThis,"fetch").mockImplementation(async(input,init)=>{
  const url=new URL(typeof input==="string"||input instanceof URL?input.toString():input.url);expect(url.href).toBe("https://api.openai.com/v1/responses");expect(init?.method).toBe("POST");
  const q=JSON.parse(String(init?.body));expect(q.model).toBe("gpt-6.2-sol");expect(q.store).toBe(false);
  if(q.tools.some((x:{type:string})=>x.type==="web_search")){
   const path=hosted++===0?"dn25":"dn50";expect(q.input).not.toMatch(/DN25|DN50|SS316|API 600|public-owner|@/i);
   const urls=domains.map(d=>"https://"+d+"/catalogue/"+path);urls.splice(1,0,urls[0]+"?tracking=duplicate");
   return Response.json({id:"hosted-"+hosted,status:"completed",usage:{input_tokens:25,output_tokens:10},output:[{type:"web_search_call",status:"completed",action:{type:"search",sources:urls.map(url=>({type:"url",url}))}}]});
  }
  const f=JSON.parse(q.input.filter((v:{role?:string;content?:string})=>v.role==="user"&&v.content?.startsWith('{"task"')).at(-1).content),e=f.events[0];
  version=e.version;
  if(mode!=="verified"&&calls.length>=8){
   const offered=q.tools.map((x:{name:string})=>x.name);
   expect(offered).not.toContain("request_prepare_and_queue_rfq");
   expect(offered).not.toContain("request_choose_supplier_shortlist");
   expect(offered).toContain("wait_for_case_event");
   return Response.json({id:"no-recipient-wait",model:q.model,status:"completed",output:[{type:"function_call",name:"wait_for_case_event",arguments:JSON.stringify({dependencyId:"HOLD",wakeOn:"SAFETY_REVIEW"}),call_id:"no-recipient-wait"}],usage:{input_tokens:1,output_tokens:1}});
  }
  const action=actions[calls.length],name="request_"+action;expect(q.tools.some((t:{name:string})=>t.name===name),JSON.stringify({action,calls,tools:q.tools.map((t:{name:string})=>t.name),facts:f.facts})).toBe(true);
  const prior=q.input.filter((v:{type?:string})=>v.type==="function_call_output").at(-1);if(prior?.output)outcomes.push(JSON.parse(prior.output));
  const args:Record<string,unknown>={caseEventId:e.id,caseSourceVersion:e.version},att=f.facts.originalInspections[0];
  if(action==="inspect_original_attachment")Object.assign(args,{attachmentId:att.id,sha256:att.sha256});
  if(action==="record_case_disposition")Object.assign(args,{disposition:"DEMAND",sourceQuote:subject});
  if(action==="save_extracted_demand")Object.assign(args,{sourceId:att.id,worksheetRows:[2,3]});
  if(action==="get_inventory_coverage"||action==="research_supplier_candidates")Object.assign(args,{lineIds:f.facts.stockRows.map((r:{lineId:string})=>r.lineId)});
  if(action==="research_public_supplier_leads")Object.assign(args,{lineIds:[f.facts.stockRows[hosted].lineId]});
  if(action==="choose_supplier_shortlist"){
   const proof=JSON.parse(prior.output);expect(proof.code).toBe("SHORTLIST_CANDIDATES_INSPECTED");expect(proof.data.lines).toHaveLength(2);
   const baseline=await buildPlanPayload(caseId);selectedIds=baseline.lines.map(l=>l.supplierIds);
   expect(selectedIds.every(x=>x.length===3)).toBe(true);
   expect(new Set(selectedIds.flat()).size).toBe(3); // equal credible candidate sets are grouped across both lines
   for(const l of proof.data.lines)expect(l.candidates).toHaveLength(4);
   type Candidate={candidateId:string;evidence:Array<{evidenceId:string;reasonCodes:string[]}>};
   const lines=[];
   for(const l of proof.data.lines as Array<{lineId:string;candidates:Candidate[]}>){
    const chosen=baseline.lines.find(x=>x.enquiryItemId===l.lineId)!.supplierIds,choices=[];
    for(const c of l.candidates){const ev=c.evidence[0];const record=await db.sourcingCandidateEvidence.findUniqueOrThrow({where:{id:ev.evidenceId}});if(record.supplierId&&chosen.includes(record.supplierId)){
      expect(ev.reasonCodes).toContain("FIRST_PARTY_LISTING");expect(ev.reasonCodes).toContain("QUALIFIED_CONTACT");expect(ev.reasonCodes).not.toContain("VERIFIED_IDENTITY");
      choices.push({candidateId:c.candidateId,evidenceId:ev.evidenceId,reasonCodes:["FIRST_PARTY_LISTING","QUALIFIED_CONTACT","PRODUCT_MATCH","PRICE_NEEDS_RFQ"]});
    }}
    expect(choices).toHaveLength(3);lines.push({lineId:l.lineId,choices});
   }
   Object.assign(args,{evidenceVersion:proof.data.evidenceVersion,lines});
  }
  calls.push(name);return Response.json({id:"fixture-"+calls.length,model:q.model,status:"completed",output:[{type:"function_call",name,arguments:JSON.stringify(args),call_id:"call-"+calls.length}],usage:{input_tokens:1,output_tokens:1}});
 });
 try{await runWithTenant({organizationId:org,source:"test"},async()=>{
  const owner=await db.user.create({data:{name:"Owner",email:randomUUID()+"@fixture.invalid",role:"OWNER",passwordHash:"fixture",isActive:true}});
  await db.contact.create({data:{email:buyer,kind:"CUSTOMER"}});
  let mailboxId="";
  for(const [role,address] of [["SALES",sales],["PROCUREMENT",proc]] as const){const box=await saveMailboxConnection({role,provider:"GMAIL",address,status:"CONNECTED",config:{accountEmail:address,googleSubject:"fixture-"+role,sendingEnabled:role==="PROCUREMENT",grantedScopes:["https://www.googleapis.com/auth/gmail.readonly",...(role==="PROCUREMENT"?["https://www.googleapis.com/auth/gmail.send"]:[])]},secrets:{ACCESS_TOKEN:"fixture-only",REFRESH_TOKEN:"fixture-only",EXPIRES_AT:String(Date.now()+3600000)}});if(role==="SALES")mailboxId=box.id;}
  const location=await db.inventoryLocation.create({data:{name:"Fixture warehouse",code:"QA"}}),bindings=[];
  for(const [i,description] of products.entries()){const product=await db.product.create({data:{name:description,sku:"QA-"+i,category:"Valves",unit:"pcs"}});
    await db.inventoryStock.create({data:{productId:product.id,locationId:location.id,quantityOnHand:0,quantityReserved:0,lastUpdatedAt:new Date(Date.now()-1000)}});
    bindings.push({buyerAddress:buyer,description,orderUnit:"PCS",productId:product.id,sku:product.sku,validUntil:new Date(Date.now()+86400000).toISOString()});
  }
  await db.sourcingPolicy.create({data:{organizationId:org,commercialWorkflow:"OWNER_APPROVAL",outreachEnabled:true,sourcingMode:"LEGACY_ENQUIRY",escalationJson:JSON.stringify({allowFreshSearch:true,competitionTarget:4,maxContactsPerLine:3,optionInventoryBindings:bindings})}});
  await db.appSetting.create({data:{organizationId:org,key:"commercial.limits",value:JSON.stringify({monthlyAiBudgetAed:30,webSearchEnabled:true})}});
  const actor={id:owner.id,organizationId:org,role:"OWNER"};const preview=await nativeReadingPreview(actor);expect(preview).toMatchObject({status:"AUTHORIZE",webResearch:true,nonbindingToolEligible:true});expect(await provisionNativeReading(actor,preview!.stamp,true)).toBe("READY");
  const mail=await ingestInboundMessage({channel:"EMAIL",externalMessageId:randomUUID(),from:buyer,to:sales,subject,body:"",nativeSalesOrigin:{provider:"GMAIL",address:sales,connectionId:mailboxId},attachments:[{filename:"schedule.xlsx",buffer:bytes}]});
  const admitted=await processInboundMessage(mail.messageId);expect(admitted.outcome).toBe("neutral_case_created");caseId=admitted.enquiryId!;
  const job=await runNextJob("native-hosted-shortlist",{organizationId:org,types:["EXTRACT_ENQUIRY"]});
  const state=JSON.parse((await db.appSetting.findFirstOrThrow({where:{organizationId:org,key:"procurement.case.v2:"+caseId}})).value);
  if(mode!=="verified"){
   expect(calls,JSON.stringify({job,state,hosted,outcomes})).toEqual(actions.slice(0,8).map(a=>"request_"+a));
   expect(hosted).toBe(2);
   expect(await db.sourcingCandidateEvidence.count({where:{enquiryId:caseId,qualified:true}})).toBe(0);
   if(mode==="no verified contacts")expect(await db.supplierContact.count()).toBe(0);
   if(mode==="reference-only"){const stored=await db.enquiryItem.findMany({where:{enquiryId:caseId},orderBy:{lineNo:"asc"}});expect(stored.map(r=>[r.description,JSON.parse(r.matchedStockJson??"{}").coverage?.status])).toEqual(products.map(d=>[d,"CONFIRMED_SHORT"]));console.log("NATIVE_REFERENCE_ONLY " + JSON.stringify({hosted,pageReads,qualified:await db.sourcingCandidateEvidence.count({where:{enquiryId:caseId,qualified:true}}),contacts:await db.supplierContact.count(),outcomes}));}
   expect(await db.sourcingMessage.count()).toBe(0);expect(await db.outboundMessage.count()).toBe(0);
   expect(await db.approval.count()).toBe(0);expect(getRecordedTransportMessages()).toHaveLength(0);
   // A repeat provider notification must not invent an address, create a new
   // enquiry or proactively burn further search calls without a new circumstance.
   await processInboundMessage(mail.messageId);
   await runNextJob("native-no-contact-repeat",{organizationId:org,types:["EXTRACT_ENQUIRY"]});
   expect(hosted).toBe(2);expect(await db.enquiry.count()).toBe(1);
   expect(await db.sourcingMessage.count()+await db.outboundMessage.count()).toBe(0);
   return;
  }
  expect(calls,JSON.stringify({job,state,hosted,outcomes,pageReads})).toEqual(actions.map(a=>"request_"+a));expect(hosted).toBe(2);
  const lines=await db.enquiryItem.findMany({where:{enquiryId:caseId},orderBy:{lineNo:"asc"}});
  expect(lines).toHaveLength(2);
  for(const [i,l] of lines.entries()){
   const linked=await linkedPublicCatalogues(db,org,caseId,version,l.id);
   expect(linked).toEqual(domains.map(d=>"https://"+d+"/catalogue/"+(i?"dn50":"dn25")));expect(await linkedPublicCatalogues(db,org,caseId,"wrong-version",l.id)).toEqual([]);
   for(const d of domains)expect(pageReads).toContain("https://"+d+"/catalogue/"+(i?"dn50":"dn25"));
   const ev=await db.sourcingCandidateEvidence.findMany({where:{enquiryItemId:l.id,source:"SEARCH",qualified:true}});
   expect(new Set(ev.map(x=>x.supplierId)).size).toBe(4);
   for(const row of ev){const e=JSON.parse(row.evidenceJson);expect(e.contactProvenance).toMatchObject({verificationStatus:"VERIFIED_PUBLIC_EMAIL",contactCheckStatus:"CHECKED"});expect(e.contactProvenance.verifiedEmail).not.toContain("no-reply");}
  }
  for(const d of domains)expect(pageReads).toContain("https://"+d+"/contact");
  expect(await db.supplier.count()).toBe(4);expect(await db.supplier.count({where:{identityStatus:"VERIFIED"}})).toBe(0);
  expect(await db.supplierContact.count()).toBe(4);
  expect(await db.sourcingMessage.count()).toBe(0);
  // Freshly observed contact is not standing live authorization. Recording
  // permission below never dispatches. Use the exact native-selected
  // plan and actual freeze function, not a fake commercial permission record.
  vi.stubEnv("ARGUS_TRANSPORT","off");
  expect(await outreachPlanningAllowed(db,org,caseId,"RFQ_INITIAL")).toBeNull();
  vi.stubEnv("ARGUS_TRANSPORT","recording");
  const machine=JSON.parse((await db.appSetting.findFirstOrThrow({where:{organizationId:org,key:"procurement.agent.run.v1:"+caseId}})).value);
  rankedDigest=machine.ranked;expect(rankedDigest).toMatch(/^[a-f0-9]{64}$/);
  const verify=async(c:Parameters<NonNullable<Parameters<typeof freezeOutreachPlan>[2]>>[0],p:PlanPayload,sender:string|null)=>{
   expect(caseRfqPlanDigest(p,version)).toBe(rankedDigest);expect(sender).toBe(proc);expect(p.suppliers).toHaveLength(3);
   for(const s of p.suppliers){expect(await currentOutreachGrant(c,org,caseId,"RFQ_INITIAL",s.supplierEmail,sender)).toBe("recording");expect(s.lines).toHaveLength(2);}
   return "recording";
  };
  const frozen=await freezeOutreachPlan(caseId,null,verify,"recording",version);expect(frozen.createdMessages).toBe(3);
  const rows=await db.sourcingMessage.findMany({where:{enquiryId:caseId,kind:"RFQ_INITIAL"},orderBy:{id:"asc"}});
  expect(rows).toHaveLength(3);expect(new Set(rows.map(r=>r.recipient)).size).toBe(3);
  for(const r of rows){expect(r).toMatchObject({status:"QUEUED",providerMessageId:null});expect(r.outboundMessageId).toBeTruthy();const ledger=await db.outboundMessage.findUniqueOrThrow({where:{id:r.outboundMessageId!}});expect(ledger).toMatchObject({status:"PENDING",attempts:0,providerMessageId:null,recipient:r.recipient});expect(r.recipient).toMatch(/^sales@(?:alpha|beta|gamma|delta)-valve-fixture\.test$/);for(const p of products)expect(r.body).toContain(p);}
  const again=await freezeOutreachPlan(caseId,null,verify,"recording",version);expect(again).toMatchObject({planId:frozen.planId,createdMessages:0});
  const code="import {runWithTenant} from './src/lib/tenant';import {freezeOutreachPlan} from './src/lib/unattended/planning';import {caseRfqPlanDigest} from './src/lib/procurement/responsesSourcing';import {currentOutreachGrant} from './src/lib/procurement/outreachGrant';import {rawDb} from './src/lib/db';(async()=>{globalThis.fetch=async()=>{throw Error('No network')};const org=process.env.TEST_PUBLIC_ORG!,id=process.env.TEST_PUBLIC_ID!,v=process.env.TEST_PUBLIC_VERSION!,d=process.env.TEST_PUBLIC_DIGEST!;const f=await runWithTenant({organizationId:org,source:'test'},()=>freezeOutreachPlan(id,null,async(tx,p,sender)=>{if(caseRfqPlanDigest(p,v)!==d)throw Error('Digest changed');for(const s of p.suppliers)if(await currentOutreachGrant(tx,org,id,'RFQ_INITIAL',s.supplierEmail,sender)!=='recording')throw Error('No recording scope');return 'recording'},'recording',v));console.log('FRESH_FREEZE '+JSON.stringify(f));await rawDb.\$disconnect()})().catch(e=>{console.error(e);process.exit(1)})";
  const child=spawnSync(process.execPath,["--conditions=react-server",resolve("node_modules/tsx/dist/cli.mjs"),"-e",code],{cwd:process.cwd(),env:{...process.env,NODE_OPTIONS:(process.env.NODE_OPTIONS??"")+" --conditions=react-server",TEST_PUBLIC_ORG:org,TEST_PUBLIC_ID:caseId,TEST_PUBLIC_VERSION:version,TEST_PUBLIC_DIGEST:rankedDigest},encoding:"utf8",timeout:40000,windowsHide:true});
  expect(child.status,child.stdout+child.stderr).toBe(0);expect(JSON.parse(child.stdout.split(/\r?\n/).find(x=>x.startsWith("FRESH_FREEZE "))!.slice(13))).toMatchObject({planId:frozen.planId,createdMessages:0});
  expect(await db.sourcingMessage.findMany({where:{enquiryId:caseId,kind:"RFQ_INITIAL"},orderBy:{id:"asc"}})).toEqual(rows);
  // Removing an unselected alternative does not revoke a frozen exact choice.
  const extra=await db.supplier.findFirstOrThrow({where:{id:{notIn:selectedIds.flat()}}});
  await db.supplier.update({where:{id:extra.id},data:{doNotContact:true}});
  expect(await freezeOutreachPlan(caseId,null,verify,"recording",version)).toMatchObject({planId:frozen.planId,createdMessages:0});
  // Changed selected address or selected proof must never be silently rebound.
  const chosen=await db.supplier.findUniqueOrThrow({where:{id:selectedIds[0][0]},include:{contacts:true}});
  const alternate="changed@"+chosen.email!.split("@")[1];
  await db.supplier.update({where:{id:chosen.id},data:{email:alternate}});
  await db.supplierContact.updateMany({where:{supplierId:chosen.id},data:{email:alternate}});
  await expect(freezeOutreachPlan(caseId,null,verify,"recording",version)).rejects.toThrow();
  await db.supplier.update({where:{id:chosen.id},data:{email:chosen.email}});
  for(const c of chosen.contacts)await db.supplierContact.update({where:{id:c.id},data:{email:c.email}});
  const ev=await db.sourcingCandidateEvidence.findFirstOrThrow({where:{enquiryItemId:lines[0].id,supplierId:chosen.id,qualified:true,source:"SEARCH"}});
  await db.sourcingCandidateEvidence.update({where:{id:ev.id},data:{evidenceJson:JSON.stringify({...JSON.parse(ev.evidenceJson),unexpectedEvidenceChange:true})}});
  await expect(freezeOutreachPlan(caseId,null,verify,"recording",version)).rejects.toThrow();
  await db.sourcingCandidateEvidence.update({where:{id:ev.id},data:{evidenceJson:ev.evidenceJson}});
  // Even concordantly altered subject/body in both ledgers cannot masquerade
  // as the immutable originally frozen draft.
  const m=rows[0],l=await db.outboundMessage.findUniqueOrThrow({where:{id:m.outboundMessageId!}});
  await db.sourcingMessage.update({where:{id:m.id},data:{body:m.body+" Extra changed requirement",subject:"Changed subject"}});
  await db.outboundMessage.update({where:{id:l.id},data:{body:l.body+" Extra changed requirement",subject:"Changed subject"}});
  await expect(freezeOutreachPlan(caseId,null,verify,"recording",version)).rejects.toThrow("NATIVE_FROZEN_DRAFT_CHANGED");
  await db.sourcingMessage.update({where:{id:m.id},data:{body:m.body,subject:m.subject}});
  await db.outboundMessage.update({where:{id:l.id},data:{body:l.body,subject:l.subject}});
  await db.outboundMessage.update({where:{id:l.id},data:{status:"UNKNOWN",attempts:1}});
  await expect(freezeOutreachPlan(caseId,null,verify,"recording",version)).rejects.toThrow("NATIVE_FROZEN_DRAFT_STATUS_NEEDS_RECONCILIATION");
  await db.outboundMessage.update({where:{id:l.id},data:{status:"PENDING",attempts:0}});
  vi.stubEnv("ARGUS_TRANSPORT","off");
  await expect(freezeOutreachPlan(caseId,null,verify,"recording",version)).rejects.toThrow();
  vi.stubEnv("ARGUS_TRANSPORT","recording");
  expect(await freezeOutreachPlan(caseId,null,verify,"recording",version)).toMatchObject({planId:frozen.planId,createdMessages:0});
  const finalRows=await db.sourcingMessage.findMany({where:{enquiryId:caseId,kind:"RFQ_INITIAL"},orderBy:{id:"asc"}});
  expect(finalRows.map(r=>({id:r.id,subject:r.subject,body:r.body,recipient:r.recipient,status:r.status,outboundMessageId:r.outboundMessageId}))).toEqual(rows.map(r=>({id:r.id,subject:r.subject,body:r.body,recipient:r.recipient,status:r.status,outboundMessageId:r.outboundMessageId})));
  expect(getRecordedTransportMessages()).toHaveLength(0);expect(await db.outboundMessage.count()).toBe(3);expect(await db.outboundMessage.count({where:{status:"PENDING",attempts:0,providerMessageId:null}})).toBe(3);expect(await db.supplierOffer.count()).toBe(0);expect(await db.approval.count()).toBe(0);
  console.log("NATIVE_PUBLIC_CONTACT_ACCEPTANCE "+JSON.stringify({hosted,independentPageReads:pageReads.length,lines:lines.length,qualifiedPerLine:4,selectedPerLine:3,groups:rows.length,groupedLines:6,queuedUnsent:true,recordedTransport:0,restartDuplicateMessages:0,providerQuality:"scripted fixture only"}));
 });}finally{fake.mockRestore();setPublicPageFetcherForTests(null);vi.unstubAllEnvs();}
},180000);

it("holds page-wide reference and seller disavowal without blocking unrelated disclaimers",()=>{
 const u="https://supplier.fixture.invalid/catalogue/parts";
 expect(supplierSourcePurpose(u,"Technical comparison index, for reference only. Gate valves gate valves.")).toBe("REVIEW");
 expect(supplierSourcePurpose(u,"This dealer does not sell the examples below. Gate valves.")).toBe("REVIEW");
 expect(supplierSourcePurpose(u,"We manufacture and supply gate valves. A drawing for another product is for reference only.")).toBe("OTHER");
 expect(supplierSourcePurpose(u,"We stock gate valves. We do not sell paint." )).toBe("OTHER");
});
