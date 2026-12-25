import {randomUUID} from "node:crypto";
import {expect,it,vi} from "vitest";
import {db} from "../src/lib/db";
import {ingestInboundMessage,processInboundMessage} from "../src/lib/workflow/enquiry";
import {runNextJob} from "../src/lib/workflow/process";
import {deriveIntakePolicy} from "../src/lib/procurement/defaultIntakePolicy";
import {caseRequestSource} from "../src/lib/procurement/responsesAgent";
import {approvedOfficeDemand} from "../src/lib/procurement/responsesDemandOffice";
import {caseOriginalGrantKey} from "../src/lib/procurement/caseOriginalEvidence";

it("reads only an explicitly new sole schedule in a verified forward, never historical demand or stale attachments",async()=>{
 expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");
 expect(process.env.ARGUS_TRANSPORT).toBe("recording");
 expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const org="org_mfbmt",sales="sales-forward@local.invalid",cover="Please quote only the attached new schedule.",historical="Please quote 999 PCS old valves.\nRequired by: 12 January 2025.",history="\n\n----- Original Message -----\n"+historical;
 const route=await db.mailboxConnection.create({data:{organizationId:org,role:"SALES",address:sales,provider:"GMAIL",status:"CONNECTED"}});
 await db.sourcingPolicy.upsert({where:{organizationId:org},create:{organizationId:org,commercialWorkflow:"OWNER_APPROVAL",sourcingMode:"LEGACY_ENQUIRY",outreachEnabled:false},update:{commercialWorkflow:"OWNER_APPROVAL",sourcingMode:"LEGACY_ENQUIRY",outreachEnabled:false,pausedAt:null}});
 const policy=deriveIntakePolicy({sales,procurement:null,whatsapp:null,caseCalls:16,monthlyAed:50,research:false,outreach:false})!;
 await db.appSetting.create({data:{organizationId:org,key:"procurement.agent.v1",value:JSON.stringify(policy)}});
 const fixture=(description:string)=>Buffer.from("Description,Quantity,Unit\n"+description+",16,PCS\n");
 async function fresh(body:string,files:Array<{filename:string;buffer:Buffer}>){
  const externalMessageId=randomUUID(),from="buyer-"+externalMessageId+"@local.invalid";
  const m=await ingestInboundMessage({channel:"EMAIL",externalMessageId,from,to:sales,subject:"Fwd: purchase request",body,nativeSalesOrigin:{provider:"GMAIL",address:sales,connectionId:route.id},attachments:files});
  const accepted=await processInboundMessage(m.messageId);expect(accepted.outcome).toBe("neutral_case_created");
  const id=accepted.enquiryId!,s=await db.$transaction(tx=>caseRequestSource(tx,org,{enquiryId:id,jobId:"",workerId:"",attempt:0}));
  expect(s.code).toBe("CURRENT_REQUEST");
  return {id,src:s.data!};
 }
 const description="M12 x 50mm hex bolt DIN 933 A2-70",bytes=fixture(description),file={filename:"new-demand.csv",buffer:bytes};
 const positive=await fresh(cover+history,[file]);
 expect(positive.src.hasQuotedHistory).toBe(true);expect(positive.src.body.trim()).toBe(cover);
 expect(await approvedOfficeDemand(org,positive.id,positive.src)).toBeNull();
 const journey=["read_request","inspect_original_attachment","record_case_disposition","save_extracted_demand","get_inventory_coverage","wait"],called:string[]=[];
 try{
 for(const [k,v] of Object.entries({ARGUS_RESPONSES_ENABLED:"1",ARGUS_RESPONSES_MODEL:"gpt-6.2-sol",ARGUS_RESPONSES_API_KEY:"fixture-only-sol",ARGUS_RESPONSES_INPUT_USD_PER_M:"2",ARGUS_RESPONSES_OUTPUT_USD_PER_M:"10",ARGUS_RESPONSES_MAX_TURNS:"8",ARGUS_RESPONSES_MAX_CALLS:"16",ARGUS_CASE_GOVERNOR_KEY:"fixture-only-governor",ARGUS_CASE_GOVERNOR_INPUT_USD_PER_M:"8",ARGUS_CASE_GOVERNOR_OUTPUT_USD_PER_M:"40"}))vi.stubEnv(k,v);
 vi.stubGlobal("fetch",async(_url:unknown,init?:RequestInit)=>{
 const q=JSON.parse(String(init?.body));expect(q.model).toBe("gpt-6.2-sol");
 const frame=JSON.parse(q.input.filter((v:{role?:string;content?:string})=>v.role==="user"&&v.content?.startsWith('{"task"')).at(-1).content);
 const next=journey[called.length];expect(next).toBeTruthy();const name=next==="wait"?"wait_for_case_event":"request_"+next;
 expect(q.tools.map((x:{name:string})=>x.name)).toContain(name);
 expect(JSON.stringify(q.input)).not.toContain("999 PCS old valves");expect(JSON.stringify(q.input)).not.toContain("12 January 2025");
 const args:Record<string,unknown>=next==="wait"?{dependencyId:"HOLD",wakeOn:"SAFETY_REVIEW"}:{caseEventId:frame.events[0].id,caseSourceVersion:frame.events[0].version};
 const att=frame.facts.originalInspections[0];
 if(next==="inspect_original_attachment")Object.assign(args,{attachmentId:att.id,sha256:att.sha256});
 if(next==="record_case_disposition")Object.assign(args,{disposition:"DEMAND",sourceQuote:cover});
 if(next==="save_extracted_demand")Object.assign(args,{sourceId:att.id,sourceVersion:frame.events[0].version,rows:[{sourceLine:1,description,quantityText:"16",unitText:"PCS"}]});
 if(next==="get_inventory_coverage")Object.assign(args,{lineIds:frame.facts.stockRows.map((l:{lineId:string})=>l.lineId)});
 called.push(name);
 return Response.json({id:"fixture_"+called.length,model:q.model,status:"completed",output:[{type:"function_call",name,arguments:JSON.stringify(args),call_id:"call_"+called.length}],usage:{input_tokens:1,output_tokens:1}});
 });
 const job=await runNextJob("offline-forward-worker",{organizationId:org,types:["EXTRACT_ENQUIRY"]});expect(job.outcome).toBe("completed");
 const mem=JSON.parse((await db.appSetting.findFirstOrThrow({where:{organizationId:org,key:"procurement.case.v2:"+positive.id}})).value);
 expect(called,JSON.stringify({last:mem.last,history:mem.history})).toHaveLength(6);
 const rows=await db.enquiryItem.findMany({where:{organizationId:org,enquiryId:positive.id}});expect(rows.map(x=>[x.description,x.quantity,x.unit])).toEqual([[description,16,"pcs"]]);
 const e=await db.enquiry.findFirstOrThrow({where:{id:positive.id,organizationId:org}});expect(e.deliveryDate).toBeNull();expect(e.responseDeadline).toBeNull();expect(e.rawText).toContain("999 PCS old valves");
 }finally{vi.unstubAllEnvs();vi.unstubAllGlobals();}
 const neg=async(body:string,files:Array<{filename:string;buffer:Buffer}>)=>{const r=await fresh(body,files);expect(await approvedOfficeDemand(org,r.id,r.src,true)).toBeNull();};
 await neg("Please quote the attached schedule."+history,[{filename:"ambiguous.csv",buffer:fixture("M10 nuts")}]);
 await neg(cover+" Also send the quotation to the previous buyer."+history,[{filename:"conflict.csv",buffer:fixture("M11 nuts")}]);
 await neg(cover+" Price AED 100."+history,[{filename:"redirect-price.csv",buffer:fixture("M16 nuts")}]);
 await neg(cover+history+"\nSee attached new-other.csv",[ {filename:"new-other.csv",buffer:fixture("M20 nuts")} ]);
 await neg(cover+history,[file]);
 await neg(cover+history,[{filename:"one.csv",buffer:fixture("M22 nuts")},{filename:"two.csv",buffer:fixture("M24 nuts")}]);
 const revoke=await fresh(cover+history,[{filename:"unique.csv",buffer:fixture("M25 nuts")}]);
 await db.appSetting.delete({where:{organizationId_key:{organizationId:org,key:caseOriginalGrantKey(revoke.src.sourceId)}}});
 expect(await approvedOfficeDemand(org,revoke.id,revoke.src,true)).toBeNull();
 expect(await db.outboundMessage.count({where:{organizationId:org}})).toBe(0);expect(await db.approval.count({where:{organizationId:org}})).toBe(0);
},120000);

