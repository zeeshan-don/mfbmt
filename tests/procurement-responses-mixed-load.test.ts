import {it,expect,vi} from "vitest";
import {randomUUID} from "node:crypto";
import {performance} from "node:perf_hooks";
import {writeFileSync} from "node:fs";
import path from "node:path";
import {rawDb,db} from "../src/lib/db";
import {env} from "../src/lib/env";
import {runWithTenant} from "../src/lib/tenant";
import {syncEmailIntake} from "../src/lib/email/sync";
import {saveMailboxConnection} from "../src/lib/email/mailboxes";
import {runNextJob} from "../src/lib/workflow/process";
import {nativeReadingPreview,provisionNativeReading} from "../src/lib/procurement/existingTenantIntakePolicy";
import {getRecordedTransportMessages,resetRecordedTransportMessages} from "../src/lib/unattended/transport";
const families=["Copper pipe clamp","Galvanized chain link","SS316 gasket ring","Carbon steel U bolt","Heavy hex locknut","EPDM sealing strip","Brass compression coupling","Metric spring washer","Wire rope thimble","Silicone cable sleeve","Threaded rod coupling","Aluminium mounting plate","Polyamide spacer","Straight hose connector","Square flange plate","Flexible bearing seal","Ceramic nozzle insert","Bronze backing ring","Cast iron elbow","Stud anchor set","Hardened taper pin","Cable tray bracket","Rubber isolator mount","PTFE seat liner","Mechanical seal spring","Adjustable clevis pin","Weld neck flange","Forged swivel shackle","Hose support clamp","Steel locking collar","Nylon shoulder bushing","Flat eye fitting"];
const variants=["M8","M10","M12","M16"];
const docs=["Quotation Q-100 for goods supplied","Kind reminder on our previous message","Automatic reply: out of office","Invoice INV-09 enclosed","Thank you for the delivery"];
const texts=["Our quotation, not a request. Price AED 22.00.","Kind reminder.","I am out of the office.","Invoice attached. Total AED 90.00.","Thank you. Goods received."];
const rows=(t:number,n:number,clearQuantity=false,groupedEvidence=false)=>Array.from({length:n===0?32:12},(_,i)=>{
 const d=families[(i+n*3)%families.length]+" "+variants[(t+n)%4];
 const unit=i%11===5?"SET":"PCS";const q=n===0&&i===5?50000:groupedEvidence&&i===16?2500:((t+1)*7+(n+1)*3+i);
 return {description:d,quantity:q===50000&&!clearQuantity&&!groupedEvidence?null:q,unit,raw:q===50000&&!clearQuantity?"50,000":groupedEvidence&&i===16?"2,500.00":String(q)};
});
async function exercise(bulk:boolean,clearQuantity=false,groupedEvidence=false){
 const u=new URL(process.env.DATABASE_URL??"invalid://missing"),receipt=process.env.ARGUS_INTEGRATION_RECEIPT_DIR;
 if(u.protocol!=="postgresql:"||u.hostname!=="127.0.0.1"||!/^\/argus_vt_[0-9a-f]{12}_test_[0-9a-f]{16}$/.test(u.pathname)||!receipt||process.env.DATABASE_URL!==process.env.TEST_DATABASE_URL||process.env.ARGUS_TRANSPORT!=="recording"||process.env.NODE_ENV!=="test"||!process.env.NODE_OPTIONS?.includes("integration-net-fence"))throw Error("Isolated recording database required");
 const started=performance.now(),cpu=process.cpuUsage(),now=Date.now(),salt=randomUUID().slice(0,8),tags=bulk?[0,1]:[0],count=bulk?50:1,orgs:string[]=[],timings:number[]=[];
 const address=(t:number,r:string)=>r+"@mix-"+t+"-"+salt+".test",buyer=(t:number)=>"customer@controlled-"+t+".test";
 const original=(t:number,n:number)=>n<45?["Please quote the following items for project "+t+"-"+n+".",...rows(t,n,clearQuantity,groupedEvidence).map((r,i)=>(i+1)+". "+r.description+" | "+r.raw+" "+r.unit)].join("\n"):texts[n-45];
 const wireTrace:unknown[]=[];let bad=0,wire=0,peak=0,active=0;const workers=bulk?2:1;
 vi.stubEnv("ARGUS_RESPONSES_ENABLED","1");vi.stubEnv("ARGUS_RESPONSES_API_KEY","recorded-not-a-key");vi.stubEnv("ARGUS_RESPONSES_MODEL","gpt-6.2-sol");vi.stubEnv("ARGUS_RESPONSES_INPUT_USD_PER_M","1");vi.stubEnv("ARGUS_RESPONSES_OUTPUT_USD_PER_M","2");vi.stubEnv("ARGUS_RESPONSES_MAX_TURNS","16");vi.stubEnv("ARGUS_RESPONSES_MAX_CALLS","24");vi.stubEnv("ARGUS_AGENT_FIRST_ENABLED","1");vi.stubEnv("ARGUS_CASE_GOVERNOR_KEY","fixture-only-governor");vi.stubEnv("ARGUS_CASE_GOVERNOR_INPUT_USD_PER_M","8");vi.stubEnv("ARGUS_CASE_GOVERNOR_OUTPUT_USD_PER_M","40");
 resetRecordedTransportMessages();const old=env.EMAIL_MAX_MESSAGES_PER_RUN;env.EMAIL_MAX_MESSAGES_PER_RUN=50;
 const mock=vi.spyOn(globalThis,"fetch").mockImplementation(async(input,init)=>{
  const url=new URL(typeof input==="string"||input instanceof URL?input.toString():input.url),token=new Headers(init?.headers).get("authorization");
  if(url.origin==="https://api.openai.com"&&url.pathname==="/v1/responses"&&init?.method==="POST"&&token==="Bearer recorded-not-a-key"){
   const data=JSON.parse(String(init.body)),n=++wire;
   expect(data.model).toBe("gpt-6.2-sol");
   const frame=JSON.parse(data.input.filter((x:{role?:string;content?:string})=>x.role==="user"&&x.content?.startsWith('{"task"')).at(-1).content);
   const event=frame.events[0],menu=data.tools.map((x:{name:string})=>x.name);
   if(!event||event.lane!=="request")throw Error("Expected native current request event");
   const prior=data.input.filter((v:{type:string})=>v.type==="function_call_output").map((v:{output:string})=>JSON.parse(v.output));
   const source=prior.find((v:{code:string})=>v.code==="CURRENT_REQUEST")?.data;
   const cursor=prior.findLast((v:{ok:boolean;data?:{pendingSourceLines?:number[]}})=>v.ok&&Array.isArray(v.data?.pendingSourceLines))?.data;
   const list=source&&String(source.body).split(/\r?\n/).flatMap((l:string,i:number)=>{const m=/^\d+\. (.+) \| ([\d,.]+) (SET|PCS)$/.exec(l);return m?[{sourceLine:i+1,description:m[1],quantityText:m[2],unitText:m[3]}]:[]});
   let name="wait_for_case_event",args:Record<string,unknown>={dependencyId:"HOLD",wakeOn:"SAFETY_REVIEW"};
   const select=(tool:string,extra:Record<string,unknown>={})=>{name="request_"+tool;args={caseEventId:event.id,caseSourceVersion:event.version,...extra};};
   if(menu.includes("request_record_case_disposition")&&source){
    const quote=String(source.body).split(/\r?\n/)[0];select("record_case_disposition",{disposition:/^Please quote the following items for project /.test(quote)?"DEMAND":"NON_DEMAND",sourceQuote:quote});
   }else if(!source&&menu.includes("request_read_request"))select("read_request");
   else if(menu.includes("request_save_extracted_demand")&&list&&cursor?.pendingSourceLines.length){
    const chosen=cursor.pendingSourceLines.map((i:number)=>list.find((x:{sourceLine:number})=>x.sourceLine===i)).filter(Boolean).slice(0,12);
    if(!chosen.length)throw Error("Expected known pending physical source rows");
    const spec=data.tools.find((v:{name:string})=>v.name==="request_save_extracted_demand");
    select("save_extracted_demand",spec.parameters.properties.bodyRows?{sourceId:source.sourceId,bodyRows:chosen.map((r:{sourceLine:number})=>r.sourceLine)}:{sourceId:source.sourceId,sourceVersion:event.version,rows:chosen});
   }else if(menu.includes("request_get_inventory_coverage")){
    const unchecked=(frame.facts.stockRows??[]).filter((r:{status:string})=>r.status==="UNCHECKED").map((r:{lineId:string})=>r.lineId);
    if(unchecked.length)select("get_inventory_coverage",{lineIds:unchecked.slice(0,12)});
    else if(menu.includes("request_schedule_warehouse_recheck"))select("schedule_warehouse_recheck");
   }
   if(!menu.includes(name))throw Error("Unavailable native fixture tool "+name);
   if(!bulk)wireTrace.push({n,name,menu,remaining:cursor?.remainingSourceLineCount,unchecked:frame.facts.stockRows?.filter((r:{status:string})=>r.status==="UNCHECKED").length,prior:prior.map((v:{code:string})=>v.code),args});
   return Response.json({id:"mixed_"+n,model:data.model,status:"completed",usage:{input_tokens:140,output_tokens:75},output:[{type:"function_call",id:"fc_"+n,call_id:"call_"+n,name,arguments:JSON.stringify(args)}]});
  }
  const m=/^Bearer mixed-([01])-(SALES|PROCUREMENT)$/.exec(token??"");if(url.origin==="https://gmail.googleapis.com"&&m&&(!init?.method||init.method==="GET")){
   const t=Number(m[1]),r=m[2],p=url.pathname.replace("/gmail/v1/users/me/",""),mail=address(t,r.toLowerCase());
   if(p==="profile")return Response.json({emailAddress:mail,historyId:"1800"});if(p==="history")return Response.json({historyId:"1800",history:[]});
   if(p==="messages")return Response.json({messages:r==="SALES"?Array.from({length:count},(_,n)=>({id:"m-"+n})):[]});
   const hit=/^messages\/m-(\d+)$/.exec(p);if(hit&&r==="SALES"){const i=Number(hit[1]);return Response.json({id:"m-"+i,threadId:"th-"+t+"-"+i,internalDate:String(now-i),labelIds:["INBOX"],payload:{mimeType:"text/plain",headers:[{name:"From",value:buyer(t)},{name:"To",value:mail},{name:"Subject",value:i<45?"Request for quotation for project "+t+"-"+i:docs[i-45]},{name:"Message-ID",value:"<"+t+"-"+i+"-"+salt+"@mixed.test>"}],body:{data:Buffer.from(original(t,i)).toString("base64url")}}});}
  }
  bad++;throw Error("Unrecorded request denied");
 });
 try{
  for(const t of tags){const o=await rawDb.organization.create({data:{slug:"mixed-agent-"+t+"-"+salt,name:"Recorded load buyer",inventoryMode:"STOCK_FIRST"}});orgs.push(o.id);
   await runWithTenant({organizationId:o.id,source:"test"},async()=>{const owner=await db.user.create({data:{email:address(t,"owner"),name:"Fixture owner",passwordHash:"unused",role:"OWNER",isActive:true}});await db.contact.create({data:{kind:"CUSTOMER",email:buyer(t)}});await db.appSetting.create({data:{key:"commercial.limits",value:JSON.stringify({monthlyAiBudgetAed:500,webSearchEnabled:false})}});const bindings:Array<{buyerAddress:string;description:string;orderUnit:string;productId:string;sku:string;validUntil:string}>=[];const location=await db.inventoryLocation.create({data:{name:"Controlled warehouse",code:"MIX-TEST"}});
    for(const [family,index] of families.slice(0,4).map((f,i)=>[f,i] as const))for(const variant of variants){const sku="MIX-"+index+"-"+variant;
     const item=await db.product.create({data:{sku,name:"Warehouse catalogue identity "+sku,category:"Industrial",unit:"pcs"}});await db.inventoryStock.create({data:{locationId:location.id,productId:item.id,quantityOnHand:1002,quantityReserved:2,lastUpdatedAt:new Date(now-1000)}});
     bindings.push({buyerAddress:buyer(t),description:family+" "+variant,orderUnit:"PCS",productId:item.id,sku,validUntil:new Date(now+86400000).toISOString()});}
    await db.sourcingPolicy.create({data:{organizationId:o.id,commercialWorkflow:"OWNER_APPROVAL",outreachEnabled:false,maxItemsPerEnquiry:40,escalationJson:JSON.stringify({optionInventoryBindings:bindings,allowFreshSearch:false})}});

    for(const role of ["SALES","PROCUREMENT"] as const){const a=address(t,role.toLowerCase());await saveMailboxConnection({role,provider:"GMAIL",address:a,status:"CONNECTED",config:{accountEmail:a,googleSubject:role+"-"+t,grantedScopes:["https://www.googleapis.com/auth/gmail.readonly"]},secrets:{ACCESS_TOKEN:"mixed-"+t+"-"+role,EXPIRES_AT:String(now+3600000)}});}
    const actor={id:owner.id,organizationId:o.id,role:"OWNER"},preview=await nativeReadingPreview(actor);expect(preview?.status).toBe("AUTHORIZE");expect(await provisionNativeReading(actor,preview!.stamp,true)).toBe("READY");
    expect(await syncEmailIntake({trigger:"poll"})).toMatchObject({ok:true,processed:count,failed:0});});
  }
  let ran=0;for(let k=0;k<130;k++){const response=await Promise.all(orgs.map(async(org,i)=>{active++;peak=Math.max(active,peak);try{return await runNextJob("mixed-worker-"+i,{organizationId:org,types:["INGEST_MESSAGE","EXTRACT_ENQUIRY"]});}finally{active--;}}));ran+=response.filter(r=>r.ran).length;if(!response.some(r=>r.ran))break;expect(response.every(x=>!x.ran||x.outcome==="completed")).toBe(true);}
  let exact=0,exactQuantities=0,ambiguousQuantities=0,held=0,known=0,excluded=0,mails=0,amount=0,unprocessed=0,scheduledWarehouseRechecks=0;for(const [t,id] of orgs.entries())await runWithTenant({organizationId:id,source:"test"},async()=>{
   const records=await db.message.findMany({where:{direction:"INBOUND"},include:{enquiry:{include:{items:{where:{retiredAt:null},orderBy:{lineNo:"asc"}}}}}});mails+=records.length;expect(records).toHaveLength(count);
   for(let n=0;n<count;n++){const m=records.find(x=>x.externalMessageId==="<"+t+"-"+n+"-"+salt+"@mixed.test>");expect(m).toBeTruthy();const current=m?.enquiry?.items??[];if(n>=45){expect(current).toHaveLength(0);excluded++;continue;}
    expect(m?.enquiry?.publicRef).toMatch(/^CASE-/); expect(await db.appSetting.count({where:{key:"procurement.case.v2:"+m!.enquiry!.id}})).toBe(1); const want=rows(t,n,clearQuantity,groupedEvidence);amount+=want.length;unprocessed+=Math.max(0,want.length-current.length);expect(current,"source "+t+"/"+n+" has "+want.length+" distinct requested rows").toHaveLength(want.length);
    if(!bulk)writeFileSync(path.join(receipt,"mixed-native-debug.json"),JSON.stringify({wireTrace,ledger:JSON.parse((await db.appSetting.findUniqueOrThrow({where:{organizationId_key:{organizationId:id,key:"procurement.case.v2:"+m!.enquiry!.id}}})).value),checked:current.map(x=>[x.lineNo,x.inventoryCheckedAt])},null,2));
    for(const [i,r] of current.entries()){expect(r.organizationId).toBe(id);const e=JSON.parse(r.extractedJson!),c=JSON.parse(r.matchedStockJson!).coverage;expect([r.description,r.quantity,e.unitText,e.sourceLine]).toEqual([want[i].description,want[i].quantity,want[i].unit,i+2]);expect(r.inventoryCheckedAt).not.toBeNull();expect(r.sourceRef).toBe("message:"+m!.id+"#L"+(i+2));exact++;if(want[i].quantity===null){ambiguousQuantities++;expect(r.rawText).toBe((i+1)+". "+want[i].description+" | "+want[i].raw+" "+want[i].unit);expect(r.reviewStatus).toBe("NEEDS_REVIEW");expect(e.numberedQuantityProof).toMatchObject({quantityAmbiguous:true,quantityText:want[i].raw,unitText:want[i].unit});expect(e.rowReview.flags).toContain("governor_ambiguous_order_quantity");expect(c).toMatchObject({status:"UNKNOWN",toSource:null});expect(r.sourcingStatus).toBe("NOT_STARTED");}else{exactQuantities++;expect(e.quantityText).toBe(want[i].raw);}const covered=want[i].quantity!==null&&want[i].unit==="PCS"&&families.slice(0,4).some(f=>want[i].description.startsWith(f+" "));if(!covered){expect(c.status).toBe("UNKNOWN");expect(c.toSource).toBeNull();held++;}else{expect(c).toMatchObject({status:"CONFIRMED_COVERED",fromStock:want[i].quantity,toSource:0});known++;}}
    if(current.length)timings.push(Math.max(0,Math.max(...current.map(v=>v.inventoryCheckedAt!.getTime()))-now));}
   scheduledWarehouseRechecks+=await db.backgroundJob.count({where:{type:"PROCUREMENT_STOCK_RECHECK",status:"QUEUED"}});expect(await db.outboundMessage.count()).toBe(0);expect(await db.purchaseOrder.count()).toBe(0);expect(await db.customerQuotation.count()+await db.approval.count()+await db.sourcingMessage.count()+await db.sourcingOfferVersion.count()).toBe(0);expect((await syncEmailIntake({trigger:"poll"})).processed).toBe(0);expect(await db.enquiryItem.count({where:{retiredAt:null}})).toBe(amount-(t?rows(0,0).length+44*12:0));
  });
  expect(bad).toBe(0);expect(getRecordedTransportMessages()).toHaveLength(0);expect(peak).toBeLessThanOrEqual(workers);expect(exact).toBe(bulk?1120:32);expect(exact).toBe(held+known);expect(ambiguousQuantities).toBe(clearQuantity||groupedEvidence?0:tags.length);expect(exactQuantities).toBe(exact-ambiguousQuantities);expect(known).toBeGreaterThan(0);expect(held).toBeGreaterThan(0);expect(excluded).toBe(bulk?10:0);
  const used=process.cpuUsage(cpu);writeFileSync(path.join(receipt,bulk?"responses-mixed-100.json":groupedEvidence?"responses-chunk-32-grouping-proven.json":clearQuantity?"responses-chunk-32-clear-quantity.json":"responses-chunk-32.json"),JSON.stringify({hash:process.env.ARGUS_INTEGRATION_SHA,scope:"Native V2 Sales intake, owner source consent, real tool loop with recorded planner/inventory observations; no invented stock or supplier sends",mails,actionable:amount,processed:exact,exactQuantities,ambiguousQuantities,eligibleStock:known,heldUnknownStock:held,nonDemand:excluded,unprocessed,scheduledWarehouseRechecks,failed:0,unexpectedRequests:bad,recordedModelCalls:wire,outputTokens:wire*75,inputTokens:wire*140,peakWorkers:peak,ran,elapsedMs:Math.round(performance.now()-started),maxObservedInventoryLatencyMs:Math.max(...timings),cpuMs:Math.round((used.user+used.system)/1000),peakRssKiB:process.resourceUsage().maxRSS},null,2));
 }finally{env.EMAIL_MAX_MESSAGES_PER_RUN=old;mock.mockRestore();vi.unstubAllEnvs();}
}
it("preserves all 32 distinct source rows across model and stock batches, including 50,000 SET",()=>exercise(false),180000);
it("preserves unambiguous 50000 SET across the same 32-line native source and stock checks",()=>exercise(false,true),180000);
it("binds 50,000 SET as 50000 when another independently delimited order amount establishes grouping",()=>exercise(false,false,true),180000);
it.runIf(process.env.ARGUS_RESPONSES_MIXED_LOAD==="1")("accounts for 100 mixed Sales messages and 1,120 independently checked product lines across two tenants",()=>exercise(true),900000);
