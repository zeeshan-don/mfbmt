import {randomUUID} from "node:crypto";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import path from "node:path";
import {writeFileSync} from "node:fs";
import {performance} from "node:perf_hooks";
import {expect,it,vi} from "vitest";
import {env} from "../src/lib/env";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {saveMailboxConnection} from "../src/lib/email/mailboxes";
import {syncEmailIntake} from "../src/lib/email/sync";
import {nativeReadingPreview,provisionNativeReading} from "../src/lib/procurement/existingTenantIntakePolicy";
import {getOwnerWorkQueue} from "../src/lib/workflow/ownerWorkQueue";
const runFile=promisify(execFile);
it.runIf(process.env.ARGUS_QA_NATIVE_LOAD==="1")("drains a simultaneous 100-enquiry, 1,000-line native two-tenant inbox burst across a real worker process restart",async()=>{
 const u=new URL(process.env.DATABASE_URL??"invalid://missing"),receipt=process.env.ARGUS_INTEGRATION_RECEIPT_DIR;
 if(u.protocol!=="postgresql:"||u.hostname!=="127.0.0.1"||!/^\/argus_vt_[0-9a-f]{12}_test_[0-9a-f]{16}$/.test(u.pathname)||!receipt||process.env.DATABASE_URL!==process.env.TEST_DATABASE_URL||process.env.ARGUS_TRANSPORT!=="recording"||process.env.NODE_ENV!=="test"||!process.env.NODE_OPTIONS?.includes("integration-net-fence"))throw Error("Dedicated loopback recording-only fixture required");
 const salt=randomUUID().slice(0,8),tags=["a","b"],ids=tags.map(t=>"qa-native-load-"+t+"-"+salt),now=Date.now(),started=performance.now();let fetches=0,bad=0;
 const quantity=(t:string,n:number,i:number)=>(t==="a"?100:300)+n*10+i+1;
 const product=(i:number)=>"DIN 933 full thread hex bolt M12 x "+(40+5*i)+" mm grade 8.8 zinc plated carbon steel";
 const body=(t:string,n:number)=>["Please quote the following items.","Description","Quantity","Unit",...Array.from({length:10},(_,i)=>[product(i),String(quantity(t,n,i)),"PCS"]).flat(),"Thank you."].join("\n");
 const address=(tag:string,r:string)=>r+"@"+tag+"-qa-load.test",buyer=(tag:string)=>"buyer@"+tag+"-client.test";
 const mid=(t:string,n:number)=>"<"+salt+"-"+t+"-"+n+"@native-load.test>";
 const mock=vi.spyOn(globalThis,"fetch").mockImplementation(async(input,init)=>{
  fetches++;const url=new URL(typeof input==="string"||input instanceof URL?input.toString():input.url);
  const token=new Headers(init?.headers).get("Authorization")??"",m=/^Bearer fixture-(a|b)-(sales|procurement)$/.exec(token);
  if(!m||url.origin!=="https://gmail.googleapis.com"||(init?.method??"GET")!=="GET"){bad++;throw Error("No external requests");}
  const [,t,r]=m,p=url.pathname.replace(/^\/gmail\/v1\/users\/me\//,""),entries=Array.from({length:50},(_,i)=>({id:"mail-"+i}));
  if(p==="profile")return Response.json({emailAddress:address(t,r),historyId:"1350"});
  if(p==="history")return Response.json({historyId:"1350",history:[]});
  if(p==="messages")return Response.json({messages:r==="sales"?entries:[]});
  const item=/^messages\/mail-(\d+)$/.exec(p);if(r==="sales"&&item){const n=Number(item[1]);if(n<0||n>=50)throw Error("Unexpected input id");
   return Response.json({id:"mail-"+n,threadId:"thread-"+n,internalDate:String(now-n),labelIds:["INBOX"],payload:{mimeType:"text/plain",headers:[{name:"From",value:buyer(t)},{name:"To",value:address(t,r)},{name:"Subject",value:"Request for quotation "+n},{name:"Message-ID",value:mid(t,n)}],body:{data:Buffer.from(body(t,n)).toString("base64url")}}});
  }bad++;throw Error("Unknown local fixture request");
 });
 const old=env.EMAIL_MAX_MESSAGES_PER_RUN;env.EMAIL_MAX_MESSAGES_PER_RUN=50;
 const evidence:Record<string,unknown>={pin:process.env.ARGUS_INTEGRATION_SHA,scope:"Gmail intake/extraction/inventory with scripted local Responses choices, signed owner source-only permission; no real model, sourcing or financial completion claimed",messages:100,expectedLines:1000};
 const persist=()=>writeFileSync(path.join(receipt,"native-load-checkpoint.json"),JSON.stringify(evidence,null,2));
 try{
  for(const [k,t] of tags.entries()){
   await rawDb.organization.create({data:{id:ids[k],slug:ids[k],name:"Native load "+t,country:"AE",inventoryMode:"STOCK_FIRST"}});
   await runWithTenant({organizationId:ids[k],source:"test"},async()=>{
    const owner=await db.user.create({data:{email:address(t,"owner"),name:"Fixture owner",passwordHash:"unused",role:"OWNER",isActive:true}});
    await db.contact.create({data:{email:buyer(t),kind:"CUSTOMER"}});
    await db.appSetting.create({data:{key:"commercial.limits",value:JSON.stringify({monthlyAiBudgetAed:500,webSearchEnabled:false})}});
    await db.sourcingPolicy.create({data:{organizationId:ids[k],commercialWorkflow:"OWNER_APPROVAL",pausedAt:null,outreachEnabled:false}});
    for(const [role,r] of [["SALES","sales"],["PROCUREMENT","procurement"]] as const)
     await saveMailboxConnection({role,provider:"GMAIL",address:address(t,r),status:"CONNECTED",config:{accountEmail:address(t,r),googleSubject:t+"-"+r,grantedScopes:["https://www.googleapis.com/auth/gmail.readonly"]},secrets:{ACCESS_TOKEN:"fixture-"+t+"-"+r,EXPIRES_AT:String(now+3600000)}});
    const actor={id:owner.id,organizationId:ids[k],role:"OWNER"},preview=await nativeReadingPreview(actor);
    expect(preview?.status).toBe("AUTHORIZE");expect(await provisionNativeReading(actor,preview!.stamp,true)).toBe("READY");
   });
  }
  const polls=()=>Promise.all(ids.map(organizationId=>runWithTenant({organizationId,source:"test"},()=>syncEmailIntake({trigger:"poll"}))));
  const counts=()=>Promise.all(ids.map(organizationId=>runWithTenant({organizationId,source:"test"},async()=>({messages:await db.message.count(),enquiries:await db.enquiry.count(),lines:await db.enquiryItem.count({where:{retiredAt:null}}),queuedIngress:await db.backgroundJob.count({where:{type:"INGEST_MESSAGE"} }),outbox:await db.outboundMessage.count()}))));
  const ingested=await polls();evidence.intake=ingested.map(x=>({ok:x.ok,processed:x.processed,failed:x.failed}));evidence.pollElapsedMs=Math.round(performance.now()-started);persist();
  expect(ingested.map(x=>[x.ok,x.processed,x.failed])).toEqual([[true,50,0],[true,50,0]]);
  const launch=async(mode:string)=>{
   const result=await runFile(process.execPath,[path.resolve("node_modules/vite-node/vite-node.mjs"),"--config","vitest.config.ts","tests/acceptance/master-queue-process.ts"],
     {cwd:process.cwd(),windowsHide:true,maxBuffer:4*1024*1024,timeout:360000,env:{...process.env,ARGUS_QA_LOAD_PHASE:mode,ARGUS_QA_LOAD_ORGS:JSON.stringify(ids),ARGUS_TRANSPORT:"recording",NODE_ENV:"test",AI_PROVIDER:"none",WEB_SEARCH_PROVIDER:"none",CHECKPOINT_DISABLE:"1"}});
   const row=result.stdout.split(/\r?\n/).find(x=>x.startsWith("QA_WORKER_JSON "));if(!row)throw Error("No worker receipt");return JSON.parse(row.slice(15));
  };
  const first=await launch("first");evidence.first=first;evidence.afterFirst=await counts();persist();
  expect(first.observed.completed).toBe(20);expect(first.exhausted).toBe(false);
  const queued=await Promise.all(ids.map(organizationId=>runWithTenant({organizationId,source:"test"},()=>db.backgroundJob.count({where:{type:"INGEST_MESSAGE",status:"QUEUED"}}))));
  evidence.waitingAtRestart=queued;persist();expect(queued.reduce((a,b)=>a+b,0)).toBeGreaterThan(0);
  const res=await launch("resume");evidence.resume=res;persist();expect(res.pid).not.toBe(first.pid);expect(res.exhausted).toBe(true);
  const results:Array<{tenant:string;distinct:number;exact:number;checked:number;owner:string[]}>=[];
  for(const [k,t] of tags.entries())await runWithTenant({organizationId:ids[k],source:"test"},async()=>{
   const messages=await db.message.findMany({where:{direction:"INBOUND"},include:{enquiry:{include:{items:{where:{retiredAt:null},orderBy:{lineNo:"asc"}}}}}});
   expect(messages).toHaveLength(50);let exact=0,checked=0;const seen=new Set<string>();
   for(const m of messages){expect(m.organizationId).toBe(ids[k]);expect(m.fromAddress).toBe(buyer(t));const n=Array.from({length:50},(_,i)=>i).find(i=>mid(t,i)===m.externalMessageId);
    expect(n).toBeDefined();seen.add(m.externalMessageId!);expect(m.enquiry?.classification).toBe("RFQ");expect(m.enquiry?.publicRef).toMatch(/^CASE-/);expect(m.enquiry?.organizationId).toBe(ids[k]);expect(m.enquiry?.items).toHaveLength(10);
    for(const [i,line] of m.enquiry!.items.entries()){expect(line.organizationId).toBe(ids[k]);expect(JSON.parse(line.extractedJson??"{}")).toMatchObject({engine:"RESPONSES",sourceId:m.id});expect(line.description).toBe(product(i));expect(line.quantity).toBe(quantity(t,n!,i));expect((line.unit??"").toLowerCase()).toMatch(/^(pcs|nos)$/);exact++;if(line.inventoryCheckedAt)checked++;}
   }
   const queue=(await getOwnerWorkQueue({limit:200})).items.map(x=>x.kind);results.push({tenant:t,distinct:seen.size,exact,checked,owner:queue});
   expect(seen.size).toBe(50);expect(checked).toBe(500);
  });
  evidence.results=results;const before=await counts();const repeated=await polls();const after=await counts();
  evidence.beforeDuplicate=before;evidence.afterDuplicate=after;evidence.duplicate=repeated.map(x=>({processed:x.processed,skipped:x.skipped,failed:x.failed}));
  evidence.elapsedMs=Math.round(performance.now()-started);evidence.fixtureHttpReads=fetches;evidence.unsimulatedRequests=bad;persist();
  expect(repeated.map(x=>x.processed)).toEqual([0,0]);expect(after).toEqual(before);
  expect(after.every(r=>r.messages===50&&r.enquiries===50&&r.lines===500&&r.queuedIngress===50&&r.outbox===0)).toBe(true);expect(bad).toBe(0);
 }finally{mock.mockRestore();env.EMAIL_MAX_MESSAGES_PER_RUN=old}
},600000);