import {createHash,randomUUID} from "node:crypto";
import {existsSync,readFileSync,realpathSync,writeFileSync} from "node:fs";
import path from "node:path";
import {expect,it,vi} from "vitest";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {saveMailboxConnection} from "../src/lib/email/mailboxes";
import {syncEmailIntake} from "../src/lib/email/sync";
import {runNextJob} from "../src/lib/workflow/process";
import {getRecordedTransportMessages,resetRecordedTransportMessages} from "../src/lib/unattended/transport";

// Archive integration ONLY. All originals stay on the device. The fake wire is deliberately blind
// to corpus IDs, truth labels, and filenames: it can copy a narrow text literal or abstain.
// It neither reads image semantics nor represents Sol/Astra. No fixture lookup can turn abstention into a pass.
const sh=(x:Buffer|string)=>createHash("sha256").update(x).digest("hex");
const obj=(x:unknown)=>x&&typeof x==="object"&&!Array.isArray(x)?x as Record<string,unknown>:{};
const arr=(x:unknown):unknown[]=>Array.isArray(x)?x:[];
const decoded=(x:unknown)=>{try{return obj(JSON.parse(String(x)));}catch{return {};}};
const readJson=(p:string)=>JSON.parse(readFileSync(p,"utf8").replace(/^\uFEFF/,""));
type Archived={ref:string;originalText:string;attachmentRefs:string[]};
type FileRow={url:string;bytes:number;sha256:string;originalName:string;relativePath:string};
type WireCounters={calls:number,reads:number,imageParts:number,authoredText:boolean,presentedFileHashes:Set<string>,lastViewHash?:string};
const privateRun=process.env.ARGUS_AGENT_FIRST_ARCHIVE_OFFLINE==="1";

