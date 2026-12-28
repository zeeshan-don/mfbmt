import {randomUUID} from "node:crypto";
import {expect,it,vi} from "vitest";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {saveMailboxConnection} from "../src/lib/email/mailboxes";
import {syncEmailIntake} from "../src/lib/email/sync";
import {saveWorkspaceAutomationConfig} from "../src/lib/automation/workspaceControls";
import {nativeReadingPreview,provisionNativeReading} from "../src/lib/procurement/existingTenantIntakePolicy";
import {nativeCommercialPreview,provisionNativeCommercialConsent} from "../src/lib/procurement/nativeCommercialConsent";
import {setVerifiedOutreachPolicy} from "../src/lib/procurement/durableOutreachOwner";
import {runNextJob} from "../src/lib/workflow/process";
import {ingestSupplierReply} from "../src/lib/workflow/supplierReply";
import {approveAndSendApproval} from "../src/lib/workflow/approvals";
import {ingestCustomerAcceptanceReply} from "../src/lib/orders/customerAcceptance";
import {getRecordedTransportMessages,resetRecordedTransportMessages,configureRecordingTransport} from "../src/lib/unattended/transport";
import {cols,terms,fixtureMime} from "./fixtures/ordinaryProcurementMail";
import {outstandingNativeSupplierRequests} from "../src/lib/procurement/caseWait";

