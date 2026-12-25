import {randomUUID,createHash} from "node:crypto";
import {resolve} from "node:path";
import sharp from "sharp";
import {expect,it,vi} from "vitest";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {ingestInboundMessage,processInboundMessage} from "../src/lib/workflow/enquiry";
import {runNextJob} from "../src/lib/workflow/process";
import {deriveIntakePolicy} from "../src/lib/procurement/defaultIntakePolicy";
import {caseRequestSource} from "../src/lib/procurement/responsesAgent";
import {checkCaseRasterAuthorization} from "../src/lib/procurement/caseRasterRows";
import {explicitSingleRasterRequest} from "../src/lib/workflow/unknownSenderImageHold";
import {nativeTableLanguagePath} from "../src/lib/workflow/retainedTableObservation";
import {getRecordedTransportMessages,resetRecordedTransportMessages} from "../src/lib/unattended/transport";

const sha=(b:Buffer)=>createHash("sha256").update(b).digest("hex");
const cover="Hello, please quote your best price for the attached items.";
const desc="M12 x 50 Hex Bolt DIN 933 A2-70";
const layouts=["1 | "+desc+" | 46 PCS","1 | 46 | PCS | "+desc];

it("recognizes only the authored short attached-items quote request",()=>{
 expect(explicitSingleRasterRequest(cover)).toBe(true);
 expect(explicitSingleRasterRequest("Kindly quote your best price for attached items.")).toBe(true);
 for(const s of ["> "+cover,cover+"\nUse the previous quote.", "Hello, please quote your best price for the attached items except line 1.","Please quote your best price for previous items.","Please quote your best price for the attached items; send to another address."])expect(explicitSingleRasterRequest(s),s).toBe(false);
});

