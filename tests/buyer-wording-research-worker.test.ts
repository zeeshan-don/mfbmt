import {randomUUID} from "node:crypto";
import {seedPreCutoverClassifiedEnquiryForRegression} from "./fixtures/preCutoverClassifiedEnquiry";
import {nativeReadingPreview,provisionNativeReading} from "../src/lib/procurement/existingTenantIntakePolicy";
import {caseRequestSource} from "../src/lib/procurement/responsesAgent";
import {parsePlaintextDemandTable} from "../src/lib/procurement/responsesPlaintextTable";
import {findNativeBuyerWordingResearch} from "../src/lib/unattended/buyerWordingResearch";

import { expect,it,vi } from "vitest";
import { JOB_TYPES } from "../src/lib/constants";
import { db,rawDb } from "../src/lib/db";
import { saveMailboxConnection } from "../src/lib/email/mailboxes";
import { syncEmailIntake } from "../src/lib/email/sync";
import { buildBuyerClarificationDraft } from "../src/lib/enquiries/buyerClarificationDraft";
import { runWithTenant } from "../src/lib/tenant";
import { runNextJob } from "../src/lib/workflow/process";
import { discoverEnquiryLines } from "../src/lib/unattended/discovery";
import { buildPlanPayload } from "../src/lib/unattended/planning";
import { procurementReadiness } from "../src/lib/workflow/procurementReadiness";

const email="buyer@wording-fixture.example",sales="sales@wording-fixture.example",procure="procurement@wording-fixture.example";
const org="org_mfbmt",mid="<workspace-wording-fixture@wording-fixture.example>";
const emailBody=["Please quote the following.","","Description","Quantity","Unit","Shellac Bottle","25","pcs",
  "JUTE SACK 100 Kg","100","kg","6 mm Unifix","2","pcs","Thank you"].join("\n");