type Choice={name:string;args:Record<string,unknown>};
type OfferRow={lineNo:number;sourceLine:number;description:string;quantity:number;unit:string;price:string;currency:string};
type ReadProof={verifiedRows?:OfferRow[];lines:{id:string;lineNo:number}[]};
it("owner away: scheduled Gmail first contacts, seven-line two-supplier RFQ, missing-unit and non-demand, provider retry, staggered verified replies, duplicate poll and no premature commercial approval",async()=>{
 const u=new URL(process.env.DATABASE_URL??"invalid://missing");
 if(u.hostname!=="127.0.0.1"||!/^\/argus_vt_[0-9a-f]{12}_test_[0-9a-f]{16}$/.test(u.pathname)||process.env.DATABASE_URL!==process.env.TEST_DATABASE_URL||process.env.ARGUS_TRANSPORT!=="recording"||!process.env.NODE_OPTIONS?.includes("integration-net-fence"))throw Error("Dedicated isolated recording fixture required");
 for(const [k,v] of Object.entries({ARGUS_AGENT_FIRST_ENABLED:"1",ARGUS_RESPONSES_ENABLED:"1",ARGUS_RESPONSES_MODEL:"gpt-6.2-sol",ARGUS_RESPONSES_API_KEY:"fixture-only",ARGUS_RESPONSES_INPUT_USD_PER_M:"2",ARGUS_RESPONSES_OUTPUT_USD_PER_M:"10",ARGUS_RESPONSES_MAX_CALLS:"24",ARGUS_RESPONSES_MAX_OUTPUT_TOKENS:"2048",ARGUS_RESPONSES_PUBLIC_SEARCH:"0",WEB_SEARCH_PROVIDER:"none",ARGUS_NATIVE_SPEND_TRACK_ONLY:"1",ARGUS_NATIVE_CAP_ORGANIZATION_IDS:",",ARGUS_NATIVE_OUTBOUND_REVIEW_RECORDING:"1",ARGUS_CASE_GOVERNOR_KEY:"fixture-only",ARGUS_CASE_GOVERNOR_INPUT_USD_PER_M:"8",ARGUS_CASE_GOVERNOR_OUTPUT_USD_PER_M:"40"}))vi.stubEnv(k,v);
 const salt=randomUUID().slice(0,8),org=(await rawDb.organization.create({data:{name:"Overnight owner-away fixture",slug:"overnight-"+salt,address:"Controlled warehouse",inventoryMode:"SOURCING_FIRST",defaultCurrency:"AED",minMarginPct:0,taxEnabled:false}})).id;
 const sales="sales@overnight-"+salt+".test",proc="proc@overnight-"+salt+".test",buyer="first@first-buyer-"+salt+".test",unknown="new@unknown-buyer-"+salt+".test",vendors=["quotes@primary-"+salt+".test","quotes@secondary-"+salt+".test"];
 const products=Array.from({length:7},(_,i)=>({description:"Gate valve DN"+(25+i*5)+" SS316 API 600",quantity:2+i,unit:"PCS"}));
 const subjects=["Request for quotation seven lines","Request for quotation small schedule","Delivery confirmation only"],heads=["Please quote the following items.","Please quote the following item.","Thank you, goods received."];
 const samples=[{id:"seven",from:buyer,subject:subjects[0],body:[heads[0],...products.map((p,i)=>String(i+1)+". "+p.description+" - "+p.quantity+" PCS")].join("\n")},{id:"unknown-unit",from:unknown,subject:subjects[1],body:"Could you quote 4 M12 x 50 mm fully threaded hex bolts, DIN 933, property class 8.8, zinc plated, for delivery to Dubai?"},{id:"other",from:buyer,subject:subjects[2],body:heads[2]}];
 const mids=(id:string)=>"<"+id+"-"+salt+"@fixture.test>",now=Date.now()-2000,raw=new Map<string,Buffer>();
 for(const s of samples)raw.set(s.id,await fixtureMime(s.from,sales,s.subject,mids(s.id),s.body));
 let first429=false,modelCalls=0,governor=0,rawReads=0,snapshots=0;
 let buyerEventId:string|undefined;
 const traces=new Map<string,string[]>(),reads=new Map<string,ReadProof>(),replyIntent=new Map<string,"incomplete"|"firm"|"decline">(),firmEvents=new Set<string>();
 const choose=(e:{id:string;version:string;lane:string},tool:string,args:Record<string,unknown>={}):Choice=>({name:e.lane+"_"+tool,args:{caseEventId:e.id,caseSourceVersion:e.version,...args}});
 const record=(q:{model:string;tools:Array<{name:string}>},x:Choice)=>{expect(q.tools.some(t=>t.name===x.name),JSON.stringify({choice:x.name,menu:q.tools.map(t=>t.name)})).toBe(true);modelCalls++;return Response.json({id:"recorded-"+randomUUID(),model:q.model,status:"completed",output:[{type:"function_call",name:x.name,arguments:JSON.stringify(x.args),call_id:randomUUID()}],usage:{input_tokens:50,output_tokens:30}});};
 vi.stubGlobal("fetch",async(input:RequestInfo|URL,init?:RequestInit)=>{
  const url=new URL(typeof input==="string"||input instanceof URL?input.toString():input.url),token=new Headers(init?.headers).get("authorization");
  if(url.href==="https://api.openai.com/v1/responses"&&init?.method==="POST"){
   const q=JSON.parse(String(init.body));
   if(q.model==="gpt-6.3-astra"){
    const outbound=q.tools.find((t:{name:string})=>t.name==="record_outbound_verdict");
    if(outbound){governor++;return record(q,{name:outbound.name,args:{decision:"PASS",issue:"NONE",draftExcerpt:""}});}
    const inspect=q.tools.find((t:{name:string})=>t.name==="inspect_evidence");if(inspect)return record(q,{name:inspect.name,args:{entity:inspect.parameters.properties.entity.enum[0]}});
    const escalate=q.tools.find((t:{name:string})=>t.name==="escalate_exception");expect(escalate).toBeTruthy();return record(q,{name:escalate.name,args:{code:"INSUFFICIENT_EVIDENCE"}});
   }
   expect(q.model).toBe("gpt-6.2-sol");const f=JSON.parse(q.input.filter((x:{role?:string;content?:string})=>x.role==="user"&&x.content?.startsWith('{"task"')).at(-1).content),menu=q.tools.map((t:{name:string})=>t.name);
   const request=f.events.find((e:{lane:string})=>e.lane==="request"),latest=q.input.filter((x:{type?:string})=>x.type==="function_call_output").at(-1),out=latest?.output?JSON.parse(latest.output):null;
   const dep=f.waitDependencies?.find((d:{wakeOn:string})=>["SUPPLIER_REPLY_RECEIVED","SUPPLIER_FOLLOWUP_DUE","WAREHOUSE_JOB_DUE","OWNER_DECISION_RECORDED"].includes(d.wakeOn));
   let picked:Choice={name:"wait_for_case_event",args:dep?{dependencyId:dep.dependencyId,wakeOn:dep.wakeOn}:{dependencyId:"HOLD",wakeOn:"SAFETY_REVIEW"}};
   const acceptanceEvent=f.events.find((e:{id:string;lane:string})=>e.lane==="buyer"&&e.id===buyerEventId);
   if(acceptanceEvent){
    const t=traces.get(acceptanceEvent.id)??[];
    const receipt=out?.code==="EXACT_BUYER_ACCEPTANCE_RECORDED"?out.recordIds[0]:f.facts.recent?.find((h:{event:string;action:string;code:string;ok:boolean})=>h.event===acceptanceEvent.id&&h.action==="record_issued_quote_acceptance"&&h.ok&&h.code==="EXACT_BUYER_ACCEPTANCE_RECORDED")?.refs[0];
    if(receipt&&menu.includes("buyer_prepare_purchase_approval"))picked=choose(acceptanceEvent,"prepare_purchase_approval",{reviewId:receipt});
    else if(out?.data?.sourceVersion&&out.data.quote&&menu.includes("buyer_record_issued_quote_acceptance"))picked=choose(acceptanceEvent,"record_issued_quote_acceptance",{sourceVersion:out.data.sourceVersion,quoteNumber:out.data.quote.number,quoteVersion:out.data.quote.version});
    else if(menu.includes("buyer_read_customer_acceptance"))picked=choose(acceptanceEvent,"read_customer_acceptance");
    traces.set(acceptanceEvent.id,[...t,picked.name]);return record(q,picked);
   }
   const reply=f.events.find((e:{id:string;lane:string})=>e.lane==="supplier"&&replyIntent.has(e.id)&&!firmEvents.has(e.id));
   if(reply){
    const t=traces.get(reply.id)??[],kind=replyIntent.get(reply.id);
    if(out?.code==="CURRENT_SUPPLIER_REPLY"&&out.data)reads.set(reply.id,out.data);
    const proof=reads.get(reply.id);
    if(!proof&&menu.includes("supplier_read_supplier_reply"))picked=choose(reply,"read_supplier_reply");
    else if(kind==="firm"&&proof?.verifiedRows?.length&&!t.includes("supplier_record_supplier_offers")){
     picked=choose(reply,"record_supplier_offers",{sourceVersion:reply.version,rows:proof.verifiedRows.map(r=>({lineId:proof.lines.find(l=>l.lineNo===r.lineNo)!.id,description:r.description,quantityText:String(r.quantity),unitText:r.unit,priceText:r.price,currency:r.currency,sourceLine:r.sourceLine}))});
    }else if(kind==="firm"&&menu.includes("supplier_calculate_commercial_plan")&&!t.includes("supplier_calculate_commercial_plan")){
     const source=await db.sourcingMessage.findUniqueOrThrow({where:{id:reply.id},select:{enquiryId:true}});
     const offers=await db.sourcingOfferVersion.findMany({where:{enquiryId:source.enquiryId,status:"VALID",eligible:true},select:{id:true}});
     picked=choose(reply,"calculate_commercial_plan",{offerIds:offers.map(x=>x.id)});
    }else if(kind==="firm"&&out?.code==="COST_CANDIDATE_REQUIRES_RELEASE"&&menu.includes("supplier_prepare_customer_quotation"))picked=choose(reply,"prepare_customer_quotation",{planId:out.recordIds[0],inputHash:out.data.inputHash});
    else if(kind==="firm"&&t.includes("supplier_calculate_commercial_plan")&&!t.includes("supplier_prepare_customer_quotation")&&menu.includes("supplier_calculate_commercial_plan")){
     const source=await db.sourcingMessage.findUniqueOrThrow({where:{id:reply.id},select:{enquiryId:true}});const rows=await db.sourcingOfferVersion.findMany({where:{enquiryId:source.enquiryId,status:"VALID",eligible:true},select:{id:true}});
     picked=choose(reply,"calculate_commercial_plan",{offerIds:rows.map(x=>x.id)});
    }
    if(picked.name==="wait_for_case_event"||picked.name==="supplier_prepare_customer_quotation")firmEvents.add(reply.id);
    traces.set(reply.id,[...t,picked.name]);return record(q,picked);
   }
   if(request){
    const original=await db.message.findUniqueOrThrow({where:{id:request.id},select:{externalMessageId:true,enquiryId:true}}),sample=samples.find(s=>mids(s.id)===original.externalMessageId),t=traces.get(request.id)??[];
    if(!sample)throw Error("Unrecognized local source");
    if(sample.id==="seven"&&!first429){first429=true;return Response.json({error:"recorded throttling"},{status:429,headers:{"retry-after":"1"}});}
    if(!t.includes("request_read_request"))picked=choose(request,"read_request");
    else if(!t.includes("request_record_case_disposition")&&menu.includes("request_record_case_disposition"))picked=choose(request,"record_case_disposition",{disposition:sample.id==="other"?"NON_DEMAND":"DEMAND",sourceQuote:sample.body.split("\n")[0]});
    else if(sample.id!=="other"&&!t.includes("request_save_extracted_demand")&&menu.includes("request_save_extracted_demand")){
     const rows=sample.id==="seven"?products.map((p,i)=>({sourceLine:i+2,description:p.description,quantityText:String(p.quantity),unitText:p.unit})):[{sourceLine:1,description:"M12 x 50 mm fully threaded hex bolts, DIN 933, property class 8.8, zinc plated",quantityText:"4",unitText:""}];
     picked=choose(request,"save_extracted_demand",{sourceId:request.id,sourceVersion:request.version,rows});
    }else if(menu.includes("request_get_inventory_coverage")&&f.facts.stockRows?.some((l:{status:string})=>l.status==="UNCHECKED"))picked=choose(request,"get_inventory_coverage",{lineIds:f.facts.stockRows.filter((l:{status:string})=>l.status==="UNCHECKED").map((l:{lineId:string})=>l.lineId)});
    else if(sample.id==="seven"&&menu.includes("request_research_supplier_candidates")&&!t.includes("request_research_supplier_candidates"))picked=choose(request,"research_supplier_candidates",{lineIds:f.facts.stockRows.map((l:{lineId:string})=>l.lineId)});
    else if(sample.id==="seven"&&menu.includes("request_inspect_supplier_shortlist")&&(!t.includes("request_inspect_supplier_shortlist")||!out&& !t.includes("request_choose_supplier_shortlist")))picked=choose(request,"inspect_supplier_shortlist");
    else if(sample.id==="seven"&&out?.code==="SHORTLIST_CANDIDATES_INSPECTED"&&menu.includes("request_choose_supplier_shortlist")){
     expect(q.tools.find((t:{name:string})=>t.name==="request_choose_supplier_shortlist").parameters.properties.lineChoices).toBeTruthy();
     expect(out.data.lines).toHaveLength(products.length);expect(out.data.uncovered).toEqual([]);
     const lineChoices=out.data.lines.map((l:{lineOrdinal:number;candidates:{candidateOrdinal:number;evidence:{evidenceOrdinal:number;reasonCodes:string[];untrustedCapabilityExcerpt:string}[]}[]})=>{
      const product=products[l.lineOrdinal-1];expect(product).toBeTruthy();expect(l.candidates).toHaveLength(vendors.length);
      return l.candidates.map(c=>{const e=c.evidence.find(e=>e.reasonCodes.includes("PRODUCT_MATCH")&&e.untrustedCapabilityExcerpt.toLowerCase().includes(product.description.toLowerCase()));expect(e).toBeTruthy();return `${c.candidateOrdinal}/${e!.evidenceOrdinal}/${e!.reasonCodes.indexOf("PRODUCT_MATCH")+1}`;}).join(";");
     });picked=choose(request,"choose_supplier_shortlist",{evidenceVersion:out.data.evidenceVersion,lineChoices});
    }
    else if(sample.id==="seven"&&menu.includes("request_prepare_and_queue_rfq")&&!t.includes("request_prepare_and_queue_rfq")){
     const state=JSON.parse((await db.appSetting.findFirstOrThrow({where:{key:"procurement.agent.run.v1:"+original.enquiryId}})).value);picked=choose(request,"prepare_and_queue_rfq",{planDigest:state.ranked});
    }else if(sample.id==="unknown-unit"&&menu.includes("request_schedule_warehouse_recheck")&&!t.includes("request_schedule_warehouse_recheck"))picked=choose(request,"schedule_warehouse_recheck");
    traces.set(request.id,[...t,picked.name]);return record(q,picked);
   }
   return record(q,picked);
  }
  const address=token==="Bearer overnight-sales"?sales:token==="Bearer overnight-proc"?proc:null;
  if(url.href==="https://openidconnect.googleapis.com/v1/userinfo"&&address===sales)return Response.json({sub:"overnight-sales-subject",email:sales,email_verified:true});
  if(url.origin!=="https://gmail.googleapis.com"||!address||(init?.method??"GET")!=="GET")throw Error("External fixture request denied");
  const route=url.pathname.slice("/gmail/v1/users/me/".length),allowed=address===sales?samples:[];
  if(route==="profile")return Response.json({emailAddress:address,historyId:"103"});
  if(route==="history"){const cursor=Number(url.searchParams.get("startHistoryId"));return Response.json({historyId:"103",history:cursor<103?[{id:"103",messagesAdded:allowed.map(s=>({message:{id:s.id,labelIds:["INBOX"]}}))}]:[]});}
  if(route==="messages")return Response.json({messages:allowed.map(s=>({id:s.id}))});
  const sample=allowed.find(x=>route==="messages/"+x.id);if(!sample)throw Error("Unknown local provider source");
  if(url.searchParams.get("format")==="raw"){rawReads++;return Response.json({id:sample.id,raw:raw.get(sample.id)!.toString("base64url")});}
  return Response.json({id:sample.id,threadId:"thread-"+sample.id,internalDate:String(now),labelIds:["INBOX"],payload:{mimeType:"text/plain",headers:[{name:"From",value:sample.from},{name:"To",value:sales},{name:"Subject",value:sample.subject},{name:"Message-ID",value:mids(sample.id)}],body:{data:Buffer.from(sample.body).toString("base64url")}}});
 });
 resetRecordedTransportMessages();configureRecordingTransport({mode:"record"});
 try{await runWithTenant({organizationId:org,source:"test"},async()=>{
  const owner=await db.user.create({data:{name:"Away owner",email:"owner@owner-"+salt+".test",role:"OWNER",passwordHash:"fixture",isActive:true}}),actor={id:owner.id,organizationId:org,role:"OWNER"};
  const boxes:Array<Awaited<ReturnType<typeof saveMailboxConnection>>>=[];for(const [role,address,token] of [["SALES",sales,"overnight-sales"],["PROCUREMENT",proc,"overnight-proc"]] as const)boxes.push(await saveMailboxConnection({role,provider:"GMAIL",address,status:"CONNECTED",config:{accountEmail:address,googleSubject:token+"-subject",sendingEnabled:true,grantedScopes:["https://www.googleapis.com/auth/gmail.readonly","https://www.googleapis.com/auth/gmail.send"],historyId:"100"},secrets:{ACCESS_TOKEN:token,REFRESH_TOKEN:"fixture-only",EXPIRES_AT:String(Date.now()+3600000)}}));
  for(const [i,address] of vendors.entries()){const supplier=await db.supplier.create({data:{name:"Verified fixture vendor "+i,email:address,domain:address.split("@")[1],status:"ACTIVE",identityStatus:"VERIFIED",lastVerifiedAt:new Date(Date.now()-1000)}});for(const [n,p] of products.entries())await db.supplierProduct.create({data:{supplierId:supplier.id,title:p.description,sku:null,lastSeenAt:new Date(Date.now()-1000),sourceUrl:"https://"+supplier.domain+"/catalogue/"+n}});}
  await db.sourcingPolicy.create({data:{organizationId:org,commercialWorkflow:"OWNER_APPROVAL",outreachEnabled:true,maxNegotiationRounds:1,sourcingMode:"LEGACY_ENQUIRY",maxItemsPerEnquiry:47,escalationJson:JSON.stringify({allowFreshSearch:false,maxContactsPerLine:3})}});
  await db.appSetting.create({data:{key:"commercial.limits",value:JSON.stringify({monthlyAiBudgetAed:30,webSearchEnabled:false,maxItemsPerEnquiry:47})}});
  await saveWorkspaceAutomationConfig({sourcing:"auto",mail:"auto",negotiation:"auto"},{id:owner.id,label:"Away owner",role:"OWNER"},org);
  const reading=await nativeReadingPreview(actor);expect(reading?.status).toBe("AUTHORIZE");expect(await provisionNativeReading(actor,reading!.stamp,true)).toBe("READY");
  await db.pricingRule.create({data:{type:"PERCENT_MARKUP",value:20,scope:"GLOBAL",isActive:true}});
  const commercial=await nativeCommercialPreview(actor);expect(commercial?.status).toBe("AUTHORIZE");const cf=new FormData();for(const [k,v] of Object.entries({commercialScope:commercial!.stamp,authorizeCommercial:"yes",receivingLocation:"Controlled warehouse",supplierPayments:"Net 30 days",customerPayment:"Net 30 days",customerDelivery:"Delivered to agreed address",customerLocation:"Controlled warehouse",customerExtraDays:"1",customerValidityDays:"7",stockEnabled:"no",negotiationTiming:"yes",negotiationStart:"0",negotiationEnd:"24",negotiationInterval:"1",negotiationMaxAge:"168"}))cf.set(k,v);expect(await provisionNativeCommercialConsent(actor,cf)).toBe("READY");
  const form=new FormData();for(const [k,v] of Object.entries({mode:"enable",mailboxConnectionId:boxes[1].id,maxRecipientsPerEnquiry:"3",maxSendsPerEnquiry:"6",maxSendsPerDay:"30",validDays:"1",confirm:"yes",preliminaryOptions:"yes",negotiation:"yes",reminder:"yes",reminderDelayHours:"12",activateSupplierAutomation:"yes"}))form.set(k,v);expect(await setVerifiedOutreachPolicy(actor,form)).toMatchObject({ok:true,enabled:true});
  // Owner does not perform any action after this initial ordinary setup.
  const intake=await syncEmailIntake({trigger:"poll"});expect(intake).toMatchObject({ok:true,processed:3,failed:0});
  const scope={organizationId:org,types:["INGEST_MESSAGE","EXTRACT_ENQUIRY","PROCUREMENT_AGENT_REPLY","PROCUREMENT_AGENT_BUYER"] as const};
  const drain=async(done:()=>Promise<boolean>,limitMs=180000)=>{const until=Date.now()+limitMs;let sawRetry=false;while(Date.now()<until&&!await done()){const result=await runNextJob("overnight-worker-"+snapshots++,scope);if(result.outcome==="retry")sawRetry=true;expect(["completed","none","retry"].includes(result.outcome)).toBe(true);if(!result.ran){const soon=await db.backgroundJob.count({where:{status:"QUEUED",type:{in:[...scope.types]},runAfter:{lte:new Date(Date.now()+30000)}}});if(!soon&&!await done()){const states=await db.appSetting.findMany({where:{key:{startsWith:"procurement.case.v2:"}},select:{value:true}});throw Error("Expected unattended milestone absent after eligible queue drained: "+JSON.stringify(states.map(r=>{const v=JSON.parse(r.value);return{last:v.last,calls:v.calls,history:v.history?.slice(-4).map((h:{code:string;ok:boolean})=>[h.code,h.ok])};})));}await new Promise(r=>setTimeout(r,500));}}return sawRetry;};
  const initialDone=async()=>await db.sourcingMessage.count({where:{kind:"RFQ_INITIAL",status:"SENT"}})>=2&&await db.enquiryItem.count({where:{retiredAt:null}})===8&&await db.enquiry.count({where:{status:"IGNORED"}})===1;
  const sawRetry=await drain(initialDone);
  const all=await db.message.findMany({where:{direction:"INBOUND"},include:{enquiry:{include:{items:{where:{retiredAt:null},orderBy:{lineNo:"asc"}}}}}});
  const find=(id:string)=>all.find(m=>m.externalMessageId===mids(id))!.enquiry!;
  const seven=find("seven"),held=find("unknown-unit"),other=find("other");
  expect(sawRetry&&first429).toBe(true);
  expect(seven.customerEmail).toBe(buyer);expect(seven.items.map(l=>[l.description,l.quantity,l.unit])).toEqual(products.map(p=>[p.description,p.quantity,"pcs"]));
  expect(seven.items.every(l=>JSON.parse(l.matchedStockJson??"{}").coverage?.status==="UNKNOWN"&&JSON.parse(l.matchedStockJson??"{}").coverage?.basis==="SOURCING_FIRST_POLICY")).toBe(true);
  expect(held.items).toHaveLength(1);expect(held.items[0].quantity).toBe(4);expect(held.items[0].unit).toBeNull();expect(other.items).toHaveLength(0);expect(other.status).toBe("IGNORED");
  const rfqs=await db.sourcingMessage.findMany({where:{enquiryId:seven.id,kind:"RFQ_INITIAL",status:"SENT"},orderBy:{recipient:"asc"}});
  expect(rfqs).toHaveLength(2);expect(new Set(rfqs.map(x=>x.recipient))).toEqual(new Set(vendors));
  for(const r of rfqs){expect(await db.supplierThreadLine.count({where:{threadId:r.threadId!}})).toBe(7);expect(await db.outboundMessage.count({where:{id:r.outboundMessageId!,status:"SENT",attempts:1,providerMessageId:{not:null}}})).toBe(1);}
  const outstanding=()=>db.$transaction(tx=>outstandingNativeSupplierRequests(tx,org,seven.id));
  expect(new Set(await outstanding())).toEqual(new Set(rfqs.map(r=>r.id)));
  expect(await db.backgroundJob.count({where:{organizationId:org,status:"QUEUED",idempotencyKey:{startsWith:"case-reminder-due:"},payloadJson:{contains:seven.id}}})).toBeGreaterThan(0);
  expect(await db.approval.count()).toBe(0);expect(await db.customerQuotation.count()).toBe(0);expect(await db.purchaseOrder.count()).toBe(0);
  expect(await db.billableEnquiryUsage.count({where:{enquiryId:seven.id}})).toBe(1);
  expect(await db.billableEnquiryUsage.count({where:{enquiryId:other.id}})).toBe(0);
  expect(await db.aiUsage.count({where:{enquiryId:seven.id,success:false,error:"MODEL_TEMPORARILY_UNAVAILABLE"}})).toBe(1);
  expect(getRecordedTransportMessages()).toHaveLength(2);expect(rawReads).toBeGreaterThanOrEqual(1);
  const before=await db.message.count();expect((await syncEmailIntake({trigger:"poll"})).processed).toBe(0);expect(await db.message.count()).toBe(before);
  const sendReply=async(r:typeof rfqs[number],tag:string,body:string,kind:"incomplete"|"firm"|"decline")=>{
   const at=new Date(),mid="<"+tag+"-"+salt+"@fixture.test>",subject="Re: "+r.subject,mime=await fixtureMime(r.recipient,proc,subject,mid,body,undefined,r.providerMessageId!);
   const packet={provider:"GMAIL" as const,externalMessageId:mid,providerNativeReplyId:tag+"-"+salt,nativeConnectionId:boxes[1].id,from:r.recipient,mailboxRole:"PROCUREMENT",mailboxAddress:proc,subject,internetMessageId:mid,body,receivedAt:at,providerReceivedAt:at,providerThreadId:r.providerThreadId!,inReplyTo:r.providerMessageId!,sourcePacketComplete:true,loadOriginalMime:async()=>mime};
   const captured=await ingestSupplierReply(packet);expect(captured.status).toBe("MATCHED");
   const event=await db.sourcingMessage.findFirstOrThrow({where:{enquiryId:seven.id,kind:"PROCUREMENT_AGENT_REPLY",threadId:r.threadId!,receivedAt:at}});replyIntent.set(event.id,kind);
   return {event,packet};
  };
  const incomplete=await sendReply(rfqs[0],"incomplete","We can supply some of the items. Please allow time to confirm complete prices.","incomplete");
  await drain(async()=>firmEvents.has(incomplete.event.id));expect(await db.sourcingOfferVersion.count({where:{enquiryId:seven.id,status:"VALID",eligible:true}})).toBe(0);expect(await db.customerQuotation.count()).toBe(0);expect(await db.approval.count()).toBe(0);
  // The other supplier has not responded; neither case is treated as a complete commercial offer.
  const second=await db.supplierThread.findUniqueOrThrow({where:{id:rfqs[1].threadId!}});expect(await db.sourcingMessage.count({where:{threadId:second.id,kind:"PROCUREMENT_AGENT_REPLY"}})).toBe(0);expect(await outstanding()).toEqual([rfqs[1].id]);
  const decline=await sendReply(rfqs[1],"decline","Unfortunately we cannot quote these items.","decline");await drain(async()=>firmEvents.has(decline.event.id));expect(await outstanding()).toEqual([]);
  const fullBody=terms().replace("Revision: 2","Revision: 3")+"\n"+[cols,...products.map((p,i)=>[String(i+1),p.description,"S-"+i,p.description,String(p.quantity),"PCS","100","1","1","2.00","AED","3","None"])].map(r=>r.join(" | ")).join("\n");
  const full=await sendReply(rfqs[0],"firm",fullBody,"firm");
  await drain(async()=>await db.customerQuotation.count({where:{enquiryId:seven.id,status:"AWAITING_APPROVAL"}})===1);
  const quote=await db.customerQuotation.findFirstOrThrow({where:{enquiryId:seven.id,status:"AWAITING_APPROVAL"},include:{items:true}});
  expect(quote.items).toHaveLength(7);expect(Number(quote.internalCostTotal)).toBe(70);expect(Number(quote.total)).toBe(84);
  expect(await db.sourcingOfferVersion.count({where:{enquiryId:seven.id,status:"VALID",eligible:true}})).toBe(7);
  expect(await db.approval.count({where:{enquiryId:seven.id,type:"CUSTOMER_QUOTATION",status:"PENDING"}})).toBe(1);
  expect(await db.approval.count()).toBe(1);expect(await db.purchaseOrder.count()).toBe(0);expect(quote.sentAt).toBeNull();
  expect((await ingestSupplierReply(full.packet)).duplicate).toBe(true);expect(await db.customerQuotation.count()).toBe(1);expect(getRecordedTransportMessages()).toHaveLength(2);
  expect(await db.billableEnquiryUsage.count({where:{enquiryId:seven.id}})).toBe(1);expect(await db.outboundMessage.count({where:{status:"SENT"}})).toBe(2);
  // The owner returns: the two separate commercial decisions remain the only manual steps.
  const qApproval=await db.approval.findFirstOrThrow({where:{enquiryId:seven.id,type:"CUSTOMER_QUOTATION",status:"PENDING"}});
  expect(qApproval.boundRecipient).toBe(buyer);expect(qApproval.boundMailboxRole).toBe("SALES");
  const approved=await approveAndSendApproval({approvalId:qApproval.id,userId:owner.id,actorLabel:"Away owner"});expect(approved,JSON.stringify(approved)).toMatchObject({ok:true,messageStatus:"SENT"});
  expect(getRecordedTransportMessages()).toHaveLength(3);expect(await db.purchaseOrder.count()).toBe(0);
  const issued=await db.customerQuotation.findUniqueOrThrow({where:{id:quote.id}}),acceptance="Confirmed, please proceed.",buyerSubject="Re: "+getRecordedTransportMessages()[2].subject,buyerMid=mids("acceptance"),buyerParent="<"+issued.providerMessageId+"@fixture.test>",buyerAt=new Date();
  const buyerMime=await fixtureMime(buyer,sales,buyerSubject,buyerMid,acceptance,undefined,buyerParent);
  const buyerInput={provider:"GMAIL" as const,externalMessageId:buyerMid,providerNativeReplyId:"acceptance-"+salt,nativeConnectionId:boxes[0].id,from:buyer,mailboxRole:"SALES",mailboxAddress:sales,subject:buyerSubject,internetMessageId:buyerMid,body:acceptance,rawPlainBody:acceptance,receivedAt:buyerAt,providerReceivedAt:buyerAt,providerThreadId:issued.providerThreadId,inReplyTo:buyerParent,sourcePacketComplete:true,loadOriginalMime:async()=>buyerMime};
  expect((await ingestCustomerAcceptanceReply(buyerInput)).handled).toBe(true);
  expect(await db.purchaseOrder.count()).toBe(0);
  buyerEventId=(await db.sourcingMessage.findFirstOrThrow({where:{enquiryId:seven.id,kind:"PROCUREMENT_AGENT_BUYER"}})).id;
  await drain(async()=>await db.purchaseOrder.count({where:{status:"AWAITING_APPROVAL"}})===1);
  const purchase=await db.purchaseOrder.findFirstOrThrow({where:{status:"AWAITING_APPROVAL"},include:{lines:true}});
  expect(purchase.lines).toHaveLength(7);expect(Number(purchase.total)).toBe(70);expect(purchase.sentAt).toBeNull();
  expect(await db.salesOrder.count({where:{quotationId:quote.id}})).toBe(1);expect(getRecordedTransportMessages()).toHaveLength(3);
  const pApproval=await db.approval.findFirstOrThrow({where:{entityId:purchase.id,type:"SUPPLIER_PO",status:"PENDING"}});
  expect(pApproval.id).not.toBe(qApproval.id);expect(pApproval.boundRecipient).toBe(rfqs[0].recipient);expect(pApproval.boundMailboxRole).toBe("PROCUREMENT");
  const poSent=await approveAndSendApproval({approvalId:pApproval.id,userId:owner.id,actorLabel:"Away owner"});expect(poSent,JSON.stringify(poSent)).toMatchObject({ok:true,messageStatus:"SENT"});
  await approveAndSendApproval({approvalId:pApproval.id,userId:owner.id,actorLabel:"Away owner"});await ingestCustomerAcceptanceReply(buyerInput);
  expect(getRecordedTransportMessages()).toHaveLength(4);expect(await db.purchaseOrder.count()).toBe(1);expect(await db.customerQuotation.count()).toBe(1);expect(await db.billableEnquiryUsage.count({where:{enquiryId:seven.id}})).toBe(1);
  expect(traces.get(buyerEventId)).toEqual(expect.arrayContaining(["buyer_read_customer_acceptance","buyer_record_issued_quote_acceptance","buyer_prepare_purchase_approval"]));
  console.log("NATIVE_OVERNIGHT_COORDINATED_RECEIPT "+JSON.stringify({inbound:3,genuineRows:7,unknownUnit:1,nonDemand:1,providerRetry:first429,workerInvocations:snapshots,firstContactRawReads:rawReads,groupedRfq:2,staggeredReplies:3,nonresponseScoped:true,reminderScheduled:true,verifiedOffers:7,pendingCustomerApproval:1,customerTotal:Number(quote.total),supplierPO:1,purchaseTotal:Number(purchase.total),ownerApprovals:2,buyerContextAcceptance:true,duplicateSuppressed:true,recordedMessages:4,scriptedResponsesCalls:modelCalls,nativeOutboundReviewCalls:governor}));
 });}finally{configureRecordingTransport(null);vi.restoreAllMocks();vi.unstubAllEnvs();vi.unstubAllGlobals();}
},480000);