it("authorizes the exact sole original from current Sales intake, then accepts only independently bound printed fields",async()=>{
 expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const org=(await rawDb.organization.create({data:{slug:"native-print-"+randomUUID(),name:"Synthetic printed source test"}})).id;
 const sales="sales@fixture.invalid",buyer="first@fixture.invalid";
 const traces:unknown[]=[];
 resetRecordedTransportMessages();
 try{
  for(const [k,v] of Object.entries({ARGUS_AGENT_FIRST_ENABLED:"1",ARGUS_RESPONSES_ENABLED:"1",ARGUS_RESPONSES_MODEL:"gpt-6.2-sol",ARGUS_RESPONSES_API_KEY:"fixture-only-sol",ARGUS_RESPONSES_INPUT_USD_PER_M:"1",ARGUS_RESPONSES_OUTPUT_USD_PER_M:"2",ARGUS_RESPONSES_MAX_TURNS:"10",ARGUS_RESPONSES_MAX_CALLS:"24",ARGUS_LOCAL_TABLE_OCR_DATA:resolve("eng.traineddata")}))vi.stubEnv(k,v);
  await runWithTenant({organizationId:org,source:"test"},async()=>{
   const route=await db.mailboxConnection.create({data:{organizationId:org,role:"SALES",address:sales,provider:"GMAIL",status:"CONNECTED"}});
   await db.sourcingPolicy.create({data:{organizationId:org,commercialWorkflow:"OWNER_APPROVAL",outreachEnabled:false}});
   const policy=deriveIntakePolicy({sales,procurement:null,whatsapp:null,caseCalls:24,monthlyAed:50,research:false,outreach:false})!;
   await db.appSetting.create({data:{organizationId:org,key:"procurement.agent.v1",value:JSON.stringify({...policy,agentFirst:{...policy.agentFirst,governor:false}})}});
   for(const [index,layout,spaced,mode] of [[0,layouts[0],true,"default"],[0,layouts[0],false,"default"],[1,layouts[1],true,"default"],[1,layouts[1],false,"default"],[0,layouts[0],true,"disabled"],[0,layouts[0],true,"invalid"]] as const){
    vi.stubEnv("OCR_PROVIDER",mode==="disabled"?"none":"auto");vi.stubEnv("OCR_LANG_PATH",undefined);vi.stubEnv("ARGUS_LOCAL_TABLE_OCR_DATA",mode==="invalid"?"https://example.invalid/eng.traineddata":undefined);
    const success=spaced&&mode==="default";expect(nativeTableLanguagePath()).toBe(mode==="default"?resolve("eng.traineddata"):undefined);
    const cells=layout.split(" | "),x=cells.length===3?[40,178,890]:[40,178,315,540],pipes=cells.length===3?[120,830]:[120,250,450];
    const content=spaced?'<svg xmlns="http://www.w3.org/2000/svg" width="1300" height="240"><rect width="1300" height="240" fill="white"/><g font-family="Arial" font-size="34" fill="black">'+cells.map((t,i)=>'<text x="'+x[i]+'" y="125">'+t+'</text>').join("")+pipes.map(v=>'<text x="'+v+'" y="125">|</text>').join("")+"</g></svg>":'<svg width="850" height="500"><rect width="850" height="500" fill="white"/><text x="25" y="100" font-size="20">'+layout+'</text></svg>';
    const bytes=await sharp(Buffer.from(content)).png().toBuffer(),externalMessageId=randomUUID();
    const packet={channel:"EMAIL" as const,externalMessageId,from:buyer,to:sales,subject:"RFQ",body:cover,nativeSalesOrigin:{provider:"GMAIL" as const,address:sales,connectionId:route.id},attachments:[{filename:"attached-rfq-schedule.png",buffer:bytes}]};
    const msg=await ingestInboundMessage(packet),made=await processInboundMessage(msg.messageId);
    expect(made.outcome).toBe("neutral_case_created");const id=made.enquiryId!;
    const s=await caseRequestSource(db,org,{enquiryId:id,jobId:"",workerId:"",attempt:0});expect(s.code).toBe("CURRENT_REQUEST");const src=s.data!,attachment=src.attachments[0];
    expect(src.body).toBe(cover);expect(src.attachments).toHaveLength(1);expect(attachment.sha256).toBe(sha(bytes));
    const actions:string[]=[];let allowed=false;
    const journey=["read_request","inspect_original_attachment","record_case_disposition","save_extracted_demand",...(success?["get_inventory_coverage","schedule_warehouse_recheck"]:[]),"wait_for_case_event"];
    vi.stubGlobal("fetch",async(url:unknown,init?:RequestInit)=>{
     expect(String(url)).toBe("https://api.openai.com/v1/responses");
     const q=JSON.parse(String(init?.body));expect(q.model).toBe("gpt-6.2-sol");expect(JSON.stringify(q.input)).not.toContain(buyer);
     const frame=JSON.parse(q.input.filter((v:{role?:string;content?:string})=>v.role==="user"&&v.content?.startsWith('{"task"')).at(-1).content),event=frame.events[0],next=journey[actions.length],name=next==="wait_for_case_event"?next:"request_"+next;
     expect(q.tools.map((t:{name:string})=>t.name)).toContain(name);
     const args:Record<string,unknown>={caseEventId:event.id,caseSourceVersion:event.version};
     if(next==="inspect_original_attachment")Object.assign(args,{attachmentId:attachment.id,sha256:attachment.sha256});
     if(next==="record_case_disposition")Object.assign(args,{disposition:"DEMAND",sourceQuote:cover});
     if(next==="save_extracted_demand"){
      allowed=await checkCaseRasterAuthorization(org,id,src,attachment.id);expect(allowed).toBe(true);
      Object.assign(args,{sourceId:attachment.id,sourceVersion:src.sourceVersion,rows:[{sourceLine:1,description:desc,quantityText:"46",unitText:"PCS"}]});
     }
     if(next==="get_inventory_coverage")Object.assign(args,{lineIds:frame.facts.stockRows.map((r:{lineId:string})=>r.lineId)});
     if(next==="wait_for_case_event"){const d=success?frame.waitDependencies.find((v:{wakeOn:string})=>v.wakeOn==="WAREHOUSE_JOB_DUE"):null;delete args.caseEventId;delete args.caseSourceVersion;Object.assign(args,d?{dependencyId:d.dependencyId,wakeOn:d.wakeOn}:{dependencyId:"HOLD",wakeOn:"SAFETY_REVIEW"});}
     actions.push(next);
     return Response.json({id:"fixture-"+randomUUID(),model:q.model,status:"completed",usage:{input_tokens:1,output_tokens:1},output:[{type:"function_call",name,arguments:JSON.stringify(args),call_id:randomUUID()}]});
    });
    expect(await runNextJob("printed-fixture-worker",{organizationId:org,types:["EXTRACT_ENQUIRY"]})).toMatchObject({outcome:"completed"});
    const mem=JSON.parse((await db.appSetting.findFirstOrThrow({where:{organizationId:org,key:"procurement.case.v2:"+id}})).value);
    const rows=await db.enquiryItem.findMany({where:{organizationId:org,enquiryId:id,retiredAt:null}});
    traces.push({layout:index,spaced,mode,allowed,rows:rows.map(r=>[r.description,r.quantity,r.unit]),history:mem.history.map((r:{code:string;ok:boolean})=>[r.code,r.ok])});
    console.log("NATIVE_PRINTED_SOURCE_RECEIPT "+JSON.stringify(traces.at(-1)));
    expect(allowed).toBe(true);
    expect(rows.map(r=>[r.description,r.quantity,r.unit])).toEqual(success?[[desc,46,"pcs"]]:[]);
    if(success){expect(rows[0].inventoryCheckedAt).toBeTruthy();expect(JSON.parse(rows[0].extractedJson!).raster.sha256).toBe(sha(bytes));}
    expect((await ingestInboundMessage(packet))).toMatchObject({duplicate:true,messageId:msg.messageId});
   }
   expect(await db.enquiryItem.count({where:{organizationId:org,retiredAt:null}})).toBe(2);
   expect(await db.outboundMessage.count()).toBe(0);expect(await db.approval.count()).toBe(0);expect(getRecordedTransportMessages()).toHaveLength(0);
  });
 }finally{vi.unstubAllEnvs();vi.unstubAllGlobals();}
},240000);