it("preserves historical pre-cutover same-workspace wording research without stock/RFQ or buyer contact",async()=>{
  const now=Date.now(), seen:string[]=[], denied:string[]=[];
  const fetchMock=vi.spyOn(globalThis,"fetch").mockImplementation(async(input,init)=>{
    const url=new URL(typeof input==="string"||input instanceof URL?input.toString():input.url);
    const token=new Headers(init?.headers).get("Authorization");
    const box=token==="Bearer wording-sales"?sales:token==="Bearer wording-procurement"?procure:null;
    if(!box||url.origin!=="https://gmail.googleapis.com"||!url.pathname.startsWith("/gmail/v1/users/me/")||(init?.method??"GET").toUpperCase()!=="GET"){
      denied.push(url.origin+url.pathname);throw Error("Synthetic fixture blocks real providers and all sends.");
    }
    const path=url.pathname.slice("/gmail/v1/users/me/".length);seen.push(box+":"+path);
    if(path==="profile")return Response.json({emailAddress:box,historyId:"100"});
    if(path==="messages")return Response.json({messages:box===sales?[{id:"wording-case"}]:[]});
    if(path==="messages/wording-case"&&box===sales)return Response.json({id:"wording-case",threadId:"fixture-original",internalDate:String(now),
      labelIds:["INBOX"],payload:{mimeType:"text/plain",headers:[{name:"From",value:email},{name:"To",value:sales},
        {name:"Subject",value:"Fixture sourcing enquiry"},{name:"Message-ID",value:mid}],
        body:{data:Buffer.from(emailBody).toString("base64url")}}});
    denied.push("unknown mock endpoint");throw Error("Unexpected mock read.");
  });
  try{await runWithTenant({organizationId:org,source:"test"},async()=>{
    const buyer=await db.contact.create({data:{email,kind:"CUSTOMER"}});
    for(const [role,address,token] of [["SALES",sales,"wording-sales"],["PROCUREMENT",procure,"wording-procurement"]] as const){
      await saveMailboxConnection({role,provider:"GMAIL",address,status:"CONNECTED",
        config:{accountEmail:address,googleSubject:"local-"+role,grantedScopes:["https://www.googleapis.com/auth/gmail.readonly"]},
        secrets:{ACCESS_TOKEN:token,EXPIRES_AT:String(now+3600000)}});
    }
    const pause=new Date(now-1000);
    await db.sourcingPolicy.create({data:{organizationId:org,pausedAt:pause,outreachEnabled:false}});
    const poll=await syncEmailIntake({trigger:"poll"});
    expect(poll).toMatchObject({ok:true,processed:1,failed:0});
    expect(await runNextJob("wording-local-fixture",{organizationId:org,types:[JOB_TYPES.INGEST_MESSAGE]})).toMatchObject({ran:true,outcome:"completed"});
    const held=await db.message.findFirstOrThrow({where:{externalMessageId:mid}});expect(held.enquiryId).toBeNull();
    await seedPreCutoverClassifiedEnquiryForRegression(org,held.id);
    expect(await runNextJob("wording-local-fixture",{organizationId:org,types:[JOB_TYPES.EXTRACT_ENQUIRY]})).toMatchObject({ran:true,outcome:"completed"});
    const message=await db.message.findFirstOrThrow({where:{externalMessageId:mid}});
    const enquiry=await db.enquiry.findUniqueOrThrow({where:{id:message.enquiryId!}});
    const lines=await db.enquiryItem.findMany({where:{enquiryId:enquiry.id,retiredAt:null},orderBy:{lineNo:"asc"}});
    const tracked=lines.find(x=>x.description==="Shellac Bottle")!, sack=lines.find(x=>/^JUTE SACK/i.test(x.description))!;
    expect(tracked).toMatchObject({description:"Shellac Bottle",quantity:25,unit:"pcs"});
    expect(procurementReadiness(tracked).canRequest).toBe(false);
    const supplier=await db.supplier.create({data:{name:"Recorded Finish Supplies",email:"catalogue@wording-fixture.example",status:"ACTIVE"}});
    const inactive=await db.supplier.create({data:{name:"Inactive Lead",email:"inactive@wording-fixture.example",status:"INACTIVE"}});
    await db.supplierProduct.createMany({data:[
      {supplierId:supplier.id,title:"Shellac Bottle named variant"},
      {supplierId:inactive.id,title:"Shellac Bottle archived supplier"},
      {supplierId:supplier.id,title:"Shellac Bottle demo listing",isDemo:true},
    ]});
    const old=await db.enquiry.create({data:{publicRef:"SYNTH-OLDER-QUOTE",channel:"MANUAL",rawText:"Prior synthetic wording enquiry",status:"CLOSED"}});
    const oldItem=await db.enquiryItem.create({data:{enquiryId:old.id,description:"Shellac Bottle earlier variant",quantity:12,unit:"pcs"}});
    const quote=await db.supplierQuote.create({data:{supplierId:supplier.id,enquiryItemId:oldItem.id,token:"wording-quote-token",
      status:"RESPONDED",expiresAt:new Date(now+86400000)}});
    await db.supplierQuoteItem.create({data:{quoteId:quote.id,description:"Shellac Bottle earlier variant",quantity:12,unit:"pcs",unitPrice:200}});
    await db.product.create({data:{sku:"SYNTH-WORDING-INV",name:"Shellac Bottle inventory variant",category:"Industrial Supplies",unit:"pcs"}});
    const before=await db.outboundMessage.count();
    const first=await discoverEnquiryLines(enquiry.id,{lineIds:[tracked.id,sack.id]});
    expect(first.lines.find(x=>x.enquiryItemId===tracked.id)).toMatchObject({action:"RESEARCH_ONLY",qualified:[],evidenceCount:1});
    expect(first.lines.find(x=>x.enquiryItemId===sack.id)).toMatchObject({action:"CLARIFY",qualified:[]});
    const shellLine=await db.sourcingDiscoveryLine.findFirstOrThrow({where:{enquiryItemId:tracked.id}});
    const evidence=JSON.parse(shellLine.resultJson);
    expect(evidence).toMatchObject({action:"RESEARCH_ONLY",qualified:[], research:{
      sourceDescription:"Shellac Bottle",inventoryCatalogueMentions:1,
      leads:[{supplier:"Recorded Finish Supplies",sources:["WORKSPACE_CATALOGUE","PRIOR_WRITTEN_QUOTE"]}],
    }});
    expect(shellLine.resultJson).not.toMatch(/200|@|inactive|demo listing|filled|500 ml/i);
    expect((await buildPlanPayload(enquiry.id)).lines.some(l=>l.enquiryItemId===tracked.id)).toBe(false);
    const draft=buildBuyerClarificationDraft({enquiry,message,buyer,excluded:false,lines});
    expect(draft?.questions.some(q=>q.lineId===tracked.id)??false).toBe(false);
    expect(draft?.questions.some(q=>q.lineId===sack.id)).toBe(true);
    expect(await db.sourcingCandidateEvidence.count({where:{enquiryItemId:tracked.id}})).toBe(0);
    const after=await db.enquiryItem.findUniqueOrThrow({where:{id:tracked.id}});
    expect(after.quantityFromStock).toBe(tracked.quantityFromStock);
    expect(procurementReadiness(after).canRequest).toBe(false);
    expect(await db.sourcingMessage.count({where:{enquiryId:enquiry.id}})).toBe(0);
    expect(await db.outboundMessage.count()).toBe(before);
    expect(await db.contact.findUnique({where:{id:buyer.id}})).toMatchObject({email});
    await db.message.update({where:{id:message.id},data:{body:emailBody.replace("25","26")}});
    const stale=await discoverEnquiryLines(enquiry.id,{lineIds:[tracked.id]});
    expect(stale.lines[0]).toMatchObject({action:"CLARIFY",qualified:[]});
    expect(await db.sourcingPolicy.findFirst()).toMatchObject({pausedAt:pause,outreachEnabled:false});
    expect(denied).toEqual([]);
    expect(seen).toContain(sales+":messages/wording-case");
    console.log("BUYER_WORDING_LOCAL_RECEIPT "+JSON.stringify({
      quantities:[tracked.quantity,sack.quantity],research:evidence.research,strictReadiness:procurementReadiness(after).canRequest,
      providerRequests:denied.length,staleRoute:stale.lines[0].action,createdSourcing:0,newOutbound:0,
    }));
  });}finally{fetchMock.mockRestore();await rawDb.$disconnect();}
},90_000);


