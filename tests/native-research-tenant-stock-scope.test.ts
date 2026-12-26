import {randomUUID} from "node:crypto";
import ExcelJS from "exceljs";
import {expect,it,vi} from "vitest";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {saveMailboxConnection} from "../src/lib/email/mailboxes";
import {nativeReadingPreview,provisionNativeReading} from "../src/lib/procurement/existingTenantIntakePolicy";
import {setVerifiedOutreachPolicy} from "../src/lib/procurement/durableOutreachOwner";
import {ingestInboundMessage,processInboundMessage} from "../src/lib/workflow/enquiry";
import {runNextJob} from "../src/lib/workflow/process";
import {linkedPublicCatalogues} from "../src/lib/procurement/hostedLeadBridge";
import {setPublicPageFetcherForTests} from "../src/lib/sourcing/pages";
import {normalizeDomain} from "../src/lib/sourcing/contacts";
import {supplierIdentity} from "../src/lib/sourcing/classification";
import {researchCandidateKey} from "../src/lib/sourcing/research/engine";
import {getRecordedTransportMessages,resetRecordedTransportMessages} from "../src/lib/unattended/transport";

it("shares neither public research nor candidate evidence across tenants, and deduplicates same-domain listings without researching covered stock or a service line",async()=>{
 expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const org=(await rawDb.organization.create({data:{name:"Research scope fixture",slug:"research-scope-"+randomUUID(),defaultCurrency:"AED"}})).id;
 const foreign=(await rawDb.organization.create({data:{name:"Foreign research fixture",slug:"research-foreign-"+randomUUID(),defaultCurrency:"AED"}})).id;
 const sales="sales@scope-fixture.invalid",proc="proc@scope-fixture.invalid",buyer="buyer@scope-fixture.invalid",subject="Please quote attached workbook";
 const products=["Gate valve DN25 SS316 API 600","M12 x 50 hex bolt DIN 933 A2-70","Hydrotest service for pipe spools"],quantities=[10,20,1];
 const book=new ExcelJS.Workbook();book.addWorksheet("Request").addRows([["Line","Product description","Quantity","Unit"],...products.map((p,i)=>[i+1,p,quantities[i],"PCS"])]);
 const bytes=Buffer.from(await book.xlsx.writeBuffer());
 const domains=["scope-alpha-valve.test","scope-beta-valve.test"];
 const urls=["https://www."+domains[0]+"/catalogue/dn25","https://"+domains[0]+"/other-listing/dn25","https://"+domains[1]+"/catalogue/dn25"];
 const legacyCandidate=(sourceUrl:string)=>({adapter:"PUBLIC_WEB",supplierName:"Example",title:"Gate valve",sourceUrl,retrievedAt:new Date()});
 expect(researchCandidateKey(legacyCandidate(urls[0]))).toBe(researchCandidateKey(legacyCandidate(urls[1])));
 expect(researchCandidateKey(legacyCandidate(urls[0]))).not.toBe(researchCandidateKey(legacyCandidate(urls[2])));
 expect(supplierIdentity(legacyCandidate(urls[0]))).toBe(supplierIdentity(legacyCandidate(urls[1])));
 expect(supplierIdentity(legacyCandidate(urls[0]))).not.toBe(supplierIdentity(legacyCandidate(urls[2])));
 const calls:string[]=[],outcomes:string[]=[],pageReads:string[]=[];
 const actions=["read_request","inspect_original_attachment","record_case_disposition","save_extracted_demand","get_inventory_coverage","research_public_supplier_leads","research_public_supplier_leads","research_supplier_candidates","inspect_supplier_shortlist","wait"];
 let hosted=0,caseId="",version="",lineIds:string[]=[];
 for(const [k,v] of Object.entries({ARGUS_AGENT_FIRST_ENABLED:"1",ARGUS_RESPONSES_ENABLED:"1",ARGUS_RESPONSES_MODEL:"gpt-6.2-sol",ARGUS_RESPONSES_API_KEY:"fixture-only",ARGUS_RESPONSES_INPUT_USD_PER_M:"2",ARGUS_RESPONSES_OUTPUT_USD_PER_M:"10",ARGUS_RESPONSES_MAX_TURNS:"16",ARGUS_RESPONSES_MAX_CALLS:"24",ARGUS_RESPONSES_PUBLIC_SEARCH:"1",ARGUS_RESPONSES_SEARCH_FEE_USD:"0.01",WEB_SEARCH_PROVIDER:"none"}))vi.stubEnv(k,v);
 resetRecordedTransportMessages();
 setPublicPageFetcherForTests(async href=>{
  const u=new URL(href),domain=normalizeDomain(href)!;expect(domains).toContain(domain);pageReads.push(href);
  const email="sales@"+domain,listing=u.pathname!=="/contact",text=listing?"We manufacture and supply "+products[0]+". Request a quote.":"Sales contact: "+email;
  return {ok:true,status:"OK",finalUrl:href,text,html:"<p>"+text+"</p>"+(listing?'<a href="/contact">Contact sales</a>':'<a href="mailto:'+email+'">'+email+'</a>'),links:listing?[u.origin+"/contact"]:[]};
 });
 const fake=vi.spyOn(globalThis,"fetch").mockImplementation(async(input,init)=>{
  const u=new URL(typeof input==="string"||input instanceof URL?input.toString():input.url);expect(u.href).toBe("https://api.openai.com/v1/responses");expect(init?.method).toBe("POST");const q=JSON.parse(String(init?.body));expect(q.model).toBe("gpt-6.2-sol");
  if(q.tools.some((t:{type:string})=>t.type==="web_search")){
   hosted++;expect(q.input).not.toMatch(/DN25|SS316|API 600|M12|hydrotest|@/i);
   return Response.json({id:"scope-hosted-"+hosted,status:"completed",usage:{input_tokens:25,output_tokens:10},output:[{type:"web_search_call",status:"completed",action:{type:"search",sources:urls.map(url=>({type:"url",url}))}}]});
  }
  const frame=JSON.parse(q.input.filter((v:{role?:string;content?:string})=>v.role==="user"&&v.content?.startsWith('{"task"')).at(-1).content),e=frame.events[0];version=e.version;
  const prior=q.input.filter((v:{type?:string})=>v.type==="function_call_output").at(-1);if(prior?.output)outcomes.push(JSON.parse(prior.output).code);
  const i=calls.length,action=actions[i],name=action==="wait"?"wait_for_case_event":"request_"+action;
  expect(q.tools.some((t:{name:string})=>t.name===name),JSON.stringify({name,facts:frame.facts,tools:q.tools.map((t:{name:string})=>t.name)})).toBe(true);
  const att=frame.facts.originalInspections[0],args:Record<string,unknown>=action==="wait"?{dependencyId:"HOLD",wakeOn:"SAFETY_REVIEW"}:{caseEventId:e.id,caseSourceVersion:e.version};
  if(action==="inspect_original_attachment")Object.assign(args,{attachmentId:att.id,sha256:att.sha256});
  if(action==="record_case_disposition")Object.assign(args,{disposition:"DEMAND",sourceQuote:subject});
  if(action==="save_extracted_demand")Object.assign(args,{sourceId:att.id,worksheetRows:[2,3,4]});
  if(action==="get_inventory_coverage"){lineIds=frame.facts.stockRows.map((r:{lineId:string})=>r.lineId);Object.assign(args,{lineIds});}
  if(action==="research_public_supplier_leads")Object.assign(args,{lineIds:i===5?[lineIds[1],lineIds[2]]:[lineIds[0]]});
  if(action==="research_supplier_candidates")Object.assign(args,{lineIds:[lineIds[0]]});
  calls.push(name);return Response.json({id:"scope-model-"+calls.length,model:q.model,status:"completed",output:[{type:"function_call",name,arguments:JSON.stringify(args),call_id:"scope-call-"+calls.length}],usage:{input_tokens:1,output_tokens:1}});
 });
 try{
  await runWithTenant({organizationId:org,source:"test"},async()=>{
   const owner=await db.user.create({data:{organizationId:org,name:"Owner",email:randomUUID()+"@fixture.invalid",role:"OWNER",passwordHash:"fixture",isActive:true}}),actor={id:owner.id,organizationId:org,role:"OWNER"};
   await db.contact.create({data:{email:buyer,kind:"CUSTOMER"}});
   const boxes=[];for(const [role,address] of [["SALES",sales],["PROCUREMENT",proc]] as const)boxes.push(await saveMailboxConnection({role,provider:"GMAIL",address,status:"CONNECTED",config:{accountEmail:address,googleSubject:"scope-"+role,sendingEnabled:role==="PROCUREMENT",grantedScopes:["https://www.googleapis.com/auth/gmail.readonly",...(role==="PROCUREMENT"?["https://www.googleapis.com/auth/gmail.send"]:[])]},secrets:{ACCESS_TOKEN:"fixture-only",REFRESH_TOKEN:"fixture-only",EXPIRES_AT:String(Date.now()+3600000)}}));
   const location=await db.inventoryLocation.create({data:{name:"Fixture warehouse",code:"QA"}}),bindings=[];
   for(const i of [0,1]){const product=await db.product.create({data:{name:products[i],sku:"QA-"+i,category:i===0?"Valves":"Fasteners",unit:"pcs"}});await db.inventoryStock.create({data:{productId:product.id,locationId:location.id,quantityOnHand:i===0?0:quantities[i],quantityReserved:0,lastUpdatedAt:new Date(Date.now()-1000)}});bindings.push({buyerAddress:buyer,description:products[i],orderUnit:"PCS",productId:product.id,sku:product.sku,validUntil:new Date(Date.now()+86400000).toISOString()});}
   await db.sourcingPolicy.create({data:{organizationId:org,commercialWorkflow:"OWNER_APPROVAL",outreachEnabled:true,sourcingMode:"LEGACY_ENQUIRY",escalationJson:JSON.stringify({allowFreshSearch:true,competitionTarget:2,maxContactsPerLine:3,optionInventoryBindings:bindings})}});
   await db.appSetting.create({data:{organizationId:org,key:"commercial.limits",value:JSON.stringify({monthlyAiBudgetAed:30,webSearchEnabled:true})}});
   const preview=await nativeReadingPreview(actor);expect(preview).toMatchObject({status:"AUTHORIZE",webResearch:true});expect(await provisionNativeReading(actor,preview!.stamp,true)).toBe("READY");
   const form=new FormData();for(const [k,v] of Object.entries({mode:"enable",mailboxConnectionId:boxes[1].id,maxRecipientsPerEnquiry:"3",maxSendsPerEnquiry:"3",maxSendsPerDay:"3",validDays:"1",confirm:"yes",negotiation:"no",preliminaryOptions:"yes"}))form.set(k,v);
   expect(await setVerifiedOutreachPolicy(actor,form)).toMatchObject({ok:true,enabled:true});
   const mail=await ingestInboundMessage({channel:"EMAIL",externalMessageId:randomUUID(),from:buyer,to:sales,subject,body:"",nativeSalesOrigin:{provider:"GMAIL",address:sales,connectionId:boxes[0].id},attachments:[{filename:"schedule.xlsx",buffer:bytes}]});
   const admitted=await processInboundMessage(mail.messageId);expect(admitted.outcome).toBe("neutral_case_created");caseId=admitted.enquiryId!;
   const job=await runNextJob("native-research-scope",{organizationId:org,types:["EXTRACT_ENQUIRY"]});
   expect(calls,JSON.stringify({job,outcomes,pageReads})).toEqual(actions.map(a=>a==="wait"?"wait_for_case_event":"request_"+a));
   expect(hosted).toBe(1);expect(outcomes.filter(c=>c==="PUBLIC_GENERIC_CATEGORY_NOT_ESTABLISHED")).toHaveLength(1);expect(outcomes).toContain("PUBLIC_CITATIONS_OBSERVED");
   const lines=await db.enquiryItem.findMany({where:{enquiryId:caseId},orderBy:{lineNo:"asc"}});expect(lines.map(r=>[r.description,r.quantity])).toEqual(products.map((p,i)=>[p,quantities[i]]));
   expect(JSON.parse(lines[1].matchedStockJson!).coverage).toMatchObject({status:"CONFIRMED_COVERED",fromStock:20,toSource:0});
   expect(await linkedPublicCatalogues(db,org,caseId,version,lines[0].id)).toEqual(urls);
   for(const line of lines.slice(1)){expect(await linkedPublicCatalogues(db,org,caseId,version,line.id)).toEqual([]);expect(await db.sourcingCandidateEvidence.count({where:{enquiryItemId:line.id}})).toBe(0);}
   const evidence=await db.sourcingCandidateEvidence.findMany({where:{enquiryId:caseId,qualified:true,source:"SEARCH"}});
   expect(new Set(evidence.map(r=>r.supplierId)).size).toBe(2);
   expect(evidence.every(r=>r.enquiryItemId===lines[0].id&&r.organizationId===org)).toBe(true);
   expect(await db.supplier.count()).toBe(2);expect(await db.supplierContact.count()).toBe(2);
   expect(pageReads.every(url=>domains.includes(normalizeDomain(url)!))).toBe(true);
   expect(await db.aiUsage.count({where:{organizationId:org,enquiryId:caseId,jobType:"procurement.web.responses"}})).toBe(1);
   expect(await db.sourcingMessage.count()).toBe(0);expect(await db.supplierOffer.count()).toBe(0);expect(await db.approval.count()).toBe(0);expect(await db.outboundMessage.count()).toBe(0);
  });
  await runWithTenant({organizationId:foreign,source:"test"},async()=>{
   expect(await linkedPublicCatalogues(db,foreign,caseId,version,lineIds[0])).toEqual([]);
   expect(await db.sourcingCandidateEvidence.findMany({where:{enquiryId:caseId}})).toEqual([]);
   expect(await db.supplierContact.count()).toBe(0);expect(await db.supplier.count()).toBe(0);expect(await db.aiUsage.count()).toBe(0);
  });
  expect(getRecordedTransportMessages()).toHaveLength(0);
 }finally{fake.mockRestore();setPublicPageFetcherForTests(null);vi.unstubAllEnvs();}
},120_000);
