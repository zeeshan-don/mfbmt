// Fresh Node process used only by master-native-load.test.ts. No external providers or production database allowed.
import {performance} from "node:perf_hooks";
import {rawDb} from "../../src/lib/db";
import {runNextJob} from "../../src/lib/workflow/process";
const go=async()=>{
 const u=new URL(process.env.DATABASE_URL??"invalid://missing"),mode=process.env.ARGUS_QA_LOAD_PHASE;
 const ids=JSON.parse(process.env.ARGUS_QA_LOAD_ORGS??"[]") as string[];
 if(!["first","resume"].includes(mode??"")||process.env.NODE_ENV!=="test"||process.env.ARGUS_TRANSPORT!=="recording"||process.env.DATABASE_URL!==process.env.TEST_DATABASE_URL||
 u.hostname!=="127.0.0.1"||u.protocol!=="postgresql:"||!/^\/argus_vt_[0-9a-f]{12}_test_[0-9a-f]{16}$/.test(u.pathname)||!process.env.NODE_OPTIONS?.includes("integration-net-fence")||
 ids.length!==2||!ids.every(id=>/^qa-native-load-[ab]-[0-9a-f]{8}$/.test(id))||new Set(ids).size!==2)throw Error("Disposable native QA load fixture required");
 let external=0;globalThis.fetch=async()=>{external++;throw Error("No network from synthetic mail workers");};
 const observed={completed:0,failed:0,retry:0,lost:0},cpu=process.cpuUsage(),since=performance.now();let rounds=0;
 const types=mode==="first"?["INGEST_MESSAGE"] as const:["INGEST_MESSAGE","EXTRACT_ENQUIRY","CHECK_INVENTORY","CHECK_INVENTORY_BATCH"] as const;
 const workers=4;let active=true;
 for(;rounds<(mode==="first"?5:420);rounds++){
  const out=await Promise.all(Array.from({length:workers},(_,i)=>runNextJob("qa-load-"+process.pid+"-"+i,{organizationId:ids[i%2],types})));
  for(const r of out)if(r.outcome!=="none")observed[r.outcome]++;
  active=out.some(j=>j.ran);if(!active)break;
 }
 const usage=process.cpuUsage(cpu);
 console.log("QA_WORKER_JSON "+JSON.stringify({phase:mode,pid:process.pid,rounds,workers,observed,external,exhausted:!active,ms:Math.round(performance.now()-since),cpuUserMs:Math.round(usage.user/1000),cpuSystemMs:Math.round(usage.system/1000),peakRssKiB:process.resourceUsage().maxRSS}));
 if(external||observed.failed||observed.retry||observed.lost)throw Error("Unexpected queue outcome; retain local evidence");
};
go().catch(e=>{console.error(e instanceof Error?e.message:"Fixture worker failed");process.exitCode=1}).finally(()=>rawDb.$disconnect());