it("new verified native Gmail demand reads original exact wording and same-tenant historical hints without credit, pricing or dispatch",async()=>{
 expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const tenant=(await rawDb.organization.create({data:{name:"Native wording fixture",slug:"native-wording-"+randomUUID()}})).id;
 const another=(await rawDb.organization.create({data:{name:"Other wording fixture",slug:"other-wording-"+randomUUID()}})).id;
 const now=Date.now(),steps=["read_request","record_case_disposition","save_extracted_demand","get_inventory_coverage","research_supplier_candidates","wait"],called:string[]=[];
 let anchors:number[]=[],result:Record<string,unknown>|null=null;
 const subject="Request for quotation",messageId="<native-exact-wording@fixture.invalid>";
 const sourceBody=["Please quote the following.","Description","Quantity","Unit","Shellac Bottle","25","pcs","JUTE SACK 100 Kg","100","kg","6 mm Unifix","2","pcs","Thank you"].join("\n");
 for(const [k,v] of Object.entries({ARGUS_RESPONSES_ENABLED:"1",ARGUS_AGENT_FIRST_ENABLED:"1",ARGUS_RESPONSES_MODEL:"gpt-6.2-sol",ARGUS_RESPONSES_API_KEY:"fixture-only",ARGUS_RESPONSES_INPUT_USD_PER_M:"2",ARGUS_RESPONSES_OUTPUT_USD_PER_M:"10",ARGUS_RESPONSES_MAX_CALLS:"24",ARGUS_RESPONSES_MAX_TURNS:"8",WEB_SEARCH_PROVIDER:"none",ARGUS_RESPONSES_PUBLIC_SEARCH:"0"}))vi.stubEnv(k,v);
 vi.stubGlobal("fetch",async(input:RequestInfo|URL,init?:RequestInit)=>{
  const url=new URL(typeof input==="string"||input instanceof URL?input.toString():input.url);
  if(url.origin==="https://gmail.googleapis.com"){expect(init?.method??"GET").toBe("GET");const token=new Headers(init?.headers).get("Authorization");expect(token).toBe("Bearer native-wording-sales");const path=url.pathname.replace("/gmail/v1/users/me/","");
   if(path==="profile")return Response.json({emailAddress:sales,historyId:"100"});
   if(path==="messages")return Response.json({messages:[{id:"native-wording-case"}]});
   if(path==="messages/native-wording-case")return Response.json({id:"native-wording-case",threadId:"native-wording",internalDate:String(now),labelIds:["INBOX"],payload:{mimeType:"text/plain",headers:[{name:"From",value:email},{name:"To",value:sales},{name:"Subject",value:subject},{name:"Message-ID",value:messageId}],body:{data:Buffer.from(sourceBody).toString("base64url")}}});
  }
  if(url.href==="https://api.openai.com/v1/responses"&&init?.method==="POST"){
   const q=JSON.parse(String(init.body));expect(q.model).toBe("gpt-6.2-sol");const frame=JSON.parse(q.input.filter((v:{role?:string;content?:string})=>v.role==="user"&&v.content?.startsWith('{"task"')).at(-1).content),event=frame.events[0];
   const next=steps[called.length],name=next==="wait"?"wait_for_case_event":"request_"+next;expect(q.tools.some((x:{name:string})=>x.name===name)).toBe(true);
   const args:Record<string,unknown>=next==="wait"?{dependencyId:"HOLD",wakeOn:"SAFETY_REVIEW"}:{caseEventId:event.id,caseSourceVersion:event.version};
   if(next==="record_case_disposition")Object.assign(args,{disposition:"DEMAND",sourceQuote:"Please quote the following."});
   if(next==="save_extracted_demand")Object.assign(args,{sourceId:event.id,bodyRows:anchors});
   if(next==="get_inventory_coverage"||next==="research_supplier_candidates")Object.assign(args,{lineIds:frame.facts.stockRows.map((r:{lineId:string})=>r.lineId)});
   if(next==="wait"){const output=JSON.parse(q.input.filter((r:{type?:string})=>r.type==="function_call_output").at(-1).output);expect(output.code).toBe("PRELIMINARY_RESEARCH_ONLY");result=output.data;}
   called.push(name);return Response.json({id:"fixture-"+called.length,model:q.model,status:"completed",output:[{type:"function_call",name,arguments:JSON.stringify(args),call_id:"call-"+called.length}],usage:{input_tokens:1,output_tokens:1}});
  }
  throw Error("Synthetic native fixture denied all other network");
 });
 try{
 await runWithTenant({organizationId:another,source:"test"},async()=>{const s=await db.supplier.create({data:{name:"Foreign supplier",status:"ACTIVE"}});await db.supplierProduct.create({data:{supplierId:s.id,title:"Shellac Bottle"}});});
 await runWithTenant({organizationId:tenant,source:"test"},async()=>{
  const owner=await db.user.create({data:{name:"Owner",email:randomUUID()+"@fixture.invalid",role:"OWNER",passwordHash:"fixture",isActive:true}});
  await db.contact.create({data:{email,kind:"CUSTOMER"}});
  await saveMailboxConnection({role:"SALES",provider:"GMAIL",address:sales,status:"CONNECTED",config:{accountEmail:sales,googleSubject:"fixture-native-sales",grantedScopes:["https://www.googleapis.com/auth/gmail.readonly"]},secrets:{ACCESS_TOKEN:"native-wording-sales",REFRESH_TOKEN:"fixture-only",EXPIRES_AT:String(now+3600000)}});
  await db.sourcingPolicy.create({data:{organizationId:tenant,commercialWorkflow:"OWNER_APPROVAL",outreachEnabled:false}});
  await db.appSetting.create({data:{organizationId:tenant,key:"commercial.limits",value:JSON.stringify({monthlyAiBudgetAed:20,webSearchEnabled:true})}});
  const actor={id:owner.id,organizationId:tenant,role:"OWNER"};const preview=await nativeReadingPreview(actor);expect(preview?.status).toBe("AUTHORIZE");expect(await provisionNativeReading(actor,preview!.stamp,true)).toBe("READY");
  const supplier=await db.supplier.create({data:{name:"Recorded Finish Supplies",email:"catalogue@fixture.invalid",status:"ACTIVE"}});
  const blocked=await db.supplier.create({data:{name:"Blocked Lead",status:"ACTIVE",doNotContact:true}});
  await db.supplierProduct.createMany({data:[{supplierId:supplier.id,title:"Shellac Bottle named variant"},{supplierId:blocked.id,title:"Shellac Bottle"},{supplierId:supplier.id,title:"Shellac Bottle demo",isDemo:true}]});
  const old=await db.enquiry.create({data:{publicRef:"SYNTH-NATIVE-PRIOR",channel:"MANUAL",rawText:"Synthetic prior",status:"CLOSED"}});
  const oldItem=await db.enquiryItem.create({data:{enquiryId:old.id,description:"Shellac Bottle earlier variant",quantity:12,unit:"pcs"}});
  const quote=await db.supplierQuote.create({data:{supplierId:supplier.id,enquiryItemId:oldItem.id,token:"native-wording-quote",status:"RESPONDED",expiresAt:new Date(now+86400000)}});
  await db.supplierQuoteItem.create({data:{quoteId:quote.id,description:"Shellac Bottle earlier variant",quantity:12,unit:"pcs",unitPrice:200}});
  await db.product.create({data:{sku:"SYNTH-NATIVE-INV",name:"Shellac Bottle inventory variant",category:"Industrial Supplies",unit:"pcs"}});
  expect(await syncEmailIntake({trigger:"poll"})).toMatchObject({ok:true,processed:1,failed:0});
  expect(await runNextJob("native-wording",{organizationId:tenant,types:[JOB_TYPES.INGEST_MESSAGE]})).toMatchObject({outcome:"completed"});
  const m=await db.message.findFirstOrThrow({where:{externalMessageId:messageId}});const enq=m.enquiryId;if(!enq)throw Error("Native authorized intake not admitted");
  const job={enquiryId:enq,attempt:0,jobId:"",workerId:""},src=(await db.$transaction(tx=>caseRequestSource(tx,tenant,job))).data!;
  anchors=parsePlaintextDemandTable(src.body).rows.map(row=>row.sourceLine);expect(anchors).toHaveLength(3);
  expect(await runNextJob("native-wording",{organizationId:tenant,types:[JOB_TYPES.EXTRACT_ENQUIRY]})).toMatchObject({outcome:"completed"});
  expect(called).toHaveLength(steps.length);const lines=await db.enquiryItem.findMany({where:{enquiryId:enq,retiredAt:null},orderBy:{lineNo:"asc"}});expect(lines).toHaveLength(3);
  expect(result).toMatchObject({sendAllowed:false,qualifiedRecipients:0,commercialUse:false,writtenWordingLeads:[{lineId:lines[0].id,sourceDescription:"Shellac Bottle",inventoryCatalogueMentions:1,leads:[{supplier:"Recorded Finish Supplies",sources:["WORKSPACE_CATALOGUE","PRIOR_WRITTEN_QUOTE"]}],qualification:"UNVERIFIED_EXACT_WORDING_HISTORY_ONLY",stockCredit:0,sendAllowed:false,commercialUse:false}]});
  expect(JSON.stringify(result)).not.toMatch(/200|foreign supplier|blocked lead|@/i);
  expect(await db.sourcingCandidateEvidence.count({where:{enquiryId:enq}})).toBe(0);expect(await db.sourcingMessage.count({where:{enquiryId:enq}})).toBe(0);expect(await db.outboundMessage.count()).toBe(0);
  const lookup=(rows:typeof lines)=>db.$transaction(tx=>findNativeBuyerWordingResearch(tx,tenant,enq,src,rows));
  expect(await lookup([{...lines[0],quantity:26}])).toEqual([]);
  await db.message.update({where:{id:m.id},data:{body:sourceBody.replace("25","26")}});expect(await lookup(lines)).toEqual([]);
 });
 }finally{vi.unstubAllGlobals();vi.unstubAllEnvs();await rawDb.$disconnect();}
},120000);