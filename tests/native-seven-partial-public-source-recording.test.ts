import {expect,it,vi} from "vitest";
import {randomUUID} from "node:crypto";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {nativeReadingPreview,provisionNativeReading} from "../src/lib/procurement/existingTenantIntakePolicy";
import {setVerifiedOutreachPolicy} from "../src/lib/procurement/durableOutreachOwner";
import {saveMailboxConnection} from "../src/lib/email/mailboxes";
import {saveWorkspaceAutomationConfig} from "../src/lib/automation/workspaceControls";
import {ingestInboundMessage} from "../src/lib/workflow/enquiry";
import {runNextJob} from "../src/lib/workflow/process";
import {enqueueJob} from "../src/lib/workflow/jobs";
import {setPublicPageFetcherForTests} from "../src/lib/sourcing/pages";
import {linkedPublicCatalogues} from "../src/lib/procurement/hostedLeadBridge";
import {getRecordedTransportMessages,resetRecordedTransportMessages} from "../src/lib/unattended/transport";
const intro="PLEASE QUOTE U SBETS PRICE FOR THE FOLLOWING ITEM.";
const expected=[["SS BOLT 16X70",30],["SS SELF LOCKING NUT M16",50],["MS TAPPING BOLT FULL THREAD M20X40",50],["MS NUT&BOLT 20X70",80],["MS NUT&BOLT 16X60",50],["MS NUT&BOLT 12X50",50],["MS NUT&BOLT 18X80",12]] as const;
const body="DEAR SIR,\n\n"+intro+"\n\n"+expected.map(([d,q],i)=>(i+1)+"."+d+"-"+q+"NOS").join("\n");
it.each(["all-partial","generic-original","reference-only","inaccessible","wrong-seller"] as const)("native seven-line original, net stock and bounded seller evidence: %s",async mode=>{
 expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const org=(await rawDb.organization.create({data:{name:"Seven line current fixture",slug:"seven-current-"+randomUUID(),inventoryMode:"STOCK_FIRST"}})).id;
 const sales="sales@seven-current.test",proc="proc@seven-current.test",buyer="buyer@seven-current.test",vendor="sales@seven-vendor.test",listing="https://seven-vendor.test/catalogue",positive=mode==="all-partial",unknown=mode==="generic-original";let caseId="",version="";
 const pageReads:string[]=[];let hosted=0;
 for(const [k,v] of Object.entries({ARGUS_AGENT_FIRST_ENABLED:"1",ARGUS_RESPONSES_ENABLED:"1",ARGUS_RESPONSES_API_KEY:"fixture-only",ARGUS_RESPONSES_MODEL:"gpt-6.2-sol",ARGUS_RESPONSES_INPUT_USD_PER_M:"2",ARGUS_RESPONSES_OUTPUT_USD_PER_M:"10",ARGUS_RESPONSES_REASONING:"low",ARGUS_CASE_GOVERNOR_KEY:"fixture-only",ARGUS_CASE_GOVERNOR_INPUT_USD_PER_M:"8",ARGUS_CASE_GOVERNOR_OUTPUT_USD_PER_M:"40",ARGUS_RESPONSES_MAX_CALLS:"24",ARGUS_RESPONSES_MAX_TURNS:"16",ARGUS_RESPONSES_PUBLIC_SEARCH:positive?"0":"1",ARGUS_RESPONSES_SEARCH_FEE_USD:"0.01",WEB_SEARCH_PROVIDER:"none"}))vi.stubEnv(k,v);
 resetRecordedTransportMessages();
 setPublicPageFetcherForTests(async href=>{
  expect(positive).toBe(false);const u=new URL(href);expect(u.hostname).toBe("seven-vendor.test");pageReads.push(href);
  if(mode==="inaccessible")return {ok:false,status:"FAILED",text:"",note:"HTTP 403"};
  const names=expected.map(r=>r[0]).join("\n"),text=u.pathname==="/contact"?"Sales contact: "+vendor:mode==="reference-only"?"Technical comparison index, for reference only. This dealer does not sell the examples below. "+names:mode==="wrong-seller"?"We manufacture and supply "+names:"Industrial fasteners supplied, variants on request:\n"+names;
  const finalUrl=mode==="wrong-seller"?"https://different-seller.test"+u.pathname:href;
  return {ok:true,status:"OK",finalUrl,text,html:"<p>"+text+"</p>"+(u.pathname==="/contact"?'<a href="mailto:'+vendor+'">'+vendor+'</a>':'<a href="/contact">Contact sales</a>'),links:u.pathname==="/contact"?[]:[u.origin+"/contact"]};
 });
 try{await runWithTenant({organizationId:org,source:"test"},async()=>{
  const owner=await db.user.create({data:{organizationId:org,name:"Fixture owner",email:"owner@seven-current.test",role:"OWNER",isActive:true,passwordHash:"fixture-only"}}),actor={id:owner.id,organizationId:org,role:"OWNER"};
  await db.contact.create({data:{organizationId:org,name:"Current buyer",email:buyer,kind:"CUSTOMER"}});
  const location=await db.inventoryLocation.create({data:{organizationId:org,name:"Fixture warehouse",code:"SEVEN-PARTIAL"}}),bindings=[];
  const supplier=positive?await db.supplier.create({data:{organizationId:org,name:"Verified fixture supplier",email:vendor,domain:"seven-vendor.test",website:"https://seven-vendor.test",status:"ACTIVE",identityStatus:"VERIFIED",lastVerifiedAt:new Date(Date.now()-1000)}}):null;
  for(const [i,[description,qty]] of expected.entries()){
   if(unknown)continue;
   const product=await db.product.create({data:{organizationId:org,name:description,sku:"QA-SKU-"+(i+1),category:"Fasteners",unit:"pcs"}});
   await db.inventoryStock.create({data:{organizationId:org,productId:product.id,locationId:location.id,quantityOnHand:qty/2+2,quantityReserved:2,lastUpdatedAt:new Date(Date.now()-1000)}});
   bindings.push({buyerAddress:buyer,description,orderUnit:"NOS",productId:product.id,sku:product.sku,validUntil:new Date(Date.now()+86400000).toISOString()});
   if(supplier)await db.supplierProduct.create({data:{organizationId:org,supplierId:supplier.id,productId:product.id,title:description,sku:"VENDOR-"+(i+1),sourceUrl:listing,lastSeenAt:new Date(Date.now()-1000)}});
  }
  await db.sourcingPolicy.create({data:{organizationId:org,commercialWorkflow:"OWNER_APPROVAL",sourcingMode:"LEGACY_ENQUIRY",outreachEnabled:true,followUpEnabled:false,negotiationEnabled:false,escalationJson:JSON.stringify({allowFreshSearch:!positive,optionInventoryBindings:bindings})}});
  await db.appSetting.create({data:{organizationId:org,key:"commercial.limits",value:JSON.stringify({monthlyAiBudgetAed:100,webSearchEnabled:!positive})}});
  const boxes=[];for(const [role,address] of [["SALES",sales],["PROCUREMENT",proc]] as const)boxes.push(await saveMailboxConnection({role,provider:"GMAIL",address,status:"CONNECTED",config:{accountEmail:address,googleSubject:"fixture-"+role,sendingEnabled:role==="PROCUREMENT",grantedScopes:["https://www.googleapis.com/auth/gmail.readonly",...(role==="PROCUREMENT"?["https://www.googleapis.com/auth/gmail.send"]:[])]},secrets:{ACCESS_TOKEN:"fixture-only",REFRESH_TOKEN:"fixture-only",EXPIRES_AT:String(Date.now()+3600000)}}));
  if(positive)expect((await saveWorkspaceAutomationConfig({sourcing:"auto",mail:"auto",negotiation:"off"},{id:owner.id,label:"Fixture owner",role:"OWNER"},org)).config).toMatchObject({mail:"auto",negotiation:"off"});
  const preview=await nativeReadingPreview(actor);expect(preview).toMatchObject({status:"AUTHORIZE",webResearch:!positive});expect(await provisionNativeReading(actor,preview!.stamp,true)).toBe("READY");
  const form=new FormData();for(const [k,v] of Object.entries({mode:"enable",mailboxConnectionId:boxes[1].id,maxRecipientsPerEnquiry:"1",maxSendsPerEnquiry:"1",maxSendsPerDay:"5",validDays:"1",confirm:"yes",negotiation:"no",preliminaryOptions:"no"}))form.set(k,v);
  expect(await setVerifiedOutreachPolicy(actor,form)).toMatchObject({ok:true,enabled:true});
  const message=await ingestInboundMessage({channel:"EMAIL",externalMessageId:randomUUID(),from:buyer,to:sales,subject:"Fastener quote request",body,headers:{From:buyer},nativeSalesOrigin:{provider:"GMAIL",address:sales,connectionId:boxes[0].id}});
  expect((await runNextJob("seven-intake",{organizationId:org,types:["INGEST_MESSAGE"]})).outcome).toBe("completed");
  const source=await db.message.findUniqueOrThrow({where:{id:message.messageId}});expect(source.enquiryId).toBeTruthy();caseId=source.enquiryId!;
  const actions:string[]=[],steps=["read_request","record_case_disposition","save_extracted_demand","get_inventory_coverage",...(positive?[]:["research_public_supplier_leads"]),"research_supplier_candidates",...(positive?["inspect_supplier_shortlist","choose_supplier_shortlist","prepare_and_queue_rfq"]:unknown?[]:["inspect_supplier_shortlist"]),"wait"];
  const wire=vi.fn(async(url:RequestInfo|URL,init?:RequestInit)=>{
   expect(String(url)).toBe("https://api.openai.com/v1/responses");const q=JSON.parse(String(init?.body));expect(q.model).toBe("gpt-6.2-sol");
   if(q.tools.some((t:{type:string})=>t.type==="web_search")){expect(positive).toBe(false);hosted++;expect(q.input).not.toMatch(/16X70|M20X40|16X60|@/i);return Response.json({id:"hosted"+hosted,status:"completed",usage:{input_tokens:25,output_tokens:10},output:[{type:"web_search_call",status:"completed",action:{type:"search",sources:[{type:"url",url:listing}]}}]});}
   const frame=JSON.parse(q.input.filter((v:{role?:string;content?:string})=>v.role==="user"&&v.content?.startsWith('{"task"')).at(-1).content),event=frame.events[0],action=steps[actions.length];version=event.version;
   const prior=q.input.findLast((v:{type?:string})=>v.type==="function_call_output"),out=prior&&typeof prior.output==="string"?JSON.parse(prior.output):null;
   const wait=action==="wait"&&positive?frame.waitDependencies?.find((d:{wakeOn:string})=>d.wakeOn==="SUPPLIER_REPLY_RECEIVED"):frame.waitDependencies?.[0];
   if(action==="wait"&&positive)expect(wait,JSON.stringify(frame.waitDependencies)).toBeTruthy();
   const args:Record<string,unknown>=action==="wait"?(wait?{dependencyId:wait.dependencyId,wakeOn:wait.wakeOn}:{dependencyId:"HOLD",wakeOn:"SAFETY_REVIEW"}):{caseEventId:event.id,caseSourceVersion:event.version};
   if(action==="record_case_disposition")Object.assign(args,{disposition:"DEMAND",sourceQuote:intro});
   if(action==="save_extracted_demand")Object.assign(args,{sourceId:event.id,sourceVersion:event.version,rows:expected.map(([description,qty],i)=>({sourceLine:i+5,description,quantityText:String(qty),unitText:"NOS"}))});
   if(["get_inventory_coverage","research_public_supplier_leads","research_supplier_candidates"].includes(action))Object.assign(args,{lineIds:frame.facts.stockRows.map((r:{lineId:string})=>r.lineId)});
   if(action==="choose_supplier_shortlist"){expect(out?.code).toBe("SHORTLIST_CANDIDATES_INSPECTED");expect(out.data.lines).toHaveLength(7);Object.assign(args,{evidenceVersion:out.data.evidenceVersion,lines:out.data.lines.map((l:{lineId:string;candidates:Array<{candidateId:string;evidence:Array<{evidenceId:string}>}>})=>({lineId:l.lineId,choices:[{candidateId:l.candidates[0].candidateId,evidenceId:l.candidates[0].evidence[0].evidenceId,reasonCodes:["PRODUCT_MATCH"]}]}))});}
   if(action==="prepare_and_queue_rfq"){expect(out?.code).toBe("SHORTLIST_SELECTED");Object.assign(args,{planDigest:out.data.planDigest});}
   if(action==="wait"&&!positive){expect(q.tools.some((t:{name:string})=>t.name==="request_prepare_and_queue_rfq")).toBe(false);if(!unknown){expect(out?.ok).toBe(false);expect(out?.code).toMatch(/^SHORTLIST_/);}}
   const name=action==="wait"?"wait_for_case_event":"request_"+action;expect(q.tools.some((t:{name:string})=>t.name===name),JSON.stringify({action,menu:q.tools.map((t:{name:string})=>t.name),last:out?.code})).toBe(true);actions.push(action);
   return Response.json({id:"seven-"+actions.length,model:q.model,status:"completed",output:[{type:"function_call",name,arguments:JSON.stringify(args),call_id:"seven-"+actions.length}],usage:{input_tokens:1,output_tokens:1}});
  });vi.stubGlobal("fetch",wire);
  const result=await runNextJob("seven-native",{organizationId:org,types:["EXTRACT_ENQUIRY"]});
  const rows=await db.enquiryItem.findMany({where:{organizationId:org,enquiryId:caseId},orderBy:{lineNo:"asc"}}),coverage=rows.map(r=>{const c=JSON.parse(r.matchedStockJson??"{}").coverage;return [c?.status,c?.fromStock,c?.toSource]});
  const m=JSON.parse((await db.appSetting.findFirstOrThrow({where:{organizationId:org,key:"procurement.case.v2:"+caseId}})).value);
  console.log("NATIVE_SEVEN_PARTIAL_OR_PUBLIC_HOLD "+JSON.stringify({mode,actions,coverage,hosted,pageReads:pageReads.length,result:result.outcome,last:m.last,history:m.history.map((h:{code:string})=>h.code)}));
  expect(result.outcome).toBe("completed");expect(actions).toEqual(steps);expect(m.last).toBe(positive?"WAITING":"SAFETY_REVIEW_REQUIRED");expect(rows.map(r=>[r.description,r.quantity])).toEqual(expected);expect(rows.every(r=>r.sourceKey?.startsWith("responses:"+message.messageId+":")&&r.unit==="pcs"&&!r.grade)).toBe(true);
  expect(coverage).toEqual(expected.map(v=>unknown?["UNKNOWN",null,null]:["CONFIRMED_PARTIAL",v[1]/2,v[1]/2]));
  expect(hosted).toBe(positive?0:1);if(!positive){for(const row of rows)expect(await linkedPublicCatalogues(db,org,caseId,version,row.id)).toEqual([listing]);}
  const sent=getRecordedTransportMessages(),threads=await db.supplierThread.findMany({where:{organizationId:org,enquiryId:caseId},include:{lines:true}});
  if(positive){
   expect(sent).toHaveLength(1);expect(sent[0]).toMatchObject({from:proc,to:vendor,mailboxRole:"PROCUREMENT"});
   expect(threads).toHaveLength(1);expect(threads[0].lines).toHaveLength(7);expect(threads[0].lines.map(l=>l.enquiryItemId).sort()).toEqual(rows.map(r=>r.id).sort());
   for(const [i,[d,q]] of expected.entries()){const line=sent[0].text.split("\n").find(l=>l.startsWith("Line "+(i+1)+" |"));expect(line).toContain(d);expect(line?.toLowerCase()).toMatch(new RegExp("\\| qty "+q/2+" (pcs|nos)$"));}
   await enqueueJob({type:"EXTRACT_ENQUIRY",payload:{enquiryId:caseId},idempotencyKey:"fresh:"+caseId});await runNextJob("seven-fresh",{organizationId:org,types:["EXTRACT_ENQUIRY"]});expect(getRecordedTransportMessages()).toHaveLength(1);
  }else{
   expect(sent).toHaveLength(0);expect(threads).toHaveLength(0);expect(await db.sourcingCandidateEvidence.count({where:{organizationId:org,enquiryId:caseId,qualified:true}})).toBe(0);expect(await db.outboundMessage.count()).toBe(0);
   if(unknown){const r=await db.sourcingEvent.findFirstOrThrow({where:{organizationId:org,enquiryId:caseId,type:"PRELIMINARY_CLARIFICATION_DRAFT"}});expect(JSON.parse(r.payloadJson)).toMatchObject({lineIds:expect.arrayContaining(rows.map(x=>x.id)),sendAllowed:false,commercialUse:false,qualifiedRecipients:0});expect(pageReads).toHaveLength(0);}
   else expect(pageReads.length).toBeGreaterThan(0);
  }
  expect(await db.supplierOffer.count()).toBe(0);expect(await db.customerQuotation.count()).toBe(0);expect(await db.purchaseOrder.count()).toBe(0);expect(await db.approval.count()).toBe(0);expect(await db.stockReservation.count()).toBe(0);
 });}finally{vi.unstubAllGlobals();vi.unstubAllEnvs();setPublicPageFetcherForTests(null);resetRecordedTransportMessages();}
},150000);
