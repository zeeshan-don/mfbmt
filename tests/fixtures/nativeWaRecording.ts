import {expect,vi} from "vitest";
import {db} from "../../src/lib/db";
import {deriveIntakePolicy} from "../../src/lib/procurement/defaultIntakePolicy";
import {runNextJob} from "../../src/lib/workflow/process";

export async function authorizedNativeWhatsAppFixture(org:string,number:string){
 if(new URL(process.env.DATABASE_URL!).hostname!=="127.0.0.1"||process.env.ARGUS_TRANSPORT!=="recording"||!process.env.NODE_OPTIONS?.includes("integration-net-fence"))throw Error("Recording loopback only");
 const policy=deriveIntakePolicy({sales:null,procurement:null,whatsapp:number,caseCalls:24,monthlyAed:50,research:false,outreach:false});
 if(!policy)throw Error("Invalid controlled WhatsApp scope");
 await db.sourcingPolicy.upsert({where:{organizationId:org},create:{organizationId:org,commercialWorkflow:"OWNER_APPROVAL",outreachEnabled:false,sourcingMode:"LEGACY_ENQUIRY"},update:{commercialWorkflow:"OWNER_APPROVAL",outreachEnabled:false,pausedAt:null,sourcingMode:"LEGACY_ENQUIRY"}});
 await db.appSetting.upsert({where:{organizationId_key:{organizationId:org,key:"procurement.agent.v1"}},create:{organizationId:org,key:"procurement.agent.v1",value:JSON.stringify(policy)},update:{value:JSON.stringify(policy)}});
}
type Row={sourceLine:number;description:string;quantityText:string;unitText:string};
type Expected={disposition:"DEMAND"|"NON_DEMAND"|"INSUFFICIENT";body:string;rows?:Row[]};
/** Only fixture-supplied model choices; actual native job, validation, evidence binding,
 * inventory and persistence exercised. Application provider network remains fenced. */
export function recordingNativeWaPlanner(expected:Map<string,Expected>,media?: (input:RequestInfo|URL,init?:RequestInit)=>Promise<Response>){
 for(const [k,v] of Object.entries({ARGUS_AGENT_FIRST_ENABLED:"1",ARGUS_RESPONSES_ENABLED:"1",ARGUS_RESPONSES_MODEL:"gpt-6.2-sol",ARGUS_RESPONSES_API_KEY:"fixture-only-sol",ARGUS_RESPONSES_INPUT_USD_PER_M:"1",ARGUS_RESPONSES_OUTPUT_USD_PER_M:"2",ARGUS_RESPONSES_MAX_TURNS:"8",ARGUS_RESPONSES_MAX_CALLS:"24"}))vi.stubEnv(k,v);
 const trace:Array<{source:string;tool:string}>=[],reads=new Map<string,{rows?:Row[];disposition:Expected["disposition"];body:string;image?:{id:string;sha256:string}}>();
 vi.stubGlobal("fetch",async(input:RequestInfo|URL,init?:RequestInit)=>{
  const url=typeof input==="string"?input:input instanceof URL?input.href:input.url;
  if(url!=="https://api.openai.com/v1/responses"){if(media)return media(input,init);throw Error("Unrecorded provider request");}
  if(new Headers(init?.headers).get("authorization")!=="Bearer fixture-only-sol")throw Error("Unexpected fixture model credential");
  const q=JSON.parse(String(init?.body));expect(q.model).toBe("gpt-6.2-sol");
  const frame=JSON.parse(q.input.filter((x:{role?:string;content?:string})=>x.role==="user"&&x.content?.startsWith('{"task"')).at(-1).content);
  const evt=frame.events.find((x:{lane:string})=>x.lane==="request");const source=evt?.id??"none";
  const names=q.tools.map((x:{name:string})=>x.name);const previous=q.input.findLast((x:{type:string})=>x.type==="function_call_output");
  let name="wait_for_case_event",args:Record<string,unknown>={dependencyId:"HOLD",wakeOn:"SAFETY_REVIEW"};
  const prior=typeof previous?.output==="string"?JSON.parse(previous.output):null,read=reads.get(source);
  if(evt&&!read&&names.includes("request_read_request")){name="request_read_request";args={};}
  if(evt&&names.includes("request_record_case_disposition")&&prior?.data?.body){
    const info=expected.get(prior.data.body)??[...expected.values()].find(x=>x.body.trim()===prior.data.body.trim());expect(info).toBeTruthy();
    const image=prior.data.attachments?.length===1?prior.data.attachments[0]:undefined;reads.set(source,{...info!,body:prior.data.body,image});
    if(image){name="request_inspect_original_attachment";args={attachmentId:image.id,sha256:image.sha256};}
    else{name="request_record_case_disposition";args={disposition:info!.disposition,sourceQuote:prior.data.body};}
  }else if(evt&&read?.image&&names.includes("request_record_case_disposition")&&!trace.some(x=>x.source===source&&x.tool==="request_record_case_disposition")){
    expect(Array.isArray(previous?.output)).toBe(true);const receipt=JSON.parse(previous.output.find((x:{type:string})=>x.type==="input_text").text);expect(receipt.code).toBe("ORIGINAL_RASTER_EVIDENCE");name="request_record_case_disposition";args={disposition:read.disposition,sourceQuote:read.body};
  }else if(evt&&read?.disposition==="DEMAND"&&names.includes("request_save_extracted_demand")&&!trace.some(x=>x.source===source&&x.tool==="request_save_extracted_demand")){
    name="request_save_extracted_demand";args={sourceId:read.image?.id??evt.id,sourceVersion:evt.version,rows:read.rows};
  }else if(evt&&read?.disposition==="DEMAND"&&names.includes("request_get_inventory_coverage")&&!trace.some(x=>x.source===source&&x.tool==="request_get_inventory_coverage")){
    name="request_get_inventory_coverage";args={lineIds:frame.facts.stockRows.map((l:{lineId:string})=>l.lineId)};
  }
  if(evt&&name==="wait_for_case_event"&&names.includes("request_schedule_warehouse_recheck")&&!trace.some(x=>x.source===source&&x.tool==="request_schedule_warehouse_recheck")){name="request_schedule_warehouse_recheck";args={};}
  if(name!=="wait_for_case_event"){expect(evt).toBeTruthy();Object.assign(args,{caseEventId:evt.id,caseSourceVersion:evt.version});}
  else {const d=frame.waitDependencies?.find((x:{wakeOn:string})=>x.wakeOn==="WAREHOUSE_JOB_DUE");if(d)args={dependencyId:d.dependencyId,wakeOn:d.wakeOn};}
  expect(names).toContain(name);trace.push({source,tool:name});return Response.json({id:"fixture_"+trace.length,model:q.model,status:"completed",output:[{type:"function_call",name,arguments:JSON.stringify(args),call_id:"call_"+trace.length}],usage:{input_tokens:1,output_tokens:1}});
 });
 return {trace,async run(org:string,count=1){for(let i=0;i<count;i++)expect(await runNextJob("wa-fixture-"+i,{organizationId:org,types:["EXTRACT_ENQUIRY"]})).toMatchObject({outcome:"completed"});},restore(){vi.unstubAllGlobals();vi.unstubAllEnvs();}};
}