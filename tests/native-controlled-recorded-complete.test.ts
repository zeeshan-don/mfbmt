import {randomUUID,createHash} from "node:crypto";
import {writeFileSync} from "node:fs";
import {spawnSync} from "node:child_process";
import {resolve} from "node:path";
import {importInventory,guessMapping} from "../src/lib/inventory/import";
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

it.runIf(process.env.ARGUS_TRANSPORT==="recording"&&!!process.env.ARGUS_INTEGRATION_RECEIPT_DIR)("separate fully specified seven-product recorded lifecycle, not a paid snapshot",async()=>{
 const u=new URL(process.env.DATABASE_URL??"invalid://missing");
 if(u.hostname!=="127.0.0.1"||!/^\/argus_vt_[0-9a-f]{12}_test_[0-9a-f]{16}$/.test(u.pathname)||process.env.DATABASE_URL!==process.env.TEST_DATABASE_URL||process.env.ARGUS_TRANSPORT!=="recording"||!process.env.NODE_OPTIONS?.includes("integration-net-fence"))throw Error("Dedicated isolated recording fixture required");
 const orderDiagnostics:unknown[]=[];const saleModule=await import("../src/lib/orders/salesOrder"),saleOriginal=saleModule.createSalesOrderFromAcceptance;vi.spyOn(saleModule,"createSalesOrderFromAcceptance").mockImplementation(async(...args)=>{const input=args[0];if(input.finalizeNativeEmailAfterInsert){const priorOrders=await db.salesOrder.count(),priorReservations=await db.stockReservation.findMany({select:{id:true,status:true},orderBy:{id:"asc"}}),priorReviews=await db.customerAcceptanceReview.findMany({select:{id:true,status:true,salesOrderId:true},orderBy:{id:"asc"}});await expect(saleOriginal({...input,evidence:{...input.evidence,sourceEventId:"unrelated-synthetic-buyer-event"}})).rejects.toThrow("exact native buyer acceptance could not be bound");expect(await db.salesOrder.count()).toBe(priorOrders);expect(await db.stockReservation.findMany({select:{id:true,status:true},orderBy:{id:"asc"}})).toEqual(priorReservations);expect(await db.customerAcceptanceReview.findMany({select:{id:true,status:true,salesOrderId:true},orderBy:{id:"asc"}})).toEqual(priorReviews);orderDiagnostics.push({unrelatedSourceRolledBack:true});}const result=await saleOriginal(...args);orderDiagnostics.push({salesOrderResult:result});return result;});const resaleModule=await import("../src/lib/unattended/resale"),resaleOriginal=resaleModule.ensurePurchaseOrdersForSalesOrder;vi.spyOn(resaleModule,"ensurePurchaseOrdersForSalesOrder").mockImplementation(async(...args)=>{const result=await resaleOriginal(...args);orderDiagnostics.push({purchaseDraftResult:result});return result;});
 const trace:Array<{model:string;tool:string;bytes:number;menu?:string[];outputCap:number;inputUpper:number;reservedUpperUsd:number}>=[],replyIntent=new Map<string,"a"|"b-incomplete"|"a-revised"|"b-complete">(),handled=new Set<string>(),reads=new Map<string,any>();let buyerEventId:string|undefined,firstIncomplete=false,outputRetrySeen=false;const choose=(event:any,tool:string,args:Record<string,unknown>={})=>({name:event.lane+"_"+tool,args:{caseEventId:event.id,caseSourceVersion:event.version,...args}});

 if(process.env.ARGUS_CONTROLLED_REAL||process.env.ARGUS_CONTROLLED_GATE_DIR)throw Error("Live mode explicitly forbidden for recorded fixture");
 for(const k of ["ARGUS_NATIVE_SPEND_TRACK_ONLY","ARGUS_MFBMT_UNCAPPED_ORGANIZATION_ID","ARGUS_NATIVE_CAP_ORGANIZATION_IDS"])vi.stubEnv(k,undefined);
 for(const [k,v] of Object.entries({ARGUS_AGENT_FIRST_ENABLED:"1",ARGUS_RESPONSES_ENABLED:"1",ARGUS_RESPONSES_MODEL:"gpt-6.2-sol",ARGUS_RESPONSES_API_KEY:"fixture-only",ARGUS_RESPONSES_INPUT_USD_PER_M:"2",ARGUS_RESPONSES_OUTPUT_USD_PER_M:"10",ARGUS_RESPONSES_MAX_CALLS:"27",ARGUS_RESPONSES_MAX_OUTPUT_TOKENS:"1200",ARGUS_RESPONSES_PUBLIC_SEARCH:"0",WEB_SEARCH_PROVIDER:"none",ARGUS_NATIVE_OUTBOUND_REVIEW_RECORDING:"1",ARGUS_CASE_GOVERNOR_KEY:"fixture-only",ARGUS_CASE_GOVERNOR_INPUT_USD_PER_M:"8",ARGUS_CASE_GOVERNOR_OUTPUT_USD_PER_M:"40"}))vi.stubEnv(k,v);
 const salt=randomUUID().slice(0,8),org=(await rawDb.organization.create({data:{name:"Controlled real-model fixture",slug:"controlled-"+salt,address:"Controlled warehouse",inventoryMode:"STOCK_FIRST",defaultCurrency:"AED",minMarginPct:0,taxEnabled:false}})).id;
 const sales="sales@controlled-"+salt+".test",proc="proc@controlled-"+salt+".test",buyer="first@first-buyer-"+salt+".test",vendors=["quotes@primary-"+salt+".test","quotes@secondary-"+salt+".test"];
 const products=[["M6 zinc-plated steel washer DIN 125",30,30,0.5],["M8 zinc-plated steel hex nut DIN 934",40,10,0.6],["M10 x 40 zinc-plated steel hex bolt DIN 933",25,0,1.5],["M12 stainless steel A4 hex nut DIN 934",12,0,1.8],["M12 zinc-plated steel washer DIN 125",4,0,48],["M10 zinc-plated steel hex nut DIN 934",10,5,3],["M16 x 70 stainless steel A4 hex bolt DIN 933",15,0,4]].map(([description,quantity,stock,cost])=>({description:String(description),quantity:Number(quantity),stock:Number(stock),cost:Number(cost),unit:"PCS"}));
 const coverage=[[1,2,3,6],[3,4,5]],prices=[{1:.9,2:1.5,3:1.8,6:4},{3:1.7,4:48,5:4}] as Array<Record<number,number>>;
 const samples=[{id:"seven",from:buyer,subject:"Request for quotation seven lines",body:["Please quote the following items.",...products.map((p,i)=>String(i+1)+". "+p.description+" - "+p.quantity+" PCS")].join("\n")}];
 const mids=(id:string)=>"<"+id+"-"+salt+"@fixture.test>",now=Date.now()-2000,raw=new Map<string,Buffer>();
 for(const sample of samples)raw.set(sample.id,await fixtureMime(sample.from,sales,sample.subject,mids(sample.id),sample.body));
 let rawReads=0,snapshots=0,caseId:string|undefined;
 const receipt=(label:string,meta:object)=>{const dir=process.env.ARGUS_INTEGRATION_RECEIPT_DIR;if(!dir)throw Error("Receipt directory required");writeFileSync(resolve(dir,"controlled-"+label+".json"),JSON.stringify(meta,null,2));};
 vi.stubGlobal("fetch",async(input:RequestInfo|URL,init?:RequestInit)=>{
 const url=new URL(typeof input==="string"||input instanceof URL?input.toString():input.url),token=new Headers(init?.headers).get("authorization");
 if(url.href==="https://api.openai.com/v1/responses"&&init?.method==="POST"){
const q=JSON.parse(String(init.body)),menu=q.tools.map((t:any)=>t.name);
    const record=(name:string,args:unknown)=>{expect(menu).toContain(name);const bytes=Buffer.byteLength(String(init.body));trace.push({model:q.model,tool:name,bytes,menu,outputCap:q.max_output_tokens,inputUpper:bytes+8192,reservedUpperUsd:((bytes+8192)*(q.model==="gpt-6.2-sol"?2.5:10)+q.max_output_tokens*(q.model==="gpt-6.2-sol"?10:40))/1e6});return Response.json({id:"recorded-"+randomUUID(),model:q.model,status:"completed",output:[{type:"function_call",name,arguments:JSON.stringify(args),call_id:randomUUID()}],usage:{input_tokens:50,output_tokens:30}})};
    if(q.model==="gpt-6.3-astra"){
      if(menu.includes("record_outbound_verdict"))return record("record_outbound_verdict",{decision:"PASS",issue:"NONE",draftExcerpt:""});
      const c=JSON.parse(q.input.find((v:any)=>v.role==="user"&&typeof v.content==="string"&&v.content.startsWith('{"task"')).content),choice=c.corrections?.[0];
      if(menu.includes("direct_corrective_action")&&choice)return record("direct_corrective_action",{actionId:choice.id,snapshotVersion:c.snapshotVersion,evidenceIds:choice.observationIds});
      if(menu.includes("inspect_evidence"))return record("inspect_evidence",{entity:c.evidenceIndex[0].entity});
      return record("escalate_exception",{code:"INSUFFICIENT_EVIDENCE"});
    }
    expect(q.model).toBe("gpt-6.2-sol");const f=JSON.parse(q.input.filter((v:any)=>v.role==="user"&&typeof v.content==="string"&&v.content.startsWith('{"task"')).at(-1).content),latest=q.input.filter((v:any)=>v.type==="function_call_output").at(-1),out=typeof latest?.output==="string"?JSON.parse(latest.output):null;
    const request=f.events.find((e:any)=>e.lane==="request"),wait=f.waitDependencies?.find((d:any)=>["SUPPLIER_REPLY_RECEIVED","SUPPLIER_FOLLOWUP_DUE","OWNER_DECISION_RECORDED"].includes(d.wakeOn));
    let picked:any={name:"wait_for_case_event",args:wait?{dependencyId:wait.dependencyId,wakeOn:wait.wakeOn}:{dependencyId:"HOLD",wakeOn:"SAFETY_REVIEW"}};
    const accept=f.events.find((e:any)=>e.lane==="buyer"&&e.id===buyerEventId);
    if(accept){const r=f.facts.recent?.find((h:any)=>h.event===accept.id&&h.action==="record_issued_quote_acceptance"&&h.ok);if(r&&menu.includes("buyer_prepare_purchase_approval"))picked=choose(accept,"prepare_purchase_approval",{reviewId:r.refs[0]});else if(out?.data?.sourceVersion&&out.data.quote&&menu.includes("buyer_record_issued_quote_acceptance"))picked=choose(accept,"record_issued_quote_acceptance",{sourceVersion:out.data.sourceVersion,quoteNumber:out.data.quote.number,quoteVersion:out.data.quote.version});else if(menu.includes("buyer_read_customer_acceptance"))picked=choose(accept,"read_customer_acceptance");return record(picked.name,picked.args);}
    const reply=f.events.find((e:any)=>e.lane==="supplier"&&replyIntent.has(e.id)&&!handled.has(e.id));
    if(reply){const type=replyIntent.get(reply.id),recent=f.facts.recent?.filter((h:any)=>h.event===reply.id)??[],did=(action:string)=>recent.some((h:any)=>h.action===action&&h.ok);if(out?.code==="CURRENT_SUPPLIER_REPLY"&&out.data)reads.set(reply.id,out.data);const proof=reads.get(reply.id);
      if(type==="b-incomplete"&&menu.includes("supplier_ask_supplier_clarification")){picked=choose(reply,"ask_supplier_clarification");handled.add(reply.id);}
      else if(!proof&&menu.includes("supplier_read_supplier_reply"))picked=choose(reply,"read_supplier_reply");
      else if(type!=="b-incomplete"&&proof?.verifiedRows?.length&&!did("record_supplier_offers")&&menu.includes("supplier_record_supplier_offers"))picked=choose(reply,"record_supplier_offers",{sourceVersion:reply.version,rows:proof.verifiedRows.map((r:any)=>({lineId:proof.lines.find((l:any)=>l.lineNo===r.lineNo).id,description:r.description,quantityText:String(r.quantity),unitText:r.unit,priceText:r.price,currency:r.currency,sourceLine:r.sourceLine}))});
      else if(type==="a"&&did("record_supplier_offers")&&menu.includes("supplier_plan_and_queue_negotiation")){const ids=recent.find((h:any)=>h.action==="record_supplier_offers"&&h.ok).refs;picked=choose(reply,"plan_and_queue_negotiation",{offerIds:ids,request:"BEST_PRICE_AND_LEAD_TIME"});handled.add(reply.id);}
      else if((type==="a-revised"||type==="b-complete")&&did("record_supplier_offers")){
        const complete=await db.sourcingOfferVersion.findMany({where:{enquiryId:caseId??(await db.enquiry.findFirstOrThrow()).id,status:"VALID",eligible:true},select:{id:true,enquiryItemId:true}});if(new Set(complete.map(o=>o.enquiryItemId)).size<6){handled.add(reply.id);}
        else if(out?.code==="COST_CANDIDATE_REQUIRES_RELEASE"&&menu.includes("supplier_prepare_customer_quotation"))picked=choose(reply,"prepare_customer_quotation",{planId:out.recordIds[0],inputHash:out.data.inputHash});
        else if(menu.includes("supplier_calculate_commercial_plan"))picked=choose(reply,"calculate_commercial_plan",{offerIds:recent.find((h:any)=>h.action==="record_supplier_offers"&&h.ok).refs});
      }
      return record(picked.name,picked.args);
    }
    if(request&&menu.includes("request_record_case_disposition")&&trace.some(t=>t.tool==="request_read_request")&&!trace.some(t=>t.tool==="request_record_case_disposition")){picked=choose(request,"record_case_disposition",{disposition:"DEMAND",sourceQuote:"Please quote the following items."});}else if(request&&menu.includes("request_read_request")&&!trace.some(t=>t.tool==="request_read_request")){picked=choose(request,"read_request");}else if(request&&f.facts.sourceBindingIncomplete){expect(menu).not.toContain("request_get_inventory_coverage");expect(menu).not.toContain("request_prepare_and_queue_rfq");expect(f.facts.pendingSourceLines).toEqual([2,3,4,5,6,7,8]);picked=choose(request,"save_extracted_demand",{sourceId:request.id,sourceVersion:request.version,rows:products.map((p,i)=>({sourceLine:i+2,description:p.description,quantityText:String(p.quantity),unitText:p.unit}))});}
    else if(request&&menu.includes("request_get_inventory_coverage")&&!trace.some(t=>t.tool==="request_get_inventory_coverage")){picked=choose(request,"get_inventory_coverage",{lineIds:f.facts.stockRows.map((r:any)=>r.lineId)});}
    else if(request&&menu.includes("request_research_supplier_candidates")&&!trace.some(t=>t.tool==="request_research_supplier_candidates")){const missing=f.facts.stockRows.filter((r:any)=>r.toSource>0);expect(missing).toHaveLength(6);picked=choose(request,"research_supplier_candidates",{lineIds:missing.map((r:any)=>r.lineId)});}
    else if(request&&menu.includes("request_inspect_supplier_shortlist")&&!trace.some(t=>t.tool==="request_inspect_supplier_shortlist")){picked=choose(request,"inspect_supplier_shortlist");}
    else if(request&&out?.code==="SHORTLIST_CANDIDATES_INSPECTED"&&menu.includes("request_choose_supplier_shortlist")){
      receipt("shortlist-inspected",{data:out.data,menu}); const schema=q.tools.find((t:any)=>t.name==="request_choose_supplier_shortlist").parameters.properties;expect(schema.lineChoices).toBeTruthy();expect(out.data.lines).toHaveLength(6);expect(out.data.uncovered.every((r:any)=>r.lineNo===1)).toBe(true);expect(out.data.lines.every((l:any)=>l.candidates.every((c:any)=>!c.candidateId&&c.evidence.every((e:any)=>!e.evidenceId)))).toBe(true);
      if(!firstIncomplete){firstIncomplete=true;const bytes=Buffer.byteLength(String(init.body));trace.push({model:q.model,tool:"RECORDED_TRUNCATION",bytes,outputCap:q.max_output_tokens,inputUpper:bytes+8192,reservedUpperUsd:((bytes+8192)*2.5+q.max_output_tokens*10)/1e6});return Response.json({id:"recorded-truncation",model:q.model,status:"incomplete",incomplete_details:{reason:"max_output_tokens"},output:[{type:"function_call",name:"request_choose_supplier_shortlist",call_id:"partial-never-execute",arguments:"{"}],usage:{input_tokens:50,output_tokens:1200,output_tokens_details:{reasoning_tokens:1100}}});}
      expect(f.facts.modelOutputRecoveryPending).toBe(true);outputRetrySeen=true;picked=choose(request,"choose_supplier_shortlist",{evidenceVersion:out.data.evidenceVersion,lineChoices:out.data.lines.map((l:any)=>{const product=products[l.lineOrdinal];const valid=l.candidates.flatMap((c:any)=>{const e=c.evidence.find((e:any)=>e.untrustedCapabilityExcerpt.toLowerCase().includes(product.description.toLowerCase()));return e?[`${c.candidateOrdinal}/${e.evidenceOrdinal}/${e.reasonCodes.indexOf("PRODUCT_MATCH")+1}`]:[];});expect(valid).toHaveLength(l.lineOrdinal===3?2:1);return valid.join(";")})});
    }else if(request&&menu.includes("request_prepare_and_queue_rfq")&&!trace.some(t=>t.tool==="request_prepare_and_queue_rfq")){const enq=await db.enquiry.findFirstOrThrow();const state=JSON.parse((await db.appSetting.findFirstOrThrow({where:{key:"procurement.agent.run.v1:"+enq.id}})).value);picked=choose(request,"prepare_and_queue_rfq",{planDigest:state.ranked});}
    return record(picked.name,picked.args);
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
  const headers=["SKU","Product name","Unit","Quantity on hand","Reserved quantity","Landed unit cost","Valuation currency","Valuation basis","Valuation source reference","Valuation valid until"];
  const values=products.map((p,i)=>["CTRL-"+(i+1),p.description,"pcs",String(p.stock+2),"2",String(p.cost),"AED","ALL_IN_LANDED_EX_RECOVERABLE_TAX","ERP-COST-"+i,new Date(Date.now()+86400000).toISOString().slice(0,10)]);
  const imported=await importInventory({rows:values,mapping:guessMapping(headers),userId:owner.id,defaultLocationCode:"RS-TEST",defaultLocationName:"Test warehouse",sourceDigest:createHash("sha256").update([headers,...values].map(r=>r.join(",")).join("\n")).digest("hex")});expect(imported.created).toBe(7);
  for(const [i,address] of vendors.entries()){const supplier=await db.supplier.create({data:{name:"Verified fixture vendor "+i,email:address,domain:address.split("@")[1],status:"ACTIVE",identityStatus:"VERIFIED",lastVerifiedAt:new Date(Date.now()-1000)}});for(const n of coverage[i]){const p=products[n],pr=await db.product.findFirstOrThrow({where:{sku:"CTRL-"+(n+1)}});await db.supplierProduct.create({data:{supplierId:supplier.id,productId:pr.id,title:p.description,sku:"V-"+i+"-"+n,lastSeenAt:new Date(Date.now()-1000),sourceUrl:"https://"+supplier.domain+"/catalogue/"+n}});}}
  await db.sourcingPolicy.create({data:{organizationId:org,commercialWorkflow:"OWNER_APPROVAL",outreachEnabled:true,maxNegotiationRounds:1,sourcingMode:"LEGACY_ENQUIRY",maxItemsPerEnquiry:47,escalationJson:JSON.stringify({allowFreshSearch:false,maxContactsPerLine:3})}});
  await db.appSetting.create({data:{key:"commercial.limits",value:JSON.stringify({monthlyAiBudgetAed:3,webSearchEnabled:false,maxItemsPerEnquiry:47})}});
  await saveWorkspaceAutomationConfig({sourcing:"auto",mail:"auto",negotiation:"auto"},{id:owner.id,label:"Away owner",role:"OWNER"},org);
  const reading=await nativeReadingPreview(actor);expect(reading?.status).toBe("AUTHORIZE");expect(await provisionNativeReading(actor,reading!.stamp,true)).toBe("READY");
  await db.pricingRule.create({data:{type:"PERCENT_MARKUP",value:20,scope:"GLOBAL",isActive:true}});
  const commercial=await nativeCommercialPreview(actor);expect(commercial?.status).toBe("AUTHORIZE");const cf=new FormData();for(const [k,v] of Object.entries({commercialScope:commercial!.stamp,authorizeCommercial:"yes",receivingLocation:"Controlled warehouse",supplierPayments:"Net 30 days",customerPayment:"Net 30 days",customerDelivery:"Delivered to agreed address",customerLocation:"Controlled warehouse",customerExtraDays:"1",customerValidityDays:"7",stockEnabled:"yes",stockPayment:"Net 30 days",stockDelivery:"Delivered to agreed address",stockLocation:"Controlled warehouse",stockReadyDays:"2",stockValidityDays:"7",negotiationTiming:"yes",negotiationStart:"0",negotiationEnd:"24",negotiationInterval:"1",negotiationMaxAge:"168"}))cf.set(k,v);expect(await provisionNativeCommercialConsent(actor,cf)).toBe("READY");
  const form=new FormData();for(const [k,v] of Object.entries({mode:"enable",mailboxConnectionId:boxes[1].id,maxRecipientsPerEnquiry:"3",maxSendsPerEnquiry:"6",maxSendsPerDay:"30",validDays:"1",confirm:"yes",preliminaryOptions:"yes",negotiation:"yes",reminder:"yes",reminderDelayHours:"12",activateSupplierAutomation:"yes"}))form.set(k,v);expect(await setVerifiedOutreachPolicy(actor,form)).toMatchObject({ok:true,enabled:true});
  const pol=JSON.parse((await db.appSetting.findFirstOrThrow({where:{key:"procurement.agent.v1"}})).value);
  const limits=JSON.parse((await db.appSetting.findFirstOrThrow({where:{key:"commercial.limits"}})).value);
  expect(pol.agentFirst.maxUsd).toBeLessThanOrEqual(.95);expect(pol.agentFirst.maxCalls).toBeLessThanOrEqual(27);expect(limits.monthlyAiBudgetAed).toBe(3);
  receipt("setup",{policy:pol.agentFirst,monthlyAed:limits.monthlyAiBudgetAed,products,coverage,recordedOnly:true});

  const intake=await syncEmailIntake({trigger:"poll"});expect(intake).toMatchObject({ok:true,processed:1,failed:0});
  const scope={organizationId:org,types:["INGEST_MESSAGE","EXTRACT_ENQUIRY","PROCUREMENT_AGENT_REPLY","PROCUREMENT_AGENT_BUYER"] as const};
  const drain=async(done:()=>Promise<boolean>,limitMs=120000)=>{const until=Date.now()+limitMs;while(Date.now()<until&&!await done()){const result=await runNextJob("controlled-worker-"+snapshots++,scope);if(!result.ran){const soon=await db.backgroundJob.count({where:{status:"QUEUED",type:{in:[...scope.types]},runAfter:{lte:new Date(Date.now()+30000)}}});if(!soon&&!await done())throw Error("Autonomous milestone absent after eligible queue drained");await new Promise(r=>setTimeout(r,500));}}if(!await done())throw Error("Autonomous milestone timeout");};
  await drain(async()=>await db.sourcingMessage.count({where:{kind:"RFQ_INITIAL",status:"SENT"}})===2);
  const seven=(await db.message.findFirstOrThrow({where:{externalMessageId:mids("seven")},include:{enquiry:{include:{items:{where:{retiredAt:null},orderBy:{lineNo:"asc"}}}}}})).enquiry!;caseId=seven.id;
  expect(seven.items.map(l=>[l.description,l.quantity,l.unit?.toLowerCase()])).toEqual(products.map(p=>[p.description,p.quantity,"pcs"]));
  const rfqs=await db.sourcingMessage.findMany({where:{enquiryId:seven.id,kind:"RFQ_INITIAL",status:"SENT"},orderBy:{recipient:"asc"}});
  expect(rfqs).toHaveLength(2);expect(new Set(rfqs.map(r=>r.recipient))).toEqual(new Set(vendors));expect(await db.approval.count()).toBe(0);
  const addressed=new Set<number>();
  for(const r of rfqs){const idx=vendors.indexOf(r.recipient);for(const line of await db.supplierThreadLine.findMany({where:{threadId:r.threadId!}})){const i=seven.items.findIndex(l=>l.id===line.enquiryItemId);expect(coverage[idx]).toContain(i);expect(line.requestedQty).toBe(products[i].quantity-products[i].stock);addressed.add(i);}}
  expect([...addressed].sort()).toEqual([1,2,3,4,5,6]);
  for(const r of rfqs)expect(await db.supplierThreadLine.count({where:{threadId:r.threadId!,enquiryItemId:seven.items[3].id}})).toBe(1);
  receipt("rfqs",{rows:seven.items.map(l=>({line:l.lineNo,description:l.description,quantity:l.quantity,coverage:JSON.parse(l.matchedStockJson??"{}").coverage})),messages:rfqs.map(r=>({recipient:r.recipient,subject:r.subject,body:r.body}))});
  const reply=async(r:typeof rfqs[number],revised:boolean,missingFreight:boolean,tag:string)=>{
    const idx=vendors.indexOf(r.recipient);expect(idx).toBeGreaterThanOrEqual(0);
    const requested=await db.supplierThreadLine.findMany({where:{threadId:r.threadId!},orderBy:{lineNo:"asc"}});
    const rows=requested.map(l=>{const i=seven.items.findIndex(item=>item.id===l.enquiryItemId);const p=products[i];return [String(l.lineNo),p.description,"V-"+idx+"-"+i,p.description,String(l.requestedQty),"PCS","100","1","1",String(revised&&idx===0&&i===3?1.68:prices[idx][i]),"AED","3","None"];});
    let t=terms().replace("CONTROLLED-Q-111","CONTROLLED-Q-"+idx).replace("Revision: 2",revised?"Revision: 2":"Revision: 1");
    if(missingFreight)t=t.replace("Freight: Included in unit price","Freight: To be confirmed");
    const body=t+"\n"+[cols,...rows].map(row=>row.join(" | ")).join("\n"),at=new Date(),mid=mids(tag),subject="Re: "+r.subject,mime=await fixtureMime(r.recipient,proc,subject,mid,body,undefined,r.providerMessageId!);
    const packet={provider:"GMAIL" as const,externalMessageId:mid,providerNativeReplyId:tag+"-"+salt,nativeConnectionId:boxes[1].id,from:r.recipient,mailboxRole:"PROCUREMENT",mailboxAddress:proc,subject,internetMessageId:mid,body,receivedAt:at,providerReceivedAt:at,providerThreadId:r.providerThreadId!,inReplyTo:r.providerMessageId!,sourcePacketComplete:true,loadOriginalMime:async()=>mime};
    expect((await ingestSupplierReply(packet)).status).toBe("MATCHED");const event=await db.sourcingMessage.findFirstOrThrow({where:{enquiryId:seven.id,kind:"PROCUREMENT_AGENT_REPLY",threadId:r.threadId!,receivedAt:at}});replyIntent.set(event.id,tag==="offer-a"?"a":tag==="offer-b-incomplete"?"b-incomplete":tag==="offer-a-revised"?"a-revised":"b-complete");return packet;
  };
  const a=rfqs.find(r=>r.recipient===vendors[0])!,b=rfqs.find(r=>r.recipient===vendors[1])!;
  await reply(a,false,false,"offer-a");await reply(b,false,true,"offer-b-incomplete");
  const found=new Set<string>();
  await drain(async()=>{
    const requests=await db.sourcingMessage.findMany({where:{enquiryId:seven.id,status:"SENT",kind:"NEGOTIATION"},orderBy:{createdAt:"asc"}});
    for(const r of requests){if(found.has(r.id))continue;found.add(r.id);if(r.recipient===b.recipient&&JSON.parse(r.decisionJson).nativeClarification)await reply(r,true,false,"offer-b-complete");else if(r.recipient===a.recipient&&r.kind==="NEGOTIATION")await reply(r,true,false,"offer-a-revised");}
    return await db.customerQuotation.count({where:{enquiryId:seven.id,status:"AWAITING_APPROVAL"}})===1;
  });
  expect(await db.sourcingMessage.count({where:{enquiryId:seven.id,kind:"NEGOTIATION",status:"SENT"}})).toBeGreaterThan(0);
  expect(await db.sourcingMessage.count({where:{enquiryId:seven.id,kind:"NEGOTIATION",recipient:b.recipient,status:"SENT"}})).toBeGreaterThan(0);
  const quote=await db.customerQuotation.findFirstOrThrow({where:{enquiryId:seven.id,status:"AWAITING_APPROVAL"},include:{items:true}});
  expect(quote.items).toHaveLength(7);expect(quote.sentAt).toBeNull();expect(await db.purchaseOrder.count()).toBe(0);
  for(const p of products){const line=seven.items.find(l=>l.description===p.description)!;const q=quote.items.find(i=>i.enquiryItemId===line.id)!;expect(q.stockQuantity).toBe(p.stock);expect(q.procureQuantity).toBe(p.quantity-p.stock);}
  expect(Number(quote.internalCostTotal)).toBeCloseTo(392.66,2);
  // Price per unit is rounded to cents before multiplication by quantity; independently reconcile each line.
  const selling=[.60,.99,1.80,2.02,57.60,4.20,4.80];
  for(const [i,p] of products.entries()){const l=seven.items.find(l=>l.description===p.description)!;const q=quote.items.find(q=>q.enquiryItemId===l.id)!;expect(Number(q.unitPrice)).toBeCloseTo(selling[i],2);expect(Number(q.lineTotal)).toBeCloseTo(selling[i]*p.quantity,2);}
  expect(Number(quote.total)).toBeCloseTo(products.reduce((sum,p,i)=>sum+selling[i]*p.quantity,0),2);
  const qApproval=await db.approval.findFirstOrThrow({where:{enquiryId:seven.id,type:"CUSTOMER_QUOTATION",status:"PENDING"}});
  expect(qApproval.boundRecipient).toBe(buyer);expect(qApproval.boundMailboxRole).toBe("SALES");
  expect(await approveAndSendApproval({approvalId:qApproval.id,userId:owner.id,actorLabel:"Away owner"})).toMatchObject({ok:true,messageStatus:"SENT"});
  const issued=await db.customerQuotation.findUniqueOrThrow({where:{id:quote.id}}),acceptance="Confirmed, please proceed.",buyerSubject="Re: "+getRecordedTransportMessages().at(-1)!.subject,buyerMid=mids("acceptance"),buyerParent="<"+issued.providerMessageId+"@fixture.test>",buyerAt=new Date();
  const buyerMime=await fixtureMime(buyer,sales,buyerSubject,buyerMid,acceptance,undefined,buyerParent);
  const buyerInput={provider:"GMAIL" as const,externalMessageId:buyerMid,providerNativeReplyId:"acceptance-"+salt,nativeConnectionId:boxes[0].id,from:buyer,mailboxRole:"SALES",mailboxAddress:sales,subject:buyerSubject,internetMessageId:buyerMid,body:acceptance,rawPlainBody:acceptance,receivedAt:buyerAt,providerReceivedAt:buyerAt,providerThreadId:issued.providerThreadId,inReplyTo:buyerParent,sourcePacketComplete:true,loadOriginalMime:async()=>buyerMime};
  expect((await ingestCustomerAcceptanceReply(buyerInput)).handled).toBe(true);expect(await db.purchaseOrder.count()).toBe(0);
  buyerEventId=(await db.sourcingMessage.findFirstOrThrow({where:{enquiryId:seven.id,kind:"PROCUREMENT_AGENT_BUYER"}})).id;await drain(async()=>await db.purchaseOrder.count({where:{status:"AWAITING_APPROVAL"}})===2||!!await db.backgroundJob.findFirst({where:{type:"PROCUREMENT_AGENT_BUYER",lastError:{contains:"CASE_BUDGET_WAIT"}}}));
  const purchases=await db.purchaseOrder.findMany({where:{status:"AWAITING_APPROVAL"},include:{lines:true}});
  if(!purchases.length){receipt("hold-diagnostic",{orderDiagnostics,salesOrders:await db.salesOrder.findMany({include:{lines:true}}),acceptance:await db.customerAcceptanceReview.findMany(),buyerSettings:await db.appSetting.findMany({where:{key:{contains:buyerEventId}}})});throw Error("Purchase preparation failed under controlled call gate; see hold diagnostic receipt");}
  expect(await db.salesOrder.count()).toBe(1);expect(await db.customerAcceptanceReview.count({where:{status:"CONVERTED",salesOrderId:{not:null}}})).toBe(1);expect(await db.stockReservation.count({where:{status:"COMMITTED"}})).toBe(3);expect(purchases.reduce((sum,p)=>sum+p.lines.length,0)).toBe(6);
  expect(purchases.reduce((sum,p)=>sum+Number(p.total),36)).toBeCloseTo(Number(quote.internalCostTotal),2);
  const approvals=await db.approval.findMany({where:{enquiryId:seven.id,type:"SUPPLIER_PO",status:"PENDING"}});expect(approvals).toHaveLength(2);
  for(const approval of approvals){expect(approval.id).not.toBe(qApproval.id);expect(vendors).toContain(approval.boundRecipient);expect(approval.boundMailboxRole).toBe("PROCUREMENT");expect(await approveAndSendApproval({approvalId:approval.id,userId:owner.id,actorLabel:"Away owner"})).toMatchObject({ok:true,messageStatus:"SENT"});}
  const before=getRecordedTransportMessages().length;
  for(const approval of approvals)await approveAndSendApproval({approvalId:approval.id,userId:owner.id,actorLabel:"Away owner"});
  await ingestCustomerAcceptanceReply(buyerInput);expect(await db.salesOrder.count()).toBe(1);expect(await db.purchaseOrder.count()).toBe(2);expect(getRecordedTransportMessages()).toHaveLength(before);expect(await db.billableEnquiryUsage.count({where:{enquiryId:seven.id}})).toBe(1);
  expect(trace.filter(t=>t.tool==="record_outbound_verdict")).toHaveLength(7);receipt("success",{caseId,rows:7,quoteTotal:quote.total,internalCost:quote.internalCostTotal,purchaseTotals:purchases.map(p=>p.total),approvalIds:[qApproval.id,...approvals.map(a=>a.id)],boundaries:2,recordedMessages:before,workers:snapshots});
 });}finally{
   await runWithTenant({organizationId:org,source:"test"},async()=>{receipt("final",{caseId,trace,orderDiagnostics,usage:await db.aiUsage.findMany({select:{model:true,jobType:true,inputTokens:true,cachedInputTokens:true,outputTokens:true,estimatedCostUsd:true,success:true,error:true,latencyMs:true}}),jobs:await db.backgroundJob.findMany({select:{type:true,status:true,progress:true,lastError:true,attempts:true}}),cases:await db.enquiry.findMany({select:{id:true,status:true}}),rows:await db.enquiryItem.findMany({select:{lineNo:true,description:true,quantity:true,unit:true,matchedStockJson:true}}),approvals:await db.approval.findMany({select:{type:true,status:true,boundRecipient:true}}),quoteCount:await db.customerQuotation.count(),purchaseCount:await db.purchaseOrder.count(),outbound:await db.sourcingMessage.findMany({select:{kind:true,status:true,recipient:true,body:true}}),offers:await db.sourcingOfferVersion.findMany(),settings:await db.appSetting.findMany({where:{OR:[{key:{startsWith:"procurement.case.v2:"}},{key:{startsWith:"procurement.agent.run.v1:"}},{key:{startsWith:"procurement.native.outbound-review.v1:"}}]},select:{key:true,value:true}}),recorded:getRecordedTransportMessages(),events:await db.sourcingEvent.findMany({select:{type:true,payloadJson:true}})});});
   configureRecordingTransport(null);vi.restoreAllMocks();vi.unstubAllEnvs();vi.unstubAllGlobals();
 }
},480000);
