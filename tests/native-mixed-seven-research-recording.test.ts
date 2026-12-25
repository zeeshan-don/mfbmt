import {expect,it,vi} from "vitest";
import {randomUUID} from "node:crypto";
import ExcelJS from "exceljs";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {saveMailboxConnection} from "../src/lib/email/mailboxes";
import {nativeReadingPreview,provisionNativeReading} from "../src/lib/procurement/existingTenantIntakePolicy";
import {setVerifiedOutreachPolicy} from "../src/lib/procurement/durableOutreachOwner";
import {ingestInboundMessage,processInboundMessage} from "../src/lib/workflow/enquiry";
import {runNextJob} from "../src/lib/workflow/process";
import {setPublicPageFetcherForTests} from "../src/lib/sourcing/pages";
import {getRecordedTransportMessages,resetRecordedTransportMessages} from "../src/lib/unattended/transport";
import {linkedPublicCatalogues} from "../src/lib/procurement/hostedLeadBridge";

it.each(["default-cap","authorized-fixture-three"] as const)("native seven-line mixed stock keeps history research-only and bounds retry to affected public line: %s",async mode=>{
 expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const org=(await rawDb.organization.create({data:{name:"Mixed stock recording fixture",slug:"mixed-seven-"+randomUUID(),defaultCurrency:"AED"}})).id;
 const sales="sales@mixed-seven.invalid",proc="proc@mixed-seven.invalid",buyer="buyer@mixed-seven.invalid",subject="Please quote the attached schedule";
 const rows=[["SS BOLT 16X70",30],["SS SELF LOCKING NUT M16",50],["MS TAPPING BOLT FULL THREAD M20X40",50],["MS NUT&BOLT 20X70",80],["MS NUT&BOLT 16X60",50],["MS NUT&BOLT 12X50",50],["MS NUT&BOLT 18X80",12]] as const;
 const domains=["zero-seller.test","partial-seller.test","history-seller.test"],urls=domains.map(d=>"https://"+d+"/catalogue"),products=[rows[1][0],rows[2][0],rows[4][0]],pageReads:string[]=[];
 const book=new ExcelJS.Workbook();book.addWorksheet("Request").addRows([["Line","Product description","Quantity","Unit"],...rows.map(([d,q],i)=>[i+1,d,q,"PCS"])]);const bytes=Buffer.from(await book.xlsx.writeBuffer());
 const steps=["read_request","inspect_original_attachment","record_case_disposition","save_extracted_demand","get_inventory_coverage","research_public_supplier_leads","research_public_supplier_leads","research_public_supplier_leads","research_supplier_candidates","wait"],calls:string[]=[],observed:Record<string,unknown>[]=[];
 let hosted=0,version="",caseId="";
 for(const [k,v] of Object.entries({ARGUS_RESPONSES_ENABLED:"1",ARGUS_AGENT_FIRST_ENABLED:"1",ARGUS_RESPONSES_MODEL:"gpt-6.2-sol",ARGUS_RESPONSES_API_KEY:"fixture-only",ARGUS_RESPONSES_INPUT_USD_PER_M:"2",ARGUS_RESPONSES_OUTPUT_USD_PER_M:"10",ARGUS_RESPONSES_MAX_TURNS:"16",ARGUS_RESPONSES_MAX_CALLS:"24",ARGUS_RESPONSES_PUBLIC_SEARCH:"1",ARGUS_RESPONSES_SEARCH_FEE_USD:"0.01",WEB_SEARCH_PROVIDER:"none"}))vi.stubEnv(k,v);
 resetRecordedTransportMessages();
 setPublicPageFetcherForTests(async href=>{
  const u=new URL(href),n=domains.indexOf(u.hostname);expect(n).toBeGreaterThanOrEqual(0);pageReads.push(href);
  const email="sales@"+u.hostname,isProduct=u.pathname==="/catalogue",text=isProduct?"We manufacture and supply "+products[n]+". Available variants and current quote on request.":"Sales contact: "+email;
  return {ok:true,status:"OK",finalUrl:href,text,html:"<p>"+text+"</p>"+(isProduct?'<a href="/contact">Contact sales</a>':'<a href="mailto:'+email+'">'+email+'</a>'),links:isProduct?[u.origin+"/contact"]:[]};
 });
 try{await runWithTenant({organizationId:org,source:"test"},async()=>{
  const owner=await db.user.create({data:{name:"Fixture owner",email:randomUUID()+"@fixture.invalid",role:"OWNER",passwordHash:"fixture",isActive:true}}),actor={id:owner.id,organizationId:org,role:"OWNER"};
  await db.contact.create({data:{email:buyer,kind:"CUSTOMER"}});
  const boxes=[];for(const [role,address] of [["SALES",sales],["PROCUREMENT",proc]] as const)boxes.push(await saveMailboxConnection({role,provider:"GMAIL",address,status:"CONNECTED",config:{accountEmail:address,googleSubject:"fixture-"+role,grantedScopes:["https://www.googleapis.com/auth/gmail.readonly",...(role==="PROCUREMENT"?["https://www.googleapis.com/auth/gmail.send"]:[])],sendingEnabled:role==="PROCUREMENT"},secrets:{ACCESS_TOKEN:"fixture-only",REFRESH_TOKEN:"fixture-only",EXPIRES_AT:String(Date.now()+3600000)}}));
  const location=await db.inventoryLocation.create({data:{name:"Fixture warehouse",code:"QA"}});
  const binds=[];for(const i of [1,2,3]){
   const p=await db.product.create({data:{name:rows[i][0],sku:"QA-"+i,category:"Fasteners",unit:"pcs"}});
   await db.inventoryStock.create({data:{productId:p.id,locationId:location.id,quantityOnHand:i===1?0:rows[i][1],quantityReserved:i===2?11:0,lastUpdatedAt:new Date(Date.now()-1000)}});
   binds.push({buyerAddress:buyer,description:rows[i][0],orderUnit:"PCS",productId:p.id,sku:p.sku,validUntil:new Date(Date.now()+86400000).toISOString()});
  }
  const old=await db.supplier.create({data:{name:"Historical catalogue",email:"sales@"+domains[2],domain:domains[2],website:"https://"+domains[2],status:"ACTIVE",identityStatus:"VERIFIED",lastVerifiedAt:new Date(Date.now()-86400000)}});
  await db.supplierProduct.create({data:{organizationId:org,supplierId:old.id,title:rows[4][0],lastSeenAt:new Date(Date.now()-86400000)}});
  await db.sourcingPolicy.create({data:{organizationId:org,commercialWorkflow:"OWNER_APPROVAL",outreachEnabled:true,sourcingMode:"LEGACY_ENQUIRY",escalationJson:JSON.stringify({allowFreshSearch:true,competitionTarget:3,maxContactsPerLine:3,optionInventoryBindings:binds})}});
  await db.appSetting.create({data:{organizationId:org,key:"commercial.limits",value:JSON.stringify({monthlyAiBudgetAed:30,webSearchEnabled:true})}});
  const preview=await nativeReadingPreview(actor);expect(preview).toMatchObject({status:"AUTHORIZE",webResearch:true});expect(await provisionNativeReading(actor,preview!.stamp,true)).toBe("READY");
  const f=new FormData();for(const [k,v] of Object.entries({mode:"enable",mailboxConnectionId:boxes[1].id,maxRecipientsPerEnquiry:"3",maxSendsPerEnquiry:"3",maxSendsPerDay:"3",validDays:"1",confirm:"yes",negotiation:"no",preliminaryOptions:"yes"}))f.set(k,v);
  expect(await setVerifiedOutreachPolicy(actor,f)).toMatchObject({ok:true,enabled:true});
  // The normal owner-provisioned limit is two. Separately exercise the same
  // native adapter under an explicitly isolated test policy permitting three
  // metered requests; this does not alter any product/default deployment cap.
  if(mode==="authorized-fixture-three"){
   const policy=await db.appSetting.findFirstOrThrow({where:{organizationId:org,key:"procurement.agent.v1"}});
   await db.appSetting.update({where:{organizationId_key:{organizationId:org,key:policy.key}},data:{value:JSON.stringify({...JSON.parse(policy.value),publicSearchLimit:3})}});
  }
  const mail=await ingestInboundMessage({channel:"EMAIL",externalMessageId:randomUUID(),from:buyer,to:sales,subject,body:"",nativeSalesOrigin:{provider:"GMAIL",address:sales,connectionId:boxes[0].id},attachments:[{filename:"mixed-seven.xlsx",buffer:bytes}]});
  const admitted=await processInboundMessage(mail.messageId);expect(admitted.outcome).toBe("neutral_case_created");caseId=admitted.enquiryId!;
  vi.stubGlobal("fetch",async(input:RequestInfo|URL,init?:RequestInit)=>{
   const url=new URL(typeof input==="string"||input instanceof URL?input.toString():input.url);expect(url.href).toBe("https://api.openai.com/v1/responses");expect(init?.method).toBe("POST");const q=JSON.parse(String(init?.body));expect(q.model).toBe("gpt-6.2-sol");
   if(q.tools.some((x:{type:string})=>x.type==="web_search")){
    hosted++;expect(q.max_tool_calls).toBe(1);expect(q.input).not.toMatch(/16X70|M20X40|16X60|mixed-seven|@/i);
    if(hosted===2)return Response.json({error:"recorded line-specific transient failure"},{status:503});
    const found=hosted===1?urls.slice(0,2):[urls[2]];return Response.json({id:"hosted-"+hosted,status:"completed",usage:{input_tokens:35,output_tokens:10},output:[{type:"web_search_call",status:"completed",action:{type:"search",sources:found.map(url=>({type:"url",url}))}}]});
   }
   const frame=JSON.parse(q.input.filter((v:{role?:string;content?:string})=>v.role==="user"&&v.content?.startsWith('{"task"')).at(-1).content),e=frame.events[0],a=frame.facts.originalInspections?.[0];version=e.version;
   const prior=q.input.filter((v:{type?:string})=>v.type==="function_call_output").at(-1);if(prior?.output)observed.push(JSON.parse(prior.output));
   const n=calls.length,next=steps[n],name=next==="wait"?"wait_for_case_event":"request_"+next;expect(q.tools.map((t:{name:string})=>t.name),JSON.stringify({n,next,facts:frame.facts})).toContain(name);
   const args:Record<string,unknown>=next==="wait"?{dependencyId:"HOLD",wakeOn:"SAFETY_REVIEW"}:{caseEventId:e.id,caseSourceVersion:e.version};
   if(next==="inspect_original_attachment")Object.assign(args,{attachmentId:a.id,sha256:a.sha256});
   if(next==="record_case_disposition")Object.assign(args,{disposition:"DEMAND",sourceQuote:subject});
   if(next==="save_extracted_demand")Object.assign(args,{sourceId:a.id,worksheetRows:[2,3,4,5,6,7,8]});
   const line=(i:number)=>frame.facts.stockRows[i].lineId;
   if(next==="get_inventory_coverage")Object.assign(args,{lineIds:frame.facts.stockRows.map((r:{lineId:string})=>r.lineId)});
   if(next==="research_public_supplier_leads")Object.assign(args,{lineIds:n===5?[line(1),line(2)]:[line(4)]});
   if(next==="research_supplier_candidates")Object.assign(args,{lineIds:[line(0),line(1),line(2),line(4),line(5),line(6)]});
   calls.push(name);return Response.json({id:"fixture-"+calls.length,status:"completed",model:q.model,output:[{type:"function_call",name,arguments:JSON.stringify(args),call_id:"step"+calls.length}],usage:{input_tokens:1,output_tokens:1}});
  });
  const job=await runNextJob("mixed-seven-native",{organizationId:org,types:["EXTRACT_ENQUIRY"]});
  const lines=await db.enquiryItem.findMany({where:{enquiryId:caseId,retiredAt:null},orderBy:{lineNo:"asc"}});
  expect(lines.map(r=>[r.description,r.quantity]),JSON.stringify({job,calls,observed})).toEqual(rows);
  const coverage=lines.map(r=>{const c=JSON.parse(r.matchedStockJson??"{}").coverage;return [c?.status,c?.fromStock,c?.toSource]});
  expect(coverage).toEqual([["UNKNOWN",null,null],["CONFIRMED_SHORT",0,50],["CONFIRMED_PARTIAL",39,11],["CONFIRMED_COVERED",80,0],["UNKNOWN",null,null],["UNKNOWN",null,null],["UNKNOWN",null,null]]);
  expect(hosted,JSON.stringify({job,calls,observed})).toBe(mode==="default-cap"?2:3);
  expect(calls).toEqual(steps.map(x=>x==="wait"?"wait_for_case_event":"request_"+x));
  const usage=await db.aiUsage.findMany({where:{organizationId:org,enquiryId:caseId,jobType:"procurement.web.responses"},orderBy:{createdAt:"asc"}});expect(usage.map(x=>x.success)).toEqual(mode==="default-cap"?[true,false]:[true,false,true]);
  expect(observed.map(x=>x.code)).toContain("PUBLIC_RESEARCH_RETRYABLE");if(mode==="default-cap")expect(observed.map(x=>x.code)).toContain("PUBLIC_SEARCH_LIMIT");
  expect(await linkedPublicCatalogues(db,org,caseId,version,lines[1].id)).toEqual(urls.slice(0,2));
  expect(await linkedPublicCatalogues(db,org,caseId,version,lines[2].id)).toEqual(urls.slice(0,2));
  expect(await linkedPublicCatalogues(db,org,caseId,version,lines[4].id)).toEqual(mode==="default-cap"?[]:[urls[2]]);
  expect(await linkedPublicCatalogues(db,org,caseId,version,lines[3].id)).toEqual([]);
  const qualified=await db.sourcingCandidateEvidence.findMany({where:{organizationId:org,enquiryId:caseId,qualified:true}});
  expect(qualified.map(x=>x.enquiryItemId).every(id=>[lines[1].id,lines[2].id].includes(id))).toBe(true);
  expect(new Set(qualified.map(x=>x.enquiryItemId))).toEqual(new Set([lines[1].id,lines[2].id]));
  for(const q of qualified){
   const supplier=await db.supplier.findFirstOrThrow({where:{id:q.supplierId!,organizationId:org}});expect(supplier.email).toBe("sales@"+domains[q.enquiryItemId===lines[1].id?0:1]);
  }
  const research=observed.find(x=>x.code==="SUPPLIER_RESEARCH_RECORDED") as {data?:{preliminary?:{lineIds:string[];coverage:Array<{lineId:string;status:string;cachedPublicCitations:number}>;stockAssumed:boolean;qualifiedRecipients:number;sendAllowed:boolean;commercialUse:boolean}}}|undefined;
  expect(research?.data?.preliminary).toMatchObject({lineIds:[lines[0].id,lines[4].id,lines[5].id,lines[6].id],stockAssumed:false,qualifiedRecipients:0,sendAllowed:false,commercialUse:false});
  expect(research?.data?.preliminary?.coverage.find(x=>x.lineId===lines[4].id)).toMatchObject({cachedPublicCitations:mode==="default-cap"?0:1});
  expect(await db.sourcingCandidateEvidence.count({where:{enquiryId:caseId,enquiryItemId:lines[3].id}})).toBe(0);
  expect(await db.supplierOffer.count({where:{enquiryItem:{enquiryId:caseId},isEligible:true}})).toBe(0);
  expect(await db.approval.count()).toBe(0);expect(await db.purchaseOrder.count()).toBe(0);expect(await db.stockReservation.count()).toBe(0);expect(await db.outboundMessage.count()).toBe(0);expect(getRecordedTransportMessages()).toHaveLength(0);
  expect(await db.backgroundJob.count({where:{type:"RETRY_OPTION_DISCOVERY"}})).toBe(0);
  console.log("NATIVE_MIXED_SEVEN_RESEARCH "+JSON.stringify({mode,coverage,hosted,usage:usage.map(x=>x.success),qualifiedLines:[...new Set(qualified.map(x=>lines.findIndex(l=>l.id===x.enquiryItemId)+1))],pageReads:pageReads.length,recorded:0,knownCommercialOffers:0}));
 });}finally{vi.unstubAllGlobals();vi.unstubAllEnvs();setPublicPageFetcherForTests(null);}
},180000);