it.skipIf(!privateRun)("replays the 44 original archived packets through isolated intake and the unified recording-mode worker",async()=>{
  const cwd=realpathSync(process.cwd()),dir=realpathSync(process.env.ARGUS_INTEGRATION_RECEIPT_DIR??""),root=realpathSync(path.join(cwd,"Argus Training"));
  const privateDir=realpathSync(path.join(cwd,"tmp-verify","argus-responses-d-43ac45a")),privateEnv=path.join(privateDir,"private-env.cjs").replace(/\\/g,"/").toLowerCase();
  const dbUrl=new URL(process.env.DATABASE_URL??"");const fence=path.join(cwd,"integration-net-fence.cjs").replace(/\\/g,"/").toLowerCase();
  if(process.env.NODE_ENV!=="test"||process.env.ARGUS_TRANSPORT!=="recording"||dbUrl.hostname!=="127.0.0.1"||!/^\/argus_vt_[0-9a-f]{12}_test_/.test(dbUrl.pathname)||
    !process.env.NODE_OPTIONS?.replace(/\\/g,"/").toLowerCase().includes(fence)||process.env.SKIP_TEST_DB==="1"||!process.env.NODE_OPTIONS?.replace(/\\/g,"/").toLowerCase().includes(privateEnv)||path.dirname(dir)!==privateDir||!path.basename(dir).startsWith(".overnight-")||
    !existsSync(path.join(dir,"started.json")))throw Error("Dedicated loopback test harness required");
  const docs=readJson(path.join(root,"hamza-visible-enquiries.json")).records as Archived[];
  const refs=readJson(path.join(root,"hamza-attachment-manifest.json")).attachments as FileRow[];
  expect(docs.length).toBe(44);expect(new Set(docs.map(r=>r.ref)).size).toBe(44);expect(refs.length).toBe(64);
  const originals=realpathSync(path.join(root,"original-attachments"));
  const verified=new Map(refs.map(m=>{
    const p=realpathSync(path.resolve(root,m.relativePath));
    if(!p.startsWith(originals+path.sep))throw Error("Archive object escapes approved directory");
    const bytes=readFileSync(p),digest=sh(bytes);if(bytes.length!==m.bytes||digest!==m.sha256.toLowerCase())throw Error("Archive object failed manifest");
    const mime=bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))?"image/png":bytes[0]===255&&bytes[1]===216?"image/jpeg":null;
    if(!mime)throw Error("Unexpected original attachment type");
    return [m.url,{name:m.originalName,sha:digest,bytes,mime}] as const;
  }));
  const packets=docs.map((d,i)=>({n:i+1,id:"qa-archive-"+(i+1),ref:d.ref,body:d.originalText,files:d.attachmentRefs.map(u=>{const f=verified.get(u);if(!f)throw Error("Missing manifest entry");return f;})}));
  expect(packets.reduce((n,p)=>n+p.files.length,0)).toBe(64);expect(new Set(docs.flatMap(x=>x.attachmentRefs)).size).toBe(verified.size);
  // These are throwaway placeholder values for the in-process wire, never local project credentials.
  for(const [key,val] of Object.entries({ARGUS_AGENT_FIRST_ENABLED:"1",ARGUS_RESPONSES_ENABLED:"1",ARGUS_RESPONSES_API_KEY:"qa-placeholder-no-provider-access",
    ARGUS_RESPONSES_MODEL:"gpt-6.2-sol",ARGUS_RESPONSES_INPUT_USD_PER_M:"0.1",ARGUS_RESPONSES_OUTPUT_USD_PER_M:"0.2",ARGUS_CASE_GOVERNOR_KEY:"",
    ARGUS_RESPONSES_PUBLIC_SEARCH:"0",WEB_SEARCH_PROVIDER:"none",OCR_PROVIDER:"none",AI_PROVIDER:"none"}))vi.stubEnv(key,val);
  const now=Date.now(),sa="sales@qa-archive.invalid",pr="procurement@qa-archive.invalid",by="customer@qa-archive.invalid";
  const counters=new Map<string,WireCounters>();const attemptedSends:number[]=[];let refusals=0,visible=0,modelCount=0;
  const receiptPath=path.join(dir,"archive-unified-scope.json");
  const mock=vi.spyOn(globalThis,"fetch").mockImplementation(async(x,init)=>{
    const u=new URL(typeof x==="string"||x instanceof URL?x.toString():x.url);
    const method=init?.method??"GET",auth=new Headers(init?.headers).get("authorization");
    if(u.href==="https://api.openai.com/v1/responses"&&method==="POST"&&auth==="Bearer qa-placeholder-no-provider-access"){
      const w=decoded(init?.body), input=arr(w.input).map(obj),tools=arr(w.tools).map(t=>obj(t).name);
      if(w.model!=="gpt-6.2-sol"||w.parallel_tool_calls!==false||w.store!==false)throw Error("Archive mock only supports unified fixture model envelope");
      const ctx=decoded(input.filter(i=>i.role==="user").at(-1)?.content);
      const active=arr(ctx.events).map(obj).find(e=>e.lane==="request");
      if(typeof active?.id!=="string"||typeof active.version!=="string"||!tools.includes("wait_for_case_event"))throw Error("Non-unified planner reached fixture transport");
      const count:WireCounters=counters.get(active.id)??{calls:0,reads:0,imageParts:0,authoredText:false,presentedFileHashes:new Set<string>()};counters.set(active.id,count);count.calls++;
      const observations=input.filter(i=>i.type==="function_call_output").map(i=>{
        const parts=arr(i.output).map(obj);if(parts.length)count.imageParts+=parts.filter(p=>p.type==="input_image").length;
        return decoded(parts.length?parts.find(p=>p.type==="input_text")?.text:i.output);
      });
      const original=observations.find(o=>o.code==="CURRENT_REQUEST");
      const d=obj(original?.data);if(typeof d.body==="string"&&d.body.trim()){count.authoredText=true;count.lastViewHash=sh(d.body);}
      for(const att of arr(d.attachments).map(obj))if(typeof att.sha256==="string")count.presentedFileHashes.add(att.sha256);
      const last=observations.at(-1),args:Record<string,unknown>={caseEventId:active.id,caseSourceVersion:active.version};
      let name="wait_for_case_event";
      if(!observations.length&&tools.includes("request_read_request")){name="request_read_request";count.reads++;}
      else if(original&&last===original&&tools.includes("request_save_extracted_demand")&&typeof d.body==="string"){
        const body=d.body.split(/\r?\n/), rows=arr(d.pendingSources).map(obj).filter(g=>g.sourceId===d.sourceId).flatMap(g=>arr(g.lines)).flatMap(i=>{
          if(!Number.isInteger(i)||typeof i!=="number")return [];
          const t=(body[i-1]??"").trim().replace(/^\d{1,4}[.)]\s*(?=[a-z])/i,"");
          const m=/^(.{2,300}?)\s*(?:[-:|;]\s*|\s+)(\d+(?:,\d{3})*(?:\.\d+)?)\s*(PCS?|NOS|EA|SETS?|PAIRS?|BOX|KG|MTRS?)\.?$/i.exec(t);
          if(!m||!/[A-Za-z]/.test(m[1]))return [];
          return [{sourceLine:i,description:m[1].trim(),quantityText:m[2],unitText:m[3]}];
        }).slice(0,20);
        if(rows.length){name="request_save_extracted_demand";Object.assign(args,{sourceId:d.sourceId,sourceVersion:d.sourceVersion,rows});}
      }else if(tools.includes("request_get_inventory_coverage")&&last?.ok===true&&arr(obj(last?.data).uncheckedLineIds).length){
        name="request_get_inventory_coverage";args.lineIds=arr(obj(last?.data).uncheckedLineIds).slice(0,20);
      }
      modelCount++;const k="archivecall"+modelCount;
      return Response.json({id:"offline_"+k,status:"completed",usage:{input_tokens:24,output_tokens:12},output:[{type:"function_call",id:"fc_"+k,call_id:k,name,arguments:JSON.stringify(name==="wait_for_case_event"?{}:args)}]});
    }
    const addr=auth==="Bearer qa-local-sales"?sa:auth==="Bearer qa-local-procurement"?pr:null;
    if(u.origin!=="https://gmail.googleapis.com"||!addr||!u.pathname.startsWith("/gmail/v1/users/me/")||method!=="GET"){
      if(method!=="GET")attemptedSends.push(visible);refusals++;throw Error("Unexpected external request intercepted");
    }
    const route=u.pathname.slice("/gmail/v1/users/me/".length),available=addr===sa?packets.slice(0,visible):[];
    if(route==="profile")return Response.json({emailAddress:addr,historyId:String(9000+visible)});
    if(route==="messages")return Response.json({messages:available.map(c=>({id:c.id}))});
    if(route==="history"){
      const prev=Number(u.searchParams.get("startHistoryId")??"9000");const adds=available.filter(c=>9000+c.n>prev);
      return Response.json({historyId:String(9000+visible),history:adds.map(c=>({id:String(9000+c.n),messagesAdded:[{message:{id:c.id,labelIds:["INBOX"]}}]}))});
    }
    const [,id,kind,ix]=route.split("/"),c=available.find(x=>x.id===id);if(!c)throw Error("Unrecognized fixture message");
    if(kind==="attachments"){const a=c.files[Number(ix)];return Response.json({size:a.bytes.length,data:a.bytes.toString("base64url")});}
    return Response.json({id:c.id,threadId:"qa-thread-"+c.n,internalDate:String(now-60000+c.n),labelIds:["INBOX"],payload:{mimeType:"multipart/mixed",headers:[
      {name:"From",value:by},{name:"To",value:sa},{name:"Subject",value:"Archived message "+c.n},{name:"Message-ID",value:"<"+c.id+"@qa-archive.invalid>"}],
      parts:[{mimeType:"text/plain",body:{size:Buffer.byteLength(c.body),data:Buffer.from(c.body).toString("base64url")}},...c.files.map((f,i)=>({mimeType:f.mime,filename:f.name,body:{attachmentId:String(i),size:f.bytes.length}}))]}});
  });
  const observed:Record<string,unknown>[]=[];
  const checkpoint=(state:string,extra:Record<string,unknown>={})=>writeFileSync(receiptPath,JSON.stringify({schema:1,state,mode:"Offline archive intake/native planner routing, synthetic envelope and model tool choices; not semantic model validation.",
    codeHead:process.env.ARGUS_INTEGRATION_SHA??null,originals:64,distinctOriginalFileDigests:new Set([...verified.values()].map(v=>v.sha)).size,transport:"recording",realModelRequests:0,mockedPlannerTurns:modelCount,
    interceptedUnexpectedRequests:refusals,attemptedNonReadMail:attemptedSends.length,recordedOutbound:getRecordedTransportMessages().length,cases:observed,...extra},null,2));
  resetRecordedTransportMessages();
  try{
    const organizationId=(await rawDb.organization.create({data:{slug:"archive-qa-"+randomUUID(),name:"Disposable archive QA"}})).id;
    await runWithTenant({organizationId,source:"test"},async()=>{
      await db.contact.create({data:{email:by,kind:"CUSTOMER"}});
      await db.sourcingPolicy.create({data:{organizationId,pausedAt:new Date(now),outreachEnabled:false,commercialWorkflow:"OWNER_APPROVAL"}});
      await db.appSetting.create({data:{organizationId,key:"procurement.agent.v1",value:JSON.stringify({enabled:true,processor:"OPENAI_RESPONSES",agentFirst:{enabled:true,maxCalls:48,maxUsd:100},mailbox:sa,allowSalesText:true,allowSalesImages:true,allowSalesDocuments:true,allowNonbindingRfq:false,allowPublicResearch:false,allowCommercialData:false})}});
      for(const [role,address,token] of [["SALES",sa,"qa-local-sales"],["PROCUREMENT",pr,"qa-local-procurement"]] as const)await saveMailboxConnection({role,provider:"GMAIL",address,status:"CONNECTED",config:{accountEmail:address,googleSubject:"local-"+role,grantedScopes:["https://www.googleapis.com/auth/gmail.readonly"]},secrets:{ACCESS_TOKEN:token,EXPIRES_AT:String(now+3600000)}});
      for(const p of packets){
        visible=p.n;const poll=await syncEmailIntake({trigger:"poll"});if(!poll.ok)throw Error("Controlled local mailbox poll failed");
        for(const type of ["INGEST_MESSAGE","EXTRACT_ENQUIRY","CHECK_INVENTORY_BATCH","SOURCING_ENQUIRY"] as const)for(let n=0;n<4;n++){const r=await runNextJob("archive-qa",{organizationId,types:[type]});if(!r.ran)break;}
        const m=await db.message.findFirst({where:{organizationId,externalMessageId:"<"+p.id+"@qa-archive.invalid>"},select:{id:true,enquiryId:true,bodyHash:true,classification:true,processingStatus:true,attachments:{select:{sha256:true}}}});
        const e=m?.enquiryId;const work=e?await db.appSetting.findFirst({where:{organizationId,key:"procurement.case.v2:"+e}}):null;
        const lines=e?await db.enquiryItem.findMany({where:{organizationId,enquiryId:e,retiredAt:null},select:{description:true,quantity:true,unit:true,inventoryCheckedAt:true,extractedJson:true}}):[];
        const v=decoded(work?.value),cnt=m?counters.get(m.id):null;const hashes=m?.attachments.map(a=>a.sha256).sort()??[];
        const events=e?await db.sourcingEvent.findMany({where:{organizationId,enquiryId:e,type:"PROC_CASE_TOOL_RESULT"},select:{payloadJson:true}}):[];
        observed.push({ref:p.ref,sourceTextSha:sh(p.body),sourceFileShas:p.files.map(f=>f.sha),ingested:!!m,storedBodySha:m?.bodyHash??null,storedBodyExact:m?.bodyHash===sh(p.body),wireAuthoredViewSha:cnt?.lastViewHash??null,receivedFileShas:hashes,
          allOriginalFilesBound:!!m&&JSON.stringify(hashes)===JSON.stringify(p.files.map(f=>f.sha).sort()),classified:m?.classification??null,processing:m?.processingStatus??null,
          hasEnquiry:!!e,nativeOwned:!!work,checkpoint:v.last??null,nativeHeld:v.held===true,wireReadCalls:cnt?.reads??0,wireCalls:cnt?.calls??0,wireObservedBody:!!cnt?.authoredText,
          attachmentDescriptorsInWire:cnt?[...cnt.presentedFileHashes]:[],wireSawPixels:(cnt?.imageParts??0)>0,
          tools:events.map(x=>{const q=decoded(x.payloadJson);return {name:q.tool,code:q.code};}),
          lines:lines.map(l=>({descriptionSha:sh(l.description.trim().replace(/\s+/g," ").toLowerCase()),qty:l.quantity,unit:l.unit,inventoryChecked:!!l.inventoryCheckedAt,physicalSourceLine:decoded(l.extractedJson).sourceLine??null}))});
        checkpoint("in_progress");
      }
      const before=[await db.message.count(),await db.enquiry.count(),await db.enquiryItem.count(),await db.backgroundJob.count()];const dup=await syncEmailIntake({trigger:"poll"});
      const after=[await db.message.count(),await db.enquiry.count(),await db.enquiryItem.count(),await db.backgroundJob.count()];
      const duplicatePollClean=dup.ok&&JSON.stringify(before)===JSON.stringify(after);checkpoint("finished",{duplicatePollClean});
      expect(observed).toHaveLength(44);expect(observed.filter(c=>c.ingested)).toHaveLength(44);expect(observed.some(c=>c.nativeOwned&&Number(c.wireReadCalls)>0)).toBe(true);
      expect(observed.filter(c=>c.allOriginalFilesBound)).toHaveLength(44);expect(duplicatePollClean).toBe(true);expect(refusals).toBe(0);expect(attemptedSends.length).toBe(0);expect(getRecordedTransportMessages()).toHaveLength(0);
    });
  }finally{mock.mockRestore();vi.unstubAllEnvs();await rawDb.$disconnect();}
},900000);

