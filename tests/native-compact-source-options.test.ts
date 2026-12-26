import {expect,it,vi} from "vitest";
import {randomUUID} from "node:crypto";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {deriveIntakePolicy} from "../src/lib/procurement/defaultIntakePolicy";
import {ingestInboundMessage} from "../src/lib/workflow/enquiry";
import {negativeDemandIdentity} from "../src/lib/procurement/preliminarySupplierResearch";
import {runNextJob} from "../src/lib/workflow/process";
const seven=[["SS BOLT 16X70",30],["SS SELF LOCKING NUT M16",50],["MS TAPPING BOLT FULL THREAD M20X40",50],["MS NUT&BOLT 20X70",80],["MS NUT&BOLT 16X60",50],["MS NUT&BOLT 12X50",50],["MS NUT&BOLT 18X80",12]] as const;
const negative=[["SS BOLT 18X65",19],["Not a bolt M12",3],["Drawing 9876",5]] as const;
const rod=[["THREADED ROD PART NO: NT33008 SIZE 8 MM 3 METER LENGTH EG Finish",1600]] as const;
it.each(["seven","negative","rod"] as const)("native compact current buyer source and nonbinding research: %s",async mode=>{
 expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const org=(await rawDb.organization.create({data:{name:"Compact source",slug:"compact-"+randomUUID()}})).id,sales=randomUUID()+"@fixture.invalid",from=randomUUID()+"@fixture.invalid";
 const rows=mode==="seven"?seven:mode==="rod"?rod:negative,header=mode==="seven"?["DEAR SIR,","","PLEASE QUOTE U SBETS PRICE  FOR THE FOLLOWING ITEM.",""]:["Please quote the following items."],body=[...header,...rows.map(([s,q],i)=>`${i+1}.${s}-${q}NOS`)].join("\n");
 for(const [k,v] of Object.entries({ARGUS_AGENT_FIRST_ENABLED:"1",ARGUS_RESPONSES_ENABLED:"1",ARGUS_RESPONSES_API_KEY:"fixture-only",ARGUS_RESPONSES_MODEL:"gpt-6.2-sol",ARGUS_RESPONSES_INPUT_USD_PER_M:"2",ARGUS_RESPONSES_OUTPUT_USD_PER_M:"10",ARGUS_CASE_GOVERNOR_KEY:"fixture-only",ARGUS_CASE_GOVERNOR_INPUT_USD_PER_M:"8",ARGUS_CASE_GOVERNOR_OUTPUT_USD_PER_M:"40",ARGUS_RESPONSES_PUBLIC_SEARCH:"1",ARGUS_RESPONSES_SEARCH_FEE_USD:"0.01",WEB_SEARCH_PROVIDER:"none"}))vi.stubEnv(k,v);
 try{await runWithTenant({organizationId:org,source:"test"},async()=>{
 const box=await db.mailboxConnection.create({data:{organizationId:org,role:"SALES",provider:"GMAIL",status:"CONNECTED",address:sales}});
 await db.sourcingPolicy.create({data:{organizationId:org,commercialWorkflow:"OWNER_APPROVAL",outreachEnabled:false}});
 const p=deriveIntakePolicy({sales,procurement:null,whatsapp:null,caseCalls:24,monthlyAed:100,research:true,outreach:false})!;
 await db.appSetting.create({data:{organizationId:org,key:"procurement.agent.v1",value:JSON.stringify(p)}});
 await db.contact.create({data:{organizationId:org,kind:"CUSTOMER",email:from}});
 const seller=await db.supplier.create({data:{organizationId:org,name:"Local capability catalogue",status:"ACTIVE"}});
 await db.supplierProduct.create({data:{organizationId:org,supplierId:seller.id,title:mode==="rod"?"Threaded rod fastener capability":"Stainless steel and mild steel bolt, nut and fastener capability"}});
 const mail=await ingestInboundMessage({channel:"EMAIL",externalMessageId:randomUUID(),from,to:sales,subject:"Request for quotation",body,headers:{From:from},nativeSalesOrigin:{provider:"GMAIL",address:sales,connectionId:box.id}});
 const actions:string[]=[];let result:unknown;
 vi.stubGlobal("fetch",async(url:RequestInfo|URL,init?:RequestInit)=>{
 expect(String(url)).toBe("https://api.openai.com/v1/responses");const q=JSON.parse(String(init?.body));expect(q.model).toBe("gpt-6.2-sol");
 const f=JSON.parse(q.input.filter((x:{role?:string;content?:string})=>x.role==="user"&&x.content?.startsWith('{"task"')).at(-1).content),e=f.events[0];expect(e.id).toBe(mail.messageId);
 const a=["read_request","record_case_disposition","save_extracted_demand","get_inventory_coverage","research_supplier_candidates","wait"][actions.length];
 const name=a==="wait"?"wait_for_case_event":"request_"+a,args:Record<string,unknown>=a==="wait"?{dependencyId:"HOLD",wakeOn:"SAFETY_REVIEW"}:{caseEventId:e.id,caseSourceVersion:e.version};
 if(a==="record_case_disposition")Object.assign(args,{disposition:"DEMAND",sourceQuote:header[mode==="seven"?2:0]});
 if(a==="save_extracted_demand"){const props=q.tools.find((t:{name:string})=>t.name===name).parameters.properties;Object.assign(args,props.bodyRows?{sourceId:e.id,bodyRows:rows.map((_,i)=>header.length+i+1)}:{sourceId:e.id,sourceVersion:e.version,rows:rows.map(([description,n],i)=>({sourceLine:header.length+i+1,description,quantityText:String(n),unitText:"NOS"}))});}
 if(a==="get_inventory_coverage"||a==="research_supplier_candidates")Object.assign(args,{lineIds:f.facts.stockRows.map((r:{lineId:string})=>r.lineId)});
 if(a==="wait"){result=JSON.parse(q.input.filter((x:{type?:string})=>x.type==="function_call_output").at(-1).output);}
 expect(q.tools.some((t:{name:string})=>t.name===name),JSON.stringify({name,available:q.tools.map((t:{name:string})=>t.name)})).toBe(true);actions.push(a);
 return Response.json({id:"fixture-"+actions.length,model:q.model,status:"completed",output:[{type:"function_call",name,arguments:JSON.stringify(args),call_id:"call-"+actions.length}],usage:{input_tokens:1,output_tokens:1}});
 });
 expect((await runNextJob("native-compact",{organizationId:org,types:["INGEST_MESSAGE"]})).outcome).toBe("completed");
 const m=await db.message.findUniqueOrThrow({where:{id:mail.messageId}});expect(m.enquiryId).toBeTruthy();const enq=m.enquiryId!;
 const job=await runNextJob("native-compact",{organizationId:org,types:["EXTRACT_ENQUIRY"]});
 const stored=await db.enquiryItem.findMany({where:{organizationId:org,enquiryId:enq,retiredAt:null},orderBy:{lineNo:"asc"}}),events=await db.sourcingEvent.findMany({where:{organizationId:org,enquiryId:enq,type:"PRELIMINARY_CLARIFICATION_DRAFT"}}),memory=JSON.parse((await db.appSetting.findFirstOrThrow({where:{organizationId:org,key:"procurement.case.v2:"+enq}})).value);
 console.log("NATIVE_COMPACT_RECEIPT "+JSON.stringify({mode,actions,outcome:job.outcome,last:memory.last,history:memory.history,rows:stored.map(r=>[r.description,r.quantity,r.unit,JSON.parse(r.matchedStockJson??"{}").coverage]),events:events.map(r=>JSON.parse(r.payloadJson)),result}));
 expect(await db.outboundMessage.count()).toBe(0);expect(await db.approval.count()).toBe(0);expect(await db.customerQuotation.count()).toBe(0);expect(await db.supplierThread.count()).toBe(0);
 expect(stored.map(r=>[r.description,r.quantity,r.unit])).toEqual(rows.map(([d,q])=>[d,q,"pcs"]));
 expect(stored.every(r=>JSON.parse(r.matchedStockJson??"{}").coverage?.status==="UNKNOWN"&&r.sourceKey?.startsWith("responses:"+m.id+":")&&JSON.parse(r.extractedJson??"{}").unitText==="NOS")).toBe(true);
 if(mode==="rod"){expect(stored[0].material).toBeNull();expect(stored[0].propertyClass).toBeNull();expect(stored[0].approvedOfferId).toBeNull();expect(await db.supplierOffer.count()).toBe(0);}
 expect(events).toHaveLength(1);const proof=JSON.parse(events[0].payloadJson);expect(proof).toMatchObject({kind:"UNSENT_CATALOGUE_CLARIFICATION",qualifiedRecipients:0,commercialUse:false,sendAllowed:false});
 expect(proof.groups.flatMap((g:{lines:{lineId:string}[]})=>g.lines.map(l=>stored.find(r=>r.id===l.lineId)?.description))).toEqual((mode==="negative"?negative.slice(0,1):rows).map(([d])=>d));
 });}finally{vi.unstubAllGlobals();vi.unstubAllEnvs();}
},90000);

it("distinguishes explicit negated identity from affirmative technical qualifiers",()=>{
 expect(negativeDemandIdentity("Not a bolt M12")).toBe(true);expect(negativeDemandIdentity("Exclude the coupling")).toBe(true);
 expect(negativeDemandIdentity("M16 bolt not zinc plated")).toBe(false);expect(negativeDemandIdentity("M16 bolt, no substitutes")).toBe(false);
});
