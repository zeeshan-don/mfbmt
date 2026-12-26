import {expect,it,vi} from "vitest";
import {randomUUID} from "node:crypto";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {deriveIntakePolicy} from "../src/lib/procurement/defaultIntakePolicy";
import {setVerifiedOutreachPolicy} from "../src/lib/procurement/durableOutreachOwner";
import {saveMailboxConnection} from "../src/lib/email/mailboxes";
import {saveWorkspaceAutomationConfig} from "../src/lib/automation/workspaceControls";
import {ingestInboundMessage} from "../src/lib/workflow/enquiry";
import {runNextJob} from "../src/lib/workflow/process";
import {enqueueJob} from "../src/lib/workflow/jobs";
import {parsePlaintextDemandTable} from "../src/lib/procurement/responsesPlaintextTable";
import {getRecordedTransportMessages,resetRecordedTransportMessages} from "../src/lib/unattended/transport";
it("current buyer clean shortage and deficient sibling retain exact evidence; only the qualified shortage can be grouped in native RFQ",async()=>{
 expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const org=(await rawDb.organization.create({data:{name:"Current mixed buyer fixture",slug:"current-mixed-buyer-"+randomUUID(),inventoryMode:"STOCK_FIRST"}})).id;
 const intro="Please quote the following items.",body=intro+"\nManufacturer\nPart number\nDescription\nQty\n\nAcme Works\nAX-2024-B\nBlue interconnect module\n4 EA\n\nTBC\nZX-57-A\nBolt M10 x 35\n3 EA";
 const scope=parsePlaintextDemandTable(body);expect(scope.scope).toBe("recognized");expect(scope.rows).toHaveLength(2);
 const clean=scope.rows[0].description,held=scope.rows[1].description,sales="sales@buyer-mixed.test",proc="proc@buyer-mixed.test",from="current@buyer-mixed.test",vendor="quotes@vendor-mixed.test";
 for(const [k,v] of Object.entries({ARGUS_AGENT_FIRST_ENABLED:"1",ARGUS_RESPONSES_ENABLED:"1",ARGUS_RESPONSES_API_KEY:"fixture-only",ARGUS_RESPONSES_MODEL:"gpt-6.2-sol",ARGUS_RESPONSES_INPUT_USD_PER_M:"2",ARGUS_RESPONSES_OUTPUT_USD_PER_M:"10",ARGUS_RESPONSES_REASONING:"low",ARGUS_CASE_GOVERNOR_KEY:"fixture-only",ARGUS_CASE_GOVERNOR_INPUT_USD_PER_M:"8",ARGUS_CASE_GOVERNOR_OUTPUT_USD_PER_M:"40",ARGUS_RESPONSES_PUBLIC_SEARCH:"0",WEB_SEARCH_PROVIDER:"none"}))vi.stubEnv(k,v);
 resetRecordedTransportMessages();
 try{await runWithTenant({organizationId:org,source:"test"},async()=>{
  const owner=await db.user.create({data:{organizationId:org,name:"Fixture owner",email:"owner@buyer-mixed.test",role:"OWNER",isActive:true,passwordHash:"fixture-only"}}),buyer=await db.contact.create({data:{organizationId:org,name:"Current buyer",email:from,kind:"CUSTOMER"}});
  const former=await db.contact.create({data:{organizationId:org,email:"older-thread@buyer-mixed.test",kind:"UNKNOWN"}}),thread=await db.conversation.create({data:{organizationId:org,channel:"EMAIL",externalId:randomUUID(),contactId:former.id}});
  const location=await db.inventoryLocation.create({data:{organizationId:org,name:"Fixture warehouse",code:"MIXED"}}),prod=await db.product.create({data:{organizationId:org,name:clean,sku:"AX-2024-B",unit:"pcs",category:"Other Industrial Supplies"}});
  await db.inventoryStock.create({data:{organizationId:org,locationId:location.id,productId:prod.id,quantityOnHand:0,quantityReserved:0,lastUpdatedAt:new Date(Date.now()-1000)}});
  const supplier=await db.supplier.create({data:{organizationId:org,name:"Acme industrial distribution",email:vendor,domain:"vendor-mixed.test",website:"https://vendor-mixed.test",status:"ACTIVE",identityStatus:"VERIFIED"}});
  await db.supplierProduct.create({data:{organizationId:org,supplierId:supplier.id,productId:prod.id,title:clean,sku:"AX-2024-B",sourceUrl:"https://vendor-mixed.test/AX-2024-B",lastSeenAt:new Date(Date.now()-1000)}});
  await db.sourcingPolicy.create({data:{organizationId:org,commercialWorkflow:"OWNER_APPROVAL",sourcingMode:"LEGACY_ENQUIRY",outreachEnabled:true,followUpEnabled:false,negotiationEnabled:false,escalationJson:JSON.stringify({allowFreshSearch:false,optionInventoryBindings:[{buyerAddress:from,description:clean,orderUnit:"EA",productId:prod.id,sku:prod.sku,validUntil:new Date(Date.now()+86400000).toISOString()}]})}});
  for(const [role,address,token] of [["SALES",sales,"sales-fixture"],["PROCUREMENT",proc,"proc-fixture"]] as const)await saveMailboxConnection({role,provider:"GMAIL",address,status:"CONNECTED",config:{accountEmail:address,googleSubject:"fixture-"+role,sendingEnabled:role==="PROCUREMENT",grantedScopes:["https://www.googleapis.com/auth/gmail.readonly",...(role==="PROCUREMENT"?["https://www.googleapis.com/auth/gmail.send"]:[])]},secrets:{ACCESS_TOKEN:token,EXPIRES_AT:String(Date.now()+3600000)}});
  const salesBox=await db.mailboxConnection.findFirstOrThrow({where:{organizationId:org,role:"SALES"}}),procBox=await db.mailboxConnection.findFirstOrThrow({where:{organizationId:org,role:"PROCUREMENT"}}),p=deriveIntakePolicy({sales,procurement:proc,whatsapp:null,caseCalls:24,monthlyAed:100,research:false,outreach:true})!;
  await db.appSetting.create({data:{organizationId:org,key:"procurement.agent.v1",value:JSON.stringify(p)}});
  expect((await saveWorkspaceAutomationConfig({sourcing:"auto",mail:"auto",negotiation:"off"},{id:owner.id,label:"Fixture owner",role:"OWNER"},org)).config).toMatchObject({mail:"auto",negotiation:"off"});
  const form=new FormData();for(const [k,v] of Object.entries({mode:"enable",mailboxConnectionId:procBox.id,maxRecipientsPerEnquiry:"1",maxSendsPerEnquiry:"1",maxSendsPerDay:"5",validDays:"1",confirm:"yes",negotiation:"no",preliminaryOptions:"no"}))form.set(k,v);
  expect(await setVerifiedOutreachPolicy({id:owner.id,organizationId:org,role:"OWNER"},form)).toMatchObject({ok:true,enabled:true});
  expect(await db.auditLog.count({where:{organizationId:org,actorId:owner.id,action:"procurement.verified_outreach_authorized"}})).toBe(1);
  const input=await ingestInboundMessage({channel:"EMAIL",externalMessageId:randomUUID(),from,to:sales,subject:"Request for quotation",body,conversationExternalId:thread.externalId!,headers:{From:from,"Reply-To":former.email!},nativeSalesOrigin:{provider:"GMAIL",address:sales,connectionId:salesBox.id}});
  expect((await runNextJob("mixed-intake",{organizationId:org,types:["INGEST_MESSAGE"]})).outcome).toBe("completed");
  const message=await db.message.findUniqueOrThrow({where:{id:input.messageId}});expect(message.enquiryId).toBeTruthy();const enquiryId=message.enquiryId!;
  const actions:string[]=[],wire=vi.fn(async(url:RequestInfo|URL,init?:RequestInit)=>{
   expect(String(url)).toBe("https://api.openai.com/v1/responses");const q=JSON.parse(String(init?.body));expect(q.model).toBe("gpt-6.2-sol");
   const f=JSON.parse(q.input.filter((x:{role?:string;content?:string})=>x.role==="user"&&x.content?.startsWith('{"task"')).at(-1).content),event=f.events[0];
   const prior=q.input.findLast((v:{type?:string})=>v.type==="function_call_output"),out=prior&&typeof prior.output==="string"?JSON.parse(prior.output):null;
   const action=["read_request","record_case_disposition","save_extracted_demand","get_inventory_coverage","research_supplier_candidates","inspect_supplier_shortlist","choose_supplier_shortlist","prepare_and_queue_rfq","wait"][actions.length];
   const waiting=action==="wait"?f.waitDependencies?.find((d:{wakeOn:string})=>d.wakeOn==="SUPPLIER_REPLY_RECEIVED"):null;
   if(action==="wait")expect(waiting,JSON.stringify(f.waitDependencies)).toBeTruthy();
   const args:Record<string,unknown>=action==="wait"?{dependencyId:waiting.dependencyId,wakeOn:waiting.wakeOn}:{caseEventId:event.id,caseSourceVersion:event.version};
   if(action==="record_case_disposition")Object.assign(args,{disposition:"DEMAND",sourceQuote:intro});
   if(action==="save_extracted_demand")Object.assign(args,{sourceId:event.id,bodyRows:scope.rows.map(r=>r.sourceLine)});
   if(action==="get_inventory_coverage"||action==="research_supplier_candidates")Object.assign(args,{lineIds:f.facts.stockRows.map((r:{lineId:string})=>r.lineId)});
   if(action==="research_supplier_candidates")expect(out?.data?.lines.map((l:{status:string})=>l.status)).toEqual(["CONFIRMED_SHORT","UNKNOWN"]);
   if(action==="inspect_supplier_shortlist")expect(out?.code).toBe("SUPPLIER_RESEARCH_RECORDED");
   if(action==="choose_supplier_shortlist"){expect(out?.code).toBe("SHORTLIST_CANDIDATES_INSPECTED");expect(out.data.lines).toHaveLength(1);const line=out.data.lines[0],c=line.candidates[0];expect(c).toBeTruthy();Object.assign(args,{evidenceVersion:out.data.evidenceVersion,lines:[{lineId:line.lineId,choices:[{candidateId:c.candidateId,evidenceId:c.evidence[0].evidenceId,reasonCodes:["PRODUCT_MATCH"]}]}]});}
   if(action==="prepare_and_queue_rfq"){expect(out?.code).toBe("SHORTLIST_SELECTED");expect(out.data.planDigest).toMatch(/^[a-f0-9]{64}$/);Object.assign(args,{planDigest:out.data.planDigest});}
   const name=action==="wait"?"wait_for_case_event":"request_"+action;expect(q.tools.some((t:{name:string})=>t.name===name),JSON.stringify({action,menu:q.tools.map((t:{name:string})=>t.name),last:out?.code})).toBe(true);actions.push(action);
   return Response.json({id:"mixed-"+actions.length,model:q.model,status:"completed",output:[{type:"function_call",name,arguments:JSON.stringify(args),call_id:"mixed-"+actions.length}],usage:{input_tokens:1,output_tokens:1}});
  });vi.stubGlobal("fetch",wire);
  const result=await runNextJob("mixed-native",{organizationId:org,types:["EXTRACT_ENQUIRY"]});
  const rows=await db.enquiryItem.findMany({where:{organizationId:org,enquiryId},orderBy:{lineNo:"asc"}});
  const caseRecord=await db.appSetting.findFirstOrThrow({where:{organizationId:org,key:"procurement.case.v2:"+enquiryId}});
  console.log("MIXED_NATIVE_RECEIPT "+JSON.stringify({actions,result:result.outcome,stock:rows.map(r=>JSON.parse(r.matchedStockJson??"{}").coverage?.status),caseStatus:JSON.parse(caseRecord.value).last,history:JSON.parse(caseRecord.value).history.map((h:{code:string})=>h.code)}));
  expect(result.outcome).toBe("completed");expect(rows.map(r=>[r.description,r.quantity,r.unit])).toEqual([[clean,4,"pcs"],[held,3,"pcs"]]);expect((await db.enquiry.findUniqueOrThrow({where:{id:enquiryId}}))).toMatchObject({contactId:buyer.id,customerEmail:from});
  expect(rows.map(r=>JSON.parse(r.matchedStockJson??"{}").coverage?.status)).toEqual(["CONFIRMED_SHORT","UNKNOWN"]);
  const receipts=await db.sourcingMessage.findMany({where:{organizationId:org,enquiryId,kind:"RFQ_INITIAL"}}),threads=await db.supplierThread.findMany({where:{organizationId:org,enquiryId},include:{lines:true}});
  expect(receipts).toHaveLength(1);expect(receipts[0]).toMatchObject({recipient:vendor,status:"SENT"});expect(threads).toHaveLength(1);expect(threads[0].lines.map(r=>r.enquiryItemId)).toEqual([rows[0].id]);
  const recorded=getRecordedTransportMessages();expect(recorded).toHaveLength(1);expect(recorded[0]).toMatchObject({to:vendor,from:proc,mailboxRole:"PROCUREMENT"});expect(recorded[0].text).toContain(clean);expect(recorded[0].text).not.toContain(held);
  expect(await db.sourcingCandidateEvidence.count({where:{organizationId:org,enquiryId,enquiryItemId:rows[1].id,qualified:true}})).toBe(0);
  const preliminary=await db.sourcingEvent.findMany({where:{organizationId:org,enquiryId,type:"PRELIMINARY_CLARIFICATION_DRAFT"}});
  expect(preliminary).toHaveLength(1);expect(JSON.parse(preliminary[0].payloadJson)).toMatchObject({lineIds:[rows[1].id],unmatchedLineIds:[rows[1].id],sendAllowed:false,commercialUse:false,qualifiedRecipients:0,kind:"UNSENT_CATALOGUE_CLARIFICATION"});
  expect(await db.customerQuotation.count()).toBe(0);expect(await db.approval.count()).toBe(0);expect(await db.purchaseOrder.count()).toBe(0);
  // Independent wake must never dispatch the same group again.
  await enqueueJob({type:"EXTRACT_ENQUIRY",payload:{enquiryId},idempotencyKey:"mixed-independent:"+enquiryId});
  vi.stubGlobal("fetch",vi.fn(async()=>{throw Error("No new call should be needed after an active supplier wait.");}));
  await runNextJob("mixed-fresh",{organizationId:org,types:["EXTRACT_ENQUIRY"]});expect(getRecordedTransportMessages()).toHaveLength(1);
 });}finally{vi.unstubAllGlobals();vi.unstubAllEnvs();}
},120000);
