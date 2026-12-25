import { expect,it,vi } from "vitest";
import { createHash } from "node:crypto";
import sharp from "sharp";
import { db } from "../src/lib/db";
import { saveMailboxConnection } from "../src/lib/email/mailboxes";
import { syncEmailIntake } from "../src/lib/email/sync";
import { runWithTenant } from "../src/lib/tenant";
import { runNextJob } from "../src/lib/workflow/process";
import { nativeReadingPreview, provisionNativeReading, pausedSalesReadingPreview, provisionPausedSalesReading } from "../src/lib/procurement/existingTenantIntakePolicy";
import { parsePlaintextDemandTable } from "../src/lib/procurement/responsesPlaintextTable";

it("holds a native Gmail partial attachment transfer without a stuck reading state, retry or duplicate suppliers",async()=>{
  expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
  const org="org_mfbmt",buyer="buyer@transport-fixture.invalid",sales="sales@transport-fixture.invalid",supplier="proc@transport-fixture.invalid";
  const safe=await sharp({create:{width:480,height:240,channels:3,background:"#fefefe"}}).png().toBuffer();
  const second=await sharp({create:{width:420,height:220,channels:3,background:"#aaa"}}).png().toBuffer();
  const bad=Buffer.concat([second,Buffer.from("UNVERIFIED-TRAILER")]);
  type File={id:string;filename:string;bytes:Buffer;status:200|503;inline?:string;once503?:boolean};
  type Input={id:string;body:string;subject:string;files:File[]};
  const examples:Input[]=[
    {id:"incomplete",subject:"Request for quotation",
      body:"Dear sir,\nPlease send quote\n[cid:original-schedule@transport-fixture.invalid]",
      files:[
        {id:"retained",filename:"image001.png",bytes:safe,status:200},
        {id:"server-unavailable",filename:"image002.png",bytes:second,status:503,inline:"original-schedule@transport-fixture.invalid"},
      ]},
    {id:"integrity",subject:"Request for quotation",body:"Dear sir,\nPlease send quote",
      files:[
        {id:"intact",filename:"image001.png",bytes:safe,status:200},
        {id:"unverified-structure",filename:"image002.png",bytes:bad,status:200},
      ]},
    {id:"complete",subject:"Request for quotation",
      body:"Please quote the following items.\nManufacturer\nPart number\nDescription\nQty\n\nAcme Works\nAX-2024-B\nBlue interconnect module\n4 EA",files:[]},
    {id:"records-only",subject:"For your records only",
      body:"Hello,\n\nPlease see attached for your records only.\n> Please quote 8 valves.",files:[
      {id:"records-pdf-unavailable",filename:"image003.png",bytes:second,status:503},
    ]},
    {id:"recoverable",subject:"Request for quotation",
      body:"Dear team,\nPlease quote the attached schedule.",files:[{
        id:"temporarily-unavailable",filename:"schedule.csv",status:200,once503:true,
        bytes:Buffer.from("Description,Quantity,Unit\nM12 x 50mm hex bolt DIN 933 A2-70,16,PCS\n"),
      }]},
    {id:"manual-unavailable",subject:"Request for quotation",body:"Dear team,\nPlease send quote",
      files:[{id:"manual-attachment",filename:"image001.png",bytes:safe,status:503}]},
  ];
  let visible=1,replayRecent=false; const now=Date.now(), seen:Array<{route:string;status:number}>=[];
  const unexpected:string[]=[],modelCalls:Array<{id:string;tool:string}>=[];
  for(const [k,v] of Object.entries({ARGUS_AGENT_FIRST_ENABLED:"1",ARGUS_RESPONSES_ENABLED:"1",ARGUS_RESPONSES_MODEL:"gpt-6.2-sol",ARGUS_RESPONSES_API_KEY:"fixture-only-gmail",ARGUS_RESPONSES_INPUT_USD_PER_M:"2",ARGUS_RESPONSES_OUTPUT_USD_PER_M:"10",ARGUS_RESPONSES_MAX_CALLS:"16",ARGUS_CASE_GOVERNOR_KEY:"fixture-only-gmail-governor",ARGUS_CASE_GOVERNOR_INPUT_USD_PER_M:"8",ARGUS_CASE_GOVERNOR_OUTPUT_USD_PER_M:"40"}))vi.stubEnv(k,v);
  const literal=parsePlaintextDemandTable(examples[2].body);expect(literal.scope).toBe("recognized");expect(literal.rows).toHaveLength(1);
  const mailId=(id:string)=>"<"+id+"@transport-fixture.invalid>";
  const guard=vi.spyOn(globalThis,"fetch").mockImplementation(async(input,init)=>{
    const url=new URL(typeof input==="string"||input instanceof URL?input.toString():input.url);
    const token=new Headers(init?.headers).get("Authorization");
    if(url.href==="https://api.openai.com/v1/responses"&&token==="Bearer fixture-only-gmail"&&init?.method==="POST"){
     try{const q=JSON.parse(String(init.body));expect(q.model).toBe("gpt-6.2-sol");const frame=JSON.parse(q.input.filter((v:{role?:string;content?:string})=>v.role==="user"&&v.content?.startsWith('{"task"')).at(-1).content),event=frame.events[0],sample=examples[visible-1];
     expect(frame.facts.pausedIntake).toBe(true);expect(q.tools.every((x:{name:string})=>["request_read_request","request_inspect_original_attachment","request_record_case_disposition","request_save_extracted_demand","wait_for_case_event"].includes(x.name))).toBe(true);
     const inspected=new Set(modelCalls.filter(x=>x.id===sample.id&&x.tool.startsWith("inspect:")).map(x=>x.tool.slice(8))),prior=modelCalls.filter(x=>x.id===sample.id);
     let tool:string,args:Record<string,unknown>={caseEventId:event.id,caseSourceVersion:event.version};
     if(!prior.length)tool="request_read_request";
     else if(sample.id==="integrity"||sample.id==="recoverable"){
      const att=(frame.facts.originalInspections as Array<{id:string;sha256:string}>).find(a=>!inspected.has(a.id));
      if(att){tool="request_inspect_original_attachment";Object.assign(args,{attachmentId:att.id,sha256:att.sha256});modelCalls.push({id:sample.id,tool:"inspect:"+att.id});}
      else if(!prior.some(x=>x.tool==="request_record_case_disposition")){tool="request_record_case_disposition";Object.assign(args,{disposition:sample.id==="integrity"?"INSUFFICIENT":"DEMAND",sourceQuote:sample.body.split("\n").at(-1)});}
      else if(sample.id==="recoverable"&&!prior.some(x=>x.tool==="request_save_extracted_demand")){tool="request_save_extracted_demand";Object.assign(args,{sourceId:frame.facts.originalInspections[0].id,sourceVersion:event.version,rows:[{sourceLine:1,description:"M12 x 50mm hex bolt DIN 933 A2-70",quantityText:"16",unitText:"PCS"}]});}
      else{tool="wait_for_case_event";args={dependencyId:"HOLD",wakeOn:"SAFETY_REVIEW"};}
     }else if(sample.id==="complete"&&!prior.some(x=>x.tool==="request_record_case_disposition")){tool="request_record_case_disposition";Object.assign(args,{disposition:"DEMAND",sourceQuote:"Please quote the following items."});}
     else if(sample.id==="complete"&&!prior.some(x=>x.tool==="request_save_extracted_demand")){tool="request_save_extracted_demand";const saveSpec=q.tools.find((x:{name:string})=>x.name===tool);expect(saveSpec.parameters.required).toContain("bodyRows");Object.assign(args,{sourceId:event.id,bodyRows:literal.rows.map(r=>r.sourceLine)});}
     else throw Error("Unexpected model invocation for "+sample.id);
     expect(q.tools.some((x:{name:string})=>x.name===tool)).toBe(true);modelCalls.push({id:sample.id,tool});return Response.json({id:"fixture-"+modelCalls.length,model:q.model,status:"completed",output:[{type:"function_call",name:tool,arguments:JSON.stringify(args),call_id:"fixture-"+modelCalls.length}],usage:{input_tokens:1,output_tokens:1}});
     }catch(e){unexpected.push(e instanceof Error?e.message:String(e));throw e;}
    }
    const address=token==="Bearer fixture-intake-sales"?sales:token==="Bearer fixture-intake-proc"?supplier:null;
    const prefix="/gmail/v1/users/me/";
    if(url.origin!=="https://gmail.googleapis.com"||!url.pathname.startsWith(prefix)||!address||(init?.method??"GET")!=="GET"){
      unexpected.push(url.hostname);throw Error("No external or send transport allowed");
    }
    const route=url.pathname.slice(prefix.length), allowed=address===sales?examples.slice(0,visible):[];
    if(route==="profile")return Response.json({emailAddress:address,historyId:String(100+visible)});
    if(route==="history"){
      const cursor=Number(url.searchParams.get("startHistoryId"));
      const added=replayRecent?allowed.slice(-1):allowed.filter((_mail,i)=>101+i>cursor);
      return Response.json({historyId:String(100+visible),history:[{id:String(100+visible),
        messagesAdded:added.map(x=>({message:{id:x.id,labelIds:["INBOX"]}}))}]});
    }
    if(route==="messages")return Response.json({messages:allowed.map(x=>({id:x.id}))});
    const [,id,segment,fileId]=route.split("/");
    const current=allowed.find(x=>x.id===id);
    if(!current){unexpected.push(route);throw Error("Unknown test message");}
    if(segment==="attachments"){
      const file=current.files.find(x=>x.id===fileId);
      if(!file){unexpected.push(route);throw Error("Unknown test attachment");}
      const status=file.once503 && !seen.some(r=>r.route===file.id)?503:file.status;
      seen.push({route:file.id,status});
      return status===503?new Response("Fixture service unavailable",{status:503}):Response.json({size:file.bytes.length,data:file.bytes.toString("base64url")});
    }
    return Response.json({id,threadId:"thread-"+id,internalDate:String(now),labelIds:["INBOX"],payload:{mimeType:"multipart/mixed",
      headers:[{name:"From",value:buyer},{name:"To",value:sales},{name:"Subject",value:current.subject},{name:"Message-ID",value:mailId(id)}],
      parts:[{mimeType:"text/plain",body:{data:Buffer.from(current.body).toString("base64url")}},
        ...current.files.map(file=>({filename:file.filename,mimeType:file.filename.endsWith(".csv")?"text/csv":"image/png",body:{attachmentId:file.id,size:file.bytes.length},
          headers:file.inline?[{name:"Content-ID",value:"<"+file.inline+">"},{name:"Content-Disposition",value:"inline"}]:[]}))]}});
  });
  try{await runWithTenant({organizationId:org,source:"test"},async()=>{
    await db.contact.create({data:{email:buyer,kind:"CUSTOMER"}});
    const pause=new Date(now-1000);
    await db.sourcingPolicy.create({data:{organizationId:org,outreachEnabled:false,pausedAt:pause,commercialWorkflow:"OWNER_APPROVAL"}});
    for(const [role,address,token] of [["SALES",sales,"fixture-intake-sales"],["PROCUREMENT",supplier,"fixture-intake-proc"]] as const)
      await saveMailboxConnection({role,provider:"GMAIL",address,status:"CONNECTED",config:{accountEmail:address,
        googleSubject:"local-intake-"+role,grantedScopes:["https://www.googleapis.com/auth/gmail.readonly"]},
        secrets:{ACCESS_TOKEN:token,EXPIRES_AT:String(now+3_600_000)}});
    const owner=await db.user.create({data:{organizationId:org,role:"OWNER",isActive:true,name:"Fixture Owner",email:"intake-fixture-owner@transport-fixture.invalid",passwordHash:"fixture"}});
    const actor={id:owner.id,organizationId:org,role:"OWNER"};
    const p=await nativeReadingPreview(actor);expect(p?.status).toBe("AUTHORIZE");expect(await provisionNativeReading(actor,p!.stamp,true)).toBe("READY");
    const paused=await pausedSalesReadingPreview(actor);expect(paused).toBeTruthy();expect(await provisionPausedSalesReading(actor,paused!.stamp,true)).toBe("READY");
    async function poll(index:number,trigger:"poll"|"manual"="poll"){
      visible=index+1;
      expect(await syncEmailIntake({trigger})).toMatchObject({ok:true,processed:1,failed:0});
      const job=await runNextJob("native-intake",{organizationId:org,types:["INGEST_MESSAGE"]});expect(job,JSON.stringify({case:examples[index].id,msg:await db.message.findFirst({where:{organizationId:org,externalMessageId:mailId(examples[index].id)},select:{processingStatus:true,classificationReason:true}}),jobs:await db.backgroundJob.findMany({select:{type:true,status:true,runAfter:true,attempts:true}})})).toMatchObject({ran:true,outcome:"completed"});
      return db.message.findFirstOrThrow({where:{externalMessageId:mailId(examples[index].id)}});
    }
    const heldReceipt=async(m:{bodyHash:string|null})=>{
      const receipts=(await db.appSetting.findMany({where:{key:{startsWith:"procurement.held-sales-reading.v1:"}}})).map(r=>JSON.parse(r.value));return receipts.find(r=>r.bodyDigest===m.bodyHash);
    };
    const totals=async()=>[await db.message.count(),await db.enquiry.count(),await db.attachment.count(),await db.enquiryItem.count(),await db.backgroundJob.count()];
    const incomplete=await poll(0);
    expect(seen).toEqual([{route:"retained",status:200},{route:"server-unavailable",status:503},{route:"server-unavailable",status:503}]);
    expect(incomplete).toMatchObject({processingStatus:"NEEDS_REVIEW",body:examples[0].body,enquiryId:null,classificationSource:null});
    expect(JSON.parse(incomplete.rawMeta??"{}")).toMatchObject({attachmentFetchIncomplete:true});
    expect(await heldReceipt(incomplete)).toMatchObject({scope:"HELD_SALES_READ_ONLY",partial:true,commercialUse:false,sendAllowed:false});
    const retained=await db.attachment.findMany({where:{messageId:incomplete.id}});expect(retained).toHaveLength(1);expect(retained[0]).toMatchObject({messageId:incomplete.id,enquiryId:null,sha256:createHash("sha256").update(safe).digest("hex"),sizeBytes:safe.length});
    expect(await runNextJob("native-intake",{organizationId:org,types:["EXTRACT_ENQUIRY","SOURCING_ENQUIRY"]})).toMatchObject({ran:false});
    expect(await db.backgroundJob.count({where:{type:{not:"INGEST_MESSAGE"}}})).toBe(0);
    expect(modelCalls).toEqual([]);
    const before=await totals();replayRecent=true;
    try { expect(await syncEmailIntake({trigger:"poll"})).toMatchObject({ok:true,processed:0,failed:0}); }finally { replayRecent=false; }
    expect(await totals()).toEqual(before);expect(await db.message.findUniqueOrThrow({where:{id:incomplete.id}})).toMatchObject({processingStatus:"NEEDS_REVIEW",enquiryId:null});
    const integrity=await poll(1);
    expect(integrity.processingStatus).toBe("PROCESSING");expect(JSON.parse(integrity.rawMeta??"{}").attachmentFetchIncomplete).toBeUndefined();
    expect(await runNextJob("native-intake",{organizationId:org,types:["EXTRACT_ENQUIRY"]})).toMatchObject({ran:true,outcome:"completed"});
    const integrityEnquiry=await db.enquiry.findUniqueOrThrow({where:{id:integrity.enquiryId!}});expect(integrityEnquiry).toMatchObject({status:"NEEDS_REVIEW",requiresReview:true});
    const mem=JSON.parse((await db.appSetting.findUniqueOrThrow({where:{organizationId_key:{organizationId:org,key:"procurement.case.v2:"+integrity.enquiryId}}})).value);
    expect(mem.history).toEqual(expect.arrayContaining([expect.objectContaining({action:"inspect_original_attachment",ok:false,code:"ORIGINAL_NO_SAFE_VIEW"}),expect.objectContaining({action:"record_case_disposition",ok:true,code:"TRIAGE_INSUFFICIENT"})]));
    expect(await db.enquiryItem.count({where:{enquiryId:integrity.enquiryId!}})).toBe(0);expect((await db.message.findUniqueOrThrow({where:{id:integrity.id}})).processingStatus).toBe("NEEDS_REVIEW");
    const complete=await poll(2);expect(complete.processingStatus).toBe("PROCESSING");
    expect(await runNextJob("native-intake",{organizationId:org,types:["EXTRACT_ENQUIRY"]})).toMatchObject({ran:true,outcome:"completed"});
    const rows=await db.enquiryItem.findMany({where:{enquiryId:complete.enquiryId!}});expect(rows,JSON.stringify({unexpected,modelCalls,events:await db.sourcingEvent.findMany({where:{enquiryId:complete.enquiryId!},select:{type:true,payloadJson:true},take:30})})).toHaveLength(1);expect(rows[0]).toMatchObject({quantity:4,unit:"pcs"});expect(rows[0].description).toContain("Blue interconnect module");expect(rows[0].description).toContain("AX-2024-B");expect(rows[0].description).toContain("Acme Works");expect(rows[0].inventoryCheckedAt).toBeNull();
    const records=await poll(3);expect(records).toMatchObject({processingStatus:"NEEDS_REVIEW",classificationSource:null,enquiryId:null});expect(await heldReceipt(records)).toMatchObject({classification:"BUSINESS_OTHER",partial:true,commercialUse:false,sendAllowed:false});expect(seen.some(x=>x.route==="records-pdf-unavailable"&&x.status===503)).toBe(true);
    const recovered=await poll(4);expect(seen.filter(r=>r.route==="temporarily-unavailable").map(r=>r.status)).toEqual([503,200]);expect(recovered.processingStatus).toBe("PROCESSING");
    expect(JSON.parse(recovered.rawMeta??"{}").attachmentFetchIncomplete).toBeUndefined();
    expect(await db.attachment.findMany({where:{messageId:recovered.id},select:{sha256:true,sizeBytes:true}})).toEqual([{sha256:createHash("sha256").update(examples[4].files[0].bytes).digest("hex"),sizeBytes:examples[4].files[0].bytes.length}]);
    expect(await db.backgroundJob.count({where:{type:"EXTRACT_ENQUIRY",payloadJson:{contains:recovered.enquiryId!}}})).toBe(1);
    expect(await runNextJob("native-intake",{organizationId:org,types:["EXTRACT_ENQUIRY"]})).toMatchObject({ran:true,outcome:"completed"});
    expect(await db.enquiryItem.findMany({where:{enquiryId:recovered.enquiryId!},select:{description:true,quantity:true,unit:true}})).toEqual([{description:"M12 x 50mm hex bolt DIN 933 A2-70",quantity:16,unit:"pcs"}]);
    const afterRecovery=await totals();replayRecent=true;
    try { expect(await syncEmailIntake({trigger:"poll"})).toMatchObject({ok:true,processed:0,failed:0}); }finally { replayRecent=false; }
    expect(await totals()).toEqual(afterRecovery);const manualFailure=await poll(5,"manual");expect(manualFailure).toMatchObject({processingStatus:"NEEDS_REVIEW",enquiryId:null,classificationSource:null});
    expect(seen.filter(x=>x.route==="manual-attachment")).toEqual([{route:"manual-attachment",status:503}]);expect(await heldReceipt(manualFailure)).toMatchObject({scope:"HELD_SALES_READ_ONLY",partial:true,commercialUse:false,sendAllowed:false});
    expect(modelCalls.filter(x=>["incomplete","records-only","manual-unavailable"].includes(x.id))).toEqual([]);
    expect(unexpected).toEqual([]);expect(await db.outboundMessage.count()).toBe(0);expect(await db.sourcingMessage.count()).toBe(0);expect(await db.approval.count()).toBe(0);expect((await db.sourcingPolicy.findFirstOrThrow()).pausedAt).toEqual(pause);
  })}finally{guard.mockRestore();vi.unstubAllEnvs();}
},150000);
