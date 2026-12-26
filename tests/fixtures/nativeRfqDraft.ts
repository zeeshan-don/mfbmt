import {randomUUID} from "node:crypto";
import ExcelJS from "exceljs";
import {expect} from "vitest";
import {db} from "../../src/lib/db";
import {saveWorkspaceAutomationConfig} from "../../src/lib/automation/workspaceControls";
import {saveMailboxConnection} from "../../src/lib/email/mailboxes";
import {deriveIntakePolicy} from "../../src/lib/procurement/defaultIntakePolicy";
import {currentOutreachGrant} from "../../src/lib/procurement/outreachGrant";
import {caseRfqPlanDigest} from "../../src/lib/procurement/responsesSourcing";
import {ingestInboundMessage,processInboundMessage} from "../../src/lib/workflow/enquiry";
import {runNextJob} from "../../src/lib/workflow/process";
import {freezeOutreachPlan} from "../../src/lib/unattended/planning";

/** Build a real, source-owned V2 RFQ draft without dispatch. Recording-only
 * fixture for low-level claim/lease/lost-ack tests. The normal native worker
 * reads the synthetic buyer worksheet and chooses an exact verified shortlist;
 * the actual freeze service creates the single immutable ledger. */
type SyntheticRfq={body?:string;subject?:string;receivedAt?:Date;rows?:readonly {description:string;quantity:number;unit:"PCS";category?:string}[]};
export async function nativeFrozenRfqFixture(org:string,input:SyntheticRfq={}){
 expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");
 expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const settings={ARGUS_RESPONSES_ENABLED:"1",ARGUS_AGENT_FIRST_ENABLED:"1",ARGUS_RESPONSES_MODEL:"gpt-6.2-sol",ARGUS_RESPONSES_API_KEY:"fixture-only",ARGUS_RESPONSES_INPUT_USD_PER_M:"2",ARGUS_RESPONSES_OUTPUT_USD_PER_M:"10",ARGUS_RESPONSES_MAX_TURNS:"16",ARGUS_RESPONSES_MAX_CALLS:"24",ARGUS_RESPONSES_PUBLIC_SEARCH:"0",WEB_SEARCH_PROVIDER:"none"};
 const prior=Object.fromEntries(Object.keys(settings).map(k=>[k,process.env[k]]));const priorFetch=globalThis.fetch;
 const sales="sales@native-durability.invalid",buyer="buyer@native-durability.invalid",proc="procurement@native-durability.invalid",recipient="quotes@valve-fixture.invalid",subject=input.subject??"Please quote attached workbook",body=input.body??"";
 const rows=input.rows??[{description:"Gate valve DN25 SS316",quantity:10,unit:"PCS",category:"Valves"},{description:"Gate valve DN50 SS316",quantity:20,unit:"PCS",category:"Valves"}];
 const products=rows.map(row=>row.description),book=new ExcelJS.Workbook(),sheet=book.addWorksheet("Request");
 sheet.addRows([["Line","Product description","Quantity","Unit"],...rows.map((row,i)=>[i+1,row.description,row.quantity,row.unit])]);const bytes=Buffer.from(await book.xlsx.writeBuffer());
 const actions=["read_request","inspect_original_attachment","record_case_disposition","save_extracted_demand","get_inventory_coverage","research_supplier_candidates","inspect_supplier_shortlist","choose_supplier_shortlist","wait"] as const;
 const calls:string[]=[];
 try{
  Object.assign(process.env,settings);
  const owner=await db.user.create({data:{organizationId:org,email:randomUUID()+"@fixture.invalid",name:"Fixture owner",role:"OWNER",passwordHash:"fixture",isActive:true}});
  await db.contact.create({data:{organizationId:org,email:buyer,kind:"CUSTOMER",name:"Synthetic buyer"}});
  const box=await saveMailboxConnection({role:"SALES",provider:"GMAIL",address:sales,status:"CONNECTED",config:{accountEmail:sales,googleSubject:"fixture-sales",grantedScopes:["https://www.googleapis.com/auth/gmail.readonly"]},secrets:{ACCESS_TOKEN:"fixture-only",REFRESH_TOKEN:"fixture-only",EXPIRES_AT:String(Date.now()+3600000)}});
  await saveMailboxConnection({role:"PROCUREMENT",provider:"GMAIL",address:proc,status:"CONNECTED",config:{accountEmail:proc,googleSubject:"fixture-proc",sendingEnabled:true,grantedScopes:["https://www.googleapis.com/auth/gmail.readonly","https://www.googleapis.com/auth/gmail.send"]},secrets:{ACCESS_TOKEN:"fixture-only",REFRESH_TOKEN:"fixture-only",EXPIRES_AT:String(Date.now()+3600000)}});
  const vendor=await db.supplier.create({data:{organizationId:org,name:"Fixture supplier",email:recipient,domain:"valve-fixture.invalid",status:"ACTIVE",identityStatus:"VERIFIED"}});
  const location=await db.inventoryLocation.create({data:{organizationId:org,name:"Fixture warehouse",code:"QA"}});
  const bindings=[];
  for(const [i,description] of products.entries()){
   const product=await db.product.create({data:{organizationId:org,name:description,sku:"QA-"+i,category:rows[i].category??"Valves",unit:"pcs"}});
   await db.inventoryStock.create({data:{organizationId:org,productId:product.id,locationId:location.id,quantityOnHand:0,quantityReserved:0,lastUpdatedAt:new Date(Date.now()-1000)}});
   await db.supplierProduct.create({data:{organizationId:org,supplierId:vendor.id,productId:product.id,title:description,sku:"SELLER-"+i,lastSeenAt:new Date(Date.now()-1000),sourceUrl:"https://valve-fixture.invalid/catalogue/"+i}});
   bindings.push({buyerAddress:buyer,description,orderUnit:"PCS",productId:product.id,sku:product.sku,validUntil:new Date(Date.now()+7*86400000).toISOString()});
  }
  const policy={...deriveIntakePolicy({sales,procurement:proc,whatsapp:null,caseCalls:24,monthlyAed:30,research:false,outreach:true})!,agentFirst:{enabled:true,maxCalls:24,maxUsd:.75}};
  await db.appSetting.create({data:{organizationId:org,key:"procurement.agent.v1",value:JSON.stringify(policy)}});
  await db.sourcingPolicy.create({data:{organizationId:org,commercialWorkflow:"OWNER_APPROVAL",outreachEnabled:true,sourcingMode:"LEGACY_ENQUIRY",escalationJson:JSON.stringify({allowFreshSearch:false,optionInventoryBindings:bindings})}});
  const configured=await saveWorkspaceAutomationConfig({sourcing:"auto",mail:"auto",negotiation:"off"},{id:owner.id,label:owner.name,role:"OWNER"},org);expect(configured.config).toMatchObject({globalPaused:false,sourcing:"auto",mail:"auto",negotiation:"off"});
  globalThis.fetch=async(input:RequestInfo|URL,init?:RequestInit)=>{
   const u=new URL(typeof input==="string"||input instanceof URL?input.toString():input.url);if(u.href!=="https://api.openai.com/v1/responses"||init?.method!=="POST")throw Error("No external network in native RFQ fixture");
   const q=JSON.parse(String(init.body));expect(q.model).toBe("gpt-6.2-sol");
   const frame=JSON.parse(q.input.filter((v:{role?:string;content?:string})=>v.role==="user"&&v.content?.startsWith('{"task"')).at(-1).content),event=frame.events[0],a=frame.facts.originalInspections[0];
   const action=actions[calls.length],name=action==="wait"?"wait_for_case_event":"request_"+action;
   expect(q.tools.some((t:{name:string})=>t.name===name),JSON.stringify({action,tools:q.tools.map((x:{name:string})=>x.name)})).toBe(true);
   const args:Record<string,unknown>=action==="wait"?{dependencyId:"HOLD",wakeOn:"SAFETY_REVIEW"}:{caseEventId:event.id,caseSourceVersion:event.version};
   if(action==="inspect_original_attachment")Object.assign(args,{attachmentId:a.id,sha256:a.sha256});
   if(action==="record_case_disposition")Object.assign(args,{disposition:"DEMAND",sourceQuote:body||subject});
   if(action==="save_extracted_demand")Object.assign(args,{sourceId:a.id,worksheetRows:rows.map((_,i)=>i+2)});
   if(action==="get_inventory_coverage"||action==="research_supplier_candidates")Object.assign(args,{lineIds:frame.facts.stockRows.map((r:{lineId:string})=>r.lineId)});
   if(action==="choose_supplier_shortlist"){
    const prev=JSON.parse(q.input.filter((v:{type?:string})=>v.type==="function_call_output").at(-1).output);expect(prev.code).toBe("SHORTLIST_CANDIDATES_INSPECTED");expect(prev.data.lines).toHaveLength(rows.length);
    Object.assign(args,{evidenceVersion:prev.data.evidenceVersion,lines:prev.data.lines.map((l:{lineId:string;candidates:Array<{candidateId:string;evidence:Array<{evidenceId:string}>}>})=>({lineId:l.lineId,choices:[{candidateId:l.candidates[0].candidateId,evidenceId:l.candidates[0].evidence[0].evidenceId,reasonCodes:["PRODUCT_MATCH"]}]}))});
   }
   calls.push(name);return Response.json({id:"fixture-"+calls.length,model:q.model,status:"completed",output:[{type:"function_call",name,arguments:JSON.stringify(args),call_id:"call-"+calls.length}],usage:{input_tokens:1,output_tokens:1}});
  };
  const intake=await ingestInboundMessage({channel:"EMAIL",externalMessageId:randomUUID(),from:buyer,to:sales,subject,body,receivedAt:input.receivedAt,nativeSalesOrigin:{provider:"GMAIL",address:sales,connectionId:box.id},attachments:[{filename:"request.xlsx",buffer:bytes}]});
  const admitted=await processInboundMessage(intake.messageId);expect(admitted.outcome).toBe("neutral_case_created");const enquiryId=admitted.enquiryId!;
  expect((await runNextJob("native-rfq-draft",{organizationId:org,types:["EXTRACT_ENQUIRY"]})).outcome).toBe("completed");
  expect(calls).toEqual(actions.map(a=>a==="wait"?"wait_for_case_event":"request_"+a));
  const machine=JSON.parse((await db.appSetting.findFirstOrThrow({where:{organizationId:org,key:"procurement.agent.run.v1:"+enquiryId}})).value);
  expect(machine.ranked).toMatch(/^[a-f0-9]{64}$/);expect(await db.sourcingMessage.count({where:{enquiryId}})).toBe(0);
  const frozen=await freezeOutreachPlan(enquiryId,null,async(tx,p,sender)=>{
   expect(caseRfqPlanDigest(p,machine.sourceVersion)).toBe(machine.ranked);expect(sender).toBe(proc);
   expect(p.suppliers).toHaveLength(1);expect(p.suppliers[0].supplierEmail).toBe(recipient);expect(p.suppliers[0].lines).toHaveLength(rows.length);
   expect(await currentOutreachGrant(tx,org,enquiryId,"RFQ_INITIAL",recipient,sender)).toBe("recording");return "recording";
  },"recording",machine.sourceVersion);
  expect(frozen.createdMessages).toBe(1);
  const message=await db.sourcingMessage.findFirstOrThrow({where:{enquiryId,kind:"RFQ_INITIAL"}});expect(message.status).toBe("QUEUED");expect(message.outboundMessageId).toBeTruthy();
  const outboundId=message.outboundMessageId!;expect(await db.outboundMessage.findUniqueOrThrow({where:{id:outboundId}})).toMatchObject({status:"PENDING",attempts:0});
  return {enquiryId,messageId:message.id,outboundId,ownerId:owner.id,vendorId:vendor.id,recipient,procurement:proc,ledger:()=>db.outboundMessage.findUniqueOrThrow({where:{id:outboundId}})};
 }finally{
  globalThis.fetch=priorFetch;
  for(const [key,value] of Object.entries(prior)){if(value===undefined)delete process.env[key];else process.env[key]=value;}
 }
}
