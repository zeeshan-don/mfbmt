import {createHash,randomUUID} from "node:crypto";
import {expect,it,vi} from "vitest";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {saveMailboxConnection} from "../src/lib/email/mailboxes";
import {syncEmailIntake} from "../src/lib/email/sync";
import {runNextJob} from "../src/lib/workflow/process";
import {nativeReadingPreview,provisionNativeReading} from "../src/lib/procurement/existingTenantIntakePolicy";
import {readAttachment} from "../src/lib/storage";

it("completes an explicitly redelivered verified Gmail attachment packet on its original message, never sends partial evidence to Sol or creates a duplicate",async()=>{
 expect(process.env.ARGUS_TRANSPORT).toBe("recording");
 expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");
 expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const org=(await rawDb.organization.create({data:{name:"Local partial receipt",slug:"gmail-recovery-"+randomUUID()}})).id;
 const sales="sales@transfer-fixture.invalid",buyer="buyer@transfer-fixture.invalid",now=Date.now();
 const description="M12 x 50mm hex bolt DIN 933 A2-70",csv=Buffer.from("Description,Quantity,Unit\n"+description+",16,PCS\n");
 const cover="Please quote the attached schedule.",mid="<recovered@transfer-fixture.invalid>",id="native-recover",token="fixture-gmail-transfer";
 const hash=(x:Buffer)=>createHash("sha256").update(x).digest("hex");
 const steps=["read_request","inspect_original_attachment","record_case_disposition","save_extracted_demand","get_inventory_coverage","wait"],calls:string[]=[];
 const pairId="native-retained-pair",pairMid="<retained-pair@transfer-fixture.invalid>",retained=Buffer.from(csv.toString().replace("M12","M16")),changedBytes=Buffer.from(csv.toString().replace("M12","M18"));
 let stage=0,history=100,changed=false,pair=false;const requests:string[]=[];
 for(const [k,v] of Object.entries({ARGUS_AGENT_FIRST_ENABLED:"1",ARGUS_RESPONSES_ENABLED:"1",ARGUS_RESPONSES_MODEL:"gpt-6.2-sol",ARGUS_RESPONSES_API_KEY:"fixture-only",ARGUS_RESPONSES_INPUT_USD_PER_M:"2",ARGUS_RESPONSES_OUTPUT_USD_PER_M:"10",ARGUS_RESPONSES_MAX_CALLS:"16",ARGUS_RESPONSES_MAX_TURNS:"8",ARGUS_CASE_GOVERNOR_KEY:"fixture-only",ARGUS_CASE_GOVERNOR_INPUT_USD_PER_M:"8",ARGUS_CASE_GOVERNOR_OUTPUT_USD_PER_M:"40"}))vi.stubEnv(k,v);
 const guard=vi.spyOn(globalThis,"fetch").mockImplementation(async(input,init)=>{
  const url=new URL(typeof input==="string"||input instanceof URL?input.toString():input.url);
  if(url.origin==="https://gmail.googleapis.com"){
   expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer "+token);expect(init?.method??"GET").toBe("GET");
   const route=url.pathname.replace("/gmail/v1/users/me/","");requests.push(route);
   if(route==="profile")return Response.json({emailAddress:sales,historyId:String(history)});
   const currentId=pair?pairId:id,currentMid=pair?pairMid:mid;
   if(route==="messages")return Response.json({messages:[{id:currentId}]});
   if(route==="history")return Response.json({historyId:String(history),history:[{id:String(history),messagesAdded:[{message:{id:currentId,labelIds:["INBOX"]}}]}]});
   if(route==="messages/"+currentId)return Response.json({id:currentId,threadId:pair?"native-pair-thread":"native-transfer-thread",internalDate:String(now-1000),labelIds:["INBOX"],payload:{mimeType:"multipart/mixed",headers:[{name:"From",value:buyer},{name:"To",value:sales},{name:"Subject",value:"Request for quotation"},{name:"Message-ID",value:currentMid}],
    parts:[{mimeType:"text/plain",body:{data:Buffer.from(changed?cover+" Changed text":cover).toString("base64url")}},
      ...(pair?[{filename:"retained.csv",mimeType:"text/csv",body:{attachmentId:"retained-csv",size:retained.length}}]:[]),
      {filename:"schedule.csv",mimeType:"text/csv",body:{attachmentId:"native-csv",size:csv.length}}]}});
   if(route==="messages/"+currentId+"/attachments/native-csv")return stage===0?new Response("Unavailable",{status:503}):Response.json({size:csv.length,data:csv.toString("base64url")});
   if(pair&&route==="messages/"+pairId+"/attachments/retained-csv"){const b=stage===1?changedBytes:retained;return Response.json({size:b.length,data:b.toString("base64url")});}
  }
  if(url.href==="https://api.openai.com/v1/responses"&&init?.method==="POST"){
   expect(stage).toBe(2);const q=JSON.parse(String(init.body));expect(q.model).toBe("gpt-6.2-sol");
   const frame=JSON.parse(q.input.filter((v:{role?:string;content?:string})=>v.role==="user"&&v.content?.startsWith('{"task"')).at(-1).content);
   const next=steps[calls.length],name=next==="wait"?"wait_for_case_event":"request_"+next;
   expect(q.tools.some((x:{name:string})=>x.name===name)).toBe(true);
   const args:Record<string,unknown>=next==="wait"?{dependencyId:"HOLD",wakeOn:"SAFETY_REVIEW"}:{caseEventId:frame.events[0].id,caseSourceVersion:frame.events[0].version};
   const att=frame.facts.originalInspections[0];
   if(next==="inspect_original_attachment")Object.assign(args,{attachmentId:att.id,sha256:att.sha256});
   if(next==="record_case_disposition")Object.assign(args,{disposition:"DEMAND",sourceQuote:cover});
   if(next==="save_extracted_demand")Object.assign(args,{sourceId:att.id,sourceVersion:frame.events[0].version,rows:[{sourceLine:1,description,quantityText:"16",unitText:"PCS"}]});
   if(next==="get_inventory_coverage")Object.assign(args,{lineIds:frame.facts.stockRows.map((x:{lineId:string})=>x.lineId)});
   calls.push(name);
   return Response.json({id:"fixture-"+calls.length,model:q.model,status:"completed",output:[{type:"function_call",name,arguments:JSON.stringify(args),call_id:"call-"+calls.length}],usage:{input_tokens:1,output_tokens:1}});
  }
  throw Error("No external I/O or mail");
 });
 try{await runWithTenant({organizationId:org,source:"test"},async()=>{
  const owner=await db.user.create({data:{name:"Local owner",email:randomUUID()+"@fixture.invalid",role:"OWNER",passwordHash:"fixture",isActive:true}});
  await saveMailboxConnection({role:"SALES",provider:"GMAIL",address:sales,status:"CONNECTED",config:{accountEmail:sales,googleSubject:"local-transfer-subject",grantedScopes:["https://www.googleapis.com/auth/gmail.readonly"]},secrets:{ACCESS_TOKEN:token,REFRESH_TOKEN:"fixture-only",EXPIRES_AT:String(now+3600000)}});
  await db.sourcingPolicy.create({data:{organizationId:org,commercialWorkflow:"OWNER_APPROVAL",outreachEnabled:false}});
  await db.appSetting.create({data:{organizationId:org,key:"commercial.limits",value:JSON.stringify({monthlyAiBudgetAed:20,webSearchEnabled:false})}});
  const actor={id:owner.id,organizationId:org,role:"OWNER"};const p=await nativeReadingPreview(actor);expect(p?.status).toBe("AUTHORIZE");expect(await provisionNativeReading(actor,p!.stamp,true)).toBe("READY");
  expect(await syncEmailIntake({trigger:"poll"})).toMatchObject({ok:true,processed:1,failed:0});
  expect(await runNextJob("partial-worker",{organizationId:org,types:["INGEST_MESSAGE"]})).toMatchObject({ran:true,outcome:"completed"});
  const partial=await db.message.findFirstOrThrow({where:{externalMessageId:mid}});
  expect(partial).toMatchObject({processingStatus:"NEEDS_REVIEW",enquiryId:null,body:cover});
  expect(JSON.parse(partial.rawMeta!)).toMatchObject({attachmentFetchIncomplete:true,gmailSalesTransfer:{nativeId:id}});
  expect(await db.attachment.count({where:{messageId:partial.id}})).toBe(0);
  expect(await runNextJob("partial-worker",{organizationId:org,types:["EXTRACT_ENQUIRY"]})).toMatchObject({ran:false});expect(calls).toEqual([]);
  // Complete bytes paired with changed authored text are NOT authority to heal the original.
  stage=1;changed=true;history++;
  expect(await syncEmailIntake({trigger:"poll"})).toMatchObject({ok:true,processed:0,failed:0});
  expect(await db.message.findUniqueOrThrow({where:{id:partial.id}})).toMatchObject({processingStatus:"NEEDS_REVIEW",enquiryId:null,body:cover});
  expect(await db.attachment.count({where:{messageId:partial.id}})).toBe(0);
  stage=2;changed=false;history++;
  expect(await syncEmailIntake({trigger:"poll"})).toMatchObject({ok:true,processed:1,failed:0});
  const complete=await db.message.findUniqueOrThrow({where:{id:partial.id}});
  expect(complete).toMatchObject({processingStatus:"QUEUED",enquiryId:null,body:cover});
  expect(JSON.parse(complete.rawMeta!).attachmentFetchIncomplete).toBeUndefined();
  const files=await db.attachment.findMany({where:{messageId:complete.id}});
  expect(files).toHaveLength(1);expect(files[0]).toMatchObject({filename:"schedule.csv",sha256:hash(csv),sizeBytes:csv.length});
  expect(hash(await readAttachment(files[0].storagePath))).toBe(hash(csv));
  expect(await runNextJob("complete-worker",{organizationId:org,types:["INGEST_MESSAGE"]})).toMatchObject({ran:true,outcome:"completed"});
  const linked=await db.message.findUniqueOrThrow({where:{id:partial.id}});expect(linked.enquiryId).toBeTruthy();
  expect(await runNextJob("complete-worker",{organizationId:org,types:["EXTRACT_ENQUIRY"]})).toMatchObject({ran:true,outcome:"completed"});
  const state=JSON.parse((await db.appSetting.findFirstOrThrow({where:{organizationId:org,key:"procurement.case.v2:"+linked.enquiryId}})).value);
  expect(calls,JSON.stringify({last:state.last,history:state.history})).toEqual(steps.map(s=>s==="wait"?"wait_for_case_event":"request_"+s));
  expect(await db.enquiryItem.findMany({where:{enquiryId:linked.enquiryId!},select:{description:true,quantity:true,unit:true}})).toEqual([{description,quantity:16,unit:"pcs"}]);
  const totals=async()=>[await db.message.count(),await db.enquiry.count(),await db.attachment.count(),await db.enquiryItem.count(),await db.backgroundJob.count()];
  const before=await totals();history++;
  expect(await syncEmailIntake({trigger:"poll"})).toMatchObject({ok:true,processed:0,failed:0});
  expect(await totals()).toEqual(before);expect(await db.outboundMessage.count()).toBe(0);expect(await db.approval.count()).toBe(0);
  expect(requests.filter(r=>r.endsWith("/attachments/native-csv"))).toHaveLength(5);
  // An independent current message already has one retained original. A
  // re-delivery with altered bytes cannot overwrite it or add a missing file.
  pair=true;stage=0;history++;
  expect(await syncEmailIntake({trigger:"poll"})).toMatchObject({ok:true,processed:1,failed:0});
  expect(await runNextJob("pair-partial-worker",{organizationId:org,types:["INGEST_MESSAGE"]})).toMatchObject({ran:true,outcome:"completed"});
  const pairPartial=await db.message.findFirstOrThrow({where:{externalMessageId:pairMid}});
  expect(pairPartial).toMatchObject({processingStatus:"NEEDS_REVIEW",enquiryId:null});
  const first=await db.attachment.findFirstOrThrow({where:{messageId:pairPartial.id}});
  expect(first).toMatchObject({filename:"retained.csv",sha256:hash(retained),sizeBytes:retained.length});
  expect(await db.attachment.count({where:{messageId:pairPartial.id}})).toBe(1);
  expect(await runNextJob("pair-partial-worker",{organizationId:org,types:["EXTRACT_ENQUIRY"]})).toMatchObject({ran:false});
  stage=1;history++;
  expect(await syncEmailIntake({trigger:"poll"})).toMatchObject({ok:true,processed:0,failed:0});
  expect(await db.message.findUniqueOrThrow({where:{id:pairPartial.id}})).toMatchObject({processingStatus:"NEEDS_REVIEW",enquiryId:null});
  expect(await db.attachment.count({where:{messageId:pairPartial.id}})).toBe(1);
  expect(hash(await readAttachment(first.storagePath))).toBe(hash(retained));
  stage=2;history++;
  expect(await syncEmailIntake({trigger:"poll"})).toMatchObject({ok:true,processed:1,failed:0});
  expect(await db.message.findUniqueOrThrow({where:{id:pairPartial.id}})).toMatchObject({processingStatus:"QUEUED",enquiryId:null});
  const pairFiles=await db.attachment.findMany({where:{messageId:pairPartial.id},orderBy:{filename:"asc"}});
  expect(pairFiles).toHaveLength(2);
  expect(pairFiles[0]).toMatchObject({id:first.id,storagePath:first.storagePath,sha256:first.sha256,filename:"retained.csv"});
  expect(pairFiles[1]).toMatchObject({filename:"schedule.csv",sha256:hash(csv)});
  expect(hash(await readAttachment(pairFiles[0].storagePath))).toBe(hash(retained));
  expect(hash(await readAttachment(pairFiles[1].storagePath))).toBe(hash(csv));
  expect(await runNextJob("pair-complete-worker",{organizationId:org,types:["INGEST_MESSAGE"]})).toMatchObject({ran:true,outcome:"completed"});
  // Mixed-file semantic extraction is a separate acceptance requirement; no
  // model was asked to interpret this packet in the transfer-only test.
  expect((await db.message.findUniqueOrThrow({where:{id:pairPartial.id}})).enquiryId).toBeTruthy();
  const pairBefore=await totals();history++;
  expect(await syncEmailIntake({trigger:"poll"})).toMatchObject({ok:true,processed:0,failed:0});
  expect(await totals()).toEqual(pairBefore);
  expect(calls).toHaveLength(6);expect(await db.outboundMessage.count()).toBe(0);expect(await db.approval.count()).toBe(0);
 })}finally{guard.mockRestore();vi.unstubAllEnvs();}
},120000);
