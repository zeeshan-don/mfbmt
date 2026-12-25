// Fresh Node process used only by master-native-load.test.ts. No external providers or production database allowed.
import {randomUUID} from "node:crypto";
import {performance} from "node:perf_hooks";
import {rawDb} from "../../src/lib/db";
import {runNextJob} from "../../src/lib/workflow/process";
const go=async()=>{
 const u=new URL(process.env.DATABASE_URL??"invalid://missing"),mode=process.env.ARGUS_QA_LOAD_PHASE;
 const ids=JSON.parse(process.env.ARGUS_QA_LOAD_ORGS??"[]") as string[];
 if(!["first","resume"].includes(mode??"")||process.env.NODE_ENV!=="test"||process.env.ARGUS_TRANSPORT!=="recording"||process.env.DATABASE_URL!==process.env.TEST_DATABASE_URL||
 u.hostname!=="127.0.0.1"||u.protocol!=="postgresql:"||!/^\/argus_vt_[0-9a-f]{12}_test_[0-9a-f]{16}$/.test(u.pathname)||!process.env.NODE_OPTIONS?.includes("integration-net-fence")||
 ids.length!==2||!ids.every(id=>/^qa-native-load-[ab]-[0-9a-f]{8}$/.test(id))||new Set(ids).size!==2)throw Error("Disposable native QA load fixture required");
 let external=0,scripted=0;
 Object.assign(process.env,{ARGUS_RESPONSES_ENABLED:"1",ARGUS_RESPONSES_MODEL:"gpt-6.2-sol",ARGUS_RESPONSES_API_KEY:"fixture-only-sol",ARGUS_RESPONSES_INPUT_USD_PER_M:"2",ARGUS_RESPONSES_OUTPUT_USD_PER_M:"10",ARGUS_RESPONSES_MAX_TURNS:"8",ARGUS_RESPONSES_MAX_CALLS:"24",ARGUS_CASE_GOVERNOR_KEY:"fixture-only-governor",ARGUS_CASE_GOVERNOR_INPUT_USD_PER_M:"8",ARGUS_CASE_GOVERNOR_OUTPUT_USD_PER_M:"40"});
 globalThis.fetch=async(input,init)=>{
  if(String(input)!=="https://api.openai.com/v1/responses"||(init?.method??"GET")!=="POST"){external++;throw Error("No network from synthetic mail workers");}
  const q=JSON.parse(String(init?.body));if(q.model!=="gpt-6.2-sol")throw Error("Unexpected fixture planner model");
  const frame=JSON.parse(q.input.filter((v:{role?:string;content?:string})=>v.role==="user"&&v.content?.startsWith('{"task"')).at(-1).content);
  const event=frame.events[0];if(!event||event.lane!=="request")throw Error("Expected exact current request");
  const previous=q.input.filter((v:{type?:string})=>v.type==="function_call_output").at(-1),result=previous?JSON.parse(previous.output):null;
  const menu=q.tools.map((v:{name:string})=>v.name);let name="wait_for_case_event",args:Record<string,unknown>={dependencyId:"HOLD",wakeOn:"SAFETY_REVIEW"};
  const select=(tool:string,extra:object={})=>{name="request_"+tool;args={caseEventId:event.id,caseSourceVersion:event.version,...extra};};
  if(menu.includes("request_record_case_disposition")){select("record_case_disposition",{disposition:"DEMAND",sourceQuote:"Please quote the following items."});}
  else if(menu.includes("request_read_request")&&frame.facts.triage==="PENDING")select("read_request");
  else if(menu.includes("request_get_inventory_coverage")&&Array.isArray(result?.recordIds)&&result.recordIds.length===10&&result.code==="DEMAND_ROWS_STORED"){
   select("get_inventory_coverage",{lineIds:result.recordIds});
  }else if(menu.includes("request_save_extracted_demand")&&frame.facts.stockRows?.length===0){
   const spec=q.tools.find((v:{name:string})=>v.name==="request_save_extracted_demand");
   // Physical row starts in the generated current body, not any historical fixture or inferred quantities.
   if(!spec.parameters.properties.bodyRows)throw Error("Verified literal table selection was not offered");
   select("save_extracted_demand",{sourceId:event.id,bodyRows:Array.from({length:10},(_,i)=>5+i*3)});
  }else if(menu.includes("request_get_inventory_coverage")&&frame.facts.stockRows?.some((r:{status:string})=>r.status==="UNCHECKED")){
   select("get_inventory_coverage",{lineIds:frame.facts.stockRows.map((r:{lineId:string})=>r.lineId)});
  }
  if(!menu.includes(name))throw Error("Unavailable fixture tool");
  scripted++;const id=randomUUID();return Response.json({id:"fixture_"+id,model:q.model,status:"completed",output:[{type:"function_call",name,arguments:JSON.stringify(args),call_id:"fixture_"+id}],usage:{input_tokens:1,output_tokens:1}});
 };
 const observed={completed:0,failed:0,retry:0,lost:0,parked:0},cpu=process.cpuUsage(),since=performance.now();let rounds=0;
 const types=mode==="first"?["INGEST_MESSAGE"] as const:["INGEST_MESSAGE","EXTRACT_ENQUIRY","CHECK_INVENTORY","CHECK_INVENTORY_BATCH"] as const;
 const workers=4;let active=true;
 for(;rounds<(mode==="first"?5:420);rounds++){
  const out=await Promise.all(Array.from({length:workers},(_,i)=>runNextJob("qa-load-"+process.pid+"-"+i,{organizationId:ids[i%2],types})));
  for(const r of out)if(r.outcome!=="none")observed[r.outcome]++;
  active=out.some(j=>j.ran);if(!active)break;
 }
 const usage=process.cpuUsage(cpu);
 console.log("QA_WORKER_JSON "+JSON.stringify({phase:mode,pid:process.pid,rounds,workers,observed,external,scripted,exhausted:!active,ms:Math.round(performance.now()-since),cpuUserMs:Math.round(usage.user/1000),cpuSystemMs:Math.round(usage.system/1000),peakRssKiB:process.resourceUsage().maxRSS}));
 if(external||observed.failed||observed.retry||observed.lost)throw Error("Unexpected queue outcome; retain local evidence");
};
go().catch(e=>{console.error(e instanceof Error?e.message:"Fixture worker failed");process.exitCode=1}).finally(()=>rawDb.$disconnect());
